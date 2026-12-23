#!/usr/bin/env python3
"""shared_meter - contract S1, version 1.1.

A read-only meter. It reads a /proc tree and a /sys tree and prints, for
every process, how much of its memory is private and how much is shared,
summed by command name, pane, session, workspace and cgroup, with the CPU
time used between two samples. A second mode compares two such documents.

    python3 shared_meter.py snapshot [options]
    python3 shared_meter.py compare BEFORE AFTER [options]

The program opens files for reading only, in pieces of at most 65,536
bytes, and prints nothing that it read except numbers, classes, labels,
pids (with --processes) and the one-character state of a process.
"""

import errno
import hashlib
import json
import math
import operator
import os
import re
import sys
import time

_PIECE = 65536        # most bytes of one read
_LINE_KEEP = 65536    # bytes of one line that are kept
_TAIL = 32            # last bytes that are kept of a longer line
_MAX_DIGITS = 4000    # most digits of a number in a file of section 7 or in a document
_PATH_KEEP = 8192     # bytes of a cgroup path that are kept (a longer one cannot be opened)
_ENTRY_KEEP = 64 + 1 + 257   # name, equals sign, and one byte more than a value may have

_DENIED = (errno.EACCES, errno.EPERM)

_PID_NAME = re.compile(r"[1-9][0-9]*")
_DIGITS_TEXT = re.compile(r"[0-9]+")
_INTERVAL = re.compile(r"([0-9]+)(?:\.([0-9]{1,3}))?")
_VAR_NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_]{0,63}")
_ZRAM_NAME = re.compile(r"zram[0-9]+")
_CLASS_TEXT = re.compile(r"[A-Za-z0-9._+-]+")
_PANE_TEXT = re.compile(r"p-[0-9a-f]{10}")
_CHECK_TEXT = re.compile(r"k-[0-9a-f]{10}")

_CLASS_BYTES = re.compile(rb"[A-Za-z0-9._+-]+")
_FIELD = re.compile(rb"[0-9]{1,18}")
_FIELD_RSS = re.compile(rb"-?[0-9]{1,18}")
_RUN = re.compile(rb"[0-9]*")
_NUMBER = re.compile(rb"[0-9]+")
_VALUE_REST = re.compile(rb" +([0-9]+) kB")
_VALUE_TAIL = re.compile(rb" *([0-9]+) kB")
_MAPPING = re.compile(
    rb"[0-9A-Fa-f]+-[0-9A-Fa-f]+ [rwxsp-]{4} [0-9A-Fa-f]+ "
    rb"[0-9A-Fa-f]+:[0-9A-Fa-f]+ [0-9]+(?: +(.*))?", re.DOTALL)
_MM_STAT = re.compile(rb" *([0-9]+) +([0-9]+) +([0-9]+)")
_CURRENT = re.compile(rb"([0-9]+)\n")
_HEX_START = b"0123456789abcdefABCDEF"
_DIGIT_BYTES = b"0123456789"

_ROLLUP_KEYS = {
    b"Rss": 0, b"Pss": 1, b"Pss_Anon": 2, b"Pss_File": 3, b"Pss_Shmem": 4,
    b"Shared_Clean": 5, b"Shared_Dirty": 6, b"Private_Clean": 7,
    b"Private_Dirty": 8, b"Swap": 9, b"SwapPss": 10,
}
_DETAIL_KEYS = {b"Shared_Clean": 0, b"Shared_Dirty": 1, b"Private_Clean": 2, b"Private_Dirty": 3}
_MEMINFO_KEYS = {
    b"MemTotal": 0, b"MemFree": 1, b"MemAvailable": 2, b"Cached": 3,
    b"Shmem": 4, b"SwapTotal": 5, b"SwapFree": 6,
}
_MEMINFO_NAMES = ("mem_total", "mem_free", "mem_available", "cached", "shmem", "swap_total", "swap_free")
_SHMEM_NAMES = (b"/dev/shm/", b"/memfd:", b"/SYSV", b"/dev/zero (deleted)")

_MEMORY_NAMES = (
    "rss", "pss", "pss_anon", "pss_file", "pss_shmem", "shared_clean", "shared_dirty",
    "private_clean", "private_dirty", "swap", "swap_pss", "private", "shared", "shared_pss",
)
_DETAIL_NAMES = (
    "shared_file", "private_file", "shared_shmem", "private_shmem", "shared_anon", "private_anon",
)
_COUNTERS = (
    "candidates", "gone", "outside", "kernel_threads", "zombies", "processes", "memory_read",
    "denied", "garbled", "environ_denied", "detail_missing", "appeared", "cpu_unknown",
    "cpu_anomalies", "left",
)

_VALUED = {
    "--proc-root": "proc_root", "--end-root": "end_root", "--sys-root": "sys_root",
    "--interval": "interval", "--clk-tck": "clk_tck", "--page-size": "page_size",
    "--pane-var": "pane_var", "--session-var": "session_var",
    "--workspace-var": "workspace_var", "--salt": "salt", "--root-pid": "root_pid",
    "--format": "format",
}
_SWITCHES = {"--detail": "detail", "--processes": "processes", "--no-environ": "no_environ"}

_USAGE = "shared_meter: wrong command line: "
_NO_ROOT = "shared_meter: the proc root cannot be listed"
_NO_END_ROOT = "shared_meter: the end root cannot be listed"
_NO_ROOT_PID = "shared_meter: the root pid is no process of the end sample"


class _Stop(Exception):
    """The run ends with an exit code and one fixed line on standard error."""

    def __init__(self, code, text):
        Exception.__init__(self)
        self.code = code
        self.text = text


# ---------------------------------------------------------------- reading

def _pieces(path):
    """The bytes of a file, in pieces of at most _PIECE bytes, up to its end."""
    handle = open(path, "rb", buffering=0)
    try:
        while True:
            piece = handle.read(_PIECE)
            if not piece:
                break
            yield piece
    finally:
        handle.close()


def _whole(path):
    """A file as one bytes object (never used for smaps or environ)."""
    parts = []
    for piece in _pieces(path):
        parts.append(piece)
    return b"".join(parts)


def _start_of(path):
    """The first _PIECE bytes of a file and its whole length; the file is read to its end."""
    kept = b""
    length = 0
    for piece in _pieces(path):
        if len(kept) < _PIECE:
            kept += piece[:_PIECE - len(kept)]
        length += len(piece)
    return kept, length


def _lines(path):
    """Every line of a file as (head, more, tail, clean, ended).

    head is the line, or its first _LINE_KEEP bytes. For a longer line more
    is the number of bytes after head, tail the last _TAIL of them, and
    clean says whether all bytes between head and tail are spaces. ended
    is false for a last line without a line feed.
    """
    head = b""
    more = 0
    tail = b""
    clean = True
    for piece in _pieces(path):
        if not more:
            parts = piece.split(b"\n")
            if len(head) + len(parts[0]) <= _LINE_KEEP:
                # the usual case: no line of this piece is longer than what is kept
                last = len(parts) - 1
                if last == 0:
                    head = head + piece if head else piece
                    continue
                yield (head + parts[0] if head else parts[0]), 0, b"", True, True
                for index in range(1, last):
                    yield parts[index], 0, b"", True, True
                head = parts[last]
                continue
            del parts
        start = 0
        while True:
            cut = piece.find(b"\n", start)
            part = piece[start:] if cut < 0 else piece[start:cut]
            if not more and len(head) + len(part) <= _LINE_KEEP:
                head = head + part if head else part
            else:
                room = _LINE_KEEP - len(head)
                if room > 0:
                    head += part[:room]
                    part = part[room:]
                more += len(part)
                joined = tail + part
                if clean and joined[:-_TAIL].strip(b" "):
                    clean = False
                tail = joined[-_TAIL:]
            if cut < 0:
                break
            yield head, more, tail, clean, True
            head = b""
            more = 0
            tail = b""
            clean = True
            start = cut + 1
    if head or more:
        yield head, more, tail, clean, False


def _value(head, more, tail, clean, at, most):
    """kB of a value line whose key and colon end at index at, or None for another form.

    The form is: spaces, digits (at most `most`), a space, kB. A line that
    is longer than what is kept is judged by its kept head, by the fact
    that everything between is spaces, and by its last bytes.
    """
    if not more:
        found = _VALUE_REST.fullmatch(head, at)
    else:
        if not clean:
            return None
        if len(tail) < _TAIL:
            split = len(head) - (_TAIL - len(tail))
            if head[at:split].strip(b" "):
                return None
            found = _VALUE_TAIL.fullmatch(head[split:] + tail)
        else:
            if head[at:].strip(b" "):
                return None
            found = _VALUE_TAIL.fullmatch(tail)
    if found is None:
        return None
    digits = found.group(1)
    if len(digits) > most:
        return None
    return int(digits)


# ---------------------------------------------------------------- one process

def _parse_stat(data):
    """(comm, state, ppid, ticks, threads, starttime, vsize, rss) of a stat file, or None."""
    left = data.find(b"(")
    right = data.rfind(b")")
    if left < 0 or right < left:
        return None
    fields = data[right + 1:].split(None, 22)
    if len(fields) < 22:
        return None
    try:
        state = fields[0].decode("utf-8")
    except ValueError:
        return None
    if len(state) != 1:
        return None
    for index in (1, 11, 12, 17, 19, 20):
        if _FIELD.fullmatch(fields[index]) is None:
            return None
    if _FIELD_RSS.fullmatch(fields[21]) is None:
        return None
    rss = int(fields[21])
    if rss < 0:
        rss = 0
    return (data[left + 1:right], state, int(fields[1]), int(fields[11]) + int(fields[12]),
            int(fields[17]), int(fields[19]), int(fields[20]), rss)


def _read_rollup(path):
    """('read', memory fields) or ('denied' | 'garbled' | 'gone', None) for a smaps_rollup."""
    values = [None] * 11
    held = False
    garbled = False
    try:
        for head, more, tail, clean, ended in _lines(path):
            colon = head.find(b":", 0, 16)
            if colon < 0:
                continue
            slot = _ROLLUP_KEYS.get(head[:colon])
            if slot is None:
                continue
            held = True
            kilo = _value(head, more, tail, clean, colon + 1, 18)
            if kilo is None:
                garbled = True
            else:
                values[slot] = kilo
    except OSError as error:
        if error.errno in _DENIED:
            return "denied", None
        return "gone", None
    if not held:
        return "gone", None
    if garbled:
        return "garbled", None
    fields = []
    for slot in range(11):
        kilo = values[slot]
        if kilo is None:
            fields.append(None if slot in (2, 3, 4) else 0)
        else:
            fields.append(kilo * 1024)
    private = fields[7] + fields[8]
    shared = fields[5] + fields[6]
    shared_pss = fields[1] - private
    if shared_pss < 0:
        shared_pss = 0
    fields.append(private)
    fields.append(shared)
    fields.append(shared_pss)
    return "read", tuple(fields)


def _kind(name):
    """0 file, 1 shmem, 2 anon, by the name of a mapping."""
    if not name:
        return 2
    if name.startswith(b"[anon_shmem:"):
        return 1
    if name.startswith(b"["):
        return 2
    if name.startswith(_SHMEM_NAMES):
        return 1
    return 0


def _read_smaps(path):
    """The six detail fields of a smaps file in bytes, or None."""
    sums = [0, 0, 0, 0, 0, 0]
    kind = -1
    shared = [0, 0]
    private = [0, 0]
    mappings = 0
    garbled = False
    try:
        for head, more, tail, clean, ended in _lines(path):
            colon = head.find(b":", 0, 16)
            if colon > 0:
                slot = _DETAIL_KEYS.get(head[:colon])
                if slot is not None:
                    kilo = _value(head, more, tail, clean, colon + 1, 18)
                    if kilo is None:
                        garbled = True
                    elif kind >= 0:
                        if slot < 2:
                            shared[slot] = kilo
                        else:
                            private[slot - 2] = kilo
                    continue
            first = head[:1]
            if first and first in _HEX_START:
                found = _MAPPING.fullmatch(head)
                if found is not None and (not more or found.group(1) is not None):
                    if kind >= 0:
                        sums[kind * 2] += shared[0] + shared[1]
                        sums[kind * 2 + 1] += private[0] + private[1]
                    kind = _kind(found.group(1))
                    shared = [0, 0]
                    private = [0, 0]
                    mappings += 1
    except OSError:
        return None
    if garbled or not mappings:
        return None
    sums[kind * 2] += shared[0] + shared[1]
    sums[kind * 2 + 1] += private[0] + private[1]
    return tuple([kilo * 1024 for kilo in sums])


def _read_environ(path, names):
    """The values of the three variables (bytes or None), and whether reading was denied."""
    found = [None, None, None]
    seen = [False, False, False]

    def look(entry):
        cut = entry.find(b"=")
        if cut < 0:
            return
        name = entry[:cut]
        for slot in (0, 1, 2):
            if names[slot] == name and not seen[slot]:
                seen[slot] = True
                if 0 < len(entry) - cut - 1 <= 256:
                    found[slot] = entry[cut + 1:]

    carry = b""
    try:
        for piece in _pieces(path):
            parts = piece.split(b"\0")
            if len(parts) == 1:
                if len(carry) < _ENTRY_KEEP:
                    carry = (carry + piece[:_ENTRY_KEEP])[:_ENTRY_KEEP]
                continue
            look((carry + parts[0][:_ENTRY_KEEP])[:_ENTRY_KEEP])
            for index in range(1, len(parts) - 1):
                look(parts[index])
            carry = parts[-1][:_ENTRY_KEEP]
        if carry:
            look(carry)
    except OSError as error:
        return (None, None, None), error.errno in _DENIED
    return (found[0], found[1], found[2]), False


def _read_cgroup(path, labels):
    """(label, path bytes or None) of the first 0:: line of a cgroup file, or None."""
    step = 0            # 0 a line starts, 1 the rest of this line is skipped, 2 inside the path
    begin = b""
    kept = b""
    hasher = None
    done = False
    try:
        for piece in _pieces(path):
            if done:
                continue
            start = 0
            size = len(piece)
            while start < size:
                cut = piece.find(b"\n", start)
                stop = size if cut < 0 else cut
                if step == 0:
                    taken = piece[start:min(stop, start + 3 - len(begin))]
                    begin += taken
                    start += len(taken)
                    if len(begin) == 3:
                        step = 2 if begin == b"0::" else 1
                    elif cut >= 0:
                        step = 1
                if step == 2:
                    part = piece[start:stop]
                    if hasher is not None:
                        hasher.update(part)
                    elif len(kept) + len(part) > _PATH_KEEP:
                        hasher = labels.begin()
                        hasher.update(kept)
                        hasher.update(part)
                        kept = b""
                    else:
                        kept += part
                if cut < 0:
                    break
                if step == 2:
                    done = True
                    break
                step = 0
                begin = b""
                start = cut + 1
    except OSError:
        return None
    if step != 2:
        return None
    if hasher is not None:
        return "g-" + hasher.hexdigest()[:10], None
    return labels.cgroup(kept), kept


# ---------------------------------------------------------------- labels

class _Labels:
    """Classes and labels by section 6."""

    def __init__(self, salt):
        try:
            salted = salt.encode("utf-8", "surrogateescape")
        except ValueError:
            salted = salt.encode("utf-8", "surrogatepass")
        self._base = hashlib.sha256(salted)
        self._classes = {}
        self._sessions = {}
        self._panes = {}
        self._workspaces = {}
        self._cgroups = {}

    def begin(self):
        """A hash that holds the salt and the zero byte before the first part."""
        hasher = self._base.copy()
        hasher.update(b"\0")
        return hasher

    def digest(self, *parts):
        hasher = self._base.copy()
        for part in parts:
            hasher.update(b"\0")
            hasher.update(part)
        return hasher.hexdigest()[:10]

    def check(self):
        return "k-" + self.digest(b"check")

    def klass(self, comm):
        known = self._classes.get(comm)
        if known is None:
            name = comm
            if len(comm) > 9 and comm.startswith(b".") and comm.endswith(b"-wrapped"):
                name = comm[1:-8]
            if _CLASS_BYTES.fullmatch(name) is not None:
                known = name.decode("ascii")
            else:
                known = "c-" + self.digest(comm)
            self._classes[comm] = known
        return known

    def session(self, value):
        if value is None:
            return "none"
        known = self._sessions.get(value)
        if known is None:
            known = self._sessions[value] = "s-" + self.digest(value)
        return known

    def pane(self, session, value):
        if value is None:
            return "none"
        key = (session, value)
        known = self._panes.get(key)
        if known is None:
            known = self._panes[key] = "p-" + self.digest(session or b"", value)
        return known

    def workspace(self, session, value):
        if value is None:
            return "none"
        key = (session, value)
        known = self._workspaces.get(key)
        if known is None:
            known = self._workspaces[key] = "w-" + self.digest(session or b"", value)
        return known

    def cgroup(self, path):
        known = self._cgroups.get(path)
        if known is None:
            known = self._cgroups[path] = "g-" + self.digest(path)
        return known


# ---------------------------------------------------------------- samples

def _window_start(path, tck):
    """T0 of section 5 in clock ticks, or None when no process can be told to be born after it.

    The first number of the file times tck, rounded down, without floats
    and without holding the number: of a long fraction only the distance
    to the next whole tick is kept.
    """
    step = 0            # 0 whole part, 1 after the point, 2 fraction, 3 over
    whole = b""
    started = False
    beyond = False
    lead = b""
    ticks = None
    gap = 0
    settled = False
    try:
        for piece in _pieces(path):
            at = 0
            size = len(piece)
            while at < size and step != 3:
                if step == 0:
                    end = _RUN.match(piece, at).end()
                    if end > at:
                        started = True
                        run = piece[at:end]
                        if not whole:
                            run = run.lstrip(b"0")
                        if len(whole) + len(run) > 40:
                            beyond = True
                        else:
                            whole += run
                        at = end
                    if at < size:
                        if started and piece[at:at + 1] == b".":
                            step = 1
                            at += 1
                        else:
                            step = 3
                elif step == 1:
                    step = 2 if piece[at:at + 1] in _DIGIT_BYTES else 3
                else:
                    end = _RUN.match(piece, at).end()
                    run = piece[at:end]
                    at = end
                    if at < size:
                        step = 3
                    if settled or not run:
                        continue
                    if ticks is None:
                        room = 40 - len(lead)
                        lead += run[:room]
                        run = run[room:]
                        if not run:
                            continue
                        product = int(lead) * tck
                        ticks = product // 10 ** 40
                        gap = 10 ** 40 - product % 10 ** 40
                    for digit in run:
                        if gap > tck:
                            settled = True
                            break
                        rest = 10 * gap - (digit - 48) * tck
                        if rest <= 0:
                            ticks += 1
                            settled = True
                            break
                        gap = rest
    except OSError:
        return None
    if not started or beyond:
        return None
    if ticks is None:
        ticks = int(lead) * tck // 10 ** len(lead) if lead else 0
    return int(whole or b"0") * tck + ticks


class _Sample:
    __slots__ = ("prefix", "candidates", "gone", "outside", "zombies", "kernel_threads", "processes")


def _sample(root, root_pid, text, must_have_root_pid):
    """Steps 1 to 4 of section 2 on one root."""
    if not root or "\0" in root:
        raise _Stop(3, text)
    try:
        names = os.listdir(root)
    except OSError:
        raise _Stop(3, text)
    found = set()
    for name in names:
        if type(name) is str and _PID_NAME.fullmatch(name) is not None:
            found.add(int(name))
    del names
    pids = sorted(found)
    del found
    sample = _Sample()
    sample.prefix = os.path.join(root, "")
    sample.candidates = len(pids)
    sample.gone = 0
    stats = {}
    for pid in pids:
        try:
            row = _parse_stat(_whole("%s%d/stat" % (sample.prefix, pid)))
        except OSError:
            row = None
        if row is None:
            sample.gone += 1
        else:
            stats[pid] = row
    if root_pid is None:
        staying = None
    else:
        if must_have_root_pid and root_pid not in stats:
            raise _Stop(3, _NO_ROOT_PID)
        staying = {}
        for pid in stats:
            if pid in staying:
                continue
            chain = []
            passed = set()
            here = pid
            while True:
                if here == root_pid:
                    inside = True
                    break
                if here in staying:
                    inside = staying[here]
                    break
                if here in passed or here not in stats:
                    inside = False
                    break
                passed.add(here)
                chain.append(here)
                here = stats[here][2]
            for link in chain:
                staying[link] = inside
    sample.outside = 0
    sample.zombies = 0
    sample.kernel_threads = 0
    sample.processes = []
    for pid in pids:
        row = stats.get(pid)
        if row is None:
            continue
        if staying is not None and pid != root_pid and not staying[pid]:
            sample.outside += 1
        elif row[1] == "Z":
            sample.zombies += 1
        elif row[6] == 0:
            sample.kernel_threads += 1
        else:
            sample.processes.append((pid, row))
    return sample


# ---------------------------------------------------------------- the system

def _read_meminfo(path):
    values = [None] * 7
    try:
        for head, more, tail, clean, ended in _lines(path):
            colon = head.find(b":", 0, 16)
            if colon < 0:
                continue
            slot = _MEMINFO_KEYS.get(head[:colon])
            if slot is None:
                continue
            kilo = None if more else _value(head, 0, b"", True, colon + 1, _MAX_DIGITS)
            values[slot] = None if kilo is None else kilo * 1024
    except OSError:
        return [None] * 7
    return values


def _busy(line):
    numbers = []
    for part in line[4:].split(b" "):
        if not part:
            continue
        if _NUMBER.fullmatch(part) is None or len(part) > _MAX_DIGITS:
            return None
        if len(numbers) < 8:
            numbers.append(int(part))
    if len(numbers) < 8:
        return None
    return numbers[0] + numbers[1] + numbers[2] + numbers[5] + numbers[6] + numbers[7]


def _read_cpu(path):
    """(busy ticks or None, number of cpu lines or None) of a root's stat."""
    busy = None
    first = True
    cpus = 0
    try:
        for head, more, tail, clean, ended in _lines(path):
            if not head.startswith(b"cpu"):
                continue
            mark = head[3:4]
            if mark == b" ":
                if first:
                    first = False
                    if not more:
                        busy = _busy(head)
            elif mark and mark in _DIGIT_BYTES:
                cpus += 1
    except OSError:
        return None, None
    return busy, cpus


def _read_zram(sys_root):
    if not sys_root or "\0" in sys_root:
        return None
    block = os.path.join(sys_root, "block")
    try:
        names = os.listdir(block)
    except OSError:
        return None
    devices = 0
    sums = [0, 0, 0]
    for name in sorted(set([name for name in names if type(name) is str])):
        if _ZRAM_NAME.fullmatch(name) is None:
            continue
        try:
            kept, length = _start_of(os.path.join(block, name, "mm_stat"))
        except OSError:
            continue
        found = _MM_STAT.match(kept)
        if found is None:
            continue
        if length > len(kept) and found.end() == len(kept):
            continue
        if max(len(found.group(1)), len(found.group(2)), len(found.group(3))) > _MAX_DIGITS:
            continue
        devices += 1
        for slot in (0, 1, 2):
            sums[slot] += int(found.group(slot + 1))
    if not devices:
        return None
    return {"devices": devices, "orig_data_size": sums[0], "compr_data_size": sums[1],
            "mem_used_total": sums[2]}


def _read_cgroup_memory(sys_root, path):
    """memory_current, memory_anon, memory_file, memory_shmem of one cgroup path."""
    values = [None, None, None, None]
    if not sys_root or "\0" in sys_root or path is None or b"\0" in path:
        return values
    if b".." in path.split(b"/"):
        return values
    folder = os.path.join(sys_root, "fs", "cgroup") + os.fsdecode(path)
    try:
        kept, length = _start_of(folder + "/memory.current")
        found = _CURRENT.fullmatch(kept) if length == len(kept) else None
        if found is not None and len(found.group(1)) <= _MAX_DIGITS:
            values[0] = int(found.group(1))
    except OSError:
        pass
    slots = {b"anon": 1, b"file": 2, b"shmem": 3}
    try:
        for head, more, tail, clean, ended in _lines(folder + "/memory.stat"):
            cut = head.find(b" ", 0, 8)
            slot = slots.get(head if cut < 0 else head[:cut])
            if slot is None:
                continue
            digits = head[cut + 1:] if cut > 0 else b""
            if more or not ended or _NUMBER.fullmatch(digits) is None or len(digits) > _MAX_DIGITS:
                values[slot] = None
            else:
                values[slot] = int(digits)
    except OSError:
        values[1] = values[2] = values[3] = None
    return values


# ---------------------------------------------------------------- groups

_NO_GROUP = (0,) * 29
_NO_MEMORY = (0,) * 14
_NO_DETAIL = (0,) * 6


def _vector(threads, rss_stat, ticks, memory, detail):
    """What one process adds to each of its groups, in the order of the slots of a group.

    0 processes, 1 memory_read, 2 threads, 3 rss_stat, 4 ticks, 5 to 18 the memory fields,
    19 to 24 the detail fields, 25 to 27 members with pss_anon, pss_file, pss_shmem, 28 members
    with detail.
    """
    if memory is None:
        head = (1, 0, threads, rss_stat, ticks) + _NO_MEMORY
        marks = (0, 0, 0)
    else:
        marks = (0 if memory[2] is None else 1, 0 if memory[3] is None else 1,
                 0 if memory[4] is None else 1)
        if marks != (1, 1, 1):
            memory = tuple([0 if value is None else value for value in memory])
        head = (1, 1, threads, rss_stat, ticks) + memory
    if detail is None:
        return head + _NO_DETAIL + marks + (0,)
    return head + detail + marks + (1,)


def _row(group, tck):
    row = {
        "processes": group[0],
        "memory_read": group[1],
        "threads": group[2],
        "rss_stat": group[3],
        "cpu_seconds": group[4] / tck,
    }
    for slot in range(14):
        row[_MEMORY_NAMES[slot]] = group[5 + slot]
    if not group[25]:
        row["pss_anon"] = None
    if not group[26]:
        row["pss_file"] = None
    if not group[27]:
        row["pss_shmem"] = None
    for slot in range(6):
        row[_DETAIL_NAMES[slot]] = group[19 + slot] if group[28] else None
    row["duplicate_potential"] = group[5] - group[6]
    row["sharing_index"] = group[18] / group[6] if group[6] else None
    return row


def _keyed(first, row):
    out = dict(first)
    out.update(row)
    return out


# ---------------------------------------------------------------- snapshot

def _snapshot(options):
    tck = options["clk_tck"]
    if tck is None:
        tck = os.sysconf("SC_CLK_TCK")
    page = options["page_size"]
    if page is None:
        page = os.sysconf("SC_PAGE_SIZE")
    labels = _Labels(options["salt"])
    root = options["proc_root"]
    root_pid = options["root_pid"]
    detail = options["detail"]
    listing = options["processes"]
    environ = not options["no_environ"]
    names = (options["pane_var"].encode("ascii"), options["session_var"].encode("ascii"),
             options["workspace_var"].encode("ascii"))
    sys_root = options["sys_root"]

    # the start sample: uptime, steps 1 to 4, stat
    began = time.monotonic()
    born = None
    if root and "\0" not in root:
        born = _window_start(os.path.join(root, "uptime"), tck)
    first = _sample(root, root_pid, _NO_ROOT, False)
    busy_start = _read_cpu(first.prefix + "stat")[0]
    before = {}
    for pid, row in first.processes:
        before[pid] = (row[5], row[3])
    del first

    if options["end_root"] is None:
        wanted = options["interval"] / 1000
        while True:
            rest = wanted - (time.monotonic() - began)
            if rest <= 0:
                break
            time.sleep(rest)
        seconds = time.monotonic() - began
        last = _sample(root, root_pid, _NO_ROOT, True)
    else:
        seconds = options["interval"] / 1000
        last = _sample(options["end_root"], root_pid, _NO_END_ROOT, True)

    counters = dict.fromkeys(_COUNTERS, 0)
    counters["candidates"] = last.candidates
    counters["gone"] = last.gone
    counters["outside"] = last.outside
    counters["kernel_threads"] = last.kernel_threads
    counters["zombies"] = last.zombies

    totals = _NO_GROUP
    classes = {}
    panes = {}
    sessions = {}
    workspaces = {}
    cgroups = {}
    pane_sessions = {}
    cgroup_paths = {}
    rows = []
    matched = 0
    prefix = last.prefix
    for pid, stat in last.processes:
        folder = "%s%d/" % (prefix, pid)
        status, memory = _read_rollup(folder + "smaps_rollup")
        if status == "gone":
            counters["gone"] += 1
            continue
        counters["processes"] += 1
        if status == "read":
            counters["memory_read"] += 1
        else:
            counters[status] += 1
        fine = None
        if detail and memory is not None:
            fine = _read_smaps(folder + "smaps")
            if fine is None:
                counters["detail_missing"] += 1
        pane_value = session_value = workspace_value = None
        if environ:
            values, denied = _read_environ(folder + "environ", names)
            pane_value, session_value, workspace_value = values
            if denied:
                counters["environ_denied"] += 1
        group_of = _read_cgroup(folder + "cgroup", labels)

        old = before.get(pid)
        if old is not None and old[0] == stat[5]:
            matched += 1
            ticks = stat[3] - old[1]
            if ticks < 0:
                ticks = 0
                counters["cpu_anomalies"] += 1
        elif born is not None and stat[5] >= born:
            ticks = stat[3]
            counters["appeared"] += 1
        else:
            ticks = 0
            counters["cpu_unknown"] += 1

        klass = labels.klass(stat[0])
        session = labels.session(session_value)
        pane = labels.pane(session_value, pane_value)
        workspace = labels.workspace(session_value, workspace_value)
        if group_of is None:
            cgroup = "none"
        else:
            cgroup = group_of[0]
            if cgroup not in cgroup_paths:
                cgroup_paths[cgroup] = group_of[1]
        threads = stat[4]
        rss_stat = stat[7] * page
        vector = _vector(threads, rss_stat, ticks, memory, fine)
        totals = tuple(map(operator.add, totals, vector))
        classes[klass] = tuple(map(operator.add, classes.get(klass, _NO_GROUP), vector))
        for table, key in ((panes, pane), (sessions, session), (workspaces, workspace),
                           (cgroups, cgroup)):
            if key != "none":
                table[key] = tuple(map(operator.add, table.get(key, _NO_GROUP), vector))
        if pane != "none" and pane not in pane_sessions:
            pane_sessions[pane] = session
        if listing:
            rows.append((pid, klass, pane, session, workspace, cgroup, stat[1], threads,
                         status, rss_stat, ticks, memory, fine))
    counters["left"] = len(before) - matched
    del before
    del last

    # the system
    system = {}
    meminfo = _read_meminfo(prefix + "meminfo")
    for slot in range(7):
        system[_MEMINFO_NAMES[slot]] = meminfo[slot]
    busy_end, cpus = _read_cpu(prefix + "stat")
    system["cpus"] = cpus
    busy_seconds = None
    if busy_start is not None and busy_end is not None and busy_end >= busy_start:
        try:
            busy_seconds = (busy_end - busy_start) / tck
        except OverflowError:
            busy_seconds = None
    system["cpu_busy_seconds"] = busy_seconds
    system["zram"] = _read_zram(sys_root)
    cgroup_rows = []
    for key in sorted(cgroups):
        memory = _read_cgroup_memory(sys_root, cgroup_paths.get(key))
        first_part = {"cgroup": key, "memory_current": memory[0], "memory_anon": memory[1],
                      "memory_file": memory[2], "memory_shmem": memory[3]}
        cgroup_rows.append(_keyed(first_part, _row(cgroups[key], tck)))

    document = {
        "meter": "shared_meter",
        "contract": "S1",
        "mode": "snapshot",
        "window": {"seconds": seconds, "clk_tck": tck, "page_size": page, "detail": detail,
                   "environ": environ, "label_check": labels.check()},
        "system": system,
        "input": counters,
        "totals": _row(totals, tck),
        "classes": [_keyed({"class": key}, _row(classes[key], tck)) for key in sorted(classes)],
        "panes": [_keyed({"pane": key, "session": pane_sessions[key]}, _row(panes[key], tck))
                  for key in sorted(panes)],
        "sessions": [_keyed({"session": key}, _row(sessions[key], tck)) for key in sorted(sessions)],
        "workspaces": [_keyed({"workspace": key}, _row(workspaces[key], tck))
                       for key in sorted(workspaces)],
        "cgroups": cgroup_rows,
    }
    if options["format"] == "md":
        return [_snapshot_markdown(document)], 0
    text = json.dumps(document, allow_nan=False)
    if not listing:
        return [text, "\n"], 0
    return _with_processes(text, rows, tck), 0


def _with_processes(text, rows, tck):
    """The pieces of the document with the list of processes as its last key."""
    yield text[:-1]
    yield ', "processes": ['
    batch = []
    for index, row in enumerate(rows):
        (pid, klass, pane, session, workspace, cgroup, state, threads, status, rss_stat,
         ticks, memory, fine) = row
        entry = {"pid": pid, "class": klass, "pane": pane, "session": session,
                 "workspace": workspace, "cgroup": cgroup, "state": state, "threads": threads,
                 "memory": status, "rss_stat": rss_stat, "cpu_seconds": ticks / tck}
        for slot in range(14):
            entry[_MEMORY_NAMES[slot]] = None if memory is None else memory[slot]
        for slot in range(6):
            entry[_DETAIL_NAMES[slot]] = None if fine is None else fine[slot]
        batch.append(json.dumps(entry, allow_nan=False))
        if len(batch) == 256:
            yield ", ".join(batch) + (", " if index + 1 < len(rows) else "")
            batch = []
    if batch:
        yield ", ".join(batch)
    yield "]}\n"


def _show(value):
    """A value of a document as text for people."""
    if value is None:
        return "-"
    if value is True:
        return "yes"
    if value is False:
        return "no"
    if type(value) is float:
        if value.is_integer():
            return str(int(value))
        return format(value, ".6g")
    return str(value)


def _table(head, rows):
    lines = ["| " + " | ".join(head) + " |", "|" + "|".join(["---"] * len(head)) + "|"]
    for row in rows:
        lines.append("| " + " | ".join(row) + " |")
    return lines


def _snapshot_markdown(document):
    lines = ["# shared_meter snapshot", "", "## window", ""]
    window = document["window"]
    lines += _table(["field", "value"], [[key, _show(window[key])] for key in window])
    system = document["system"]
    rows = [[key, _show(system[key])] for key in system if key != "zram"]
    zram = system["zram"]
    if zram is None:
        rows.append(["zram", "-"])
    else:
        rows += [["zram " + key, _show(zram[key])] for key in zram]
    lines += ["", "## system", ""] + _table(["field", "value"], rows)
    counters = document["input"]
    lines += ["", "## input", ""]
    lines += _table(["counter", "value"], [[key, _show(counters[key])] for key in counters])
    columns = ["processes", "memory_read", "threads", "rss", "pss", "private", "shared",
               "shared_pss", "swap", "swap_pss", "duplicate_potential", "sharing_index",
               "cpu_seconds", "rss_stat"]
    rows = []
    for entry in document["classes"]:
        rows.append(["`" + entry["class"] + "`"] + [_show(entry[key]) for key in columns])
    rows.append(["totals"] + [_show(document["totals"][key]) for key in columns])
    lines += ["", "## classes", "", "Memory in bytes.", ""] + _table(["class"] + columns, rows)
    lines += ["", "## groups", ""]
    lines += _table(["kind", "number"], [[key, str(len(document[key]))] for key in
                                         ("panes", "sessions", "workspaces", "cgroups")])
    return "\n".join(lines) + "\n"


# ---------------------------------------------------------------- compare

def _refuse(name):
    raise ValueError(name)


def _whole_number(text):
    if len(text) > _MAX_DIGITS:
        return float("inf")
    return int(text)


def _is_number(value):
    return type(value) is int or (type(value) is float and math.isfinite(value))


def _is_text(value, form):
    return type(value) is str and form.fullmatch(value) is not None


def _load(path, name):
    """A snapshot document that compare can use, or exit code 3."""
    unreadable = _Stop(3, "shared_meter: %s cannot be read" % name)
    unusable = _Stop(3, "shared_meter: %s is not a snapshot document that compare can use" % name)
    if not path or "\0" in path:
        raise unreadable
    try:
        data = _whole(path)
    except OSError:
        raise unreadable
    try:
        document = json.loads(data.decode("utf-8"), parse_constant=_refuse, parse_int=_whole_number)
    except (ValueError, RecursionError):
        raise unusable
    del data
    if type(document) is not dict:
        raise unusable
    if document.get("meter") != "shared_meter" or document.get("contract") != "S1":
        raise unusable
    if document.get("mode") != "snapshot":
        raise unusable
    window = document.get("window")
    totals = document.get("totals")
    classes = document.get("classes")
    panes = document.get("panes")
    if type(window) is not dict or type(totals) is not dict:
        raise unusable
    if type(classes) is not list or type(panes) is not list:
        raise unusable
    if not _is_number(window.get("seconds")) or not _is_text(window.get("label_check"), _CHECK_TEXT):
        raise unusable
    if window.get("environ") is not True:
        raise unusable
    rows = {}
    for row in [totals] + classes:
        if type(row) is not dict:
            raise unusable
        for key in ("processes", "pss", "swap_pss", "cpu_seconds"):
            if not _is_number(row.get(key)):
                raise unusable
    for row in classes:
        if not _is_text(row.get("class"), _CLASS_TEXT):
            raise unusable
        rows[row["class"]] = row
    labels = []
    for row in panes:
        if type(row) is not dict or not _is_text(row.get("pane"), _PANE_TEXT):
            raise unusable
        labels.append(row["pane"])
    return {"seconds": window["seconds"], "check": window["label_check"], "totals": totals,
            "classes": rows, "panes": labels}


_NOTHING = {"processes": 0, "pss": 0, "swap_pss": 0, "cpu_seconds": 0}


def _compare_row(before, after, seconds_before, seconds_after):
    row = {
        "processes_before": before["processes"],
        "processes_after": after["processes"],
        "pss_before": before["pss"],
        "pss_after": after["pss"],
        "pss_saved": before["pss"] - after["pss"],
        "swap_pss_before": before["swap_pss"],
        "swap_pss_after": after["swap_pss"],
        "swap_pss_saved": before["swap_pss"] - after["swap_pss"],
    }
    row["footprint_saved"] = row["pss_saved"] + row["swap_pss_saved"]
    rate_before = None if seconds_before == 0 else before["cpu_seconds"] / seconds_before
    rate_after = None if seconds_after == 0 else after["cpu_seconds"] / seconds_after
    row["cpu_rate_before"] = rate_before
    row["cpu_rate_after"] = rate_after
    row["cpu_saved"] = None if rate_before is None or rate_after is None else rate_before - rate_after
    for value in row.values():
        if type(value) is float and not math.isfinite(value):
            raise OverflowError
    return row


def _compare(options, files):
    before = _load(files[0], "BEFORE")
    after = _load(files[1], "AFTER")
    if before["check"] != after["check"]:
        raise _Stop(3, "shared_meter: BEFORE and AFTER carry different label checks")
    try:
        totals = _compare_row(before["totals"], after["totals"], before["seconds"], after["seconds"])
        classes = []
        for key in sorted(set(before["classes"]) | set(after["classes"])):
            row = {"class": key}
            row.update(_compare_row(before["classes"].get(key, _NOTHING),
                                    after["classes"].get(key, _NOTHING),
                                    before["seconds"], after["seconds"]))
            classes.append(row)
    except OverflowError:
        raise _Stop(3, "shared_meter: BEFORE and AFTER hold numbers that compare cannot use")
    panes_before = set(before["panes"])
    panes_after = set(after["panes"])
    missing = sorted(panes_before - panes_after)
    document = {
        "meter": "shared_meter",
        "contract": "S1",
        "mode": "compare",
        "totals": totals,
        "classes": classes,
        "panes": {"before": len(before["panes"]), "after": len(after["panes"]),
                  "kept": len(panes_before & panes_after), "missing": missing,
                  "added": sorted(panes_after - panes_before)},
        "seats_preserved": not missing,
    }
    code = 4 if missing else 0
    if options["format"] == "md":
        return [_compare_markdown(document)], code
    return [json.dumps(document, allow_nan=False), "\n"], code


def _compare_markdown(document):
    columns = ["processes_before", "processes_after", "pss_before", "pss_after", "pss_saved",
               "swap_pss_before", "swap_pss_after", "swap_pss_saved", "footprint_saved",
               "cpu_rate_before", "cpu_rate_after", "cpu_saved"]
    rows = []
    for entry in document["classes"]:
        rows.append(["`" + entry["class"] + "`"] + [_show(entry[key]) for key in columns])
    rows.append(["totals"] + [_show(document["totals"][key]) for key in columns])
    lines = ["# shared_meter compare", "", "Memory in bytes, cpu rates in cpu seconds per second.", ""]
    lines += _table(["class"] + columns, rows)
    panes = document["panes"]
    lines += ["", "panes before: %d" % panes["before"], "panes after: %d" % panes["after"],
              "panes kept: %d" % panes["kept"], "panes missing: %d" % len(panes["missing"]),
              "panes added: %d" % len(panes["added"])]
    for label in panes["missing"]:
        lines.append("missing pane: " + label)
    lines.append("")
    if document["seats_preserved"]:
        lines.append("seats preserved: yes (0 panes missing)")
    else:
        lines.append("seats preserved: NO (%d panes missing)" % len(panes["missing"]))
    return "\n".join(lines) + "\n"


# ---------------------------------------------------------------- command line

def _number(text, low, high):
    if _DIGITS_TEXT.fullmatch(text) is None:
        return None
    short = text.lstrip("0") or "0"
    if len(short) > len(str(high)):
        return None
    value = int(short)
    if value < low or value > high:
        return None
    return value


def _milliseconds(text):
    found = _INTERVAL.fullmatch(text)
    if found is None:
        return None
    short = found.group(1).lstrip("0") or "0"
    if len(short) > 5:
        return None
    value = int(short) * 1000 + int(((found.group(2) or "") + "000")[:3])
    if value > 86400000:
        return None
    return value


def _fit(key, text):
    """The value of an option, or None when it does not fit the table."""
    if key in ("proc_root", "end_root", "sys_root", "salt"):
        return text
    if key == "interval":
        return _milliseconds(text)
    if key == "clk_tck":
        return _number(text, 1, 1000000)
    if key == "page_size":
        return _number(text, 1, 1073741824)
    if key == "root_pid":
        return _number(text, 1, 4194304)
    if key == "format":
        return text if text in ("json", "md") else None
    return text if _VAR_NAME.fullmatch(text) is not None else None


def _command_line(argv):
    if not argv:
        raise _Stop(2, _USAGE + "the first argument is snapshot or compare")
    mode = argv[0]
    if mode != "snapshot" and mode != "compare":
        raise _Stop(2, _USAGE + "the first argument is snapshot or compare")
    options = {
        "proc_root": "/proc", "end_root": None, "sys_root": "/sys", "interval": 10000,
        "clk_tck": None, "page_size": None, "detail": False, "processes": False,
        "pane_var": "HERDR_PANE_ID", "session_var": "HERDR_SESSION",
        "workspace_var": "HERDR_WORKSPACE_ID", "no_environ": False, "salt": "",
        "root_pid": None, "format": "json",
    }
    files = []
    index = 1
    while index < len(argv):
        word = argv[index]
        index += 1
        if not word.startswith("-"):
            files.append(word)
            continue
        name, equals, text = word.partition("=")
        if name in _SWITCHES:
            if equals:
                raise _Stop(2, _USAGE + "a switch takes no value")
            if mode != "snapshot":
                raise _Stop(2, _USAGE + "an option of the other mode")
            options[_SWITCHES[name]] = True
            continue
        key = _VALUED.get(name)
        if key is None:
            raise _Stop(2, _USAGE + "unknown option")
        if not equals:
            if index >= len(argv):
                raise _Stop(2, _USAGE + "an option without its value")
            text = argv[index]
            index += 1
        if mode != "snapshot" and key != "format":
            raise _Stop(2, _USAGE + "an option of the other mode")
        value = _fit(key, text)
        if value is None:
            raise _Stop(2, _USAGE + "a value that does not fit its option")
        options[key] = value
    if mode == "snapshot" and files:
        raise _Stop(2, _USAGE + "snapshot takes no file")
    if mode == "compare" and len(files) != 2:
        raise _Stop(2, _USAGE + "compare takes exactly two files")
    return mode, options, files


def _run(argv):
    mode, options, files = _command_line(list(argv))
    if mode == "snapshot":
        pieces, code = _snapshot(options)
    else:
        pieces, code = _compare(options, files)
    out = sys.stdout
    for piece in pieces:
        out.write(piece)
    out.flush()
    return code


def _complain(text):
    try:
        sys.stderr.write(text + "\n")
        sys.stderr.flush()
    except BaseException:
        pass


def main(argv=None):
    """Run the meter with the arguments (without the program name); return the exit code."""
    try:
        if argv is None:
            argv = sys.argv[1:]
        try:
            return _run(argv)
        except _Stop as stop:
            _complain(stop.text)
            return stop.code
    except BaseException as error:
        _complain("shared_meter: internal error (%s)" % type(error).__name__)
        return 70


if __name__ == "__main__":
    _code = main(sys.argv[1:])
    for _stream in (sys.stdout, sys.stderr):
        try:
            _stream.flush()
        except BaseException:
            try:
                _stream.close()
            except BaseException:
                pass
    sys.exit(_code)
