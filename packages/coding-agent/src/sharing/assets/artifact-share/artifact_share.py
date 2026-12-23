"""artifact-share: one store of build results, shared by the workspaces of one machine.

Several workspaces repeat the same compiles, test builds and downloads. This module keeps one copy of each
result in a store (a directory) and hands it to every workspace that asks for the same action. An action is a
toolchain (id and version), a command or a URL, the hash of the input tree, and options; its key is a SHA-256
over all of these. The first workspace that asks for a key builds; the others wait for that build and get its
result. Nothing is ever capped, paused or ended: if the store cannot help, the caller builds for itself.

Start one server per store (it prints `READY <socket path>` when it listens, and stops on SIGTERM, SIGINT or,
with `--stdin-eof-exits`, when its standard input ends):

    ashare serve --store STORE [--socket PATH] [--stdin-eof-exits]

Run a command through the store. The command writes its result to the path it finds in place of an argument
`{out}` and in the environment variable ASHARE_OUT; the result then appears at DEST:

    ashare run --socket STORE/socket --workspace ws1 --toolchain-id cc --toolchain-version 12.2 \\
               --input-dir src --option opt=2 --output out/a.o -- cc -O2 -c src/a.c -o {out}

Other commands:

    ashare key   (the action options of `run`) -- COMMAND ...    print the key of an action
    ashare tree DIR                                               print the hash of a directory tree
    ashare ref --socket PATH --workspace W --generation G KEY...  keep entries: add them to a generation
    ashare unref --socket PATH --workspace W --generation G       drop a generation
    ashare sweep --socket PATH --workspace W                      remove entries that nobody keeps or uses
    ashare stat --socket PATH [--workspace W]                     print the counters of the server

From Python:

    import artifact_share
    fields = {"toolchain_id": "cc", "toolchain_version": "12.2", "command": ["cc", "-c", "a.c"],
              "input_tree": artifact_share.tree_hash("src"), "options": {"opt": "2"}}
    result = artifact_share.cached("store/socket", "ws1", fields, build, "out/a.o")

`build(path)` must write the artifact to `path`. `result["outcome"]` is `hit`, `waited`, `built` or `standalone`.
`Client` gives the single operations of the protocol (acquire, publish, abandon, release, corrupt, ref, unref,
sweep, stat) and the two verified ways to read an entry, `read` and `materialize`.

The server coordinates, verifies and stores. It starts no process and sends no signal; it learns that a caller
has left from the end of its connection only. The store holds objects/ (the bytes, named by their SHA-256),
actions/ (one record per key), refs/ (the generations of the workspaces), tmp/ (outputs being built) and
quarantine/ (damaged files, moved aside). Every reader verifies size and SHA-256 before it uses an object.

Standard library only; Python 3.12; Linux (a socket path of more than 107 bytes is reached through an open
descriptor of its directory in the proc file system).
"""

import hashlib
import os
import stat
import sys
import time

PROTOCOL = 1
EMPTY_TREE = hashlib.sha256(b"artifact-share-tree-1\n").hexdigest()

_MAX_LINE = 1048576                   # bytes of one request line, line feed included
_MAX_STRING = 65536                   # bytes of one string of the fields, in UTF-8
_MAX_ITEMS = 4096                     # strings of a command, members of the options
_MAX_KEYS = 10000                     # keys of one `ref`
_MAX_GENERATION = 9007199254740991
_MAX_RECORD = 8 * 1048576             # no action record that this server writes comes near this size
_MAX_ADDRESS = 107                    # bytes that the address of a Unix socket holds
_CHUNK = 1048576                      # bytes read at a time while hashing and copying
_BACKLOG = 1024                       # connections that may wait to be accepted
_WORKERS = 4                          # threads that hash files for the server
_FOLDERS = ("objects", "actions", "tmp", "refs", "quarantine")
_HEX = frozenset("0123456789abcdef")
_NAME = frozenset("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-")
_FIELDS = frozenset(("toolchain_id", "toolchain_version", "command", "url", "input_tree", "options"))
_RECORD = frozenset(("v", "key", "content", "size", "cpu_seconds", "wall_seconds", "workspace", "fields"))
_REFERENCE = frozenset(("v", "workspace", "generation", "keys"))


class Unavailable(Exception):
    """There is no server, or the connection to it was lost."""


class ServerError(Exception):
    """The server refused a request. `code` is the error code, `response` the whole answer."""

    def __init__(self, response):
        self.response = response
        self.code = response.get("error")
        detail = response.get("detail")
        super().__init__(f"{self.code}: {detail}" if detail else str(self.code))


class CorruptArtifact(Exception):
    """The bytes of an object do not fit its size and hash. The server has been told."""


# ---------------------------------------------------------------------------------------------------------
# Keys and trees (section 2 of the specification)
# ---------------------------------------------------------------------------------------------------------

def _is_hash(value):
    """Tell whether `value` is 64 lowercase hexadecimal digits: a key or a content hash."""
    return isinstance(value, str) and len(value) == 64 and _HEX.issuperset(value)


def _is_workspace(value):
    """Tell whether `value` is a workspace name: [A-Za-z0-9][A-Za-z0-9._-]{0,63}."""
    return isinstance(value, str) and 1 <= len(value) <= 64 and _NAME.issuperset(value) and value[0] not in "._-"


def _is_count(value):
    """Tell whether `value` is an integer of 0 or more (`true` and `false` are not numbers)."""
    return type(value) is int and value >= 0


def _is_seconds(value):
    """Tell whether `value` is a finite number of 0 or more."""
    return _is_count(value) or (type(value) is float and 0 <= value <= sys.float_info.max)


def _framed(data):
    """Return N(s) of the specification: the length in decimal, a colon, the bytes, a comma."""
    return b"%d:%b," % (len(data), data)


def _text(value, what):
    """Return the UTF-8 bytes of one string of the fields. ValueError when it is not a valid one."""
    if not isinstance(value, str):
        raise ValueError(f"{what} must be a string")
    if len(value) > _MAX_STRING:
        raise ValueError(f"{what} has more than {_MAX_STRING} bytes")
    try:
        data = value.encode("utf-8")
    except UnicodeEncodeError:
        raise ValueError(f"{what} cannot be written as UTF-8") from None
    if len(data) > _MAX_STRING:
        raise ValueError(f"{what} has more than {_MAX_STRING} bytes")
    return data


def key_of(fields):
    """Return the key of an action: 64 hexadecimal digits. ValueError when the fields are invalid."""
    if not isinstance(fields, dict):
        raise ValueError("the fields must be an object")
    for name in fields:
        if name not in _FIELDS:
            raise ValueError(f"the fields have no member {name!r}")
    for name in ("toolchain_id", "toolchain_version", "input_tree", "options"):
        if name not in fields:
            raise ValueError(f"the fields lack {name}")
    if ("command" in fields) == ("url" in fields):
        raise ValueError("the fields need exactly one of command and url")
    parts = [b"artifact-share-key-1\n",
             _framed(_text(fields["toolchain_id"], "toolchain_id")),
             _framed(_text(fields["toolchain_version"], "toolchain_version"))]
    if "command" in fields:
        command = fields["command"]
        if not isinstance(command, (list, tuple)) or not 1 <= len(command) <= _MAX_ITEMS:
            raise ValueError(f"command must be an array of 1 to {_MAX_ITEMS} strings")
        parts.append(b"7:command,%d:" % len(command))
        parts.extend(_framed(_text(word, "an argument of command")) for word in command)
    else:
        parts.append(b"3:url,1:")
        parts.append(_framed(_text(fields["url"], "url")))
    parts.append(b",")
    if not _is_hash(fields["input_tree"]):
        raise ValueError("input_tree must be 64 digits from 0123456789abcdef")
    parts.append(_framed(fields["input_tree"].encode("ascii")))
    options = fields["options"]
    if not isinstance(options, dict) or len(options) > _MAX_ITEMS:
        raise ValueError(f"options must be an object of at most {_MAX_ITEMS} members")
    members = sorted((_text(name, "the name of an option"), _text(value, "the value of an option"))
                     for name, value in options.items())
    parts.append(b"%d:" % len(members))
    for name, value in members:
        parts.append(_framed(name))
        parts.append(_framed(value))
    parts.append(b",")
    return hashlib.sha256(b"".join(parts)).hexdigest()


def _digest_of_file(path):
    """Return (SHA-256 in hex, size) of the file at `path`, reading it in pieces."""
    digest = hashlib.sha256()
    size = 0
    with open(path, "rb", buffering=0) as stream:
        while True:
            chunk = stream.read(_CHUNK)
            if not chunk:
                break
            digest.update(chunk)
            size += len(chunk)
    return digest.hexdigest(), size


def tree_hash(directory):
    """Return the hash of the regular files and symbolic links below `directory`, at any depth.

    Directories are not entries and symbolic links are not followed. ValueError when the tree holds anything
    else (a socket, a pipe, a device).
    """
    entries = []
    pending = [(os.fsencode(directory), b"")]
    while pending:
        folder, prefix = pending.pop()
        with os.scandir(folder) as listing:
            found = [(prefix + entry.name, entry.path, entry.stat(follow_symlinks=False)) for entry in listing]
        for path, location, status in found:
            if stat.S_ISDIR(status.st_mode):
                pending.append((location, path + b"/"))
            elif stat.S_ISREG(status.st_mode):
                flag = b"x" if status.st_mode & 0o111 else b"-"
                entries.append((path, b"f", flag, _digest_of_file(location)[0].encode("ascii")))
            elif stat.S_ISLNK(status.st_mode):
                target = hashlib.sha256(os.readlink(location)).hexdigest()
                entries.append((path, b"l", b"-", target.encode("ascii")))
            else:
                raise ValueError(f"{os.fsdecode(location)} is not a file, a symbolic link or a directory")
    entries.sort()
    digest = hashlib.sha256(b"artifact-share-tree-1\n")
    for path, kind, flag, content in entries:
        digest.update(_framed(kind) + _framed(path) + _framed(flag) + _framed(content))
    return digest.hexdigest()


# ---------------------------------------------------------------------------------------------------------
# Helpers shared by the client and the server
# ---------------------------------------------------------------------------------------------------------

_codec = None


def _json_codec():
    """Return (decode, encode) for one JSON text. Made on first use: `key` and `tree` never load them."""
    global _codec
    if _codec is None:
        import json

        def unique(pairs):
            members = dict(pairs)
            if len(members) != len(pairs):
                raise ValueError("a member name is repeated")
            return members

        def constant(name):
            raise ValueError(f"{name} is not JSON")

        _codec = (json.JSONDecoder(object_pairs_hook=unique, parse_constant=constant).decode,
                  json.JSONEncoder(separators=(",", ":"), allow_nan=False).encode)
    return _codec


def _loads(data):
    """Parse one JSON text given as bytes. ValueError or RecursionError when it is not strict JSON in UTF-8.

    A repeated member name, at any depth, is an error.
    """
    return _json_codec()[0](data.decode("utf-8"))


def _dumps(value):
    """Return `value` as one line of JSON, in ASCII, with its line feed."""
    return _json_codec()[1](value).encode("ascii") + b"\n"


def _write_all(handle, data):
    """Write all of `data` to an open descriptor."""
    view = memoryview(data)
    while view:
        view = view[os.write(handle, view):]


def _open_file(path):
    """Open `path` for reading without following a symbolic link and without waiting on a pipe."""
    return os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)


def _matches(handle, status, content, size, output=None, cancelled=None):
    """Tell whether an open file is a regular file of `size` bytes whose SHA-256 is `content`.

    It reads the whole file, in pieces. With `output`, the bytes are also written to that descriptor.
    """
    if not stat.S_ISREG(status.st_mode) or status.st_size != size:
        return False
    digest = hashlib.sha256()
    count = 0
    while True:
        chunk = os.read(handle, _CHUNK)
        if not chunk:
            break
        count += len(chunk)
        if count > size or (cancelled is not None and cancelled()):
            return False
        digest.update(chunk)
        if output is not None:
            _write_all(output, chunk)
    return count == size and digest.hexdigest() == content


def _identity(path):
    """Return (device, inode) of what is at `path` itself, or None when nothing is there."""
    try:
        status = os.lstat(path)
    except OSError:
        return None
    return status.st_dev, status.st_ino


def _remove(path):
    """Remove what is at `path`: a file, a symbolic link itself (never its target), a directory with all it holds."""
    pending = [path]
    while pending:
        top = pending[-1]
        try:
            status = os.lstat(top)
        except FileNotFoundError:
            pending.pop()
            continue
        if not stat.S_ISDIR(status.st_mode):
            os.unlink(top)
            pending.pop()
            continue
        if status.st_mode & 0o700 != 0o700:
            os.chmod(top, 0o700)
        with os.scandir(top) as listing:
            children = [entry.path for entry in listing]
        if children:
            pending.extend(children)
        else:
            os.rmdir(top)
            pending.pop()


def _beside(dest):
    """Return a fresh name in the directory of `dest`, for a file that is renamed to `dest` when complete."""
    return os.path.join(os.path.dirname(dest), f".ashare-{os.urandom(8).hex()}.tmp")


def _with_address(path, action):
    """Call `action(address)` with an address of the socket at `path` that fits, whatever the length of `path`.

    The address of a Unix socket holds 107 bytes. A longer path is reached through an open descriptor of its
    directory, as the proc file system shows the descriptors of this process.
    """
    if len(os.fsencode(path)) <= _MAX_ADDRESS:
        return action(path)
    directory, name = os.path.split(path)
    handle = os.open(directory or os.curdir, os.O_RDONLY | os.O_DIRECTORY)
    try:
        return action(os.path.join(os.sep, "proc", "self", "fd", str(handle), name))
    finally:
        os.close(handle)


def _connect(path, timeout=None):
    """Return a stream socket connected to the Unix socket at `path`. OSError when nobody accepts there."""
    import socket
    link = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        link.settimeout(timeout)
        _with_address(path, link.connect)
        link.settimeout(None)
    except BaseException:
        link.close()
        raise
    return link


# ---------------------------------------------------------------------------------------------------------
# The client (sections 7 and 9)
# ---------------------------------------------------------------------------------------------------------

class Client:
    """One connection to the server, for one workspace. Used by one thread at a time."""

    def __init__(self, socket_path, workspace):
        """Connect and say hello. Unavailable when there is no server; ServerError when hello is refused."""
        self._buffer = bytearray()
        self._link = None
        try:
            self._link = _connect(socket_path)
        except OSError as error:
            raise Unavailable(f"no server at {socket_path}: {error}") from None
        try:
            answer = self._call({"op": "hello", "workspace": workspace})
            if answer.get("protocol") != PROTOCOL:
                raise Unavailable(f"the server at {socket_path} speaks another protocol")
        except BaseException:
            self.close()
            raise

    def close(self):
        """End the connection. The server then ends the tickets and releases the leases it held."""
        link, self._link = self._link, None
        if link is not None:
            link.close()

    def __enter__(self):
        return self

    def __exit__(self, *error):
        self.close()

    def request(self, message):
        """Send one request and return the answer as it came, whatever its `ok` is."""
        if self._link is None:
            raise Unavailable("the connection is closed")
        line = _dumps(message)
        try:
            self._link.sendall(line)
            while True:
                end = self._buffer.find(b"\n")
                if end >= 0:
                    break
                data = self._link.recv(65536)
                if not data:
                    raise ConnectionError("the server closed the connection")
                self._buffer += data
        except OSError as error:
            self.close()
            raise Unavailable(f"the connection was lost: {error}") from None
        answer = bytes(self._buffer[:end])
        del self._buffer[:end + 1]
        try:
            answer = _loads(answer)
        except (ValueError, RecursionError):
            answer = None
        if not isinstance(answer, dict):
            self.close()
            raise Unavailable("the answer of the server is not a JSON object")
        return answer

    def _call(self, message):
        """Send one request, return the answer, raise ServerError when it is a refusal."""
        answer = self.request(message)
        if answer.get("ok") is not True:
            raise ServerError(answer)
        return answer

    def acquire(self, fields, wait=True, patience=None):
        """Ask for the entry of `fields`. The answer has status `hit`, `build`, `busy` or `timeout`."""
        message = {"op": "acquire", "fields": fields}
        if not wait:
            message["wait"] = False
        if patience is not None:
            message["patience"] = patience
        return self._call(message)

    def publish(self, ticket, content, size, cpu_seconds=0.0, wall_seconds=0.0):
        """Hand in the file written to the path of `ticket`. The answer is a hit: the caller holds a lease."""
        return self._call({"op": "publish", "ticket": ticket, "content": content, "size": size,
                           "cpu_seconds": cpu_seconds, "wall_seconds": wall_seconds})

    def abandon(self, ticket):
        """Give a ticket back without an artifact."""
        return self._call({"op": "abandon", "ticket": ticket})

    def release(self, lease):
        """Give a lease back: the caller no longer uses the entry."""
        return self._call({"op": "release", "lease": lease})

    def corrupt(self, lease):
        """Report that the bytes of a leased entry do not fit its hash. The server verifies for itself."""
        return self._call({"op": "corrupt", "lease": lease})

    def ref(self, generation, keys):
        """Add keys to a generation of this workspace: `sweep` keeps their entries."""
        return self._call({"op": "ref", "generation": generation, "keys": list(keys)})

    def unref(self, generation):
        """Remove a generation of this workspace."""
        return self._call({"op": "unref", "generation": generation})

    def sweep(self):
        """Remove the entries that no generation names and no connection leases."""
        return self._call({"op": "sweep"})

    def stat(self):
        """Return the counters of the server."""
        return self._call({"op": "stat"})

    def _report(self, hit):
        """Tell the server that the object of `hit` did not verify, then raise CorruptArtifact."""
        self.corrupt(hit["lease"])
        raise CorruptArtifact(f"the object {hit['content']} does not fit its size and hash")

    def read(self, hit):
        """Return the bytes of the entry of `hit` (an `acquire` hit or a `publish` answer), verified.

        CorruptArtifact, after `corrupt` was sent, when size or SHA-256 do not fit.
        """
        data = None
        try:
            handle = _open_file(hit["path"])
            try:
                if _is_regular_of(os.fstat(handle), hit["size"]):
                    with open(handle, "rb", buffering=0, closefd=False) as stream:
                        data = stream.readall()
            finally:
                os.close(handle)
        except OSError:
            data = None
        if data is None or len(data) != hit["size"] or hashlib.sha256(data).hexdigest() != hit["content"]:
            self._report(hit)
        return data

    def materialize(self, hit, dest, mode="link"):
        """Put the artifact of `hit` at `dest` and return what was done: "link" or "copy".

        "copy" writes a private copy (mode 0644). "link" makes `dest` a hard link to the object (read-only,
        shared with the store) and copies only when a hard link cannot be made. The bytes are verified first:
        CorruptArtifact, after `corrupt` was sent, when they do not fit. A failed artifact never appears at
        `dest`, which is replaced by one rename.
        """
        if mode not in ("link", "copy"):
            raise ValueError('mode must be "link" or "copy"')
        folder = os.path.dirname(dest) or os.curdir
        try:
            handle = _open_file(hit["path"])
        except OSError:
            self._report(hit)
        try:
            status = os.fstat(handle)
            if mode == "link" and os.stat(folder).st_dev == status.st_dev:
                if not _matches(handle, status, hit["content"], hit["size"]):
                    self._report(hit)
                if self._link_to(hit["path"], status, dest):
                    return "link"
                os.lseek(handle, 0, os.SEEK_SET)
            temporary = _beside(dest)
            output = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)
            try:
                try:
                    os.fchmod(output, 0o644)
                    good = _matches(handle, status, hit["content"], hit["size"], output)
                finally:
                    os.close(output)
                if good:
                    os.replace(temporary, dest)
            finally:
                if os.path.lexists(temporary):
                    os.unlink(temporary)
            if not good:
                self._report(hit)
            return "copy"
        finally:
            os.close(handle)

    @staticmethod
    def _link_to(path, status, dest):
        """Make `dest` a hard link to the verified file. False when no link to that very file can be made."""
        temporary = _beside(dest)
        try:
            os.link(path, temporary, follow_symlinks=False)
        except OSError:
            return False
        try:
            found = os.lstat(temporary)
            same = (found.st_dev, found.st_ino) == (status.st_dev, status.st_ino)
            if same:
                os.replace(temporary, dest)
        finally:
            # After the rename the name is gone, except when `dest` already was a link to the same file.
            if os.path.lexists(temporary):
                os.unlink(temporary)
        return same


def _is_regular_of(status, size):
    """Tell whether a file status is that of a regular file of `size` bytes."""
    return stat.S_ISREG(status.st_mode) and status.st_size == size


class _StoreFailed(Exception):
    """Inside `cached`: the store cannot deliver this artifact, the caller builds without it."""


def _cpu_seconds():
    """Return the CPU seconds that this process and the children it waited for have used."""
    used = os.times()
    return used.user + used.system + used.children_user + used.children_system


def _take(source, dest):
    """Move a finished build output to `dest`. False when it is no longer there."""
    try:
        os.replace(source, dest)
        return True
    except FileNotFoundError:
        return False
    except OSError:
        pass                                    # another file system: copy it
    temporary = _beside(dest)
    try:
        with open(source, "rb", buffering=0) as stream:
            output = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)
            try:
                while True:
                    chunk = stream.read(_CHUNK)
                    if not chunk:
                        break
                    _write_all(output, chunk)
            finally:
                os.close(output)
        os.replace(temporary, dest)
        return True
    except FileNotFoundError:
        return False
    finally:
        if os.path.lexists(temporary):
            os.unlink(temporary)


def cached(socket_path, workspace, fields, build, dest, mode="link", patience=None, generation=None):
    """Get the artifact of `fields` to `dest`, from the store when it has it, else by calling `build(path)`.

    `build` must write the artifact to the path it is given. The result is {"outcome", "key", "content", "size",
    "cpu_seconds", "wall_seconds"}: outcome `hit` (the store had it), `waited` (another caller was building it),
    `built` (this call built and stored it) or `standalone` (this call built it without the store). The two
    costs are those of the build that this call ran, 0 when it ran none.

    With `generation`, the key is added to that generation of the workspace. The store never stands in the way:
    without a server, after a lost connection, a `timeout`, an error of the server or three corrupt reads, the
    artifact is built directly at `dest`. What `build` raises goes to the caller, and so does a `bad-request`.
    """
    key = key_of(fields)
    if mode not in ("link", "copy"):
        raise ValueError('mode must be "link" or "copy"')
    cost = [0.0, 0.0]

    def run(path):
        cpu, started = _cpu_seconds(), time.monotonic()
        build(path)
        spent = _cpu_seconds() - cpu, time.monotonic() - started
        cost[0] += spent[0]
        cost[1] += spent[1]
        return spent

    def result(outcome, content, size):
        return {"outcome": outcome, "key": key, "content": content, "size": size,
                "cpu_seconds": cost[0], "wall_seconds": cost[1]}

    def ask(operation, *arguments, **options):
        try:
            return operation(*arguments, **options)
        except Unavailable as error:
            raise _StoreFailed() from error
        except ServerError as error:
            if error.code == "bad-request":
                raise
            raise _StoreFailed() from error

    def attempt(operation, *arguments):
        try:
            operation(*arguments)
        except (Unavailable, ServerError):
            pass                                # the artifact is where it belongs: this is no reason to fail

    output = None                               # a finished build output that the store has not taken yet
    try:
        client = ask(Client, socket_path, workspace)
    except _StoreFailed:
        client = None
    try:
        for _ in range(3 if client is not None else 0):
            answer = ask(client.acquire, fields, patience=patience)
            if answer["status"] == "build":
                try:
                    spent = run(answer["tmp"])
                    content, size = _digest_of_file(answer["tmp"])
                except BaseException:
                    attempt(client.abandon, answer["ticket"])
                    raise
                output = answer["tmp"]
                hit = ask(client.publish, answer["ticket"], content, size, spent[0], spent[1])
                output = None
                outcome = "built"
            elif answer["status"] == "hit":
                hit = answer
                outcome = "waited" if answer["waited"] else "hit"
            else:                               # timeout: the other builder takes too long
                break
            try:
                ask(client.materialize, hit, dest, mode)
            except CorruptArtifact:
                attempt(client.release, hit["lease"])
                continue
            if generation is not None:
                attempt(client.ref, generation, [key])
            attempt(client.release, hit["lease"])
            return result(outcome, hit["content"], hit["size"])
    except _StoreFailed:
        pass
    finally:
        if client is not None:
            client.close()
    if output is None or not _take(output, dest):
        try:
            os.unlink(dest)                     # what is there may be a read-only link to an object of the store
        except OSError:
            pass
        run(dest)
    return result("standalone", *_digest_of_file(dest))


# ---------------------------------------------------------------------------------------------------------
# The server (sections 3 to 6 and 8). All of its state lives in the one thread that runs the event loop;
# only the hashing of files runs in worker threads.
# ---------------------------------------------------------------------------------------------------------

class _Refusal(Exception):
    """A request that is refused: the error code, a text for people, further members of the answer."""

    def __init__(self, code, detail=None, **members):
        super().__init__(code)
        self.answer = {"ok": False, "error": code, **members}
        if detail:
            self.answer["detail"] = detail


class _Ticket:
    """The right and the duty of one connection to build one key."""

    __slots__ = ("name", "key", "fields", "owner", "path", "live")

    def __init__(self, name, key, fields, owner, path):
        self.name, self.key, self.fields, self.owner, self.path, self.live = name, key, fields, owner, path, True


class _Lease:
    """The mark that a connection uses the entry of `key` with the bytes `content`."""

    __slots__ = ("key", "content", "size", "protects")

    def __init__(self, key, content, size):
        self.key, self.content, self.size, self.protects = key, content, size, True


class _Waiter:
    """An `acquire` that is held back until the build of its key ends."""

    __slots__ = ("owner", "key", "fields", "echo", "timer")

    def __init__(self, owner, key, fields):
        self.owner, self.key, self.fields, self.echo, self.timer = owner, key, fields, {}, None


def _members(request, required, optional=()):
    """Refuse a request that lacks a member of its operation or has one that the operation does not list."""
    for name in request:
        if name not in required and name not in optional:
            raise _Refusal("bad-request", f"the operation has no member {name!r}")
    for name in required:
        if name not in request:
            raise _Refusal("bad-request", f"the member {name!r} is missing")


def _contents(path, limit):
    """Return the bytes of the regular file at `path`; None when it is something else or larger than `limit`.

    FileNotFoundError when nothing is there.
    """
    try:
        handle = _open_file(path)
    except FileNotFoundError:
        raise
    except OSError:
        return None
    try:
        status = os.fstat(handle)
        if not stat.S_ISREG(status.st_mode) or status.st_size > limit:
            return None
        pieces = []
        while True:
            piece = os.read(handle, _CHUNK)
            if not piece:
                return b"".join(pieces)
            pieces.append(piece)
    except OSError:
        return None
    finally:
        os.close(handle)


def _record_entry(data, key):
    """Return (content, size) when `data` is the action record of `key` (section 3), else None."""
    try:
        record = _loads(data)
    except (ValueError, RecursionError):
        return None
    if not isinstance(record, dict) or set(record) != _RECORD:
        return None
    if type(record["v"]) is not int or record["v"] != 1 or record["key"] != key:
        return None
    if not _is_hash(record["content"]) or not _is_count(record["size"]):
        return None
    if not _is_seconds(record["cpu_seconds"]) or not _is_seconds(record["wall_seconds"]):
        return None
    if not _is_workspace(record["workspace"]):
        return None
    try:
        if key_of(record["fields"]) != key:
            return None
    except ValueError:
        return None
    return record["content"], record["size"]


def _reference_keys(data, workspace, generation):
    """Return the keys of the reference file of a generation (section 3), or None when `data` is not one."""
    try:
        record = _loads(data)
    except (ValueError, RecursionError):
        return None
    if not isinstance(record, dict) or set(record) != _REFERENCE:
        return None
    if type(record["v"]) is not int or record["v"] != 1 or record["workspace"] != workspace:
        return None
    if type(record["generation"]) is not int or record["generation"] != generation:
        return None
    keys = record["keys"]
    if not isinstance(keys, list) or not all(_is_hash(key) for key in keys):
        return None
    if any(keys[index] > keys[index + 1] for index in range(len(keys) - 1)):
        return None
    return keys


def _generation_of(name):
    """Return the generation that a file name in refs/<workspace>/ stands for, or None."""
    number = name[:-5]
    if not name.endswith(".json") or not (number.isascii() and number.isdigit()):
        return None
    if str(int(number)) != number or int(number) > _MAX_GENERATION:
        return None
    return int(number)


def _verify(path, content, size, seal, cancelled):
    """In a worker thread: is `path` a regular file of `size` bytes with SHA-256 `content`?

    Returns (good, (device, inode) of the file that was read, or None when it could not be opened). With
    `seal`, a good file is made read-only through the descriptor it was read from.
    """
    try:
        handle = _open_file(path)
    except OSError:
        return False, None
    try:
        status = os.fstat(handle)
        good = _matches(handle, status, content, size, cancelled=cancelled)
        if good and seal:
            os.fchmod(handle, 0o444)
        return good, (status.st_dev, status.st_ino)
    finally:
        os.close(handle)


class _Connection:
    """One caller. The event loop calls it as the protocol of the caller's socket."""

    def __init__(self, server):
        self.server = server
        self.transport = None
        self.workspace = None           # set by hello
        self.tickets = {}               # name -> _Ticket
        self.leases = {}                # name -> _Lease
        self.waiter = None              # its acquire that is held back, if any
        self.buffer = bytearray()       # what has arrived and is not answered yet
        self.busy = False               # one request is being answered later (queue, verification)
        self.choked = False             # the caller does not read its answers
        self.paused = False             # reading is stopped
        self.ended = False

    def connection_made(self, transport):
        self.transport = transport
        transport.set_write_buffer_limits(high=4 * _MAX_LINE)
        self.server.connections.add(self)

    def data_received(self, data):
        if not self.ended:              # after `too-long`, what still arrives is dropped
            self.buffer += data
            self.pump()

    def eof_received(self):
        self.end()
        return False                    # the transport closes

    def connection_lost(self, error):
        self.end()
        self.server.lingering.discard(self.transport)

    def pause_writing(self):
        self.choked = True
        self.throttle()

    def resume_writing(self):
        self.choked = False
        self.pump()

    def throttle(self):
        """Read on only while the caller keeps up: it reads its answers and does not pile up requests."""
        pause = not self.ended and (self.choked or (self.busy and len(self.buffer) > 2 * _MAX_LINE))
        if pause != self.paused:
            self.paused = pause
            if pause:
                self.transport.pause_reading()
            else:
                self.transport.resume_reading()

    def pump(self):
        """Answer the complete lines that have arrived, one at a time and in order."""
        while not (self.busy or self.choked or self.ended):
            end = self.buffer.find(b"\n", 0, _MAX_LINE)
            if end < 0:
                if len(self.buffer) >= _MAX_LINE:
                    self.refuse_long_line()
                break
            line = bytes(self.buffer[:end])
            del self.buffer[:end + 1]
            self.server.handle(self, line)
        self.throttle()

    def send(self, answer):
        self.transport.write(_dumps(answer))

    def finish(self, answer):
        """Send the answer of the request that was answered later, and go on with the next one."""
        if not self.ended:
            self.busy = False
            self.send(answer)
            self.server.loop.call_soon(self.pump)

    def refuse_long_line(self):
        """Answer `too-long` and close: for the server at once, for the caller when it has read the answer."""
        self.send({"ok": False, "error": "too-long"})
        self.buffer.clear()
        self.end()
        self.throttle()
        self.server.lingering.add(self.transport)
        self.transport.write_eof()      # the rest of what the caller sends is read and dropped until it closes

    def end(self):
        """The connection is over: the server ends exactly what it held."""
        if not self.ended:
            self.ended = True
            self.server.forget(self)


class _Server:
    """What the server knows about its callers, and the operations on the store."""

    def __init__(self, root, loop):
        from collections import deque
        from concurrent.futures import ThreadPoolExecutor
        self.root = root
        self.loop = loop
        self.pool = ThreadPoolExecutor(max_workers=_WORKERS)
        self.deque = deque
        self.run = os.urandom(4).hex()  # in every ticket, lease and quarantine name of this run
        self.count = 0
        self.connections = set()
        self.lingering = set()          # transports that only wait for their caller to close
        self.building = {}              # key -> the live ticket
        self.queues = {}                # key -> the waiters, in the order in which they arrived
        self.stopping = False
        self.operations = {
            "hello": self.hello, "ping": self.ping, "acquire": self.acquire, "publish": self.publish,
            "abandon": self.abandon, "release": self.release, "corrupt": self.corrupt, "ref": self.ref,
            "unref": self.unref, "sweep": self.sweep, "stat": self.stat}

    # ----- names and paths -----

    def name(self, kind):
        """Return a string that this server has not made before."""
        self.count += 1
        return f"{kind}-{self.run}-{self.count}"

    def folder(self, name):
        return os.path.join(self.root, name)

    def record_path(self, key):
        return os.path.join(self.root, "actions", key[:2], key + ".json")

    def object_path(self, content):
        return os.path.join(self.root, "objects", content[:2], content)

    def reference_path(self, workspace, generation):
        return os.path.join(self.root, "refs", workspace, f"{generation}.json")

    # ----- the store on disk -----

    def quarantine(self, path):
        """Move a damaged file aside, under a name that is not taken."""
        while True:
            target = os.path.join(self.root, "quarantine", self.name(os.path.basename(path)))
            if not os.path.lexists(target):
                break
        try:
            os.rename(path, target)
        except FileNotFoundError:
            pass

    def install(self, target, data, mode):
        """Make the file `target` appear complete: written under tmp/, then renamed."""
        temporary = os.path.join(self.root, "tmp", self.name("w"))
        try:
            handle = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, mode)
            try:
                os.fchmod(handle, mode)
                _write_all(handle, data)
            finally:
                os.close(handle)
            os.makedirs(os.path.dirname(target), exist_ok=True)
            os.replace(temporary, target)
        finally:
            if os.path.lexists(temporary):
                os.unlink(temporary)

    def find_entry(self, key, repair=True):
        """Return (content, size) when an entry exists for `key` (section 3), else None.

        A record file that is there without being such an entry is moved to quarantine/, unless `repair` is
        false (a refused request changes nothing).
        """
        path = self.record_path(key)
        try:
            data = _contents(path, _MAX_RECORD)
        except FileNotFoundError:
            return None
        entry = None if data is None else _record_entry(data, key)
        if entry is not None:
            try:
                if not _is_regular_of(os.lstat(self.object_path(entry[0])), entry[1]):
                    entry = None
            except OSError:
                entry = None
        if entry is None and repair:
            self.quarantine(path)
        return entry

    def record_files(self):
        """Yield (key, path) for every action record file."""
        base = self.folder("actions")
        for prefix in os.listdir(base):
            if len(prefix) == 2 and _HEX.issuperset(prefix) and os.path.isdir(os.path.join(base, prefix)):
                for name in os.listdir(os.path.join(base, prefix)):
                    if name.endswith(".json") and _is_hash(name[:-5]) and name.startswith(prefix):
                        yield name[:-5], os.path.join(base, prefix, name)

    def object_files(self):
        """Yield (content, path, size) for every object file."""
        base = self.folder("objects")
        for prefix in os.listdir(base):
            if len(prefix) == 2 and _HEX.issuperset(prefix) and os.path.isdir(os.path.join(base, prefix)):
                for name in os.listdir(os.path.join(base, prefix)):
                    path = os.path.join(base, prefix, name)
                    if _is_hash(name) and name.startswith(prefix):
                        status = os.lstat(path)
                        if stat.S_ISREG(status.st_mode):
                            yield name, path, status.st_size

    def reference(self, workspace, generation):
        """Return the keys of a generation, None when it does not exist. `damaged-refs` when its file is bad."""
        try:
            data = _contents(self.reference_path(workspace, generation), sys.maxsize)
        except FileNotFoundError:
            return None
        keys = None if data is None else _reference_keys(data, workspace, generation)
        if keys is None:
            raise _Refusal("damaged-refs", f"generation {generation} of {workspace}")
        return keys

    def referenced(self):
        """Return the keys of all generations of all workspaces. `damaged-refs` when refs/ cannot be read."""
        keys = set()
        base = self.folder("refs")
        for workspace in os.listdir(base):
            folder = os.path.join(base, workspace)
            if not _is_workspace(workspace) or os.path.islink(folder) or not os.path.isdir(folder):
                raise _Refusal("damaged-refs", f"refs/{workspace} is not the folder of a workspace")
            for name in os.listdir(folder):
                generation = _generation_of(name)
                if generation is None:
                    raise _Refusal("damaged-refs", f"refs/{workspace}/{name} is not a reference file")
                keys.update(self.reference(workspace, generation))
        return keys

    def check(self, path, content, size, seal=False):
        """Verify a file in a worker thread; the event loop goes on meanwhile. Awaitable, see `_verify`."""
        return self.loop.run_in_executor(self.pool, _verify, path, content, size, seal, lambda: self.stopping)

    # ----- requests -----

    def handle(self, caller, line):
        """Answer one request line: now, or later when it has to wait for a build or a verification."""
        echo = {}
        try:
            try:
                request = _loads(line)
            except (ValueError, RecursionError):
                raise _Refusal("bad-request", "the line is not one JSON text in UTF-8") from None
            if not isinstance(request, dict):
                raise _Refusal("bad-request", "the request is not an object")
            if "id" in request:
                if type(request["id"]) not in (str, int):
                    raise _Refusal("bad-request", "id is neither a string nor an integer")
                echo = {"id": request.pop("id")}
            name = request.pop("op", None)
            if not isinstance(name, str):
                raise _Refusal("bad-request", "there is no string op")
            operation = self.operations.get(name)
            if operation is None:
                raise _Refusal("unknown-op")
            if caller.workspace is None and name not in ("hello", "ping"):
                raise _Refusal("no-hello")
            answer = operation(caller, request)
        except _Refusal as refusal:
            answer = refusal.answer
        except Exception as error:
            answer = self.internal(error)
        if type(answer) is dict:
            caller.send({**answer, **echo})
            return
        caller.busy = True
        if type(answer) is _Waiter:
            answer.echo = echo
        else:
            self.loop.create_task(self.later(caller, echo, answer))

    async def later(self, caller, echo, work):
        """Await an answer that needs a worker thread, then send it."""
        try:
            answer = await work
        except _Refusal as refusal:
            answer = refusal.answer
        except Exception as error:
            answer = self.internal(error)
        if answer is not None:
            caller.finish({**answer, **echo})

    def internal(self, error):
        """Report something unforeseen: on standard error for the operator, as `internal` for the caller."""
        import traceback
        traceback.print_exception(error, file=sys.stderr)
        return {"ok": False, "error": "internal", "detail": f"{type(error).__name__}: {error}"}

    def hello(self, caller, request):
        _members(request, ("workspace",))
        if caller.workspace is not None:
            raise _Refusal("bad-request", "hello was said before")
        if not _is_workspace(request["workspace"]):
            raise _Refusal("bad-request", "workspace must match [A-Za-z0-9][A-Za-z0-9._-]{0,63}")
        caller.workspace = request["workspace"]
        return {"ok": True, "protocol": PROTOCOL}

    def ping(self, caller, request):
        _members(request, ())
        return {"ok": True}

    def acquire(self, caller, request):
        _members(request, ("fields",), ("wait", "patience"))
        wait = request.get("wait", True)
        if wait is not True and wait is not False:
            raise _Refusal("bad-request", "wait must be true or false")
        if "patience" in request and not (wait and _is_seconds(request["patience"])):
            raise _Refusal("bad-request", "patience must be a number of 0 or more, and only with wait")
        try:
            key = key_of(request["fields"])
        except ValueError as error:
            raise _Refusal("bad-request", str(error)) from None
        ticket = self.building.get(key)
        if ticket is not None and ticket.owner is caller:
            raise _Refusal("own-ticket")
        entry = self.find_entry(key)
        if entry is not None:
            return self.lend(caller, key, entry, {"status": "hit"}, {"waited": False})
        if ticket is None:
            return self.grant(caller, key, request["fields"])
        if not wait:
            return {"ok": True, "status": "busy", "key": key}
        if request.get("patience") == 0:
            return {"ok": True, "status": "timeout", "key": key}
        waiter = caller.waiter = _Waiter(caller, key, request["fields"])
        self.queues.setdefault(key, self.deque()).append(waiter)
        if "patience" in request:       # a patience beyond a century is no limit; the clamp keeps it a float
            waiter.timer = self.loop.call_later(min(request["patience"], 3.2e9), self.expire, waiter)
        return waiter

    def grant(self, caller, key, fields):
        """Give `caller` the ticket of `key` and return the `build` answer."""
        name = self.name("t")
        path = os.path.join(self.root, "tmp", name)
        _remove(path)                   # the path must not exist yet
        ticket = _Ticket(name, key, fields, caller, path)
        caller.tickets[name] = self.building[key] = ticket
        return {"ok": True, "status": "build", "key": key, "ticket": name, "tmp": path}

    def lend(self, caller, key, entry, before, after=()):
        """Give `caller` a lease on the entry of `key` and return the answer that tells so."""
        name = self.name("l")
        caller.leases[name] = _Lease(key, entry[0], entry[1])
        return {"ok": True, **before, "key": key, "lease": name, "content": entry[0], "size": entry[1],
                "path": self.object_path(entry[0]), **dict(after)}

    def leave_queue(self, waiter):
        """Take a held-back request out of the queue of its key."""
        if waiter.timer is not None:
            waiter.timer.cancel()
        waiter.owner.waiter = None
        queue = self.queues[waiter.key]
        queue.remove(waiter)
        if not queue:
            del self.queues[waiter.key]

    def expire(self, waiter):
        """The patience of a held-back request ran out."""
        self.leave_queue(waiter)
        waiter.owner.finish({"ok": True, "status": "timeout", "key": waiter.key, **waiter.echo})

    def end_ticket(self, ticket, remove):
        """End a ticket and serve the queue of its key: all get the entry, or the first one builds."""
        ticket.live = False
        del ticket.owner.tickets[ticket.name]
        del self.building[ticket.key]
        try:
            if remove:
                _remove(ticket.path)
            entry = self.find_entry(ticket.key) if ticket.key in self.queues else None
        except OSError as error:
            self.internal(error)
            entry = None
        while ticket.key in self.queues and ticket.key not in self.building:
            waiter = self.queues[ticket.key][0]
            self.leave_queue(waiter)
            if entry is not None:
                answer = self.lend(waiter.owner, ticket.key, entry, {"status": "hit"}, {"waited": True})
            else:
                answer = self.grant(waiter.owner, ticket.key, waiter.fields)
            waiter.owner.finish({**answer, **waiter.echo})

    def forget(self, caller):
        """A connection has ended: its waiting request leaves, its leases are released, its tickets end."""
        self.connections.discard(caller)
        if self.stopping:
            return                      # the server is leaving: what is in tmp/ stays for its builders
        if caller.waiter is not None:
            self.leave_queue(caller.waiter)
        caller.leases.clear()
        for ticket in list(caller.tickets.values()):
            self.end_ticket(ticket, remove=True)

    def publish(self, caller, request):
        _members(request, ("ticket", "content", "size", "cpu_seconds", "wall_seconds"))
        if not (isinstance(request["ticket"], str) and _is_hash(request["content"]) and _is_count(request["size"])
                and _is_seconds(request["cpu_seconds"]) and _is_seconds(request["wall_seconds"])):
            raise _Refusal("bad-request", "ticket: string; content: 64 hex digits; size: integer of 0 or more; "
                           "cpu_seconds and wall_seconds: numbers of 0 or more")
        ticket = caller.tickets.get(request["ticket"])
        if ticket is None:
            raise _Refusal("unknown-ticket")
        try:
            regular = stat.S_ISREG(os.lstat(ticket.path).st_mode)
        except OSError:
            regular = False
        if not regular:
            self.end_ticket(ticket, remove=True)
            raise _Refusal("no-output")
        return self.store(caller, ticket, request)

    async def store(self, caller, ticket, request):
        """Verify the output of a ticket and make it the entry of its key. Returns the `published` answer."""
        key, content, size = ticket.key, request["content"], request["size"]
        good, verified = await self.check(ticket.path, content, size, seal=True)
        if not ticket.live:
            return None                 # the connection ended meanwhile, and the ticket with it
        if not good or _identity(ticket.path) != verified:
            self.end_ticket(ticket, remove=True)
            raise _Refusal("hash-mismatch")
        target = self.object_path(content)
        trusted = None                  # the object file already there that was found good
        while True:
            entry = self.find_entry(key)
            if entry is not None:       # an entry appeared by other means: it stays
                _remove(ticket.path)
                break
            present = _identity(target)
            if present is None:
                os.makedirs(os.path.dirname(target), exist_ok=True)
                os.rename(ticket.path, target)
            elif present == trusted:
                _remove(ticket.path)
            else:                       # an object of that hash is there: keep it only if it is good
                good, checked = await self.check(target, content, size)
                if not ticket.live:
                    return None
                if good:
                    trusted = checked
                elif checked is None or _identity(target) == checked:
                    self.quarantine(target)
                continue                # the store may have changed meanwhile: look again
            record = {"v": 1, "key": key, "content": content, "size": size,
                      "cpu_seconds": request["cpu_seconds"], "wall_seconds": request["wall_seconds"],
                      "workspace": caller.workspace, "fields": ticket.fields}
            self.install(self.record_path(key), _dumps(record), 0o444)
            entry = content, size
            break
        answer = self.lend(caller, key, entry, {"status": "published"})
        self.end_ticket(ticket, remove=False)
        return answer

    def abandon(self, caller, request):
        _members(request, ("ticket",))
        if not isinstance(request["ticket"], str):
            raise _Refusal("bad-request", "ticket must be a string")
        ticket = caller.tickets.get(request["ticket"])
        if ticket is None:
            raise _Refusal("unknown-ticket")
        self.end_ticket(ticket, remove=True)
        return {"ok": True}

    def lease_of(self, caller, request):
        """Return the lease that a `release` or `corrupt` request names."""
        _members(request, ("lease",))
        if not isinstance(request["lease"], str):
            raise _Refusal("bad-request", "lease must be a string")
        lease = caller.leases.get(request["lease"])
        if lease is None:
            raise _Refusal("unknown-lease")
        return lease

    def release(self, caller, request):
        self.lease_of(caller, request)
        del caller.leases[request["lease"]]
        return {"ok": True}

    def corrupt(self, caller, request):
        return self.inspect(self.lease_of(caller, request))

    async def inspect(self, lease):
        """Verify the object of a lease; when it is bad or gone, its entry goes to quarantine/."""
        target = self.object_path(lease.content)
        good, checked = await self.check(target, lease.content, lease.size)
        if good:
            return {"ok": True, "corrupt": False}
        if checked is None or _identity(target) == checked:
            self.quarantine(target)     # the file that was read, unless a good one has taken its place meanwhile
        self.find_entry(lease.key)      # the record of an object that is gone is moved aside as well
        for caller in self.connections:
            for other in caller.leases.values():
                if (other.key, other.content) == (lease.key, lease.content):
                    other.protects = False
        return {"ok": True, "corrupt": True}

    def ref(self, caller, request):
        _members(request, ("generation", "keys"))
        generation, keys = request["generation"], request["keys"]
        if not _is_count(generation) or generation > _MAX_GENERATION:
            raise _Refusal("bad-request", f"generation must be an integer from 0 to {_MAX_GENERATION}")
        if not isinstance(keys, list) or not 1 <= len(keys) <= _MAX_KEYS or not all(_is_hash(key) for key in keys):
            raise _Refusal("bad-request", f"keys must be 1 to {_MAX_KEYS} keys of 64 hex digits")
        known = set()
        for key in keys:
            if key not in known and self.find_entry(key, repair=False) is None:
                raise _Refusal("unknown-key", key=key)
            known.add(key)
        known.update(self.reference(caller.workspace, generation) or ())
        record = {"v": 1, "workspace": caller.workspace, "generation": generation, "keys": sorted(known)}
        self.install(self.reference_path(caller.workspace, generation), _dumps(record), 0o644)
        return {"ok": True, "keys": len(known)}

    def unref(self, caller, request):
        _members(request, ("generation",))
        if not _is_count(request["generation"]) or request["generation"] > _MAX_GENERATION:
            raise _Refusal("bad-request", f"generation must be an integer from 0 to {_MAX_GENERATION}")
        try:
            os.unlink(self.reference_path(caller.workspace, request["generation"]))
        except FileNotFoundError:
            return {"ok": True, "removed": False}
        return {"ok": True, "removed": True}

    def sweep(self, caller, request):
        _members(request, ())
        referenced = self.referenced()  # refuses, before anything is removed, when refs/ is damaged
        leases = [lease for other in self.connections for lease in other.leases.values() if lease.protects]
        leased = {(lease.key, lease.content) for lease in leases}
        in_use = {lease.content for lease in leases}
        removed, kept = [], 0
        for key, path in list(self.record_files()):
            entry = self.find_entry(key)
            if entry is None:
                continue                # no entry: its record has gone to quarantine/
            if key in referenced or (key, entry[0]) in leased:
                kept += 1
                in_use.add(entry[0])
            else:
                os.unlink(path)
                removed.append(key)
        freed = 0
        for content, path, size in list(self.object_files()):
            if content not in in_use:
                os.unlink(path)
                freed += size
        building = {ticket.path for ticket in self.building.values()}
        for name in os.listdir(self.folder("tmp")):
            if os.path.join(self.root, "tmp", name) not in building:
                _remove(os.path.join(self.root, "tmp", name))
        return {"ok": True, "removed": sorted(removed), "bytes": freed, "kept": kept}

    def stat(self, caller, request):
        _members(request, ())
        objects = [size for _, _, size in self.object_files()]
        references = 0
        for workspace in os.listdir(self.folder("refs")):
            if os.path.isdir(os.path.join(self.root, "refs", workspace)):
                references += len(os.listdir(os.path.join(self.root, "refs", workspace)))
        return {"ok": True, "entries": sum(1 for _ in self.record_files()), "objects": len(objects),
                "bytes": sum(objects), "leases": sum(len(other.leases) for other in self.connections),
                "tickets": len(self.building), "waiters": sum(len(queue) for queue in self.queues.values()),
                "connections": len(self.connections), "references": references}

    def shutdown(self):
        """Close every connection. Tickets, leases and waiting requests end with the process, not on disk."""
        self.stopping = True            # also ends the hashing in the worker threads
        for caller in list(self.connections):
            caller.transport.abort()
        for transport in list(self.lingering):
            transport.abort()
        self.pool.shutdown(wait=False, cancel_futures=True)


class _Occupied(Exception):
    """Another server holds the store or answers on the socket: exit status 3."""


def _open_store(root):
    """Steps 1 to 3 of the start: make the store, take its lock, empty tmp/. Returns the descriptor of the lock."""
    import fcntl
    try:
        os.makedirs(root, mode=0o700)
        os.chmod(root, 0o700)
    except FileExistsError:
        pass
    for name in _FOLDERS:
        os.makedirs(os.path.join(root, name), exist_ok=True)
    lock = os.open(os.path.join(root, "lock"), os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        os.close(lock)
        raise _Occupied(f"another server holds the store {root}") from None
    for name in os.listdir(os.path.join(root, "tmp")):
        _remove(os.path.join(root, "tmp", name))
    return lock


def _listen(path):
    """Step 4 of the start: return a listening socket at `path`, mode 0600. _Occupied when one answers there."""
    import socket
    try:
        _connect(path, timeout=5).close()
        answered = True
    except (FileNotFoundError, ConnectionRefusedError):
        answered = False
    except (TimeoutError, BlockingIOError):
        answered = True                 # somebody is there, and too busy to accept just now
    if answered:
        raise _Occupied(f"a server already accepts connections at {path}")
    try:
        if not stat.S_ISSOCK(os.lstat(path).st_mode):
            raise OSError(f"{path} is in the way and is not a socket")
        os.unlink(path)                 # a leftover socket that nobody answers on
    except FileNotFoundError:
        pass
    listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        try:
            os.fchmod(listener.fileno(), 0o600)     # so that the socket file is at no moment open to others
        except OSError:
            pass                                    # not every system allows this before the socket is bound
        _with_address(path, listener.bind)
        os.chmod(path, 0o600)
        listener.listen(_BACKLOG)
    except BaseException:
        listener.close()
        raise
    return listener


def _watch_input(stop):
    """In a thread of its own: call `stop` when standard input has reached its end."""
    try:
        while os.read(0, 65536):
            pass
    except OSError:
        pass
    try:
        stop()
    except RuntimeError:
        pass                            # the event loop is closed already


def serve(store, socket_path=None, stdin_eof_exits=False):
    """Serve the store until SIGTERM, SIGINT or, if asked for, the end of standard input. Returns the exit status."""
    import asyncio
    import signal
    import threading
    root = os.path.abspath(store)
    path = os.path.abspath(socket_path) if socket_path else os.path.join(root, "socket")
    try:
        lock = _open_store(root)
        listener = _listen(path)
    except _Occupied as error:
        sys.stderr.write(f"ashare: {error}\n")
        return 3
    except OSError as error:
        sys.stderr.write(f"ashare: cannot serve {root}: {error}\n")
        return 1
    loop = asyncio.new_event_loop()
    server = _Server(root, loop)
    try:
        accepting = loop.run_until_complete(
            loop.create_unix_server(lambda: _Connection(server), sock=listener, backlog=_BACKLOG))
        for number in (signal.SIGTERM, signal.SIGINT):
            loop.add_signal_handler(number, loop.stop)      # received, never sent
        if stdin_eof_exits:
            stop = lambda: loop.call_soon_threadsafe(loop.stop)
            threading.Thread(target=_watch_input, args=(stop,), daemon=True).start()
        os.write(1, b"READY " + os.fsencode(path) + b"\n")
        loop.run_forever()
        accepting.close()
        server.shutdown()
        tasks = asyncio.all_tasks(loop)
        for task in tasks:
            task.cancel()

        async def settle():
            await asyncio.gather(*tasks, return_exceptions=True)

        loop.run_until_complete(settle())
    finally:
        try:
            os.unlink(path)
        except OSError:
            pass
        loop.close()
        os.close(lock)
    return 0


# ---------------------------------------------------------------------------------------------------------
# The command line (section 9)
# ---------------------------------------------------------------------------------------------------------

_USAGE = """usage:
  ashare serve --store ROOT [--socket PATH] [--stdin-eof-exits]
  ashare run --socket PATH --workspace W --toolchain-id I --toolchain-version V
             (--input-tree HEX | --input-dir DIR) [--option NAME=VALUE]... [--url URL]
             --output DEST [--mode link|copy] [--patience SECONDS] [--generation G] [--status FILE]
             -- COMMAND [ARGUMENT]...
  ashare key --toolchain-id I --toolchain-version V (--input-tree HEX | --input-dir DIR)
             [--option NAME=VALUE]... [--url URL] -- COMMAND [ARGUMENT]...
  ashare tree DIR
  ashare ref --socket PATH --workspace W --generation G KEY...
  ashare unref --socket PATH --workspace W --generation G
  ashare sweep --socket PATH --workspace W
  ashare stat --socket PATH [--workspace W]
"""
_ACTION = ("toolchain-id", "toolchain-version", "input-tree", "input-dir", "option", "url")


class _Usage(Exception):
    """A wrong command line: exit status 2."""


class _BuildFailed(Exception):
    """The command of `run` ended with a status other than 0, or left no file."""

    def __init__(self, status):
        super().__init__(status)
        self.status = status


def _parse(words, valued, flags=()):
    """Split a command line into its options, its other words, and the words after `--` (None without `--`)."""
    options, others, index = {}, [], 0
    while index < len(words):
        word = words[index]
        index += 1
        if word == "--":
            return options, others, words[index:]
        if not word.startswith("--"):
            others.append(word)
            continue
        name, equals, value = word[2:].partition("=")
        if name in flags and not equals:
            options[name] = True
            continue
        if name not in valued:
            raise _Usage(f"unknown option --{name}")
        if not equals:
            if index == len(words):
                raise _Usage(f"--{name} needs a value")
            value = words[index]
            index += 1
        if name == "option":
            options.setdefault(name, []).append(value)
        elif name in options:
            raise _Usage(f"--{name} is given twice")
        else:
            options[name] = value
    return options, others, None


def _need(options, name):
    """Return the value of an option that the command line must have."""
    if name not in options:
        raise _Usage(f"--{name} is missing")
    return options[name]


def _number(options, name, convert, highest):
    """Return the numeric value of an option, None when it is not given."""
    if name not in options:
        return None
    try:
        value = convert(options[name])
    except ValueError:
        value = -1
    if not 0 <= value <= highest:
        raise _Usage(f"--{name} must be a number from 0 to {highest}")
    return value


def _fields(options, command):
    """Return the fields of the action that a command line describes."""
    fields = {"toolchain_id": _need(options, "toolchain-id"), "toolchain_version": _need(options, "toolchain-version")}
    if "url" in options:
        fields["url"] = options["url"]
    elif command:
        fields["command"] = list(command)
    else:
        raise _Usage("a command is missing after --")
    if ("input-tree" in options) == ("input-dir" in options):
        raise _Usage("exactly one of --input-tree and --input-dir is needed")
    fields["input_tree"] = options["input-tree"] if "input-tree" in options else tree_hash(options["input-dir"])
    fields["options"] = {}
    for item in options.get("option", ()):
        name, equals, value = item.partition("=")
        if not equals or name in fields["options"]:
            raise _Usage(f"--option {item}: NAME=VALUE is needed, and each NAME once")
        fields["options"][name] = value
    try:
        key_of(fields)
    except ValueError as error:
        raise _Usage(str(error)) from None
    return fields


def _workspace(options, default=None):
    """Return the workspace that a command line names."""
    workspace = options.get("workspace", default) if default else _need(options, "workspace")
    if not _is_workspace(workspace):
        raise _Usage("--workspace must match [A-Za-z0-9][A-Za-z0-9._-]{0,63}")
    return workspace


def _run_command(command, path):
    """Run the command of `run` as a child of this process and wait for it; raise _BuildFailed unless it left a file.

    Every argument that is exactly `{out}` becomes `path`, and ASHARE_OUT holds `path`. The child has the standard
    input, output and error of this process. Nothing is ever signalled.
    """
    import signal
    words = [path if word == "{out}" else word for word in command]
    try:
        child = os.posix_spawnp(words[0], words, {**os.environ, "ASHARE_OUT": path},
                                setsigdef=[signal.SIGPIPE, signal.SIGXFSZ])
    except OSError as error:
        sys.stderr.write(f"ashare: cannot run {words[0]}: {error}\n")
        raise _BuildFailed(1) from None
    status = os.waitstatus_to_exitcode(os.waitpid(child, 0)[1])
    if status != 0:
        raise _BuildFailed(status if status > 0 else 1)
    try:
        regular = stat.S_ISREG(os.lstat(path).st_mode)
    except OSError:
        regular = False
    if not regular:
        sys.stderr.write(f"ashare: the command left no file at {path}\n")
        raise _BuildFailed(1)


def _main(words):
    """Run one command line; return the exit status."""
    if not words:
        raise _Usage("a command is missing")
    command, words = words[0], words[1:]
    if command == "serve":
        options, others, rest = _parse(words, ("store", "socket"), ("stdin-eof-exits",))
        if others or rest is not None:
            raise _Usage("serve takes options only")
        return serve(_need(options, "store"), options.get("socket"), "stdin-eof-exits" in options)
    if command == "key":
        options, others, rest = _parse(words, _ACTION)
        if others:
            raise _Usage(f"unexpected {others[0]}")
        sys.stdout.write(key_of(_fields(options, rest)) + "\n")
        return 0
    if command == "tree":
        options, others, rest = _parse(words, ())
        if len(others) != 1 or rest is not None:
            raise _Usage("tree takes one directory")
        sys.stdout.write(tree_hash(others[0]) + "\n")
        return 0
    if command == "run":
        options, others, rest = _parse(words, _ACTION + ("socket", "workspace", "output", "mode", "patience",
                                                           "generation", "status"))
        if others or not rest:
            raise _Usage("run needs options, then -- and a command")
        fields = _fields(options, rest)
        if options.get("mode", "link") not in ("link", "copy"):
            raise _Usage("--mode must be link or copy")
        try:
            result = cached(_need(options, "socket"), _workspace(options), fields,
                            lambda path: _run_command(rest, path), _need(options, "output"),
                            options.get("mode", "link"), _number(options, "patience", float, sys.float_info.max),
                            _number(options, "generation", int, _MAX_GENERATION))
        except _BuildFailed as failure:
            return failure.status
        if "status" in options:
            with open(options["status"], "ab") as report:
                report.write(_dumps(result))
        return 0
    if command not in ("ref", "unref", "sweep", "stat"):
        raise _Usage(f"unknown command {command}")
    options, others, rest = _parse(words, ("socket", "workspace") + (("generation",) if "ref" in command else ()))
    if rest is not None or (others and command != "ref"):
        raise _Usage(f"{command} takes no such argument")
    workspace = _workspace(options, "cli" if command == "stat" else None)
    request = {"op": command}
    if "ref" in command:
        request["generation"] = _number(options, "generation", int, _MAX_GENERATION)
        if request["generation"] is None:
            raise _Usage("--generation is missing")
    if command == "ref":
        if not others or not all(_is_hash(key) for key in others):
            raise _Usage("ref needs keys of 64 hexadecimal digits")
        request["keys"] = others
    with Client(_need(options, "socket"), workspace) as client:
        answer = client.request(request)
    if command in ("sweep", "stat"):
        sys.stdout.buffer.write(_dumps(answer))
        sys.stdout.flush()
    elif answer.get("ok") is not True:
        raise ServerError(answer)
    return 0 if answer.get("ok") is True else 1


def main(arguments):
    """Run the command line `arguments` (without the name of the program) and return the exit status.

    0: done (for `run`: the artifact is at DEST). 2: a wrong command line. 3: `serve` found another server.
    `run` returns the status of a command that failed (1 if it has none). 1: any other failure.
    """
    try:
        return _main(list(arguments))
    except _Usage as error:
        sys.stderr.write(f"ashare: {error}\n{_USAGE}")
        return 2
    except (Unavailable, ServerError, OSError, ValueError) as error:
        sys.stderr.write(f"ashare: {error}\n")
        return 1
    except KeyboardInterrupt:
        return 130
