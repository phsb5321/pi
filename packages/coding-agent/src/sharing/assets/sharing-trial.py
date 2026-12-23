#!/usr/bin/env python3
"""Sharing trial: design a paired trial of a sharing change, analyze its trace and answer
``accepted``, ``rejected`` or ``undecided``.

What a trial is
---------------
A sharing change turns a private copy per seat into one copy shared by many seats, or one
computation reused by many seats.  The claim to prove: with the change, N seats that do the same
scripted workload on the same machine use less memory and less CPU, by at least a declared amount,
without doing less work.

A trial is a list of blocks.  A block is two periods, one ``without`` and one ``with`` sharing,
each with the same N seats and the same workload.  The order of the two periods alternates from
block to block, so that whatever the first period of a block gains or loses is spread over both
arms.  Within a period every member (a seat, or a helper process of the sharing mechanism) is
sampled several times: its memory (``pss_kib``, Pss plus SwapPss in kB, so that pages pushed to
swap are not counted as saved) and its cumulative CPU-seconds (``cpu_s``).  The ratio of a metric
is its total with sharing over its total without; the saving is 1 minus the ratio.

The lines to beat are declared in a design before the trial starts.  The analysis gives, per
declared metric, an interval for the ratio (studentized bootstrap, resampled within each order of
the periods) and compares it with the acceptance line.  A detector of three exact tests per metric
looks for what would make the interval untrustworthy: an effect of the order of the periods, a
drift of the level over the trial, a drift of the effect over the trial.

The answer
----------
``accepted``   every declared interval lies below its acceptance line, the detector flags nothing
               and every seat did its work
``rejected``   no interval crosses its line, the detector flags nothing, and at least one interval
               lies above its line: the declared saving is not reached
``undecided``  anything else; the reasons name what stands in the way

Commands
--------
Every error ends in one line ``error: ...`` on stderr, nothing on stdout, exit code 2.  Every
number of a result is finite: an input for which a result would hold infinity or NaN is an error.

``design --seats N [--pss-min-saving X --pss-expected-saving X] [--cpu-min-saving X
--cpu-expected-saving X] [--KEY VALUE ...] [--out FILE]``
    Needs the number of seats and, for at least one metric, the smallest saving to prove and the
    saving the trial is sized for.  One option per other key of ``design()``, the underscores
    written as hyphens (``--pss-noise``, ``--confidence-pct``, ``--min-blocks`` ...).  Prints the
    design as JSON, or writes it to FILE.  Exit code 0.  The number of blocks follows from the
    noise: take ``--pss-noise`` and ``--cpu-noise`` from the ``NOISE`` lines of the report of a
    pilot, because a design sized with too little noise misses its power.  A design whose order
    test could never flag (two metrics, ``--detector-alpha-pct 1`` and 12 blocks) is refused.

``analyze --design FILE --trace FILE [--out FILE] [--report FILE]``
    Needs a design and a trace (JSON Lines, one sample row per line, empty lines skipped).  Prints
    the result of ``analyze()`` as JSON, or writes it to ``--out``; ``--report`` also writes a
    Markdown report for a reader.  Exit code 0 for every verdict.  For a finished trial the report
    holds one line ``NOISE <metric>: <noise observed>`` per declared metric: the number to give
    to ``design`` as ``--<metric>-noise`` when the next trial is sized.

``synth --design FILE [--setting FILE] [--seed N] --out FILE [--truth FILE]``
    Needs a design.  Writes the trace of a synthetic workload (``--setting``: a JSON object of
    ``synth()`` settings, default ``{}``; ``--seed`` default 1) and, with ``--truth``, the true
    ratios of that setting as JSON.  Prints nothing.  Exit code 0.

``validate [--quick | --all | --only NAME] [--settings FILE] [--trials N] [--out FILE]``
    Needs a settings file (default ``SETTINGS.json`` next to this program).  Runs many synthetic
    trials per setting and prints one line per setting: name, blocks, the shares of accepted,
    rejected and undecided trials, the share of trials flagged by the detector, the limit and
    ``ok`` or ``OUTSIDE``.  The last line is ``VALIDATION: <ok>/<settings> within the limit``.
    Exit code 0 when every setting that ran is within its limit, otherwise 1.
    The settings file is checked as a whole before any setting runs, also its settings that
    ``--quick`` or ``--only`` leave out: an error found there leaves nothing on stdout.  The line
    of a setting is printed when the setting has run: when a later setting ends in an error, the
    lines already printed stay.

``sample --design FILE --block B --arm ARM --pids FILE --out FILE [--work FILE]``
    Needs a design, the block and arm of the period to measure and a text file with one line
    ``PID MEMBER [ROLE]`` per member.  Takes ``samples`` samples, ``interval_s`` seconds apart,
    of ``/proc/PID/smaps_rollup`` and ``/proc/PID/stat`` and appends the rows of that period to
    the trace.  It only reads: it starts and signals no process.  Prints nothing.  Exit code 0
    when every seat has all its samples, otherwise 1 with one line ``incomplete: ...`` on stderr.

A real trial is: ``design`` once; for every block of the schedule, in order, ``sample`` once per
period while the seats run the workload; ``analyze`` at any time (an unfinished trial answers
``undecided`` with ``trial_incomplete``).

Python 3.12, standard library only.  Importing this file has no side effect.
"""

import hashlib
import json
import math
import os
import random
import re
import sys
import time
from math import exp, fsum, log, sqrt
from statistics import NormalDist

KIND = "sharing-trial-design"
ARMS = ("without", "with")
ORDERS = ("without-with", "with-without")
METRICS = ("pss", "cpu")
FIELDS = {"pss": "pss_mib", "cpu": "cpu_s"}
TESTS = ("order", "level_drift", "effect_drift")
MAX_ROWS = 1000000
MAX_SEED = 4294967295
MAX_WORK_UNITS = 1000000000000

_INF = math.inf
_MISSING = object()
_WITHOUT_FIRST, _WITH_FIRST = ORDERS


# ----------------------------------------------------------------------------------------------
# Small helpers
# ----------------------------------------------------------------------------------------------

def _is_integer(value):
    """True for an int that is not a bool."""
    return isinstance(value, int) and not isinstance(value, bool)


def _is_number(value):
    """True for an int, or a finite float, that is not a bool."""
    if isinstance(value, bool):
        return False
    if isinstance(value, int):
        return True
    return isinstance(value, float) and -_INF < value < _INF


def _require_finite(value, what):
    """Raise ValueError when a float anywhere in an output is NaN or infinite (CONTRACT.md, rule R2)."""
    if isinstance(value, float):
        if not -_INF < value < _INF:
            raise ValueError(f"{what}: the arithmetic gives no finite number for this input")
    elif isinstance(value, dict):
        for item in value.values():
            _require_finite(item, what)
    elif isinstance(value, list):
        for item in value:
            _require_finite(item, what)


# ----------------------------------------------------------------------------------------------
# Function 1: design
# ----------------------------------------------------------------------------------------------

_PARAM_ORDER = (
    "seats", "pss_min_saving", "pss_expected_saving", "pss_noise", "cpu_min_saving",
    "cpu_expected_saving", "cpu_noise", "confidence_pct", "power", "detector_alpha_pct", "min_blocks",
    "max_blocks", "samples", "warmup", "interval_s", "resamples", "seed", "first", "work_units")
_PARAM_KEYS = frozenset(_PARAM_ORDER)
_INTEGER_PARAMS = frozenset((
    "seats", "confidence_pct", "detector_alpha_pct", "min_blocks", "max_blocks", "samples", "warmup",
    "resamples", "seed", "work_units"))
_DEFAULT_NOISE = {"pss": 0.03, "cpu": 0.10}


def _integer_param(params, key, low, high, default=_MISSING):
    """The integer parameter ``key`` within low .. high, or its default when the key is left out."""
    if key not in params:
        if default is _MISSING:
            raise ValueError(f"{key} is required")
        return default
    value = params[key]
    if not _is_integer(value) or not low <= value <= high:
        raise ValueError(f"{key} must be an integer from {low} to {high}")
    return value


def design(params):
    """Size a trial and fix its rules before it starts.

    ``params`` is a dict; unknown keys are invalid.  ``seats`` (2 to 4096) is required.  A metric
    (``pss`` for memory, ``cpu`` for CPU) is declared by giving ``<metric>_min_saving``, the
    smallest saving to prove (above -1, below 1; negative: an increase that is tolerated), together
    with ``<metric>_expected_saving``, the saving the trial is sized for (above the min saving,
    below 1).  Optional: ``<metric>_noise`` (standard deviation of the ratio of one block, relative
    to the ratio; 0.03 for pss, 0.10 for cpu; better the ``noise_observed`` of a pilot, the
    ``NOISE`` line of its report), ``confidence_pct`` (95 or 99), ``power`` (0.5 to
    0.9), ``detector_alpha_pct`` (1 to 10), ``min_blocks`` and ``max_blocks`` (even, 12 to 60),
    ``samples`` (2 to 1000), ``warmup`` (first samples left out of the memory mean), ``interval_s``,
    ``resamples``, ``seed``, ``first`` (arm of the first period of block 1), ``work_units`` (work
    each seat must complete in a period).

    Returns the design: the number of blocks, the schedule of the orders, the acceptance line of
    each declared metric (``1 - min_saving``) and a lower bound of the power of the trial.
    The blocks are sized for half of the misses that ``power`` and ``detector_alpha_pct`` allow:
    the other half stays in reserve, because a trial sized without it falls short of its
    planned power (CONTRACT.md, rule R8).
    Raises ValueError for invalid parameters, also when the trial would need more than
    ``max_blocks`` blocks, and when the order test of the detector could never flag with the
    blocks of the design (CONTRACT.md, rule R6: two metrics, ``detector_alpha_pct`` 1, 12 blocks).
    """
    if not isinstance(params, dict):
        raise ValueError("the parameters of a design must be an object")
    for key in params:
        if key not in _PARAM_KEYS:
            raise ValueError(f"unknown parameter {key!r}")
    seats = _integer_param(params, "seats", 2, 4096)
    declared = []
    for metric in METRICS:
        key_min, key_expected, key_noise = metric + "_min_saving", metric + "_expected_saving", metric + "_noise"
        if key_min not in params:
            if key_expected in params or key_noise in params:
                raise ValueError(f"{metric} is not declared: give {key_min} or leave out its other keys")
            continue
        low = params[key_min]
        if not _is_number(low) or not -1 < low < 1:
            raise ValueError(f"{key_min} must be a number above -1 and below 1")
        if key_expected not in params:
            raise ValueError(f"{key_expected} is required when {key_min} is given")
        expected = params[key_expected]
        if not _is_number(expected) or not low < expected < 1:
            raise ValueError(f"{key_expected} must be a number above {key_min} and below 1")
        noise = params.get(key_noise, _DEFAULT_NOISE[metric])
        if not _is_number(noise) or not 0 < noise <= 1:
            raise ValueError(f"{key_noise} must be a number above 0 and at most 1")
        declared.append((metric, low, expected, noise))
    if not declared:
        raise ValueError("no metric is declared: give pss_min_saving or cpu_min_saving")
    confidence = _integer_param(params, "confidence_pct", 95, 99, 95)
    if confidence not in (95, 99):
        raise ValueError("confidence_pct must be 95 or 99")
    power = params.get("power", 0.80)
    if not _is_number(power) or not 0.5 <= power <= 0.9:
        raise ValueError("power must be a number from 0.5 to 0.9")
    alpha_pct = _integer_param(params, "detector_alpha_pct", 1, 10, 4)
    min_blocks = _integer_param(params, "min_blocks", 12, 60, 16)
    if min_blocks % 2:
        raise ValueError("min_blocks must be even")
    max_blocks = _integer_param(params, "max_blocks", min_blocks, 60, 60)
    if max_blocks % 2:
        raise ValueError("max_blocks must be even")
    samples = _integer_param(params, "samples", 2, 1000, 10)
    warmup = _integer_param(params, "warmup", 0, samples - 1, min(2, samples - 1))
    interval = params.get("interval_s", 2.0)
    if not _is_number(interval) or not interval > 0:
        raise ValueError("interval_s must be a number above 0")
    resamples = _integer_param(params, "resamples", 399, 99999, 1999)
    if (resamples + 1) * (100 - confidence) % 200:
        raise ValueError("(resamples + 1) * (100 - confidence_pct) must be a multiple of 200")
    seed = _integer_param(params, "seed", 0, MAX_SEED, 20261222)
    first = params.get("first", "without")
    if not isinstance(first, str) or first not in ARMS:
        raise ValueError("first must be 'without' or 'with'")
    work_units = _integer_param(params, "work_units", 1, MAX_WORK_UNITS, None)

    count = len(declared)
    try:
        alpha = alpha_pct / 100
        if not 1 - power - alpha > 0:
            raise ValueError("1 - power - detector_alpha_pct / 100 must be above 0")
        # CONTRACT.md, rule R8: half of the allowed misses stay in reserve, hence 2 * count.
        share = 1 - (1 - power - alpha) / (2 * count)
        normal = NormalDist()
        zc = normal.inv_cdf(1 - (100 - confidence) / 200)
        zp = normal.inv_cdf(share)
        blocks = min_blocks
        sized = []
        for metric, low, expected, noise in declared:
            line = 1 - low
            r1 = 1 - expected
            root = (zc + zp) * noise * r1 / (line - r1)
            need = root * root + zc * zc / 2
            if not need < 1000000000:
                raise ValueError(f"{metric}: the trial would need too many blocks to count")
            needed = math.ceil(need)
            if needed % 2:
                needed += 1
            blocks = max(blocks, needed)
            sized.append((metric, low, expected, noise, line, r1, needed))
        if blocks > max_blocks:
            raise ValueError(f"the trial needs {blocks} blocks, more than max_blocks = {max_blocks}")
        # CONTRACT.md, rule R6: the order test must be able to flag.  Its smallest p is 2 / subsets;
        # above the threshold of one test the detector would be silent on order effects.
        subsets = math.comb(blocks, blocks // 2)
        if 200 * 3 * count > alpha_pct * subsets:
            raise ValueError(f"with {blocks} blocks the order test of the detector could never flag: its smallest "
                             f"p, 2 / {subsets}, lies above {alpha_pct}% / {3 * count} tests; give a larger "
                             "min_blocks or detector_alpha_pct (CONTRACT.md, rule R6)")
        metrics = {}
        shortfalls = []
        for metric, low, expected, noise, line, r1, needed in sized:
            bound = normal.cdf((line - r1) * sqrt(blocks) / (noise * r1) - zc)
            shortfalls.append(1 - bound)
            metrics[metric] = {"min_saving": float(low), "line": float(line), "expected_saving": float(expected),
                               "noise": float(noise), "blocks_needed": needed, "power_bound": bound}
        power_bound = max(0.0, 1 - fsum(shortfalls) - alpha)
        other = "with" if first == "without" else "without"
        schedule = [first + "-" + other if number % 2 else other + "-" + first for number in range(1, blocks + 1)]
        made = {
            "kind": KIND, "version": 1, "seats": seats, "blocks": blocks, "schedule": schedule,
            "samples": samples, "warmup": warmup, "interval_s": float(interval), "confidence_pct": confidence,
            "resamples": resamples, "tail": (resamples + 1) * (100 - confidence) // 200, "seed": seed,
            "power": float(power), "detector_alpha_pct": alpha_pct, "tests": 3 * count,
            "min_blocks": min_blocks, "max_blocks": max_blocks, "first": first, "work_units": work_units,
            "metrics": metrics, "power_bound": power_bound}
    except ArithmeticError as exc:
        raise ValueError(f"the design cannot be computed: {exc}") from None
    _require_finite(made, "design")
    return made


# ----------------------------------------------------------------------------------------------
# A design as an input of the other functions
# ----------------------------------------------------------------------------------------------

class _Design:
    """The values the other functions read from a design, validated."""

    __slots__ = ("seats", "blocks", "orders", "samples", "warmup", "confidence", "resamples", "tail", "seed",
                 "alpha_pct", "lines", "work_units")


def _design_integer(made, key, low, high):
    value = made.get(key)
    if not _is_integer(value) or not low <= value <= high:
        raise ValueError(f"design: {key} must be an integer from {low} to {high}")
    return value


def _read_design(made):
    """Validate a design (possibly written by hand) and return its values; other keys are ignored."""
    if not isinstance(made, dict):
        raise ValueError("design: must be an object")
    kind = made.get("kind")
    if not isinstance(kind, str) or kind != KIND:
        raise ValueError(f"design: kind must be {KIND!r}")
    version = made.get("version")
    if not _is_integer(version) or version != 1:
        raise ValueError("design: version must be the integer 1")
    view = _Design()
    view.seats = _design_integer(made, "seats", 2, 4096)
    view.blocks = _design_integer(made, "blocks", 4, 60)
    schedule = made.get("schedule")
    if not isinstance(schedule, list) or len(schedule) != view.blocks:
        raise ValueError("design: schedule must be a list with one order per block")
    orders = []
    for order in schedule:
        if isinstance(order, str) and order == _WITHOUT_FIRST:
            orders.append(_WITHOUT_FIRST)
        elif isinstance(order, str) and order == _WITH_FIRST:
            orders.append(_WITH_FIRST)
        else:
            raise ValueError("design: an order of the schedule must be 'without-with' or 'with-without'")
    if orders.count(_WITHOUT_FIRST) < 2 or orders.count(_WITH_FIRST) < 2:
        raise ValueError("design: each order must be in at least 2 blocks of the schedule")
    view.orders = orders
    view.samples = _design_integer(made, "samples", 2, 1000)
    view.warmup = _design_integer(made, "warmup", 0, view.samples - 1)
    view.confidence = _design_integer(made, "confidence_pct", 95, 99)
    if view.confidence not in (95, 99):
        raise ValueError("design: confidence_pct must be 95 or 99")
    view.resamples = _design_integer(made, "resamples", 399, 99999)
    tail = made.get("tail")
    if not _is_integer(tail) or tail * 200 != (view.resamples + 1) * (100 - view.confidence):
        raise ValueError("design: tail must be (resamples + 1) * (100 - confidence_pct) / 200")
    view.tail = tail
    view.seed = _design_integer(made, "seed", 0, MAX_SEED)
    view.alpha_pct = _design_integer(made, "detector_alpha_pct", 1, 10)
    metrics = made.get("metrics")
    if not isinstance(metrics, dict) or not metrics:
        raise ValueError("design: metrics must be an object that declares pss, cpu or both")
    for key in metrics:
        if key not in METRICS:
            raise ValueError(f"design: unknown metric {key!r}")
    lines = {}
    for metric in METRICS:
        if metric in metrics:
            entry = metrics[metric]
            line = entry.get("line") if isinstance(entry, dict) else None
            if not _is_number(line) or not 0 < line < 2:
                raise ValueError(f"design: the line of {metric} must be a number above 0 and below 2")
            lines[metric] = line
    view.lines = lines
    work_units = made.get("work_units")
    if work_units is not None and (not _is_integer(work_units) or not 1 <= work_units <= MAX_WORK_UNITS):
        raise ValueError(f"design: work_units must be left out, null or an integer from 1 to {MAX_WORK_UNITS}")
    view.work_units = work_units
    return view


def _design_sha256(made):
    """SHA-256 of the canonical JSON of a design, so that a result names the rules it was judged by."""
    try:
        text = json.dumps(made, sort_keys=True, separators=(",", ":"), ensure_ascii=True, allow_nan=False)
        return hashlib.sha256(text.encode("ascii")).hexdigest()
    except (TypeError, ValueError, RecursionError) as exc:
        raise ValueError(f"design: cannot be written as JSON: {exc}") from None


# ----------------------------------------------------------------------------------------------
# Function 2: aggregate
# ----------------------------------------------------------------------------------------------

def aggregate(design, rows):
    """Turn the sample rows of a trace into the totals of each complete block.

    ``design`` is a design, ``rows`` a list of at most 1,000,000 dicts with ``block``, ``arm``,
    ``period``, ``member``, ``sample``, ``pss_kib``, ``cpu_s`` and optionally ``role`` (``seat`` or
    ``helper``, default ``seat``) and ``work_done``.  A period is complete when it has exactly
    ``seats`` seats with all their samples; only the last period present may be incomplete (it is
    the one in progress and is left out).

    Returns ``{"blocks": [...], "blocks_complete": k, "work_incomplete": [...]}``: per complete block
    the memory total (MiB, mean over the samples after warm-up) and the CPU total (CPU-seconds
    spent within the period) of both arms, and the seats that did less than ``work_units``.
    Raises ValueError for an invalid design or trace.
    """
    view = _read_design(design)
    if not isinstance(rows, list):
        raise ValueError("rows must be a list")
    if len(rows) > MAX_ROWS:
        raise ValueError(f"rows: more than {MAX_ROWS} rows")
    try:
        return _aggregate(view, rows)
    except ArithmeticError as exc:
        raise ValueError(f"the totals cannot be computed: {exc}") from None


def _aggregate(view, rows):
    blocks, seats, samples, warmup, work_units = view.blocks, view.seats, view.samples, view.warmup, view.work_units
    last = samples - 1
    # periods[block - 1][side]: the period in which the schedule runs arm number `side` in that block
    periods = [(1, 2) if order == _WITHOUT_FIRST else (2, 1) for order in view.orders]
    # cells[2 * (block - 1) + (period - 1)]: the cells in the order in which they run.  A cell is
    # (members, memory values after warm-up); a member is [is a seat, cpu by sample, rows, work done].
    cells = [None] * (2 * blocks)
    index = 0
    for row in rows:
        index += 1
        if not isinstance(row, dict):
            raise ValueError(f"row {index}: must be an object")
        try:
            block = row["block"]
            arm = row["arm"]
            period = row["period"]
            member = row["member"]
            sample = row["sample"]
            pss = row["pss_kib"]
            cpu = row["cpu_s"]
        except KeyError as exc:
            raise ValueError(f"row {index}: {exc.args[0]} is missing") from None
        kind = type(block)
        if (kind is not int and (kind is bool or not isinstance(block, int))) or not 1 <= block <= blocks:
            raise ValueError(f"row {index}: block must be an integer from 1 to {blocks}")
        if arm == "without":
            side = 0
        elif arm == "with":
            side = 1
        else:
            raise ValueError(f"row {index}: arm must be 'without' or 'with'")
        kind = type(period)
        if (kind is not int and (kind is bool or not isinstance(period, int))) or period != periods[block - 1][side]:
            raise ValueError(f"row {index}: period must be the period (1 or 2) in which the schedule runs "
                             f"arm {arm!r} in block {block}")
        if (type(member) is not str and not isinstance(member, str)) or not member:
            raise ValueError(f"row {index}: member must be a string that is not empty")
        role = row.get("role", "seat")
        if role == "seat":
            seat = True
        elif role == "helper":
            seat = False
        else:
            raise ValueError(f"row {index}: role must be 'seat' or 'helper'")
        kind = type(sample)
        if (kind is not int and (kind is bool or not isinstance(sample, int))) or not 0 <= sample <= last:
            raise ValueError(f"row {index}: sample must be an integer from 0 to {last}")
        kind = type(pss)
        if kind is float:
            if not 0.0 <= pss < _INF:
                raise ValueError(f"row {index}: pss_kib must be a number >= 0")
        elif kind is int:
            if pss < 0:
                raise ValueError(f"row {index}: pss_kib must be a number >= 0")
        elif not _is_number(pss) or pss < 0:
            raise ValueError(f"row {index}: pss_kib must be a number >= 0")
        kind = type(cpu)
        if kind is float:
            if not 0.0 <= cpu < _INF:
                raise ValueError(f"row {index}: cpu_s must be a number >= 0")
        elif kind is int:
            if cpu < 0:
                raise ValueError(f"row {index}: cpu_s must be a number >= 0")
        elif not _is_number(cpu) or cpu < 0:
            raise ValueError(f"row {index}: cpu_s must be a number >= 0")
        work = row.get("work_done", _MISSING)
        if work is not _MISSING and (not _is_number(work) or work < 0):
            raise ValueError(f"row {index}: work_done must be a number >= 0")
        slot = 2 * block - 3 + period
        cell = cells[slot]
        if cell is None:
            cell = cells[slot] = ({}, [])
        entry = cell[0].get(member)
        if entry is None:
            entry = cell[0][member] = [seat, [None] * samples, 0, _MISSING]
        elif entry[0] is not seat:
            raise ValueError(f"row {index}: member {member!r} has two roles in block {block} arm {arm!r}")
        readings = entry[1]
        if readings[sample] is not None:
            raise ValueError(f"row {index}: member {member!r} has sample {sample} twice in block {block} arm {arm!r}")
        readings[sample] = cpu
        entry[2] += 1
        if sample >= warmup:
            cell[1].append(pss)
        if sample == last and work is not _MISSING:
            entry[3] = work

    # The cells present must be a prefix of the order in which they run.
    present = 0
    while present < len(cells) and cells[present] is not None:
        present += 1
    for slot in range(present, len(cells)):
        if cells[slot] is not None:
            raise ValueError(f"the trace skips a period: block {slot // 2 + 1} period {slot % 2 + 1} has rows, "
                             f"block {present // 2 + 1} period {present % 2 + 1} has none")

    # Validate every cell present; keep what the totals of the complete ones need.
    complete_cells = []
    for slot in range(present):
        members, memory = cells[slot]
        where = f"block {slot // 2 + 1} period {slot % 2 + 1}"
        seat_names = [name for name, entry in members.items() if entry[0]]
        if len(seat_names) > seats:
            raise ValueError(f"{where}: {len(seat_names)} seats, the design has {seats}")
        complete = len(seat_names) == seats
        if complete:
            for name in seat_names:
                if members[name][2] != samples:
                    complete = False
                    break
        if not complete and slot != present - 1:
            raise ValueError(f"{where}: not every one of {seats} seats has all {samples} samples, "
                             "and a later period has rows")
        spans = []
        for name, entry in members.items():
            first = previous = None
            for value in entry[1]:
                if value is not None:
                    if previous is None:
                        first = value
                    elif value < previous:
                        raise ValueError(f"{where}: cpu_s of member {name!r} falls from one sample to the next")
                    previous = value
            spans.append((first, previous))
        if not complete:
            break
        if work_units is not None:
            for name in seat_names:
                if members[name][3] is _MISSING:
                    raise ValueError(f"{where}: seat {name!r} has no work_done in its row of sample {last}")
        complete_cells.append((members, seat_names, memory, spans))

    # Totals of the complete cells.
    declared_pss = "pss" in view.lines
    declared_cpu = "cpu" in view.lines
    divisor = samples - warmup
    totals = []
    for slot, (members, seat_names, memory, spans) in enumerate(complete_cells):
        pss_mib = fsum(memory) / divisor / 1024
        cpu_s = fsum([final - first for first, final in spans])
        if (declared_pss and not pss_mib > 0) or (declared_cpu and not cpu_s > 0):
            raise ValueError(f"block {slot // 2 + 1} period {slot % 2 + 1}: the total of a declared metric "
                             "must be above 0")
        totals.append({"pss_mib": pss_mib, "cpu_s": cpu_s})

    complete_blocks = len(complete_cells) // 2
    out_blocks = []
    work_incomplete = []
    for number in range(1, complete_blocks + 1):
        order = view.orders[number - 1]
        arms = ARMS if order == _WITHOUT_FIRST else (ARMS[1], ARMS[0])
        entry = {"block": number, "order": order}
        for period in (1, 2):
            slot = 2 * number - 3 + period
            entry[arms[period - 1]] = totals[slot]
            if work_units is not None:
                members, seat_names = complete_cells[slot][0], complete_cells[slot][1]
                for name in sorted(seat_names):
                    done = members[name][3]
                    if done < work_units:
                        work_incomplete.append({"block": number, "arm": arms[period - 1], "member": name,
                                                "done": done})
        out_blocks.append({"block": number, "order": order, "without": entry["without"], "with": entry["with"]})
    return {"blocks": out_blocks, "blocks_complete": complete_blocks, "work_incomplete": work_incomplete}


# ----------------------------------------------------------------------------------------------
# Function 3: analyze_blocks
# ----------------------------------------------------------------------------------------------

def _estimate(a1, b1, i1, a2, b2, i2):
    """The function E: ratio and standard error from the pairs (A, B) of the two orders.

    ``a1, b1`` are the values without and with of the blocks that ran without sharing first,
    ``i1`` the positions to use (all of them for the estimate, a resample for the bootstrap);
    ``a2, b2, i2`` the same for the blocks that ran with sharing first.  The ratio is the mean
    with over the mean without, each the mean of the two order means, so that both orders weigh
    the same.  Returns (R, se, Abar, Bbar, v1, v2).
    """
    n1 = len(i1)
    n2 = len(i2)
    abar = (fsum(map(a1.__getitem__, i1)) / n1 + fsum(map(a2.__getitem__, i2)) / n2) / 2
    bbar = (fsum(map(b1.__getitem__, i1)) / n1 + fsum(map(b2.__getitem__, i2)) / n2) / 2
    r = bbar / abar
    z = [b1[i] - r * a1[i] for i in i1]
    mz = fsum(z) / n1
    v1 = fsum([(d := x - mz) * d for x in z]) / (n1 - 1)
    z = [b2[i] - r * a2[i] for i in i2]
    mz = fsum(z) / n2
    v2 = fsum([(d := x - mz) * d for x in z]) / (n2 - 1)
    se = sqrt((v1 / n1 + v2 / n2) / 4) / abar
    return r, se, abar, bbar, v1, v2


_ORDER_NULL = {}
_DRIFT_NULL = {}


def _tail_counts(by_deviation):
    """counts[d] = the number of outcomes whose deviation is at least d, for d = 0 .. largest + 1."""
    largest = max(by_deviation)
    counts = [0] * (largest + 2)
    running = 0
    for deviation in range(largest, -1, -1):
        running += by_deviation.get(deviation, 0)
        counts[deviation] = running
    return counts


def _order_null(n, n1):
    """Exact null distribution of the order test, computed once per (n, n1).

    Counts the subsets of size n1 of {1, ..., n} by their sum s and returns (counts, subsets):
    counts[d] subsets have abs(2 * s - n1 * (n + 1)) >= d.
    """
    key = (n, n1)
    found = _ORDER_NULL.get(key)
    if found is None:
        # One polynomial in x per subset size, the coefficient of x to the s counting the subsets
        # with sum s.  A polynomial is packed into one integer, `width` bits per coefficient; no
        # coefficient reaches 2 to the n, so none spills into its neighbour.
        width = 8 * ((n + 7) // 8)
        size = width // 8
        packed = [1] + [0] * n1
        for value in range(1, n + 1):
            shift = width * value
            for chosen in range(min(value, n1), 0, -1):
                packed[chosen] += packed[chosen - 1] << shift
        largest = n1 * (2 * n - n1 + 1) // 2
        data = packed[n1].to_bytes(size * (largest + 1), "little")
        centre = n1 * (n + 1)
        by_deviation = {}
        for total in range(n1 * (n1 + 1) // 2, largest + 1):
            ways = int.from_bytes(data[size * total:size * (total + 1)], "little")
            if ways:
                deviation = abs(2 * total - centre)
                by_deviation[deviation] = by_deviation.get(deviation, 0) + ways
        found = _ORDER_NULL[key] = (_tail_counts(by_deviation), math.comb(n, n1))
    return found


def _drift_null(sizes):
    """Exact null distribution of a drift test, computed once per tuple of group sizes.

    Counts the arrangements of independent random orders of the given sizes by their total
    number k of inversions and returns (counts, arrangements): counts[d] arrangements have
    abs(most - 2 * k) >= d, with `most` the largest possible number of inversions.
    """
    found = _DRIFT_NULL.get(sizes)
    if found is None:
        ways = [1]
        for size in sizes:
            for width in range(2, size + 1):
                # multiply by 1 + x + ... + x to the (width - 1): a moving sum of `width` coefficients
                have = len(ways)
                longer = []
                running = 0
                for k in range(have + width - 1):
                    if k < have:
                        running += ways[k]
                    if k >= width:
                        running -= ways[k - width]
                    longer.append(running)
                ways = longer
        most = len(ways) - 1
        by_deviation = {}
        for k, number in enumerate(ways):
            deviation = abs(most - 2 * k)
            by_deviation[deviation] = by_deviation.get(deviation, 0) + number
        found = _DRIFT_NULL[sizes] = (_tail_counts(by_deviation), sum(ways))
    return found


def _signs(values):
    """The sum over all pairs i < j of the sign (-1, 0 or 1) of values[j] - values[i]."""
    total = 0
    for i in range(len(values) - 1):
        first = values[i]
        for later in values[i + 1:]:
            difference = later - first
            if difference > 0:
                total += 1
            elif difference < 0:
                total -= 1
    return total


def _read_blocks(view, blocks):
    """Validate the blocks given to analyze_blocks; return per declared metric its values (without, with)."""
    if not isinstance(blocks, list):
        raise ValueError("blocks must be a list")
    if len(blocks) > view.blocks:
        raise ValueError(f"blocks: {len(blocks)} entries, the design plans {view.blocks}")
    fields = [FIELDS[metric] for metric in view.lines]
    values = [([], []) for _ in fields]
    for number, entry in enumerate(blocks, 1):
        if not isinstance(entry, dict):
            raise ValueError(f"blocks: entry {number} must be an object")
        block = entry.get("block")
        if not _is_integer(block) or block != number:
            raise ValueError(f"blocks: entry {number} must have block {number}")
        order = entry.get("order")
        if not isinstance(order, str) or order != view.orders[number - 1]:
            raise ValueError(f"blocks: entry {number} must have the order {view.orders[number - 1]!r} of the schedule")
        for side, arm in enumerate(ARMS):
            totals = entry.get(arm)
            if not isinstance(totals, dict):
                raise ValueError(f"blocks: entry {number} must have an object {arm!r}")
            for position, field in enumerate(fields):
                value = totals.get(field)
                if not _is_number(value) or not value > 0:
                    raise ValueError(f"blocks: entry {number}: {field} {arm} must be a number above 0")
                values[position][side].append(value)
    return values


def analyze_blocks(design, blocks):
    """Judge a trial from the totals of its blocks.

    ``design`` is a design, ``blocks`` a list in the form of ``aggregate(...)["blocks"]``.  With
    fewer blocks than planned the answer is ``undecided`` with the reason ``trial_incomplete``.
    Otherwise, per declared metric: the ratio with/without, its interval (studentized bootstrap
    with the seed of the design) and a verdict against the acceptance line; and the detector, three
    exact tests per metric for an order effect, a drift of the level and a drift of the effect.

    Returns the verdict of the trial (``accepted``, ``rejected``, ``undecided``) with its reasons,
    the estimates and the detector tests.  Raises ValueError for invalid input and for values the
    arithmetic cannot evaluate: every float of the result is finite (CONTRACT.md, rule R2), and so
    are the ratio and the standard error of every resample (CONTRACT.md, rule R3) and the ratio
    with/without and the total of every block (CONTRACT.md, rule R4).
    """
    view = _read_design(design)
    values = _read_blocks(view, blocks)
    digest = _design_sha256(design)
    planned = view.blocks
    if len(blocks) < planned:
        return {"verdict": "undecided", "reasons": ["trial_incomplete"], "blocks_used": len(blocks),
                "blocks_planned": planned, "design_sha256": digest, "metrics": None, "detector": None}
    try:
        result = _analyze_blocks(view, values, digest)
    except ArithmeticError as exc:
        raise ValueError(f"the analysis cannot be computed: {exc}") from None
    _require_finite(result, "analysis")
    return result


def _analyze_blocks(view, values, digest):
    n = view.blocks
    group1 = [position for position, order in enumerate(view.orders) if order == _WITHOUT_FIRST]
    group2 = [position for position, order in enumerate(view.orders) if order == _WITH_FIRST]
    n1 = len(group1)
    n2 = len(group2)
    all1 = range(n1)
    all2 = range(n2)

    # Estimates.
    data = []
    for position, metric in enumerate(view.lines):
        a = [float(value) for value in values[position][0]]
        b = [float(value) for value in values[position][1]]
        a1 = [a[i] for i in group1]
        b1 = [b[i] for i in group1]
        a2 = [a[i] for i in group2]
        b2 = [b[i] for i in group2]
        r, se, abar, bbar, v1, v2 = _estimate(a1, b1, all1, a2, b2, all2)
        if not (-_INF < r < _INF and -_INF < se < _INF):
            raise ValueError(f"{metric}: ratio and standard error must be finite")
        data.append([metric, a, b, a1, b1, a2, b2, r, se, abar, bbar, sqrt((v1 + v2) / 2) / bbar, []])

    # Studentized bootstrap, resampled within each order; the same draws serve every metric.
    active = [(item[3], item[4], item[5], item[6], item[7], item[12].append) for item in data if item[8] > 0]
    if active:
        draw = random.Random(view.seed).random
        for _ in range(view.resamples):
            i1 = [int(draw() * n1) for _ in all1]
            i2 = [int(draw() * n2) for _ in all2]
            for a1, b1, a2, b2, r, keep in active:
                r_star, se_star, _, _, _, _ = _estimate(a1, b1, i1, a2, b2, i2)
                # CONTRACT.md, rule R3: a resample whose ratio or standard error is not finite is invalid.
                if not (-_INF < r_star < _INF and -_INF < se_star < _INF):
                    raise ValueError("the ratio or the standard error of a resample is not finite")
                if se_star > 0:
                    t = (r_star - r) / se_star
                elif r_star == r:
                    t = 0.0
                elif r_star > r:
                    t = _INF
                else:
                    t = -_INF
                keep(t)

    # Intervals and verdicts of the metrics.
    tail = view.tail
    metrics = {}
    crossing = []
    rejected = []
    for metric, a, b, a1, b1, a2, b2, r, se, abar, bbar, noise, ts in data:
        if se > 0:
            ts.sort()
            q_lo = ts[tail - 1]
            q_hi = ts[len(ts) - tail]
            lower = r - q_hi * se
            upper = r - q_lo * se
            if -_INF < lower < _INF and -_INF < upper < _INF:
                lower = max(0.0, lower)
            else:
                lower = 0.0
                upper = None
        else:
            lower = upper = r
        line = float(view.lines[metric])
        if upper is not None and upper < line:
            verdict = "accepted"
        elif lower > line:
            verdict = "rejected"
            rejected.append(metric + "_interval_above_line")
        else:
            verdict = "undecided"
            crossing.append(metric + "_interval_crosses_line")
        metrics[metric] = {"ratio": r, "saving": 1 - r, "lower": lower, "upper": upper, "line": line,
                           "verdict": verdict, "standard_error": se, "mean_without": abar, "mean_with": bbar,
                           "noise_observed": noise}

    # Detector: three exact tests per declared metric.
    alpha_pct = view.alpha_pct
    family = 3 * len(data)
    tests = []
    flagged = []
    for metric, a, b, a1, b1, a2, b2, r, se, abar, bbar, noise, ts in data:
        ratios = [b[i] / a[i] for i in range(n)]
        levels = [a[i] + b[i] for i in range(n)]
        # CONTRACT.md, rule R4: the ratio and the total of every block must be finite.
        for i in range(n):
            if not (-_INF < ratios[i] < _INF and -_INF < levels[i] < _INF):
                raise ValueError(f"{metric}: the ratio with/without or the total of block {i + 1} is not finite")
        twice_ranks = 0
        for i in group1:
            ratio = ratios[i]
            below = same = 0
            for other in ratios:
                if other < ratio:
                    below += 1
                elif other == ratio:
                    same += 1
            twice_ranks += 2 * below + same + 1
        level_signs = _signs(levels)
        effect_signs = _signs([ratios[i] for i in group1]) + _signs([ratios[i] for i in group2])
        outcomes = (
            ("order", twice_ranks, abs(twice_ranks - n1 * (n + 1)), _order_null(n, n1)),
            ("level_drift", level_signs, abs(level_signs), _drift_null((n,))),
            ("effect_drift", effect_signs, abs(effect_signs), _drift_null((n1, n2))))
        for test, statistic, deviation, (counts, den) in outcomes:
            num = counts[deviation] if deviation < len(counts) else 0
            flag = num * 100 * family <= alpha_pct * den
            tests.append({"metric": metric, "test": test, "statistic": statistic, "p": num / den, "flagged": flag})
            if flag:
                flagged.append(metric + "_" + test)

    reasons = crossing + flagged
    if reasons:
        verdict = "undecided"
    elif not rejected:
        verdict = "accepted"
        reasons = ["intervals_below_lines"]
    else:
        verdict = "rejected"
        reasons = rejected
    return {"verdict": verdict, "reasons": reasons, "blocks_used": n, "blocks_planned": n, "design_sha256": digest,
            "metrics": metrics,
            "detector": {"alpha_pct": alpha_pct, "flagged": bool(flagged), "tests": tests}}


# ----------------------------------------------------------------------------------------------
# Function 4: analyze
# ----------------------------------------------------------------------------------------------

def analyze(doc):
    """Judge a trial from its trace: ``aggregate`` then ``analyze_blocks``.

    ``doc`` is ``{"design": design, "rows": rows}`` and nothing else.  Returns the result of
    ``analyze_blocks`` plus ``work_incomplete``; when a seat did less than its work the verdict is
    ``undecided`` with the reason ``work_incomplete``, whatever the intervals say.
    Raises ValueError for invalid input.
    """
    if not isinstance(doc, dict) or len(doc) != 2 or "design" not in doc or "rows" not in doc:
        raise ValueError("the input of analyze must be an object with exactly the keys design and rows")
    return _analyze(doc["design"], doc["rows"])[0]


def _analyze(made, rows):
    """analyze, returning also the output of aggregate (the report shows the blocks)."""
    aggregated = aggregate(made, rows)
    result = analyze_blocks(made, aggregated["blocks"])
    incomplete = aggregated["work_incomplete"]
    result["work_incomplete"] = list(incomplete)
    if incomplete:
        reasons = result["reasons"] if result["verdict"] == "undecided" else []
        result["verdict"] = "undecided"
        result["reasons"] = reasons + ["work_incomplete"]
    return result, aggregated


# ----------------------------------------------------------------------------------------------
# Functions 5 and 6: truth and synth, the synthetic workload
# ----------------------------------------------------------------------------------------------

# key: (default, lowest, whether the lowest itself is allowed, highest or None)
_SETTING_KEYS = {
    "private_mib": (100.0, 0, False, None),
    "shareable_mib": (60.0, 0, True, None),
    "cow": (0.2, 0, True, 1),
    "helper_mib": (8.0, 0, True, None),
    "outlier_factor": (4.0, 1, True, 1000),
    "work_cpu_s": (3.0, 0, False, None),
    "reuse": (0.5, 0, True, 1),
    "helper_cpu_s": (0.2, 0, True, None),
    "outlier_cpu_factor": (6.0, 1, True, 1000),
    "idle_cpu_s": (0.002, 0, True, None),
    "idle_pss_mib": (0.5, 0, True, None),
    "sd_seat": (0.05, 0, True, 2),
    "sd_outlier": (0.15, 0, True, 2),
    "sd_work": (0.10, 0, True, 2),
    "sd_outlier_work": (0.20, 0, True, 2),
    "sd_block_pss": (0.02, 0, True, 2),
    "sd_period_pss": (0.01, 0, True, 2),
    "sd_block_cpu": (0.03, 0, True, 2),
    "sd_period_cpu": (0.02, 0, True, 2),
    "order_pss": (0.0, -1, True, 1),
    "order_cpu": (0.0, -1, True, 1),
    "level_drift_pss": (0.0, -1, True, 1),
    "level_drift_cpu": (0.0, -1, True, 1),
    "effect_drift_pss": (0.0, -1, True, 1),
    "effect_drift_cpu": (0.0, -1, True, 1),
    "carryover_pss": (0.0, -1, True, 1),
    "carryover_cpu": (0.0, -1, True, 1),
    "outlier_probability": (1.0, 0, True, 1),
}


def _read_setting(setting):
    """Validate a setting of the synthetic workload; return all its values, defaults filled in."""
    if not isinstance(setting, dict):
        raise ValueError("setting: must be an object")
    values = {}
    for key, value in setting.items():
        rule = _SETTING_KEYS.get(key) if isinstance(key, str) else None
        if rule is None:
            raise ValueError(f"setting: unknown key {key!r}")
        _, low, low_allowed, high = rule
        if (not _is_number(value) or value < low or (value == low and not low_allowed)
                or (high is not None and value > high)):
            bound = f"{'at least' if low_allowed else 'above'} {low}" + ("" if high is None else f" and at most {high}")
            raise ValueError(f"setting: {key} must be a number {bound}")
        values[key] = value
    for key, rule in _SETTING_KEYS.items():
        if key not in values:
            values[key] = rule[0]
    return values


def truth(design, setting):
    """The true ratios of the synthetic workload of a setting: what a perfect trial would measure.

    ``design`` is a design (its seats, samples and blocks are used), ``setting`` a dict of numbers
    (every key may be left out; see the table of settings in the contract of this program).
    Returns ``{"pss_ratio", "pss_saving", "cpu_ratio", "cpu_saving"}``: the ratio of the expected
    period totals after warm-up.  A seeded order effect, level drift or carry-over is a fault of
    the measurement and no part of the truth; a drift of the effect is (it multiplies the memory
    and the CPU of the work, not the idle CPU: CONTRACT.md, rule R1).
    Raises ValueError for invalid input, also when a ratio would not be finite.
    """
    view = _read_design(design)
    values = _read_setting(setting)
    try:
        result = _truth(view, values)
    except ArithmeticError as exc:
        raise ValueError(f"the truth cannot be computed: {exc}") from None
    _require_finite(result, "truth")
    return result


def _truth(view, values):
    seats, samples, n = view.seats, view.samples, view.blocks
    private_mib = values["private_mib"]
    shareable_mib = values["shareable_mib"]
    cow = values["cow"]
    helper_mib = values["helper_mib"]
    work_cpu_s = values["work_cpu_s"]
    reuse = values["reuse"]
    helper_cpu_s = values["helper_cpu_s"]
    p = values["outlier_probability"]
    helper = helper_mib > 0 or helper_cpu_s > 0 or reuse > 0

    private = private_mib * (seats + p * (values["outlier_factor"] - 1))
    pss_without = seats * shareable_mib + private
    pss_with = seats * shareable_mib * (cow + (1 - cow) / seats) + private
    if helper:
        pss_with = pss_with + helper_mib
    idle = seats * (samples - 1) * values["idle_cpu_s"]
    extra = p * (values["outlier_cpu_factor"] - 1) * work_cpu_s
    active_without = seats * work_cpu_s + extra
    active_with = seats * work_cpu_s * (1 - reuse) + extra
    if helper:
        active_with = active_with + (reuse * work_cpu_s + helper_cpu_s)
    middle = (n + 1) / 2
    result = {}
    for metric in METRICS:
        drift = values["effect_drift_" + metric]
        factor = fsum([exp(drift * (block - middle)) for block in range(1, n + 1)]) / n
        if metric == "pss":
            ratio = factor * pss_with / pss_without
        else:
            # CONTRACT.md, rule R1: synth keeps idle CPU outside the level of a period, so the drift
            # of the effect multiplies the CPU of the work and not the idle CPU.
            ratio = (factor * active_with + idle) / (active_without + idle)
        result[metric + "_ratio"] = ratio
        result[metric + "_saving"] = 1 - ratio
    return result


def synth(design, setting, seed):
    """The trace of one synthetic trial of a setting, as the rows ``aggregate`` reads.

    ``design`` is a design, ``setting`` a dict of numbers as for ``truth``, ``seed`` an integer
    from 0 to 4294967295.  The same arguments always give the same rows.  Each seat has a private
    heap and pages that sharing maps once; seat 0 can be an outlier; the level of every block and
    period varies; an order effect, drifts and a carry-over can be seeded to see whether the
    detector finds them.  Raises ValueError for invalid input, also when a row would hold a number
    that is not finite.
    """
    view = _read_design(design)
    values = _read_setting(setting)
    if not _is_integer(seed) or not 0 <= seed <= MAX_SEED:
        raise ValueError(f"seed must be an integer from 0 to {MAX_SEED}")
    try:
        return _synth(view, values, seed)
    except ArithmeticError as exc:
        raise ValueError(f"the workload cannot be computed: {exc}") from None


def _synth(view, values, seed):
    seats, samples, warmup, n, work_units = view.seats, view.samples, view.warmup, view.blocks, view.work_units
    private_mib = values["private_mib"]
    shareable_mib = values["shareable_mib"]
    cow = values["cow"]
    helper_mib = values["helper_mib"]
    outlier_factor = values["outlier_factor"]
    work_cpu_s = values["work_cpu_s"]
    reuse = values["reuse"]
    helper_cpu_s = values["helper_cpu_s"]
    outlier_cpu_factor = values["outlier_cpu_factor"]
    idle_cpu_s = values["idle_cpu_s"]
    idle_pss_mib = values["idle_pss_mib"]
    sd_seat = values["sd_seat"]
    sd_outlier = values["sd_outlier"]
    sd_work = values["sd_work"]
    sd_outlier_work = values["sd_outlier_work"]
    sd_block_pss = values["sd_block_pss"]
    sd_period_pss = values["sd_period_pss"]
    sd_block_cpu = values["sd_block_cpu"]
    sd_period_cpu = values["sd_period_cpu"]
    order_pss = values["order_pss"]
    order_cpu = values["order_cpu"]
    level_drift_pss = values["level_drift_pss"]
    level_drift_cpu = values["level_drift_cpu"]
    effect_drift_pss = values["effect_drift_pss"]
    effect_drift_cpu = values["effect_drift_cpu"]
    carryover_pss = values["carryover_pss"]
    carryover_cpu = values["carryover_cpu"]
    outlier_probability = values["outlier_probability"]
    helper = helper_mib > 0 or helper_cpu_s > 0 or reuse > 0

    rng = random.Random(seed)
    gauss = rng.gauss
    uniform = rng.random
    last = samples - 1
    middle = (n + 1) / 2
    digits = len(str(seats - 1))
    names = ["seat-" + str(seat).zfill(digits) for seat in range(seats)]
    ramps = [(sample + 1) / (warmup + 1) if sample < warmup else 1.0 for sample in range(samples)]
    # Parts of the formulas that are the same for every row, each computed as it is written.
    spread_pss = (sd_block_pss * sd_block_pss + sd_period_pss * sd_period_pss) / 2
    spread_cpu = (sd_block_cpu * sd_block_cpu + sd_period_cpu * sd_period_cpu) / 2
    spread_seat = sd_seat * sd_seat / 2
    spread_outlier = sd_outlier * sd_outlier / 2
    spread_work = sd_work * sd_work / 2
    spread_outlier_work = sd_outlier_work * sd_outlier_work / 2
    private_plain = private_mib * 1.0
    private_outlier = private_mib * outlier_factor
    outlier_work = (outlier_cpu_factor - 1) * work_cpu_s
    share_with = shareable_mib * (cow + (1 - cow) / seats)
    left_of_work = 1 - reuse
    helper_work = helper_cpu_s + reuse * work_cpu_s
    idle_scale = -idle_cpu_s

    rows = []
    add = rows.append
    for block in range(1, n + 1):
        zb_pss = gauss(0.0, 1.0)
        zb_cpu = gauss(0.0, 1.0)
        without_first = view.orders[block - 1] == _WITHOUT_FIRST
        for period in (1, 2):
            sharing = without_first == (period == 2)
            arm = "with" if sharing else "without"
            zp_pss = gauss(0.0, 1.0)
            zp_cpu = gauss(0.0, 1.0)
            active = uniform() < outlier_probability
            e = (sd_block_pss * zb_pss + sd_period_pss * zp_pss - spread_pss + order_pss * (period - 1)
                 + level_drift_pss * (2 * (block - 1) + (period - 1)))
            if sharing:
                e = e + effect_drift_pss * (block - middle)
            elif period == 2:
                e = e + carryover_pss
            level_pss = exp(e)
            e = (sd_block_cpu * zb_cpu + sd_period_cpu * zp_cpu - spread_cpu + order_cpu * (period - 1)
                 + level_drift_cpu * (2 * (block - 1) + (period - 1)))
            if sharing:
                e = e + effect_drift_cpu * (block - middle)
            elif period == 2:
                e = e + carryover_cpu
            level_cpu = exp(e)
            share = share_with if sharing else shareable_mib
            for seat in range(seats):
                zs = gauss(0.0, 1.0)
                zw = gauss(0.0, 1.0)
                work = work_cpu_s * exp(sd_work * zw - spread_work)
                if sharing:
                    work = work * left_of_work
                if seat == 0 and active:
                    private = private_outlier * exp(sd_outlier * zs - spread_outlier)
                    work = work + outlier_work * exp(sd_outlier_work * zw - spread_outlier_work)
                else:
                    private = private_plain * exp(sd_seat * zs - spread_seat)
                memory = level_pss * (private + share)
                effort = level_cpu * work
                name = names[seat]
                idle = 0.0
                for sample in range(samples):
                    ze = gauss(0.0, 1.0)
                    if sample:
                        idle = idle + idle_scale * log(1 - uniform())
                    pss = 1024 * (memory * ramps[sample] + idle_pss_mib * ze)
                    if not 0.0 < pss < _INF:
                        if pss <= 0.0:
                            pss = 0.0
                        else:
                            raise ValueError("setting: the memory of a sample is not a finite number")
                    cpu = effort * sample / last + idle
                    if not cpu < _INF:
                        raise ValueError("setting: the CPU time of a sample is not a finite number")
                    add({"block": block, "arm": arm, "period": period, "member": name, "role": "seat",
                         "sample": sample, "pss_kib": pss, "cpu_s": cpu})
                if work_units is not None:
                    rows[-1]["work_done"] = work_units
            if helper and sharing:
                for sample in range(samples):
                    pss = 1024 * level_pss * helper_mib * ramps[sample]
                    cpu = level_cpu * helper_work * sample / last
                    if not (pss < _INF and cpu < _INF):
                        raise ValueError("setting: a sample of the helper is not a finite number")
                    add({"block": block, "arm": arm, "period": period, "member": "helper", "role": "helper",
                         "sample": sample, "pss_kib": pss, "cpu_s": cpu})
    return rows


# ----------------------------------------------------------------------------------------------
# Functions 7 and 8: the two files of /proc that a sample reads
# ----------------------------------------------------------------------------------------------

_DIGITS = frozenset("0123456789")


def _ascii_digits(text):
    """CONTRACT.md, rule R5: 1 to 20 of the characters 0 to 9 and nothing else."""
    return 0 < len(text) <= 20 and _DIGITS.issuperset(text)


def parse_smaps_rollup(text):
    """Memory of a process in kB from the content of ``/proc/<pid>/smaps_rollup``: Pss plus SwapPss.

    Swapped pages are counted, so that pushing pages to swap does not look like a saving.
    Raises ValueError when ``text`` is no string, has no ``Pss:`` line, has a ``Pss:`` or
    ``SwapPss:`` line twice, or one that is not ``NAME DIGITS kB`` (DIGITS: 1 to 20 of the
    characters 0 to 9).
    """
    if not isinstance(text, str):
        raise ValueError("smaps_rollup: the content must be a string")
    found = {}
    for line in text.split("\n"):
        parts = line.split()
        if parts and parts[0] in ("Pss:", "SwapPss:"):
            if len(parts) != 3 or not _ascii_digits(parts[1]) or parts[2] != "kB":
                raise ValueError(f"smaps_rollup: the {parts[0]} line must be '{parts[0]} DIGITS kB'")
            if parts[0] in found:
                raise ValueError(f"smaps_rollup: two {parts[0]} lines")
            found[parts[0]] = int(parts[1])
    if "Pss:" not in found:
        raise ValueError("smaps_rollup: no Pss: line")
    return found["Pss:"] + found.get("SwapPss:", 0)


def parse_stat(text):
    """CPU time of a process in clock ticks from the content of ``/proc/<pid>/stat``.

    The sum of utime, stime, cutime and cstime: the time of the process and of the children it
    has waited for.  The fields are counted after the last ``)``, because the name of a process
    may hold spaces and parentheses.  Raises ValueError when ``text`` is no string or has no such
    fields, each of 1 to 20 of the characters 0 to 9.
    """
    if not isinstance(text, str):
        raise ValueError("stat: the content must be a string")
    end = text.rfind(")")
    if end < 0 or "(" not in text[:end]:
        raise ValueError("stat: no process name in parentheses")
    parts = text[end + 1:].split()
    if len(parts) < 15:
        raise ValueError("stat: fewer than 15 fields after the process name")
    total = 0
    for part in parts[11:15]:
        if not _ascii_digits(part):
            raise ValueError("stat: utime, stime, cutime and cstime must be made of digits")
        total += int(part)
    return total


# ----------------------------------------------------------------------------------------------
# Files
# ----------------------------------------------------------------------------------------------

def _object(pairs):
    """An object of a JSON file; the same key twice is an error."""
    found = {}
    for key, value in pairs:
        if key in found:
            raise ValueError(f"the key {key!r} is given twice in one object")
        found[key] = value
    return found


def _trace_object(pairs):
    """An object of a trace line; keys and strings are shared between rows to save memory."""
    found = {}
    intern = sys.intern
    for key, value in pairs:
        if key in found:
            raise ValueError(f"the key {key!r} is given twice in one object")
        found[intern(key)] = intern(value) if type(value) is str else value
    return found


def _constant(name):
    raise ValueError(f"{name} is not allowed")


def _float(text):
    value = float(text)
    if not -_INF < value < _INF:
        raise ValueError(f"the number {text[:40]} is out of range")
    return value


def _parse_json(text, where, pairs=_object):
    try:
        return json.loads(text, object_pairs_hook=pairs, parse_constant=_constant, parse_float=_float)
    except RecursionError:
        raise ValueError(f"{where}: nested too deeply") from None
    except ValueError as exc:
        raise ValueError(f"{where}: {exc}") from None


def _read_text(path):
    try:
        with open(path, encoding="utf-8-sig", newline="") as handle:
            return handle.read()
    except UnicodeError:
        raise ValueError(f"cannot read {path}: it is not UTF-8 text") from None
    except OSError as exc:
        raise ValueError(f"cannot read {path}: {exc.strerror or exc}") from None


def _load_json(path):
    return _parse_json(_read_text(path), path)


def _load_trace(path):
    """The rows of a trace: JSON Lines in UTF-8, one row per line, empty lines skipped."""
    rows = []
    try:
        with open(path, encoding="utf-8-sig", newline="\n") as handle:
            for number, line in enumerate(handle, 1):
                if not line.strip():
                    continue
                if len(rows) >= MAX_ROWS:
                    raise ValueError(f"{path}: more than {MAX_ROWS} rows")
                rows.append(_parse_json(line, f"{path} line {number}", _trace_object))
    except UnicodeError:
        raise ValueError(f"cannot read {path}: it is not UTF-8 text") from None
    except OSError as exc:
        raise ValueError(f"cannot read {path}: {exc.strerror or exc}") from None
    return rows


def _write_text(path, text, mode="w"):
    try:
        with open(path, mode, encoding="utf-8", newline="\n") as handle:
            handle.write(text)
    except OSError as exc:
        raise ValueError(f"cannot write {path}: {exc.strerror or exc}") from None


def _emit(text):
    sys.stdout.write(text)
    sys.stdout.flush()


# ----------------------------------------------------------------------------------------------
# The report
# ----------------------------------------------------------------------------------------------

_REASONS = {
    "intervals_below_lines": "every declared interval lies below its acceptance line",
    "trial_incomplete": "fewer complete blocks than planned; run the remaining periods and analyze again",
    "work_incomplete": "a seat did less than the required work in a period, so a saving could come from "
                       "doing less; see the table of incomplete work",
    "interval_above_line": "the whole interval of {metric} lies above its acceptance line: the declared saving "
                           "is not reached",
    "interval_crosses_line": "the interval of {metric} holds its acceptance line (or touches it): the trial cannot "
                             "tell on which side the true ratio lies; less noise or more blocks would be needed",
    "order": "the ratios of {metric} differ between the blocks that ran without sharing first and those that ran "
             "with sharing first: the order of the periods changes the measurement",
    "level_drift": "the level of {metric} (without plus with) rises or falls over the blocks: the machine or the "
                   "workload changed during the trial",
    "effect_drift": "the ratio of {metric} rises or falls over the blocks: the effect of sharing is not stable",
}


def _explain(reason):
    if reason in _REASONS:
        return _REASONS[reason]
    metric, _, rest = reason.partition("_")
    return _REASONS.get(rest, "").format(metric=metric)


def _cell(value):
    """Text of one table cell: one line, no bar."""
    return " ".join(str(value).split()).replace("|", "\\|")


def _report(made, view, result, aggregated):
    """The Markdown report of a result; the first block holds the fixed lines, one fact per line."""
    complete = result["metrics"] is not None
    fixed = ["VERDICT: " + result["verdict"], "REASONS: " + ", ".join(result["reasons"]),
             "DESIGN: sha256 " + result["design_sha256"]]
    if not complete:
        fixed.append(f"BLOCKS: {result['blocks_used']} of {result['blocks_planned']}")
    for metric in view.lines:
        line = float(view.lines[metric])
        fixed.append(f"ACCEPTANCE LINE {metric}: ratio with/without at most {line:.4f} "
                     f"(saving at least {100 * (1 - line):.1f}%)")
        if complete:
            found = result["metrics"][metric]
            upper = "unbounded" if found["upper"] is None else f"{found['upper']:.4f}"
            fixed.append(f"INTERVAL {metric}: {found['lower']:.4f} to {upper} at {view.confidence}% "
                         f"(estimate {found['ratio']:.4f}, saving {100 * found['saving']:.1f}%)")
            # CONTRACT.md, rule R7: the noise this trial met, to give to design when the next trial is sized.
            fixed.append(f"NOISE {metric}: {found['noise_observed']:.4f}")
            fixed.append(f"VERDICT {metric}: {found['verdict']}")
    if complete:
        fixed.append("DETECTOR: " + ("flagged" if result["detector"]["flagged"] else "not flagged"))

    out = ["# Sharing trial report", "", "```text"] + fixed + ["```", ""]
    out += ["## How to read the verdict", "",
            "- The ratio of a metric is its total with sharing over its total without; the saving is 1 minus the "
            "ratio. `pss` is memory (Pss plus SwapPss, MiB), `cpu` is CPU time (CPU-seconds).",
            "- `accepted`: every declared interval lies below its acceptance line, the detector flags nothing and "
            "every seat did its work.",
            "- `rejected`: no interval crosses its line, the detector flags nothing, and an interval lies above "
            "its line.",
            "- `undecided`: no decision can be defended; the reasons say why.", "",
            "Reasons of this result:", ""]
    for reason in result["reasons"]:
        out.append(f"- `{reason}`: {_explain(reason)}.")
    out += ["", "## Trial", "", "| item | value |", "|---|---|",
            f"| blocks | {result['blocks_used']} complete of {result['blocks_planned']} planned "
            f"({view.orders.count(_WITHOUT_FIRST)} planned without-with, {view.orders.count(_WITH_FIRST)} "
            "with-without) |",
            f"| seats | {view.seats} |",
            f"| samples per member and period | {view.samples} |",
            f"| warm-up | the first {view.warmup} samples of a period are left out of the memory mean |",
            f"| interval | {view.confidence}%, studentized bootstrap, {view.resamples} resamples, seed {view.seed} |",
            f"| work each seat must complete in a period | "
            f"{'not checked' if view.work_units is None else view.work_units} |", ""]
    if complete:
        out += ["## Metrics", "",
                "The noise is the standard deviation of the ratio of one block, relative to the ratio: the one the "
                "design was sized for and the one this trial met. The noise observed is the number to give to "
                "`design` as `<metric>_noise` when the next trial is sized.", "",
                "| metric | mean without | mean with | ratio | saving | interval | acceptance line | standard error "
                "| noise in the design | noise observed | verdict |", "|---|---|---|---|---|---|---|---|---|---|---|"]
        for metric, found in result["metrics"].items():
            upper = "unbounded" if found["upper"] is None else f"{found['upper']:.4f}"
            planned = made["metrics"][metric].get("noise")
            planned = f"{float(planned):.4f}" if _is_number(planned) and 0 < planned <= 1 else "not given"
            out.append(f"| {metric} | {found['mean_without']:.4f} | {found['mean_with']:.4f} | {found['ratio']:.4f} "
                       f"| {100 * found['saving']:.1f}% | {found['lower']:.4f} to {upper} | {found['line']:.4f} "
                       f"| {found['standard_error']:.4f} | {planned} | {found['noise_observed']:.4f} "
                       f"| {found['verdict']} |")
        detector = result["detector"]
        out += ["", "## Detector", "",
                f"A test is flagged when its p is at most {detector['alpha_pct']}% divided by the "
                f"{len(detector['tests'])} tests. One flagged test makes the trial undecided.", "",
                "| metric | test | statistic | p | flagged |", "|---|---|---|---|---|"]
        for test in detector["tests"]:
            out.append(f"| {test['metric']} | {test['test']} | {test['statistic']} | {test['p']:.4f} "
                       f"| {'yes' if test['flagged'] else 'no'} |")
        out.append("")
    out += ["## Blocks", "", "| block | order | pss_mib without | pss_mib with | cpu_s without | cpu_s with |",
            "|---|---|---|---|---|---|"]
    for block in aggregated["blocks"]:
        out.append(f"| {block['block']} | {block['order']} | {block['without']['pss_mib']:.4f} "
                   f"| {block['with']['pss_mib']:.4f} | {block['without']['cpu_s']:.4f} "
                   f"| {block['with']['cpu_s']:.4f} |")
    if not aggregated["blocks"]:
        out.append("| - | no block is complete | - | - | - | - |")
    if result["work_incomplete"]:
        out += ["", "## Work incomplete", "",
                f"Seats that did less than the {view.work_units} work units of a period:", "",
                "| block | arm | member | done |", "|---|---|---|---|"]
        for entry in result["work_incomplete"]:
            out.append(f"| {entry['block']} | {entry['arm']} | {_cell(entry['member'])} | {_cell(entry['done'])} |")
    return "\n".join(out) + "\n"


# ----------------------------------------------------------------------------------------------
# Command lines
# ----------------------------------------------------------------------------------------------

_INTEGER_TEXT = re.compile(r"[+-]?[0-9]+\Z")
_NUMBER_TEXT = re.compile(r"[+-]?([0-9]+\.?[0-9]*|\.[0-9]+)([eE][+-]?[0-9]+)?\Z")


def _integer_text(text, what):
    if not _INTEGER_TEXT.match(text) or len(text) > 30:
        raise ValueError(f"{what} needs an integer, not {text[:40]!r}")
    return int(text)


def _number_text(text, what):
    if _INTEGER_TEXT.match(text) and len(text) <= 30:
        return int(text)
    if not _NUMBER_TEXT.match(text):
        raise ValueError(f"{what} needs a number, not {text[:40]!r}")
    value = float(text)
    if not -_INF < value < _INF:
        raise ValueError(f"{what} needs a finite number, not {text[:40]!r}")
    return value


def _options(arguments, values=(), flags=()):
    """Read ``--name VALUE``, ``--name=VALUE`` and flags; anything else is an error."""
    found = {}
    position = 0
    while position < len(arguments):
        argument = arguments[position]
        name, attached, value = argument.partition("=")
        if name in found:
            raise ValueError(f"option {name} is given twice")
        if name in flags:
            if attached:
                raise ValueError(f"option {name} takes no value")
            found[name] = True
            position += 1
        elif name in values:
            if not attached:
                position += 1
                if position >= len(arguments) or arguments[position].partition("=")[0] in values + flags:
                    raise ValueError(f"option {name} needs a value")
                value = arguments[position]
            found[name] = value
            position += 1
        elif argument.startswith("-"):
            raise ValueError(f"unknown option {argument[:60]!r}")
        else:
            raise ValueError(f"unexpected argument {argument[:60]!r}")
    return found


def _require(found, *names):
    for name in names:
        if name not in found:
            raise ValueError(f"option {name} is required")


def _command_design(arguments):
    """design: make a design from options; print it as JSON or write it to --out."""
    names = {"--" + key.replace("_", "-"): key for key in _PARAM_ORDER}
    found = _options(arguments, values=tuple(names) + ("--out",))
    _require(found, "--seats")
    params = {}
    for name, key in names.items():
        if name in found:
            if key in _INTEGER_PARAMS:
                params[key] = _integer_text(found[name], "option " + name)
            elif key == "first":
                params[key] = found[name]
            else:
                params[key] = _number_text(found[name], "option " + name)
    text = json.dumps(design(params), indent=2, sort_keys=True) + "\n"
    if "--out" in found:
        _write_text(found["--out"], text)
    else:
        _emit(text)
    return 0


def _command_analyze(arguments):
    """analyze: judge the trace of a trial; print the result as JSON or write it to --out; --report: Markdown."""
    found = _options(arguments, values=("--design", "--trace", "--out", "--report"))
    _require(found, "--design", "--trace")
    made = _load_json(found["--design"])
    view = _read_design(made)
    result, aggregated = _analyze(made, _load_trace(found["--trace"]))
    text = json.dumps(result, indent=2, sort_keys=True) + "\n"
    if "--report" in found:
        _write_text(found["--report"], _report(made, view, result, aggregated))
    if "--out" in found:
        _write_text(found["--out"], text)
    else:
        _emit(text)
    return 0


def _command_synth(arguments):
    """synth: write the trace of a synthetic trial to --out and, with --truth, its true ratios."""
    found = _options(arguments, values=("--design", "--setting", "--seed", "--out", "--truth"))
    _require(found, "--design", "--out")
    made = _load_json(found["--design"])
    setting = _load_json(found["--setting"]) if "--setting" in found else {}
    seed = _integer_text(found["--seed"], "option --seed") if "--seed" in found else 1
    rows = synth(made, setting, seed)
    true = truth(made, setting) if "--truth" in found else None
    dumps = json.dumps
    _write_text(found["--out"], "".join([dumps(row, separators=(",", ":")) + "\n" for row in rows]))
    if true is not None:
        _write_text(found["--truth"], json.dumps(true, indent=2, sort_keys=True) + "\n")
    return 0


_ENTRY_KEYS = frozenset(("name", "kind", "quick", "design", "setting", "trials", "seed", "limit", "line_on_truth"))
_LIMITS = ("accept_max", "accept_min", "flag_max", "flag_min")
_ENTRY_NAME = re.compile(r"[A-Za-z0-9._-]{1,80}\Z")


def _read_settings(path):
    """The settings of the validation, checked for their form (CONTRACT.md, rule R11)."""
    entries = _load_json(path)
    if not isinstance(entries, list) or not entries:
        raise ValueError(f"{path}: must be a list of settings, not empty")
    names = set()
    for position, entry in enumerate(entries, 1):
        where = f"{path}: setting {position}"
        if not isinstance(entry, dict):
            raise ValueError(f"{where} must be an object")
        for key in entry:
            if key not in _ENTRY_KEYS:
                raise ValueError(f"{where} has the unknown key {key!r}")
        name = entry.get("name")
        # CONTRACT.md, rule R11: a name is printed as it is given, so it must not be able to break a line.
        if not isinstance(name, str) or not _ENTRY_NAME.match(name) or name in names:
            raise ValueError(f"{where} needs a name of its own: 1 to 80 of the characters A-Z a-z 0-9 - _ .")
        names.add(name)
        where = f"{path}: setting {name!r}"
        if not isinstance(entry.get("kind"), str):
            raise ValueError(f"{where}: kind must be a string")
        if not isinstance(entry.get("quick", False), bool):
            raise ValueError(f"{where}: quick must be true or false")
        if not isinstance(entry.get("design"), dict) or not isinstance(entry.get("setting"), dict):
            raise ValueError(f"{where}: design and setting must be objects")
        if not _is_integer(entry.get("trials")) or not 1 <= entry["trials"] <= 1000000:
            raise ValueError(f"{where}: trials must be an integer from 1 to 1000000")
        if not _is_integer(entry.get("seed")) or not 0 <= entry["seed"] <= MAX_SEED:
            raise ValueError(f"{where}: seed must be an integer from 0 to {MAX_SEED}")
        limit = entry.get("limit")
        if (not isinstance(limit, dict) or len(limit) != 1 or next(iter(limit)) not in _LIMITS
                or not _is_number(next(iter(limit.values()))) or not 0 <= next(iter(limit.values())) <= 1):
            raise ValueError(f"{where}: limit must be one of accept_max, accept_min, flag_max, flag_min "
                             "with a number from 0 to 1")
        on_truth = entry.get("line_on_truth", [])
        if (not isinstance(on_truth, list) or not on_truth and "line_on_truth" in entry
                or any(metric not in METRICS for metric in on_truth) or len(set(on_truth)) != len(on_truth)):
            raise ValueError(f"{where}: line_on_truth must be a list of pss, cpu or both")
    return entries


def _plan(entry, trials):
    """The design of a validation setting (its lines moved onto the truth where asked) and the truth."""
    try:
        params = dict(entry["design"])
        made = design(params)
        on_truth = entry.get("line_on_truth", [])
        if on_truth:
            true = truth(made, entry["setting"])
            for metric in on_truth:
                if metric not in made["metrics"]:
                    raise ValueError(f"line_on_truth names {metric}, which the design does not declare")
                params[metric + "_min_saving"] = true[metric + "_saving"]
            made = design(params)
        true = truth(made, entry["setting"])
    except ValueError as exc:
        raise ValueError(f"setting {entry['name']!r}: {exc}") from None
    return {"entry": entry, "design": made, "truth": true, "trials": entry["trials"] if trials is None else trials}


def _run_setting(plan):
    """Run the trials of one validation setting; return its line of the results."""
    entry, made, trials = plan["entry"], plan["design"], plan["trials"]
    setting = entry["setting"]
    master = random.Random(entry["seed"])
    counts = {"accepted": 0, "rejected": 0, "undecided": 0}
    flagged = 0
    for _ in range(trials):
        s1 = master.getrandbits(32)
        s2 = master.getrandbits(32)
        trial = dict(made)
        trial["seed"] = s2
        result = analyze({"design": trial, "rows": synth(trial, setting, s1)})
        counts[result["verdict"]] += 1
        if result["detector"] is not None and result["detector"]["flagged"]:
            flagged += 1
    shares = {verdict: number / trials for verdict, number in counts.items()}
    shares["flagged"] = flagged / trials
    (limit, bound), = entry["limit"].items()
    share = shares["accepted"] if limit.startswith("accept") else shares["flagged"]
    within = share <= bound if limit.endswith("max") else share >= bound
    return {"name": entry["name"], "kind": entry["kind"], "trials": trials, "seed": entry["seed"],
            "blocks": made["blocks"],
            "true_ratios": {metric: plan["truth"][metric + "_ratio"] for metric in METRICS},
            "lines": {metric: found["line"] for metric, found in made["metrics"].items()},
            "accepted": shares["accepted"], "rejected": shares["rejected"], "undecided": shares["undecided"],
            "flagged": shares["flagged"], "limit": dict(entry["limit"]), "ok": within}


def _command_validate(arguments):
    """validate: run synthetic trials per setting; one line per setting, then the count within the limit.

    The settings file is checked as a whole before any setting runs: its form, then the design and
    the truth of every setting, also of those that --quick or --only leave out.  An error found
    there leaves nothing on stdout (CONTRACT.md, rule R11).  The line of a setting is printed when
    the setting has run: when a later setting ends in an error, the lines already printed stay,
    the error line follows on stderr and the exit code is 2 (CONTRACT.md, rule R10).
    """
    found = _options(arguments, values=("--only", "--settings", "--trials", "--out"), flags=("--quick", "--all"))
    if sum(name in found for name in ("--quick", "--all", "--only")) > 1:
        raise ValueError("use at most one of --quick, --all and --only")
    path = found.get("--settings")
    if path is None:
        path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "SETTINGS.json")
    entries = _read_settings(path)
    if "--only" in found:
        chosen = [entry for entry in entries if entry["name"] == found["--only"]]
        if not chosen:
            raise ValueError(f"no setting is named {found['--only'][:60]!r}")
    elif "--all" in found:
        chosen = entries
    else:
        chosen = [entry for entry in entries if entry.get("quick", False)]
    trials = None
    if "--trials" in found:
        trials = _integer_text(found["--trials"], "option --trials")
        if not 1 <= trials <= 10000000:
            raise ValueError("option --trials needs an integer from 1 to 10000000")
    # CONTRACT.md, rule R11: the design and the truth of every setting, chosen or not, before the first trial.
    plans = {entry["name"]: _plan(entry, trials) for entry in entries}
    results = []
    if "--out" in found:
        _write_text(found["--out"], "[]\n")
    for entry in chosen:
        line = _run_setting(plans[entry["name"]])
        results.append(line)
        (limit, bound), = line["limit"].items()
        _emit(f"{line['name']}: blocks {line['blocks']}, trials {line['trials']}, accepted {line['accepted']:.4f}, "
              f"rejected {line['rejected']:.4f}, undecided {line['undecided']:.4f}, flagged {line['flagged']:.4f}, "
              f"limit {limit} {bound}, {'ok' if line['ok'] else 'OUTSIDE'}\n")
        if "--out" in found:
            _write_text(found["--out"], json.dumps(results, indent=1) + "\n")
    within = sum(1 for line in results if line["ok"])
    _emit(f"VALIDATION: {within}/{len(results)} within the limit\n")
    return 0 if within == len(results) else 1


def _read_members(path):
    """The members of a period from the --pids file: one line ``PID MEMBER [ROLE]`` per member."""
    members = []
    names = set()
    pids = set()
    for number, line in enumerate(_read_text(path).split("\n"), 1):
        parts = line.split()
        if not parts or parts[0].startswith("#"):
            continue
        where = f"{path} line {number}"
        if len(parts) not in (2, 3):
            raise ValueError(f"{where}: must be 'PID MEMBER [ROLE]'")
        if not _ascii_digits(parts[0]) or len(parts[0]) > 10 or int(parts[0]) < 1:
            raise ValueError(f"{where}: the PID must be a positive integer")
        role = parts[2] if len(parts) == 3 else "seat"
        if role not in ("seat", "helper"):
            raise ValueError(f"{where}: the role must be seat or helper")
        # CONTRACT.md, rule R9: a PID or a member named twice is an error; its memory would be counted twice.
        if parts[1] in names or parts[0].lstrip("0") in pids:
            raise ValueError(f"{where}: the member or the PID is named twice")
        names.add(parts[1])
        pids.add(parts[0].lstrip("0"))
        members.append((int(parts[0]), parts[1], role))
    if not members:
        raise ValueError(f"{path}: names no member")
    return members


def _read_work(path):
    """The work done per member from the --work file: lines ``MEMBER NUMBER``."""
    work = {}
    for number, line in enumerate(_read_text(path).split("\n"), 1):
        parts = line.split()
        if not parts or parts[0].startswith("#"):
            continue
        where = f"{path} line {number}"
        if len(parts) != 2:
            raise ValueError(f"{where}: must be 'MEMBER NUMBER'")
        done = _number_text(parts[1], where)
        if done < 0 or parts[0] in work:
            raise ValueError(f"{where}: the number must be >= 0 and a member named once")
        work[parts[0]] = done
    return work


def _read_process(pid):
    """(memory in kB, CPU time in clock ticks) of a process, or None when its files cannot be read."""
    try:
        with open(f"/proc/{pid}/smaps_rollup", "rb") as handle:
            memory = handle.read()
        with open(f"/proc/{pid}/stat", "rb") as handle:
            stat = handle.read()
        return parse_smaps_rollup(memory.decode("latin-1")), parse_stat(stat.decode("latin-1"))
    except (OSError, ValueError):
        return None


def _command_sample(arguments):
    """sample: measure one period of a real trial and append its rows to the trace.  Only reads /proc."""
    found = _options(arguments, values=("--design", "--block", "--arm", "--pids", "--out", "--work"))
    _require(found, "--design", "--block", "--arm", "--pids", "--out")
    made = _load_json(found["--design"])
    view = _read_design(made)
    interval = made.get("interval_s")
    if not _is_number(interval) or not interval > 0:
        raise ValueError("design: interval_s must be a number above 0")
    block = _integer_text(found["--block"], "option --block")
    if not 1 <= block <= view.blocks:
        raise ValueError(f"option --block needs an integer from 1 to {view.blocks}")
    arm = found["--arm"]
    if arm not in ARMS:
        raise ValueError("option --arm needs 'without' or 'with'")
    members = _read_members(found["--pids"])
    seat_names = [name for _, name, role in members if role == "seat"]
    if len(seat_names) > view.seats:
        raise ValueError(f"{found['--pids']}: {len(seat_names)} seats, the design has {view.seats}")
    if view.work_units is not None and "--work" not in found:
        raise ValueError("option --work is required: the design has work_units")
    period = 1 if (view.orders[block - 1] == _WITHOUT_FIRST) == (arm == "without") else 2
    _write_text(found["--out"], "", "a")

    ticks = os.sysconf("SC_CLK_TCK")
    rows = {name: [] for _, name, _ in members}
    start = time.monotonic()
    for sample in range(view.samples):
        if sample:
            pause = start + sample * interval - time.monotonic()
            if pause > 0:
                time.sleep(pause)
        for pid, name, role in members:
            reading = _read_process(pid)
            if reading is not None:
                rows[name].append({"block": block, "arm": arm, "period": period, "member": name, "role": role,
                                   "sample": sample, "pss_kib": reading[0], "cpu_s": reading[1] / ticks})
    if "--work" in found:
        work = _read_work(found["--work"])
        for name in seat_names:
            if name in work:
                if rows[name]:
                    rows[name][-1]["work_done"] = work[name]
            elif view.work_units is not None:
                raise ValueError(f"{found['--work']}: no line for seat {name!r}")
    lines = [json.dumps(row, separators=(",", ":")) + "\n" for name in rows for row in rows[name]]
    try:
        with open(found["--out"], "rb") as handle:
            handle.seek(0, os.SEEK_END)
            if handle.tell():
                handle.seek(-1, os.SEEK_END)
                if handle.read(1) != b"\n":
                    lines.insert(0, "\n")
    except OSError as exc:
        raise ValueError(f"cannot read {found['--out']}: {exc.strerror or exc}") from None
    _write_text(found["--out"], "".join(lines), "a")
    short = [f"{name} has {len(rows[name])} of {view.samples} samples" for name in seat_names
             if len(rows[name]) != view.samples]
    if short:
        text = "; ".join(short[:5]) + (f"; and {len(short) - 5} more seats" if len(short) > 5 else "")
        sys.stderr.write("incomplete: " + " ".join(text.split()) + "\n")
        return 1
    return 0


_COMMANDS = {"design": _command_design, "analyze": _command_analyze, "synth": _command_synth,
             "validate": _command_validate, "sample": _command_sample}


def main(argv=None):
    """Run one command line; return its exit code.  ``argv`` are the arguments after the program name."""
    arguments = list(sys.argv[1:] if argv is None else argv)
    try:
        if arguments and (arguments[0] in ("-h", "--help") or
                          (arguments[0] in _COMMANDS and ("--help" in arguments or "-h" in arguments))):
            _emit(__doc__)
            return 0
        if not arguments:
            raise ValueError("no command: use design, analyze, synth, validate or sample (--help explains them)")
        command = _COMMANDS.get(arguments[0])
        if command is None:
            raise ValueError(f"unknown command {arguments[0][:60]!r}: use design, analyze, synth, validate or sample")
        return command(arguments[1:])
    except BrokenPipeError:
        try:
            os.dup2(os.open(os.devnull, os.O_WRONLY), sys.stdout.fileno())
        except (OSError, ValueError, AttributeError):
            pass
        message = "cannot write to the standard output"
    except KeyboardInterrupt:
        message = "interrupted"
    except MemoryError:
        message = "not enough memory"
    except RecursionError:
        message = "the input is nested too deeply"
    except (ValueError, OSError, ArithmeticError) as exc:
        message = str(exc)
    except Exception as exc:        # a fault of this program: still one line, never a traceback
        message = f"internal error ({type(exc).__name__}): {exc}"
    sys.stderr.write("error: " + (" ".join(str(message).split()) or "invalid input") + "\n")
    return 2


if __name__ == "__main__":
    sys.exit(main())
