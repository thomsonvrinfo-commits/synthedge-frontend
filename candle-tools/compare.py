"""Compare two sets of candles keyed by timestamp. Fails closed.

Boundary 1: new MT5 export vs the existing (old) MT5-derived month file.
Boundary 2: stored history vs Deriv candles for the same minutes.

Statuses
  PASS             every old candle present and identical; no extra timestamps inside the old range
  PASS_GAP_FILLED  as PASS, but the new data also fills holes in the old data AND an explicit
                   GapFillPolicy allowed it AND each filled run exactly fills one old hole whose
                   two neighbouring candles are present and identical
  REVIEW           extra timestamps inside the old range that are NOT explained (no policy, run too
                   long, partial fill, neighbours missing/different). Not approvable.
  FAIL             any old candle missing in new, or any value difference. Not approvable.

Only PASS and PASS_GAP_FILLED are approvable (see is_approved).

If timestamps barely overlap we try whole-hour shifts so a timezone mistake shows up as
"N hours off" rather than thousands of unexplained mismatches.
"""
from __future__ import annotations

from dataclasses import dataclass, field, asdict
from typing import Dict, List, Optional, Sequence

from candle_core import ALL_FIELDS, HOUR_US, MINUTE_US, PRICE_FIELDS, iso_from_us

PRICE_SET = set(PRICE_FIELDS)
APPROVABLE = ("PASS", "PASS_GAP_FILLED")


@dataclass(frozen=True)
class GapFillPolicy:
    """Explicit permission to accept new candles that fill holes in the old data."""
    max_run_minutes: int = 10  # longest single hole we accept being filled
    max_total_minutes: int = 60  # total minutes of filling accepted per file


@dataclass
class CompareResult:
    status: str = "FAIL"
    old_count: int = 0
    new_count: int = 0
    compared: int = 0  # timestamps present in both
    identical: int = 0
    mismatched: int = 0
    missing_in_new: int = 0  # in old, absent from new
    extra_in_new: int = 0  # inside old's time range, absent from old
    extra_explained: int = 0
    extra_unexplained: int = 0
    extra_runs: List[dict] = field(default_factory=list)
    old_range: Optional[List[str]] = None
    sample_mismatches: List[dict] = field(default_factory=list)
    sample_missing: List[str] = field(default_factory=list)
    suggested_shift_hours: Optional[int] = None  # new_ts = old_ts + shift hours
    shift_match_ratio: Optional[float] = None
    notes: List[str] = field(default_factory=list)

    def to_dict(self) -> dict:
        return asdict(self)


def is_approved(result: CompareResult) -> bool:
    return result.status in APPROVABLE


def _equal(fields: Sequence[str], a: tuple, b: tuple, tol: float) -> bool:
    for name, x, y in zip(fields, a, b):
        if name in PRICE_SET:
            if abs(x - y) > tol:
                return False
        elif x != y:
            return False
    return True


def _extra_runs(extras: List[int]) -> List[List[int]]:
    runs: List[List[int]] = []
    for ts in sorted(extras):
        if runs and ts - runs[-1][-1] == MINUTE_US:
            runs[-1].append(ts)
        else:
            runs.append([ts])
    return runs


def compare_candles(
    old: Dict[int, tuple],
    new: Dict[int, tuple],
    fields: Sequence[str] = ALL_FIELDS,
    tol: float = 0.0,
    gap_fill: Optional[GapFillPolicy] = None,
    max_samples: int = 20,
    try_shift_detection: bool = True,
) -> CompareResult:
    r = CompareResult(old_count=len(old), new_count=len(new))
    if not old:
        r.status = "FAIL"
        r.notes.append("old set is empty: there is nothing to compare against, so nothing can be verified")
        return r

    lo, hi = min(old), max(old)
    r.old_range = [iso_from_us(lo), iso_from_us(hi)]

    matched_ts = set()
    for ts in sorted(old):
        nv = new.get(ts)
        if nv is None:
            r.missing_in_new += 1
            if len(r.sample_missing) < max_samples:
                r.sample_missing.append(iso_from_us(ts))
            continue
        r.compared += 1
        if _equal(fields, old[ts], nv, tol):
            r.identical += 1
            matched_ts.add(ts)
        else:
            r.mismatched += 1
            if len(r.sample_mismatches) < max_samples:
                r.sample_mismatches.append(
                    {"time": iso_from_us(ts), "old": list(old[ts]), "new": list(nv), "fields": list(fields)}
                )

    extras = [ts for ts in new if lo <= ts <= hi and ts not in old]
    r.extra_in_new = len(extras)

    # Classify each contiguous run of extra timestamps.
    total_filled = 0
    for run in _extra_runs(extras):
        start, end = run[0], run[-1]
        before, after = start - MINUTE_US, end + MINUTE_US
        exact_hole = before in old and after in old  # the run fills one whole old hole
        neighbours_ok = before in matched_ts and after in matched_ts
        reasons = []
        if gap_fill is None:
            reasons.append("no gap-fill policy given (default is to block)")
        else:
            if len(run) > gap_fill.max_run_minutes:
                reasons.append(f"run of {len(run)} min exceeds max_run_minutes={gap_fill.max_run_minutes}")
            if total_filled + len(run) > gap_fill.max_total_minutes:
                reasons.append(f"would exceed max_total_minutes={gap_fill.max_total_minutes}")
        if not exact_hole:
            reasons.append("does not exactly fill one hole in the old data (partial fill or at an edge)")
        elif not neighbours_ok:
            reasons.append("candles on either side of the hole are missing or differ from the old data")
        explained = not reasons
        if explained:
            total_filled += len(run)
            r.extra_explained += len(run)
        else:
            r.extra_unexplained += len(run)
        if len(r.extra_runs) < max_samples:
            r.extra_runs.append(
                {"start": iso_from_us(start), "end": iso_from_us(end), "minutes": len(run),
                 "explained": explained, "why_not": reasons}
            )

    # A wrong timezone offset leaves timestamps overlapping but values mismatching, so trigger on
    # "few candles identical", not on "few timestamps overlap".
    if try_shift_detection and r.identical < 0.5 * r.old_count:
        best_shift, best_ratio = None, 0.0
        for shift in range(-14, 15):
            if shift == 0:
                continue
            hits = 0
            off = shift * HOUR_US
            for ts, ov in old.items():
                nv = new.get(ts + off)
                if nv is not None and _equal(fields, ov, nv, tol):
                    hits += 1
            ratio = hits / r.old_count
            if ratio > best_ratio:
                best_shift, best_ratio = shift, ratio
        if best_shift is not None and best_ratio >= 0.5:
            r.suggested_shift_hours = best_shift
            r.shift_match_ratio = round(best_ratio, 4)
            r.notes.append(
                f"{best_ratio:.1%} of old candles match the new data when new timestamps are "
                f"{best_shift:+d}h from old. Add {best_shift:+d} to --csv-utc-offset-hours."
            )

    if r.mismatched or r.missing_in_new:
        r.status = "FAIL"
    elif r.extra_unexplained:
        r.status = "REVIEW"
        r.notes.append(f"{r.extra_unexplained} unexplained extra timestamp(s) inside the old range - not approvable")
    elif r.extra_explained:
        r.status = "PASS_GAP_FILLED"
        r.notes.append(f"{r.extra_explained} minute(s) of old holes filled, allowed by policy")
    else:
        r.status = "PASS"
    return r
