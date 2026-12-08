#!/usr/bin/env python3
"""Daily candle updater for the SynthEdge R2 bucket.

Run from the candle-tools folder:  python -m daily_updater.updater --mode dry-run

Modes
  verify    For each instrument, prove the Deriv symbol mapping and the MT5/Deriv boundary by comparing
            the last stored candles with Deriv's. Fetches nothing forward. Never writes.
  dry-run   verify + fetch new closed candles + validate + build the merged files in memory.
            Reports exactly what WOULD be written. Never writes.
  update    as dry-run, and WRITES - but only if CANDLE_WRITES_ENABLED=true is set in the environment
            and the instrument passed every check. Otherwise it behaves exactly like dry-run.

Guarantees
  * Existing rows are never modified: merged output must start with the stored rows byte-for-byte equal.
  * Only candles whose minute has fully closed (with a safety lag) are fetched.
  * A symbol mapping is trusted only if Deriv's candles match the stored history exactly.
  * Small gaps are reported; a larger gap stops that instrument at the last contiguous candle
    (nothing past a suspicious hole is written) and is reported every day until resolved.
  * Safe to re-run: it always resumes from the last stored candle, so repeats add nothing twice.
  * Before overwriting a month file the previous version is copied to _backup/<key> (rolling, one copy).
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
from dataclasses import dataclass
from typing import Dict, List, Optional

import pyarrow as pa

from candle_core import (
    PRICE_FIELDS, Instrument, Row, all_instruments, build_table, check_row, find_gaps, iso_from_us,
    month_key_from_us, parquet_bytes, read_parquet_bytes, schema_issues, sha256_bytes, summarize_gaps,
    table_to_dict, MINUTE_US,
)
from compare import compare_candles
from daily_updater.deriv_client import DerivClient, DerivError, RateLimited

MONTH_KEY_RE = re.compile(r"/(\d{4}-\d{2})\.parquet$")

OK_STATUSES = {"UP_TO_DATE", "VERIFIED", "DRY_RUN_WOULD_UPDATE", "DRY_RUN_PARTIAL", "UPDATED", "UPDATED_PARTIAL"}


@dataclass
class Config:
    mode: str = "dry-run"  # verify | dry-run | update
    writes_enabled: bool = False  # CANDLE_WRITES_ENABLED=true; still needs mode == update
    overlap_candles: int = 120  # how many stored candles to re-check against Deriv
    overlap_min_compared_ratio: float = 0.9  # of those, at least this share must exist in Deriv's reply
    price_abs_tol: float = 1e-9
    max_tolerated_gap_minutes: int = 5
    safety_lag_seconds: int = 90  # don't trust a minute until this long after it closed
    chunk: int = 5000  # candles per Deriv request (Deriv's documented per-call maximum)
    fill_tick_volume: int = 0  # Deriv's API has no tick volume / spread; stored as these constants
    fill_spread: int = 0
    backup_prefix: str = "_backup"
    max_forward_requests: int = 40  # bounded work per instrument per run; the next run resumes

    @property
    def will_write(self) -> bool:
        return self.mode == "update" and self.writes_enabled


def _month_of(key: str) -> Optional[str]:
    m = MONTH_KEY_RE.search(key)
    return m.group(1) if m else None


def _stored_ts(table: pa.Table) -> List[int]:
    return table.column("timestamp").cast(pa.int64()).to_pylist()


def _is_strictly_increasing(ts: List[int]) -> bool:
    return all(b > a for a, b in zip(ts, ts[1:]))


def process_instrument(inst: Instrument, store, deriv: DerivClient, now_epoch: int, cfg: Config) -> dict:
    rep: dict = {"instrument": inst.name, "prefix": inst.prefix, "deriv_symbol": inst.deriv_symbol,
                 "status": "ERROR", "mode": cfg.mode, "files": [], "notes": []}
    try:
        return _process(inst, store, deriv, now_epoch, cfg, rep)
    except RateLimited as exc:
        rep.update(status="RATE_LIMITED", error=str(exc))
        rep["notes"].append("Deriv kept rate-limiting us; nothing was written for this instrument. The next run resumes.")
    except DerivError as exc:
        rep.update(status="DERIV_ERROR", error=str(exc))
    except Exception as exc:  # never let one instrument stop the others
        rep.update(status="ERROR", error=f"{type(exc).__name__}: {exc}")
    return rep


def _process(inst, store, deriv, now_epoch, cfg, rep) -> dict:
    keys = [k for k in store.list_keys(inst.prefix + "/") if _month_of(k)]
    if not keys:
        rep.update(status="NO_EXISTING_DATA")
        rep["notes"].append("no monthly files under this prefix; the updater never bootstraps an instrument")
        return rep
    latest_key = max(keys, key=lambda k: _month_of(k))
    raw = store.get_bytes(latest_key)
    if raw is None:
        rep.update(status="ERROR", error=f"{latest_key} listed but could not be read")
        return rep
    existing = read_parquet_bytes(raw)
    issues = schema_issues(existing.schema)
    if issues:
        rep.update(status="SCHEMA_MISMATCH", error="; ".join(issues))
        return rep
    ts = _stored_ts(existing)
    if not ts:
        rep.update(status="EXISTING_DATA_INVALID", error=f"{latest_key} has no rows")
        return rep
    if not _is_strictly_increasing(ts):
        rep.update(status="EXISTING_DATA_INVALID", error=f"{latest_key} has duplicate or out-of-order timestamps")
        return rep
    if any(month_key_from_us(t) != _month_of(latest_key) for t in (ts[0], ts[-1])):
        rep.update(status="EXISTING_DATA_INVALID", error=f"{latest_key} contains rows from another month")
        return rep
    last_us = ts[-1]
    last_s = last_us // 1_000_000
    rep["latest_file"], rep["last_stored_utc"] = latest_key, iso_from_us(last_us)

    # ── boundary check: does Deriv agree with what we already hold? (also proves the symbol mapping)
    window = existing.slice(max(0, existing.num_rows - cfg.overlap_candles))
    ov = deriv.candles(inst.deriv_symbol, last_s + 59, cfg.overlap_candles)
    deriv_dict = {e * 1_000_000: (o, h, l, c) for e, o, h, l, c in ov}
    cmp_ = compare_candles(table_to_dict(window, PRICE_FIELDS), deriv_dict, PRICE_FIELDS,
                           tol=cfg.price_abs_tol, try_shift_detection=True)
    ratio = cmp_.compared / max(window.num_rows, 1)
    rep["overlap"] = {
        "window": window.num_rows, "compared": cmp_.compared, "identical": cmp_.identical,
        "mismatched": cmp_.mismatched, "missing_in_deriv": cmp_.missing_in_new, "compared_ratio": round(ratio, 4),
        "sample_mismatches": cmp_.sample_mismatches[:5], "suggested_shift_hours": cmp_.suggested_shift_hours,
        "notes": cmp_.notes,
    }
    if cmp_.mismatched or ratio < cfg.overlap_min_compared_ratio:
        rep.update(status="OVERLAP_FAILED", symbol_mapping_verified=False)
        rep["notes"].append(
            "Deriv's candles do not match the stored history for this symbol. Either the Deriv symbol code is wrong for "
            "this instrument, the stored timestamps are shifted, or the sources genuinely differ. Nothing was written.")
        return rep
    rep["symbol_mapping_verified"] = True
    if cfg.mode == "verify":
        rep["status"] = "VERIFIED"
        return rep

    # ── fetch only fully closed minutes after the last stored candle
    edge_s = ((now_epoch - cfg.safety_lag_seconds) // 60) * 60 - 60
    cursor, requests, got_rows = last_s, 0, {}
    while cursor + 60 <= edge_s and requests < cfg.max_forward_requests:
        end = min(cursor + cfg.chunk * 60, edge_s)
        got = deriv.candles(inst.deriv_symbol, end, (end - cursor) // 60)
        requests += 1
        for e, o, h, l, c in got:
            if cursor < e <= edge_s:
                got_rows[e] = (e, o, h, l, c)
        cursor = end
    partial = cursor + 60 <= edge_s
    rep["requests_for_new_data"] = requests
    if partial:
        rep["notes"].append(f"request budget ({cfg.max_forward_requests}) reached; the next run continues from here")

    # ── validate: alignment, prices, gaps. Stop at the first problem so nothing after it is written.
    rows: List[Row] = []
    blocked = None
    prev_us = last_us
    for e in sorted(got_rows):
        _, o, h, l, c = got_rows[e]
        us = e * 1_000_000
        reason = "not_minute_aligned" if e % 60 else check_row(o, h, l, c, cfg.fill_tick_volume, cfg.fill_spread)
        if reason:
            blocked = {"status": "BLOCKED_INVALID", "at": iso_from_us(us), "reason": reason}
            break
        missing = (us - prev_us) // MINUTE_US - 1
        if missing > cfg.max_tolerated_gap_minutes:
            blocked = {"status": "BLOCKED_GAP", "after": iso_from_us(prev_us), "next_available": iso_from_us(us),
                       "missing_minutes": int(missing)}
            break
        rows.append((us, o, h, l, c, cfg.fill_tick_volume, cfg.fill_spread))
        prev_us = us
    rep["new_rows"] = len(rows)
    rep["gaps_in_new_data"] = summarize_gaps(find_gaps([last_us] + [r[0] for r in rows]))
    if rows:
        rep["new_range_utc"] = [iso_from_us(rows[0][0]), iso_from_us(rows[-1][0])]
    if blocked:
        rep["blocked"] = blocked
        rep["notes"].append("stopped before the problem; rows after it are not written and will be retried next run")
    if not rows:
        rep["status"] = blocked["status"] if blocked else "UP_TO_DATE"
        return rep

    # ── merge: never modify existing rows
    by_month: Dict[str, List[Row]] = {}
    for r in rows:
        by_month.setdefault(month_key_from_us(r[0]), []).append(r)
    planned = []  # (key, table, is_replacement)
    for mth in sorted(by_month):
        key = f"{inst.prefix}/{mth}.parquet"
        if key == latest_key:
            merged = pa.concat_tables([existing, build_table(by_month[mth])])
            if not existing.equals(merged.slice(0, existing.num_rows)):
                rep.update(status="ERROR", error="merge would alter existing rows")
                return rep
            planned.append((key, merged, True))
        else:
            if mth < _month_of(latest_key):
                rep.update(status="ERROR", error=f"new candles fall in {mth}, before the latest stored month")
                return rep
            if store.exists(key):
                rep.update(status="ERROR", error=f"{key} already exists but is not the latest file; refusing to overwrite")
                return rep
            planned.append((key, build_table(by_month[mth]), False))

    # ── validate the merged output exactly as it would be stored
    outputs = []
    for key, table, replacing in planned:
        data = parquet_bytes(table)
        back = read_parquet_bytes(data)
        mts = _stored_ts(back)
        problems = schema_issues(back.schema)
        if not back.equals(table):
            problems.append("parquet round-trip changed the data")
        if not _is_strictly_increasing(mts):
            problems.append("timestamps not strictly increasing")
        if {month_key_from_us(mts[0]), month_key_from_us(mts[-1])} != {_month_of(key)}:
            problems.append("rows outside the file's month")
        if problems:
            rep.update(status="ERROR", error=f"{key}: " + "; ".join(problems))
            return rep
        outputs.append({"key": key, "table": table, "data": data, "replacing": replacing})
        rep["files"].append({"key": key, "rows": table.num_rows, "sha256": sha256_bytes(data),
                             "action": "replace" if replacing else "create"})

    suffix = "_PARTIAL" if partial else ""
    if blocked:
        rep["status"] = blocked["status"]
        if not cfg.will_write:
            return rep
    if not cfg.will_write:
        rep["status"] = ("DRY_RUN_PARTIAL" if partial else "DRY_RUN_WOULD_UPDATE")
        if cfg.mode == "update":
            rep["notes"].append("CANDLE_WRITES_ENABLED is not 'true', so this ran as a dry run")
        return rep

    # ── write (oldest file first), read back, restore on failure
    for out in outputs:
        key = out["key"]
        if out["replacing"]:
            store.put_bytes(f"{cfg.backup_prefix}/{key}", raw)
        store.put_bytes(key, out["data"])
        back = store.get_bytes(key)
        if back is None or sha256_bytes(back) != sha256_bytes(out["data"]):
            if out["replacing"]:
                store.put_bytes(key, raw)
            rep.update(status="WRITE_VERIFY_FAILED", error=f"read-back of {key} did not match what was written"
                                                           + ("; previous version restored" if out["replacing"] else ""))
            return rep
    if not blocked:
        rep["status"] = "UPDATED" + suffix
    return rep


# ─── run + reporting ────────────────────────────────────────────────────────
def run(cfg: Config, store, deriv: DerivClient, now_epoch: Optional[int] = None, only: Optional[str] = None) -> dict:
    now_epoch = int(time.time()) if now_epoch is None else now_epoch
    reports = []
    for inst in all_instruments():
        if only and only.lower() not in inst.name.lower():
            continue
        print(f"... {inst.name} ({inst.deriv_symbol})", flush=True)
        rep = process_instrument(inst, store, deriv, now_epoch, cfg)
        print(f"    {rep['status']}" + (f" - {rep.get('error')}" if rep.get("error") else ""), flush=True)
        reports.append(rep)
    failures = [r for r in reports if r["status"] not in OK_STATUSES]
    return {
        "generated_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now_epoch)),
        "mode": cfg.mode, "writes_enabled": cfg.will_write,
        "deriv_requests": deriv.requests_made, "deriv_rate_limit_hits": deriv.rate_limit_hits,
        "summary": {"instruments": len(reports), "ok": len(reports) - len(failures), "failed": len(failures),
                    "wrote_files": sum(len(r["files"]) for r in reports if r["status"].startswith("UPDATED"))},
        "instruments": reports,
    }


def markdown_summary(report: dict) -> str:
    s = report["summary"]
    lines = [f"## Candle update - mode `{report['mode']}`, writes {'ON' if report['writes_enabled'] else 'OFF'}",
             f"{s['ok']}/{s['instruments']} instruments ok, {s['failed']} need attention. "
             f"Deriv requests: {report['deriv_requests']} (rate-limit hits: {report['deriv_rate_limit_hits']}).", "",
             "| Instrument | Status | New rows | Last stored | Note |", "|---|---|---|---|---|"]
    for r in report["instruments"]:
        note = r.get("error") or (r.get("blocked") or {}).get("reason") or (r["notes"][0] if r["notes"] else "")
        lines.append(f"| {r['instrument']} | {r['status']} | {r.get('new_rows', '')} | {r.get('last_stored_utc', '')} | {str(note)[:90]} |")
    return "\n".join(lines) + "\n"


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--mode", choices=["verify", "dry-run", "update"], default="dry-run")
    p.add_argument("--only", default=None, help="only instruments whose name contains this text")
    p.add_argument("--report", default="report.json")
    p.add_argument("--max-forward-requests", type=int, default=40)
    p.add_argument("--min-interval", type=float, default=3.0, help="seconds between Deriv requests")
    return p


def main(argv=None, store=None, deriv=None) -> int:
    args = build_parser().parse_args(argv)
    cfg = Config(mode=args.mode, writes_enabled=os.environ.get("CANDLE_WRITES_ENABLED", "").lower() == "true",
                 max_forward_requests=args.max_forward_requests)
    if store is None:
        from daily_updater.r2_store import R2Store, StoreConfigError
        try:
            store = R2Store.from_env()
        except StoreConfigError as exc:
            print(f"CONFIG ERROR: {exc}")
            return 2
    deriv = deriv or DerivClient(min_interval=args.min_interval)
    print(f"mode={cfg.mode} writes={'ON' if cfg.will_write else 'OFF'}", flush=True)
    report = run(cfg, store, deriv, only=args.only)
    with open(args.report, "w", encoding="utf-8") as fh:
        json.dump(report, fh, indent=2)
    md = markdown_summary(report)
    print("\n" + md)
    summary_path = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary_path:
        with open(summary_path, "a", encoding="utf-8") as fh:
            fh.write(md)
    return 0 if report["summary"]["failed"] == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
