#!/usr/bin/env python3
"""Convert MT5 M1 CSV exports for all 18 SynthEdge instruments into monthly
parquet files in the established production format, with validation and a
manifest that decides what is safe to upload.

Nothing here talks to R2. It reads CSVs and an "old" folder (a download of the
current production files), and writes validated parquet + manifest.json.

Key safety rules
  * The CSV clock offset is REQUIRED (no silent default). The July 1-16
    comparison against the old files proves whether the offset is right.
  * A month file is only approved if it matches the old file exactly over the
    old file's time range (every old candle present and identical).
  * An instrument is uploaded all-or-nothing: if any of its months is not
    approved, none of its months are.
  * Missing minutes are reported, never filled and never treated as fatal by
    themselves (large ones are flagged). Valid candles are never discarded.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
from datetime import datetime, timedelta, timezone
from typing import Dict, List, Optional

import pyarrow.parquet as pq

from candle_core import (
    ALL_FIELDS, BUCKET, COLUMNS, Instrument, Row, all_instruments, build_table,
    check_row, describe_parquet, dt_to_us, find_gaps, instrument_from_filename,
    iso_from_us, month_key_from_us, schema_issues, sha256_bytes, sha256_file,
    summarize_gaps, table_to_dict, write_parquet,
)
from compare import GapFillPolicy, compare_candles, is_approved

DEFAULT_COLUMNS = ["DATE", "TIME", "OPEN", "HIGH", "LOW", "CLOSE", "TICKVOL", "VOL", "SPREAD"]
REQUIRED = ["DATE", "TIME", "OPEN", "HIGH", "LOW", "CLOSE", "TICKVOL", "SPREAD"]
_DATE_RE = re.compile(r"^\d{4}[.\-/]\d{1,2}[.\-/]\d{1,2}$")
MAX_SAMPLES = 20


# ─── CSV reading ────────────────────────────────────────────────────────────
def _open_text(path: str):
    with open(path, "rb") as fh:
        head = fh.read(4)
    if head.startswith(b"\xff\xfe") or head.startswith(b"\xfe\xff"):
        enc = "utf-16"
    elif head.startswith(b"\xef\xbb\xbf"):
        enc = "utf-8-sig"
    else:
        enc = "utf-8"
    return open(path, "r", encoding=enc, newline="", errors="replace")


def _detect_delim(line: str) -> Optional[str]:
    for d in ("\t", ";", ","):
        if d in line:
            return d
    return None  # whitespace


def _split(line: str, delim: Optional[str]) -> List[str]:
    return [p.strip() for p in (line.split(delim) if delim else line.split())]


class ParseResult:
    def __init__(self):
        self.rows: List[Row] = []
        self.linenos: Dict[int, int] = {}
        self.read = 0
        self.parse_errors: List[dict] = []
        self.parse_error_count = 0
        self.invalid_rows: List[dict] = []
        self.invalid_count = 0
        self.invalid_reasons: Dict[str, int] = {}
        self.quarantined: List[str] = []
        self.header_issue: Optional[str] = None
        self.unsorted = False
        self.dup_identical = 0
        self.dup_conflicting: List[dict] = []
        self.dup_conflicting_count = 0


def parse_csv(path: str, offset_hours: float, quarantine_invalid: bool = False) -> ParseResult:
    res = ParseResult()
    offset = timedelta(hours=offset_hours)
    raw_rows = []
    with _open_text(path) as fh:
        delim = None
        idx = None
        for lineno, line in enumerate(fh, start=1):
            line = line.rstrip("\r\n")
            if not line.strip():
                continue
            if idx is None:
                delim = _detect_delim(line)
                parts = _split(line, delim)
                first = parts[0].strip("<>").strip()
                if _DATE_RE.match(first):  # no header line: assume the standard MT5 column order
                    idx = {n: i for i, n in enumerate(DEFAULT_COLUMNS)}
                else:
                    names = [p.strip("<>").strip().upper() for p in parts]
                    idx = {n: i for i, n in enumerate(names)}
                    missing = [c for c in REQUIRED if c not in idx]
                    if missing:
                        res.header_issue = f"missing required column(s) {missing}; header was {names}"
                        return res
                    continue
            parts = _split(line, delim)
            res.read += 1
            try:
                y, m, d = re.split(r"[.\-/]", parts[idx["DATE"]])
                tp = parts[idx["TIME"]].split(":")
                hh, mm = int(tp[0]), int(tp[1])
                ss = int(tp[2]) if len(tp) > 2 else 0
                local = datetime(int(y), int(m), int(d), hh, mm, ss)
                o, h, l, c = (float(parts[idx[k]]) for k in ("OPEN", "HIGH", "LOW", "CLOSE"))
                tv = int(float(parts[idx["TICKVOL"]]))
                sp = int(float(parts[idx["SPREAD"]]))
            except Exception as exc:  # malformed row
                res.parse_error_count += 1
                if len(res.parse_errors) < MAX_SAMPLES:
                    res.parse_errors.append({"line": lineno, "error": str(exc), "raw": line[:120]})
                continue
            reason = None
            if ss != 0:
                reason = "minute_misaligned_seconds_not_zero"
            else:
                reason = check_row(o, h, l, c, tv, sp)
            if reason:
                res.invalid_count += 1
                res.invalid_reasons[reason] = res.invalid_reasons.get(reason, 0) + 1
                if len(res.invalid_rows) < MAX_SAMPLES:
                    res.invalid_rows.append({"line": lineno, "reason": reason, "raw": line[:120]})
                if quarantine_invalid:
                    res.quarantined.append(line)
                continue
            raw_rows.append((dt_to_us(local - offset), o, h, l, c, tv, sp, lineno))

    prev = None
    for r in raw_rows:
        if prev is not None and r[0] < prev:
            res.unsorted = True
            break
        prev = r[0]
    raw_rows.sort(key=lambda r: r[0])  # stable
    out: List[Row] = []
    for r in raw_rows:
        row = r[:7]
        if out and out[-1][0] == row[0]:
            if out[-1][1:] == row[1:]:
                res.dup_identical += 1
            else:
                res.dup_conflicting_count += 1
                if len(res.dup_conflicting) < MAX_SAMPLES:
                    res.dup_conflicting.append({"time": iso_from_us(row[0]), "kept": list(out[-1][1:]), "other": list(row[1:])})
            continue
        out.append(row)
    res.rows = out
    return res


# ─── Per-instrument conversion ──────────────────────────────────────────────
def fatal_reasons(res: ParseResult, quarantine_invalid: bool) -> List[str]:
    reasons = []
    if res.header_issue:
        reasons.append(f"header: {res.header_issue}")
    if res.parse_error_count:
        reasons.append(f"{res.parse_error_count} unparseable row(s)")
    if res.invalid_count and not quarantine_invalid:
        reasons.append(f"{res.invalid_count} invalid candle(s): {res.invalid_reasons}")
    if res.dup_conflicting_count:
        reasons.append(f"{res.dup_conflicting_count} conflicting duplicate timestamp(s)")
    if not res.rows:
        reasons.append("no valid rows")
    return reasons


def load_inventory(old_dir: str):
    """The inventory (backup_index.json) is MANDATORY. Returns (inventory, problem)."""
    p = os.path.join(old_dir, "backup_index.json")
    if not os.path.exists(p):
        return None, ("no backup_index.json in --old-dir. Run `python r2_tools.py backup` first so we know exactly "
                      "what production holds. Without it nothing can be approved.")
    try:
        with open(p, "r", encoding="utf-8") as fh:
            data = json.load(fh)
    except Exception as exc:
        return None, f"backup_index.json is unreadable: {exc}"
    if not isinstance(data.get("entries"), dict):
        return None, "backup_index.json has no 'entries' - it is not a valid inventory"
    return data, None


def decide_month(key: str, old_dir: str, inventory, inventory_problem):
    """Return (old_table_or_None, blocking_reason_or_None). Fails closed on any doubt."""
    if inventory is None:
        return None, f"inventory missing: {inventory_problem}"
    entry = inventory["entries"].get(key)
    if entry is None:
        return None, "no inventory record for this key (re-run `r2_tools.py backup` with a month range that includes it)"
    status = entry.get("status")
    path = os.path.join(old_dir, *key.split("/"))
    if status == "error":
        return None, f"backup of the production file failed ({entry.get('detail', 'no detail')}), so it cannot be compared"
    if status == "not_found":
        if os.path.exists(path):
            return None, "inventory says production has no such file, but a file exists in --old-dir (inconsistent)"
        return None, None  # confirmed absent: brand-new month
    if status == "downloaded":
        if not os.path.exists(path):
            return None, "inventory says this file was downloaded but it is missing from --old-dir"
        if sha256_file(path) != entry.get("sha256"):
            return None, "file in --old-dir does not match the hash recorded in the inventory (changed or partial download)"
        try:
            return pq.read_table(path), None
        except Exception as exc:
            return None, f"old file exists but is unreadable: {exc}"
    return None, f"unknown inventory status {status!r}"


def convert_instrument(inst: Instrument, csv_path: str, args, inventory, inventory_problem) -> dict:
    rec = {
        "instrument": inst.name,
        "prefix": inst.prefix,
        "csv": os.path.basename(csv_path),
        "csv_sha256": sha256_file(csv_path),
        "valid": False,
        "fatal": [],
        "warnings": [],
        "months": [],
        "approved_for_upload": False,
    }
    res = parse_csv(csv_path, args.csv_utc_offset_hours, args.quarantine_invalid)
    rec["rows_read"] = res.read
    rec["rows_valid"] = len(res.rows)
    rec["duplicates_identical_dropped"] = res.dup_identical
    rec["was_unsorted_in_source"] = res.unsorted
    if res.parse_errors:
        rec["parse_error_samples"] = res.parse_errors
    if res.invalid_rows:
        rec["invalid_row_samples"] = res.invalid_rows
    if res.dup_conflicting:
        rec["conflicting_duplicate_samples"] = res.dup_conflicting
    if res.quarantined:
        qdir = os.path.join(args.out_dir, "_quarantine")
        os.makedirs(qdir, exist_ok=True)
        with open(os.path.join(qdir, f"{inst.prefix.replace('/', '_')}.csv"), "w", encoding="utf-8") as fh:
            fh.write("\n".join(res.quarantined) + "\n")
        rec["warnings"].append(f"{len(res.quarantined)} invalid row(s) quarantined (excluded, saved to _quarantine/)")

    rec["fatal"] = fatal_reasons(res, args.quarantine_invalid)
    if rec["fatal"]:
        return rec
    rec["valid"] = True

    ts = [r[0] for r in res.rows]
    rec["range_utc"] = [iso_from_us(ts[0]), iso_from_us(ts[-1])]
    gaps = find_gaps(ts)
    rec["gaps"] = summarize_gaps(gaps)
    big = [g for g in gaps if g[2] > args.max_gap_minutes]
    if big:
        rec["warnings"].append(
            f"{len(big)} gap(s) longer than {args.max_gap_minutes} min (largest {max(g[2] for g in big)} min) - review before upload"
        )

    by_month: Dict[str, List[Row]] = {}
    for row in res.rows:
        by_month.setdefault(month_key_from_us(row[0]), []).append(row)

    skipped = sorted(m for m in by_month if m < args.replace_from)
    if skipped:
        rec["skipped_months_before_replace_from"] = skipped

    verified_overlap = False
    for month in sorted(m for m in by_month if m >= args.replace_from):
        rows = by_month[month]
        table = build_table(rows)
        key = f"{inst.prefix}/{month}.parquet"
        out_path = os.path.join(args.out_dir, *key.split("/"))
        os.makedirs(os.path.dirname(out_path), exist_ok=True)
        write_parquet(table, out_path)
        meta = describe_parquet(out_path)
        m = {
            "key": key,
            "path": out_path,
            "rows": table.num_rows,
            "min_utc": iso_from_us(rows[0][0]),
            "max_utc": iso_from_us(rows[-1][0]),
            "sha256": sha256_file(out_path),
            "size_bytes": os.path.getsize(out_path),
            "row_groups": meta["row_groups"],
            "compression": str(meta["compression"]),
            "approved": False,
            "reason": "",
        }
        problems = list(meta["schema_issues"])
        if str(meta["compression"]).upper() != "SNAPPY":
            problems.append(f"compression is {meta['compression']}, expected SNAPPY")
        if meta["row_groups"] != 1:
            problems.append(f"{meta['row_groups']} row groups, expected 1")

        old_tbl, block = decide_month(key, args.old_dir, inventory, inventory_problem)
        m["_pending_new_month"] = False
        if problems:
            m["reason"] = "output format problem: " + "; ".join(problems)
        elif block:
            m["reason"] = block
        elif old_tbl is not None:
            oi = schema_issues(old_tbl.schema)
            policy = GapFillPolicy(args.max_gap_fill_run, args.max_gap_fill_total) if args.allow_gap_fill else None
            cmp_ = compare_candles(table_to_dict(old_tbl, ALL_FIELDS), table_to_dict(table, ALL_FIELDS), ALL_FIELDS,
                                   gap_fill=policy)
            m["comparison_with_old"] = cmp_.to_dict()
            m["comparison_status"] = cmp_.status
            if oi:
                m["comparison_with_old"]["old_file_schema_issues"] = oi
                m["reason"] = "existing production file does not have the established schema: " + "; ".join(oi)
            elif is_approved(cmp_):
                m["approved"] = True
                m["reason"] = (f"matches old file on all {cmp_.identical} old candles"
                               + (f"; {cmp_.extra_explained} min of old holes filled (allowed by policy)" if cmp_.extra_explained else ""))
                if cmp_.compared >= args.min_verified_rows:
                    verified_overlap = True
            else:
                m["reason"] = (
                    f"{cmp_.status}: {cmp_.mismatched} mismatched, {cmp_.missing_in_new} missing in new, "
                    f"{cmp_.extra_unexplained} unexplained extra"
                    + (f"; {cmp_.notes[0]}" if cmp_.notes else "")
                )
        else:
            m["_pending_new_month"] = True
            m["reason"] = "new month (confirmed absent from production) - awaiting offset verification"
        rec["months"].append(m)

    # A brand-new month is only approved if the CSV clock offset has been PROVEN by an exact match
    # against existing production data for this instrument.
    for m in rec["months"]:
        if m.pop("_pending_new_month", False):
            if verified_overlap:
                m["approved"] = True
                m["reason"] = "new month; UTC offset verified by exact match with existing data"
            else:
                m["reason"] = ("new month, but the UTC offset is NOT verified: no existing production month overlapped "
                               f"this CSV with >= {args.min_verified_rows} identical candles")
    rec["offset_verified_by_existing_data"] = verified_overlap
    all_ok = all(m["approved"] for m in rec["months"]) if rec["months"] else False

    if not rec["months"]:
        rec["fatal"].append(f"no months >= {args.replace_from} in this CSV")
        rec["valid"] = False
        return rec
    rec["approved_for_upload"] = all_ok and not big_blocking(rec, args)
    return rec


def big_blocking(rec: dict, args) -> bool:
    """Large gaps do not block by themselves unless --block-on-large-gaps is set."""
    return bool(args.block_on_large_gaps and any("gap(s) longer" in w for w in rec["warnings"]))


# ─── Main ───────────────────────────────────────────────────────────────────
def find_csvs(csv_dir: str):
    found: Dict[str, List[str]] = {}
    ignored = []
    for fn in sorted(os.listdir(csv_dir)):
        if not fn.lower().endswith(".csv"):
            continue
        inst = instrument_from_filename(fn)
        if inst is None:
            ignored.append(fn)
        else:
            found.setdefault(inst.name, []).append(os.path.join(csv_dir, fn))
    return found, ignored


def run(args) -> dict:
    os.makedirs(args.out_dir, exist_ok=True)
    inventory, inventory_problem = load_inventory(args.old_dir)
    found, ignored = find_csvs(args.csv_dir)
    insts = [i for i in all_instruments() if not args.only or args.only.lower() in i.name.lower()]

    manifest = {
        "tool": "convert_mt5.py",
        "generated_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "bucket": BUCKET,
        "params": {
            "csv_utc_offset_hours": args.csv_utc_offset_hours,
            "replace_from": args.replace_from,
            "max_gap_minutes": args.max_gap_minutes,
            "quarantine_invalid": args.quarantine_invalid,
            "inventory_present": inventory is not None,
            "allow_gap_fill": args.allow_gap_fill,
            "min_verified_rows": args.min_verified_rows,
        },
        "ignored_csv_files": ignored,
        "instruments": [],
        "missing_instruments": [],
        "ambiguous_instruments": [],
        "approval_blockers": [],
    }
    for inst in insts:
        paths = found.get(inst.name, [])
        if not paths:
            manifest["missing_instruments"].append(inst.name)
            continue
        if len(paths) > 1:
            manifest["ambiguous_instruments"].append({"instrument": inst.name, "files": [os.path.basename(p) for p in paths]})
            continue
        print(f"... converting {inst.name}", flush=True)
        manifest["instruments"].append(convert_instrument(inst, paths[0], args, inventory, inventory_problem))

    if inventory is None:
        manifest["approval_blockers"].append(f"INVENTORY MISSING: {inventory_problem}")
    for n in manifest["missing_instruments"]:
        manifest["approval_blockers"].append(f"no CSV found for {n}")
    for a in manifest["ambiguous_instruments"]:
        manifest["approval_blockers"].append(f"more than one CSV for {a['instrument']}: {a['files']}")
    ok = sum(1 for r in manifest["instruments"] if r["approved_for_upload"])
    complete = not manifest["approval_blockers"]
    manifest["summary"] = {
        "instruments_expected": len(insts),
        "instruments_converted": len(manifest["instruments"]),
        "instruments_approved_for_upload": ok,
        "all_instruments_present": not manifest["missing_instruments"] and not manifest["ambiguous_instruments"],
        "all_approved": complete and ok == len(insts),
    }
    with open(os.path.join(args.out_dir, "manifest.json"), "w", encoding="utf-8") as fh:
        json.dump(manifest, fh, indent=2)
    return manifest


def print_report(m: dict) -> None:
    print("\n=== RESULT ===")
    for r in m["instruments"]:
        flag = "APPROVED " if r["approved_for_upload"] else "BLOCKED  "
        print(f"{flag} {r['instrument']:28s} rows={r.get('rows_valid', 0):>7}")
        for f in r["fatal"]:
            print(f"           FATAL: {f}")
        for w in r["warnings"]:
            print(f"           warn : {w}")
        for mo in r["months"]:
            print(f"           {'ok ' if mo['approved'] else 'NO '} {mo['key']}: {mo['reason']}")
    for b in m["approval_blockers"]:
        print(f"BLOCKER  {b}")
    for i in m["ignored_csv_files"]:
        print(f"ignored  {i} (not a recognised instrument file name)")
    s = m["summary"]
    print(f"\n{s['instruments_approved_for_upload']}/{s['instruments_expected']} instruments approved. "
          f"all_approved={s['all_approved']}. Nothing has been uploaded.")


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--csv-dir", required=True, help="folder with the 18 MT5 CSV exports")
    p.add_argument("--out-dir", required=True, help="where validated parquet + manifest.json are written")
    p.add_argument("--old-dir", required=True, help="folder holding a download of the CURRENT production files (see r2_tools.py backup)")
    p.add_argument("--csv-utc-offset-hours", type=float, required=True,
                   help="hours the CSV clock is AHEAD of UTC (UTC = csv - offset). Use 0 only if the CSV is already UTC. "
                        "The July comparison tells you if this is right.")
    p.add_argument("--replace-from", default="2026-07", help="first month this run may produce (default 2026-07); earlier months are never touched")
    p.add_argument("--max-gap-minutes", type=int, default=60, help="gaps longer than this are flagged (never filled)")
    p.add_argument("--block-on-large-gaps", action="store_true", help="treat flagged large gaps as blocking")
    p.add_argument("--quarantine-invalid", action="store_true", help="exclude invalid rows (saved to _quarantine/) instead of failing the instrument")
    p.add_argument("--allow-gap-fill", action="store_true",
                   help="accept new candles that exactly fill small holes in the old data (default: such extras BLOCK approval)")
    p.add_argument("--max-gap-fill-run", type=int, default=10, help="with --allow-gap-fill: longest single hole accepted")
    p.add_argument("--max-gap-fill-total", type=int, default=60, help="with --allow-gap-fill: total minutes accepted per file")
    p.add_argument("--min-verified-rows", type=int, default=1000,
                   help="identical overlapping candles needed to consider the UTC offset proven (default 1000)")
    p.add_argument("--only", default=None, help="only convert instruments whose name contains this text")
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    manifest = run(args)
    print_report(manifest)
    return 0 if manifest["summary"]["all_approved"] else 2


if __name__ == "__main__":
    sys.exit(main())
