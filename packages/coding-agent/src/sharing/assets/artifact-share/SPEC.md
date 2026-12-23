# artifact-share: specification, version 1

This text defines the program exactly. A server, a client and a test written from it apart must work together.
Where the text says "must", a test may check it.

## 1. What it is

Several workspaces on one machine repeat the same compiles, test builds and downloads. `artifact-share` keeps one
copy of each result in a store and hands it to every workspace that asks for the same action.

- **Store**: a directory, `ROOT`. One server process serves one store, over a Unix stream socket.
- **Action**: what was asked for: toolchain id and version, a command or a URL, the hash of the input tree, options.
- **Key**: SHA-256 of the action (section 2). Lowercase hexadecimal, 64 digits.
- **Artifact**: the bytes that the action produced, one regular file. Its **content hash** is the SHA-256 of the
  bytes, lowercase hexadecimal.
- **Entry**: an action record (key to content hash) plus the object file with the bytes. Entries never change.
- **Caller**: one connection to the server. It names its **workspace** once.
- **Ticket**: the right and the duty to build one key. At most one live ticket per key.
- **Lease**: the mark that a caller is using an entry. Cleanup never removes an entry under a lease.
- **Generation reference**: a lasting list of keys that a workspace wants kept, under a generation number.

The caller builds. The server only coordinates, verifies and stores. The server starts no process and sends no
signal to any process, ever. It learns that a caller has left from the end of its connection, and from nothing else.

## 2. The key

### 2.1 Fields

The action is given as a JSON object, `fields`, with exactly these members:

| member              | value |
|---------------------|-------|
| `toolchain_id`      | string |
| `toolchain_version` | string |
| `command`           | array of 1 to 4,096 strings: the command and its arguments. Not together with `url`. |
| `url`               | string. Not together with `command`. |
| `input_tree`        | string of exactly 64 digits from `0123456789abcdef` |
| `options`           | object whose values are strings; 0 to 4,096 members |

Exactly one of `command` and `url` is present. Any other member, a missing member, a value of another type (a
number or `true` where a string is asked for), or a repeated member name makes the fields invalid. Strings may be
empty. Every string, member names of `options` included, must have at most 65,536 bytes in UTF-8 and must be
writable as UTF-8 (a lone surrogate is invalid). Nothing is trimmed, folded in case or normalized: two strings are
equal only if they have the same code points.

### 2.2 Bytes that are hashed

    N(s) = the number of bytes of s in UTF-8, in decimal ASCII digits, then ":", then those bytes, then ","
    L(a) = the number of strings in a, in decimal, then ":", then N(x) for each string x in order, then ","
    M(o) = the number of members of o, in decimal, then ":", then N(name) N(value) for each member, then ","
           with the members in ascending order of the UTF-8 bytes of their names

    key = SHA-256 of:  "artifact-share-key-1\n"
                       N(toolchain_id) N(toolchain_version)
                       N("command") L(command)        when `command` is present
                       N("url") L([url])              when `url` is present
                       N(input_tree)
                       M(options)

Example. `{"toolchain_id":"cc","toolchain_version":"1.0","command":["cc","-c","a.c"],"input_tree":
"0000000000000000000000000000000000000000000000000000000000000000","options":{"opt":"2","arch":"x"}}`
is hashed as these 153 bytes (the `\n` is one line feed; `<64 zeros>` stands for the 64 digits; there is no other
line break and no space):

    artifact-share-key-1\n2:cc,3:1.0,7:command,3:2:cc,2:-c,3:a.c,,64:<64 zeros>,2:4:arch,1:x,3:opt,1:2,,

and the key is `b1e89e6524eecc2db95e614a368871509b876d6131a2a7132ebee5decea83eb8`. `KEYS.json` holds 39 examples
with their keys (this one is the first), and 30 objects that are not valid fields.

### 2.3 The hash of an input tree

The caller computes `input_tree`. The library offers one way, `tree_hash(directory)`:

    SHA-256 of:  "artifact-share-tree-1\n"  then, for every entry below the directory, in ascending order of the
                 bytes of its path:   N(kind) N(path) N(flag) N(digest)

- Entries are the regular files and the symbolic links at any depth. Directories are not entries; symbolic links are
  not followed. Anything else (socket, pipe, device) is an error.
- `path` is relative to the directory, with `/` between the parts, as the bytes the file system gives.
- Regular file: kind `f`; flag `x` if any execute bit is set, else `-`; digest = SHA-256 of the content, in hex.
- Symbolic link: kind `l`; flag `-`; digest = SHA-256 of the bytes of the link target, in hex.

`EMPTY_TREE` is the hash of a directory without entries: the SHA-256 of `"artifact-share-tree-1\n"`.

## 3. The store on disk

    ROOT/lock                          held by the running server (exclusive flock)
    ROOT/socket                        the socket, unless another path is given
    ROOT/objects/<cc>/<content>        the bytes; <cc> = first two digits of the content hash; mode 0444
    ROOT/actions/<kk>/<key>.json       the action record; <kk> = first two digits of the key; mode 0444
    ROOT/tmp/                          outputs being built, one path per ticket
    ROOT/refs/<workspace>/<generation>.json     generation references
    ROOT/quarantine/                   damaged files moved aside; never read again, never removed by the server

An action record is one JSON object with exactly: `v` (the integer 1), `key`, `content`, `size` (integer),
`cpu_seconds`, `wall_seconds` (numbers, as given at publish), `workspace` (who built it), `fields` (as given).

**An entry exists for a key** when `ROOT/actions/<kk>/<key>.json` is such a record, its `key` is the key asked for,
the key computed from its `fields` is that same key, and `ROOT/objects/<cc>/<content>` is a regular file of exactly
`size` bytes. If the record file is there and this does not hold, the server moves the record into `quarantine/`
and treats the key as having no entry. (The bytes themselves are verified by every reader, section 7.)

A reference file is one JSON object: `v` (1), `workspace`, `generation`, `keys` (array of keys, ascending).

Files appear in `objects/`, `actions/` and `refs/` only by an atomic rename of a complete file.

## 4. The protocol

- A request is one line: one JSON object in UTF-8, ended by a line feed. A response is one line of the same kind.
  The server answers the requests of a connection one at a time, in the order received.
- Every request has `op` (string). It may have `id` (string or integer), which the response repeats as `id`.
- Every response has `ok`. `{"ok": true, ...}` carries the result. `{"ok": false, "error": CODE}` is a refusal; it
  may carry `detail`, a free text for people. A refusal never changes anything in the server or the store, except
  where section 5 says so for `publish`.
- A request with a member that its operation does not list is refused. So is a repeated member name, at any depth.

Errors, and the order in which they are checked (the first that applies is reported):

1. `too-long`: the line has more than 1,048,576 bytes, line feed included. The server answers and then closes the
   connection.
2. `bad-request`: the line is not UTF-8, is not JSON, is not an object, repeats a member name, or has no string `op`;
   or `id` is neither a string nor an integer.
3. `unknown-op`: `op` is none of section 5.
4. `no-hello`: the operation is neither `hello` nor `ping`, and this connection has not said `hello`.
5. `bad-request`: a member is missing, is not listed, or has a value that the operation does not allow.
6. The refusals named in section 5: `own-ticket`, `unknown-ticket`, `no-output`, `hash-mismatch`, `unknown-lease`,
   `unknown-key`, `damaged-refs`.
7. `internal`: anything unforeseen. The server answers and goes on serving.

Integers are JSON numbers without fraction and without exponent. `true` and `false` are never numbers.
After `bad-request`, `unknown-op`, `no-hello` and the refusals of point 6 the connection stays open.

## 5. Operations

Tickets and leases are strings made by the server, different from every other one it made since it started.

### hello
`{"op":"hello","workspace":W}`. `W` matches `[A-Za-z0-9][A-Za-z0-9._-]{0,63}`. Answer `{"ok":true,"protocol":1}`.
A second `hello` on a connection is `bad-request`.

### ping
`{"op":"ping"}`. Answer `{"ok":true}`. Allowed before `hello`.

### acquire
`{"op":"acquire","fields":F}` with optional `"wait"` (`true` or `false`; default `true`) and optional `"patience"`
(a number of seconds, 0 or more; only with `wait` true). Invalid fields are `bad-request`.

The server computes the key and answers with one of:

- `{"ok":true,"status":"hit","key":K,"lease":L,"content":C,"size":N,"path":P,"waited":B}`: an entry exists. The
  caller now holds lease `L`. `P` is the absolute path of the object. `B` is true when this request waited for a build.
- `{"ok":true,"status":"build","key":K,"ticket":T,"tmp":P}`: there is no entry and nobody is building it. The caller
  now holds ticket `T` and must write the artifact to the path `P` (absolute, inside `ROOT/tmp/`, not existing yet),
  then `publish` or `abandon`.
- `{"ok":true,"status":"busy","key":K}`: another caller holds the ticket and `wait` was false.
- `{"ok":true,"status":"timeout","key":K}`: another caller holds the ticket and `patience` ran out. Nothing is kept
  for this caller: it may ask again, or build for itself without the store.
- `{"ok":false,"error":"own-ticket"}`: this same connection holds the live ticket of the key.

With `wait` true and a live ticket elsewhere, the answer is held back until the build ends (section 6).

### publish
`{"op":"publish","ticket":T,"content":C,"size":N,"cpu_seconds":X,"wall_seconds":Y}`. `C`: 64 hex digits, the hash
that the builder declares. `N`: integer, 0 or more. `X`, `Y`: numbers, 0 or more, the cost of the build as the
builder measured it. Checked in this order:

1. `unknown-ticket`: `T` is not a live ticket of this connection.
2. `no-output`: the path of the ticket is not a regular file (missing, a directory, a symbolic link).
3. `hash-mismatch`: the file has not exactly `N` bytes, or the SHA-256 of its bytes is not `C`.

On 2 and 3 the ticket ends as with `abandon`. Otherwise the server stores the entry: it makes the file read-only
(0444) and renames it to its object path, then writes the action record by rename. If an object file of that content
hash is already there, the server verifies it (size and SHA-256): a good one is kept and the new file removed; a bad
one is moved to `quarantine/` and the new file takes its place. If meanwhile a valid entry for the key has appeared
by other means, that entry stays and the new file is removed. Then the ticket ends, and the answer is
`{"ok":true,"status":"published","key":K,"lease":L,"content":C,"size":N,"path":P}`, with content, size and path of
the entry that is now in the store: the builder holds a lease like any reader. The server must go on answering other connections while it verifies a large file, and must never hold
a whole artifact in memory.

### abandon
`{"op":"abandon","ticket":T}`. `unknown-ticket` unless `T` is a live ticket of this connection. The ticket ends, the
server removes what is at its path (a directory with all it holds; a symbolic link itself, never its target).
Answer `{"ok":true}`.

### release
`{"op":"release","lease":L}`. `unknown-lease` unless `L` is a lease of this connection. Answer `{"ok":true}`.

### corrupt
`{"op":"corrupt","lease":L}`: a reader found that the bytes do not fit the hash. `unknown-lease` unless `L` is a
lease of this connection. The server verifies the object of that lease itself (size and SHA-256). If it is good:
`{"ok":true,"corrupt":false}` and nothing changes. If not, or if it is gone: the object file and the action record
are moved to `quarantine/`, the key has no entry any more, and the answer is `{"ok":true,"corrupt":true}`. The
lease stays with the caller until it is released; it protects nothing any more.

### ref
`{"op":"ref","generation":G,"keys":[K,...]}`. `G`: integer from 0 to 9,007,199,254,740,991. `keys`: 1 to 10,000
keys (64 hex digits each; a key may be repeated). If any of them has no entry: `{"ok":false,"error":"unknown-key","key":K}` for the first such key, and nothing
changes. Otherwise the keys are added to generation `G` of this connection's workspace (the reference file is
written anew by rename). Answer `{"ok":true,"keys":COUNT}`, the number of keys now in that generation.

### unref
`{"op":"unref","generation":G}`. Removes generation `G` of this connection's workspace, and of no other.
Answer `{"ok":true,"removed":B}`; `B` is false when there was no such generation.

### sweep
`{"op":"sweep"}`. Cleanup, only when asked for. If any reference file cannot be read as section 3 says, nothing is
removed and the answer is `{"ok":false,"error":"damaged-refs"}`. Otherwise:

1. An entry is kept if its key is in any generation of any workspace, or if any connection holds a lease on it.
2. Every other entry is removed: its action record, and its object unless a kept entry has the same content hash.
3. Object files that belong to no entry are removed, unless a lease names their content hash.
4. Things in `ROOT/tmp/` that are not the path of a live ticket are removed.

Answer `{"ok":true,"removed":[K,...],"bytes":B,"kept":E}`: the keys removed (ascending), the bytes of the object
files removed, the number of entries that remain. Nothing in `quarantine/` or `refs/` is touched.

### stat
`{"op":"stat"}`. Answer `{"ok":true,"entries":E,"objects":O,"bytes":B,"leases":L,"tickets":T,"waiters":W,
"connections":C,"references":R}`: action records, object files, bytes of the object files, live leases, live
tickets, `acquire` requests being held back, open connections (this one included), reference files.

## 6. One builder per key

- A ticket is live from the `build` answer until `publish` has answered, `abandon`, or the end of the connection that
  holds it. While `publish` verifies, the ticket is still live.
- While a ticket for a key is live, no other ticket for that key is given.
- Requests that wait for a key form a queue in the order in which they arrived.
- When a ticket ends with an entry stored, every waiting request is answered `hit` (`waited` true), each with its
  own lease, in queue order.
- When a ticket ends without an entry (`abandon`, `no-output`, `hash-mismatch`, connection ended), the first
  request of the queue is answered `build` with a new ticket and a new path; the others go on waiting.
- A waiting request whose `patience` runs out is answered `timeout` and leaves the queue. A waiting request whose
  connection ends leaves the queue. Neither changes anything else.
- When a connection ends, for whatever reason: its tickets end (as with `abandon`), its leases are released, its
  waiting request leaves the queue. Nothing that belongs to another connection changes.

## 7. Reading

**Every read verifies.** A reader must not use the bytes of an object before it has read all of them and found
that their number is `size` and their SHA-256 is `content`. If not, it sends `corrupt` and does not use them.

The library does this in two calls of its client (section 9): `read(hit)` returns the bytes; `materialize(hit, dest,
mode)` puts the artifact at `dest`. With mode `"copy"` it writes a private copy (mode 0644) next to `dest` while
hashing, and renames it to `dest` only if the hash fits. With mode `"link"` it verifies through an open descriptor,
makes a hard link to the object next to `dest`, checks that the link is the file it verified (same device and
inode), and renames it to `dest`; if a hard link cannot be made, it copies. Both raise `CorruptArtifact` after
sending `corrupt` when the hash does not fit. An artifact that fails never appears at `dest`, not even for a moment.

## 8. The server process

    ashare serve --store ROOT [--socket PATH] [--stdin-eof-exits]

1. It creates `ROOT` and its subdirectories as needed (a new `ROOT` with mode 0700).
2. It takes the lock. If another process holds it: a message on standard error, exit status 3.
3. It removes everything in `ROOT/tmp/`.
4. The socket path is `PATH`, or `ROOT/socket`. If something accepts a connection there, the server does not start:
   message, exit status 3. A leftover socket file that nobody answers on is removed. The new socket has mode 0600.
   A path of any length must work (the address of a Unix socket holds 107 bytes: longer paths go through an open
   directory, `/proc/self/fd/<n>/<name>`). The same holds for the client.
5. It writes the line `READY <absolute socket path>` to standard output and flushes. It writes nothing else there.
6. It serves until it receives SIGTERM or SIGINT, or, with `--stdin-eof-exits`, until its standard input reaches
   its end. Then it closes its connections, removes the socket file and exits with status 0.

After a restart there are no leases, no tickets and no waiting requests. Entries and generation references are as
they were on disk. A store left behind by a server that ended at any moment must be usable: a file that is not a
complete entry is never served as one.

## 9. The library and the command line

One module, `artifact_share.py`, and a launcher, `ashare`, that calls `artifact_share.main(arguments)`.

    PROTOCOL = 1
    EMPTY_TREE                                   # section 2.3
    key_of(fields) -> str                        # ValueError when the fields are invalid
    tree_hash(directory) -> str
    class Unavailable(Exception)                 # no server, or the connection was lost
    class ServerError(Exception)                 # a refusal; .code is the error code, .response the whole answer
    class CorruptArtifact(Exception)             # section 7
    class Client:
        Client(socket_path, workspace)           # connects and says hello; Unavailable if it cannot
        close()                                  # also a context manager
        request(message) -> dict                 # one request, the answer as it came, whatever `ok` is
        acquire(fields, wait=True, patience=None) -> dict
        publish(ticket, content, size, cpu_seconds=0.0, wall_seconds=0.0) -> dict
        abandon(ticket), release(lease), corrupt(lease), ref(generation, keys), unref(generation), sweep(), stat()
        read(hit) -> bytes
        materialize(hit, dest, mode="link") -> str        # "link" or "copy": what was done
    cached(socket_path, workspace, fields, build, dest, mode="link", patience=None, generation=None) -> dict
    main(arguments) -> int

The operation methods return the answer and raise `ServerError` when `ok` is false. `hit` is the answer of an
`acquire` with status `hit` or of a `publish`. A client is used by one thread at a time.

`cached` gets the artifact of `fields` to `dest`, building at most once. `build` is a function of one argument, the
path to write the artifact to. It returns `{"outcome": O, "key": K, "content": C, "size": N, "cpu_seconds": X,
"wall_seconds": Y}`: `O` is `hit`, `waited` (a hit that waited for another caller's build), `built` (this caller
built and published), or `standalone`. X and Y are the cost of the build this call ran, 0 when it ran none.
It works like this: `acquire`; on `hit`, `materialize` and `release`; on `build`, call `build(tmp)`, hash the file,
`publish`, `materialize` from the answer, `release`. With `generation`, it sends `ref` for the key before `release`.
If `build` raises, the ticket is abandoned and the error goes to the caller. After `CorruptArtifact` it starts again;
after the third such failure it builds standalone. **The store never stands in the way**: if the server cannot be reached, the connection is lost,
or the answer is `timeout`, `cached` calls `build(dest)` directly and returns `standalone`.

    ashare run --socket PATH --workspace W --toolchain-id I --toolchain-version V
               (--input-tree HEX | --input-dir DIR) [--option NAME=VALUE]... [--url URL]
               --output DEST [--mode link|copy] [--patience SECONDS] [--generation G] [--status FILE]
               -- COMMAND [ARGUMENT]...
    ashare key   (the same action options, and -- COMMAND ...)     prints the key
    ashare tree DIR                                                prints tree_hash(DIR)
    ashare ref --socket PATH --workspace W --generation G KEY...
    ashare unref --socket PATH --workspace W --generation G
    ashare sweep --socket PATH --workspace W                       prints the answer as JSON
    ashare stat --socket PATH [--workspace W]                      prints the answer as JSON (W defaults to `cli`)

`run` is `cached` for a command. The key is made from `COMMAND [ARGUMENT]...` exactly as typed, or from `URL` when
`--url` is given (the command then only says how to fetch it). Where the command runs, every argument that is
exactly `{out}` is replaced by the path to write to, and the environment variable `ASHARE_OUT` holds that path. The
command runs with the standard input, output and error of `run`. If it ends with a status other than 0, or leaves
no file, nothing is stored and `run` exits with that status (1 if there is none). `--option` splits at the first
`=`. `--status FILE` appends the result of `cached` to FILE as one JSON line. Exit status 0 when the artifact is at
DEST, 2 for a wrong command line.

## 10. What must always hold

1. Different fields give different keys; the same fields give the same key, whatever the order of `options`.
2. `acquire` never answers with an entry whose record has another key or whose fields give another key.
3. At most one live ticket per key.
4. Nothing becomes an entry unless its bytes had the declared size and hash when the server verified them.
5. An entry appears complete, by rename, and never changes afterwards.
6. A reader never uses bytes that do not fit the hash (section 7).
7. `sweep` never removes an entry that is under a lease or in a generation.
8. A connection can end only its own tickets and leases and only its own workspace's generations.
9. The end of a connection ends exactly what that connection held.
10. The server sends no signal and starts no process.
11. A refused request changes nothing and never stops the server.
12. One server per store.
