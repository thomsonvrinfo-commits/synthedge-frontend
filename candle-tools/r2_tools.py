#!/usr/bin/env python3
"""R2 tools for the SynthEdge candle bucket, driven through `wrangler`.

  backup    Download the CURRENT production files into --old-dir and write backup_index.json
            (the inventory the converter requires). Read-only.
  upload    Publish the approved files from a converter manifest. DRY-RUN BY DEFAULT.
            Writing needs --execute AND --approve <hash of the manifest you reviewed>.
  verify    Download the published keys and check hash, schema, rows, compression. Read-only.
  rollback  Put the backed-up files back for keys this tool replaced.

Safety rules baked in
  * Only files the converter marked approved are ever uploaded; an instrument is all-or-nothing.
  * Before ANY write, every destination is re-read from production. If it no longer matches the
    inventory (someone/something changed it since the backup) the whole run is refused.
  * Re-running is safe: keys already holding the new bytes are skipped.
  * Every upload is read back and checked (sha256 + schema) before the next one starts.
  * A "key does not exist" answer is recognised narrowly (R2 code 10007). Any other failure,
    including a wrong bucket or a missing wrangler, is an ERROR and never treated as "new".
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from typing import Dict, List, Optional, Tuple

from candle_core import BUCKET, all_instruments, describe_parquet, sha256_file
from convert_mt5 import load_inventory

NOT_FOUND_RE = re.compile(r"specified key does not exist|NoSuchKey|code:\s*10007", re.I)


# ─── wrangler wrapper ───────────────────────────────────────────────────────
class Wrangler:
    def __init__(self, exe: str = "wrangler", use_npx: bool = False, retries: int = 3,
                 retry_delay: float = 3.0, sleep=time.sleep, timeout: int = 300):
        if use_npx:
            self.base = ["npx", "wrangler"]
        elif exe.lower().endswith(".py"):
            self.base = [sys.executable, exe]  # lets tests (and Windows) run a Python stand-in for wrangler
        else:
            self.base = [shutil.which(exe) or exe]
        self.retries, self.retry_delay, self.sleep, self.timeout = retries, retry_delay, sleep, timeout

    def _run(self, args: List[str]) -> Tuple[int, str]:
        try:
            p = subprocess.run(self.base + args, capture_output=True, text=True, timeout=self.timeout)
        except FileNotFoundError:
            return 127, f"could not run {self.base[0]!r}: not found (is wrangler installed and on PATH?)"
        except subprocess.TimeoutExpired:
            return 124, "wrangler timed out"
        return p.returncode, (p.stdout or "") + (p.stderr or "")

    def get(self, key: str, dest: str) -> Tuple[str, str]:
        """-> ('ok'|'not_found'|'error', detail)"""
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        if os.path.exists(dest):
            os.remove(dest)  # never let a stale file masquerade as a fresh download
        rc, out = self._run(["r2", "object", "get", f"{BUCKET}/{key}", "--file", dest, "--remote"])
        if rc == 0 and os.path.exists(dest):
            return "ok", ""
        if os.path.exists(dest):
            os.remove(dest)
        if rc != 0 and NOT_FOUND_RE.search(out):
            return "not_found", ""
        return "error", out.strip()[-400:] or f"wrangler exit code {rc}"

    def put(self, key: str, src: str) -> Tuple[str, str]:
        detail = ""
        for attempt in range(1, self.retries + 1):
            rc, out = self._run(["r2", "object", "put", f"{BUCKET}/{key}", "--file", src, "--remote"])
            if rc == 0:
                return "ok", f"attempt {attempt}"
            detail = out.strip()[-400:] or f"wrangler exit code {rc}"
            if attempt < self.retries:
                self.sleep(self.retry_delay * attempt)
        return "error", detail


def make_wrangler(args) -> Wrangler:
    return Wrangler(args.wrangler, args.npx, retries=args.retries, retry_delay=args.retry_delay)


# ─── helpers ────────────────────────────────────────────────────────────────
def now_utc() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def month_range(a: str, b: str) -> List[str]:
    y, m = map(int, a.split("-"))
    y2, m2 = map(int, b.split("-"))
    out = []
    while (y, m) <= (y2, m2):
        out.append(f"{y:04d}-{m:02d}")
        m += 1
        if m == 13:
            y, m = y + 1, 1
    return out


def read_json(path: str):
    with open(path, "r", encoding="utf-8") as fh:
        return json.load(fh)


def log_event(log_path: str, **ev) -> None:
    ev = {"ts": now_utc(), **ev}
    with open(log_path, "a", encoding="utf-8") as fh:
        fh.write(json.dumps(ev) + "\n")
    print(f"  [{ev.get('result', ev.get('event', ''))}] {ev.get('key', '')} {ev.get('detail', '')}".rstrip(), flush=True)


# ─── backup ─────────────────────────────────────────────────────────────────
def cmd_backup(args) -> int:
    w = make_wrangler(args)
    to_month = args.to_month or datetime.now(timezone.utc).strftime("%Y-%m")
    months = month_range(args.from_month, to_month)
    idx_path = os.path.join(args.old_dir, "backup_index.json")
    entries: Dict[str, dict] = {}
    if os.path.exists(idx_path):
        try:
            entries = dict(read_json(idx_path).get("entries", {}))
        except Exception:
            entries = {}
    os.makedirs(args.old_dir, exist_ok=True)
    errors = 0
    for inst in all_instruments():
        if args.only and args.only.lower() not in inst.name.lower():
            continue
        for mth in months:
            key = f"{inst.prefix}/{mth}.parquet"
            dest = os.path.join(args.old_dir, *key.split("/"))
            status, detail = w.get(key, dest)
            if status == "ok":
                try:
                    meta = describe_parquet(dest)
                except Exception as exc:
                    entries[key] = {"status": "error", "detail": f"downloaded but unreadable parquet: {exc}"}
                    errors += 1
                    print(f"  ERROR    {key}: unreadable parquet")
                    continue
                entries[key] = {"status": "downloaded", "sha256": sha256_file(dest), "size": os.path.getsize(dest),
                                "rows": meta["rows"], "schema_issues": meta["schema_issues"]}
                print(f"  have     {key} ({meta['rows']} rows)")
            elif status == "not_found":
                entries[key] = {"status": "not_found"}
                print(f"  absent   {key}")
            else:
                entries[key] = {"status": "error", "detail": detail}
                errors += 1
                print(f"  ERROR    {key}: {detail[:100]}")
    with open(idx_path, "w", encoding="utf-8") as fh:
        json.dump({"bucket": BUCKET, "created_utc": now_utc(), "from_month": args.from_month, "to_month": to_month,
                   "entries": entries}, fh, indent=2)
    print(f"\ninventory written: {idx_path}  ({len(entries)} keys, {errors} error(s))")
    if errors:
        print("Some keys could not be inspected. The converter will treat those months as BLOCKED until a re-run succeeds.")
    return 0 if not errors else 2


# ─── upload ─────────────────────────────────────────────────────────────────
def manifest_hash(out_dir: str) -> str:
    return sha256_file(os.path.join(out_dir, "manifest.json"))[:12]


def build_plan(args, manifest, inventory) -> Tuple[List[dict], List[str]]:
    refusals: List[str] = []
    summary = manifest.get("summary", {})
    if not summary.get("all_approved") and not args.allow_partial:
        refusals.append("manifest is not fully approved (see approval_blockers / BLOCKED instruments). "
                        "Fix the blockers, or pass --allow-partial to publish only the approved instruments.")
    chosen = [r for r in manifest["instruments"]
              if r.get("approved_for_upload") and (not args.only or args.only.lower() in r["instrument"].lower())]
    if not chosen:
        refusals.append("no approved instruments to upload")
    plan: List[dict] = []
    for r in chosen:
        for m in sorted(r["months"], key=lambda x: x["key"]):
            if not m.get("approved"):
                refusals.append(f"{m['key']} is not approved but belongs to an 'approved' instrument - manifest inconsistent")
                continue
            path = os.path.join(args.out_dir, *m["key"].split("/"))
            item = {"key": m["key"], "path": path, "sha256": m["sha256"], "rows": m["rows"], "instrument": r["instrument"]}
            if not os.path.exists(path):
                refusals.append(f"{m['key']}: local file missing: {path}")
            elif sha256_file(path) != m["sha256"]:
                refusals.append(f"{m['key']}: local file changed since it was validated (hash differs from manifest)")
            else:
                meta = describe_parquet(path)
                bad = list(meta["schema_issues"])
                if str(meta["compression"]).upper() != "SNAPPY":
                    bad.append(f"compression {meta['compression']}")
                if meta["row_groups"] != 1:
                    bad.append(f"{meta['row_groups']} row groups")
                if meta["rows"] != m["rows"]:
                    bad.append(f"rows {meta['rows']} != manifest {m['rows']}")
                if bad:
                    refusals.append(f"{m['key']}: output file problem: {'; '.join(bad)}")
            entry = (inventory or {}).get("entries", {}).get(m["key"])
            if entry is None or entry.get("status") not in ("downloaded", "not_found"):
                refusals.append(f"{m['key']}: no usable inventory record (status={None if entry is None else entry.get('status')})")
            item["inventory"] = entry
            plan.append(item)
    return plan, refusals


def preflight_remote(w: Wrangler, plan: List[dict], scratch: str) -> List[str]:
    """Read every destination from production and decide create / replace / already_published."""
    refusals: List[str] = []
    for it in plan:
        tmp = os.path.join(scratch, "remote", *it["key"].split("/"))
        status, detail = w.get(it["key"], tmp)
        inv = it["inventory"] or {}
        if status == "ok":
            rsha = sha256_file(tmp)
            if rsha == it["sha256"]:
                it["action"] = "already_published"
            elif inv.get("status") == "downloaded" and rsha == inv.get("sha256"):
                it["action"] = "replace"
            else:
                it["action"] = "REFUSE"
                refusals.append(f"{it['key']}: production has changed since the backup "
                                f"(remote {rsha[:12]} != inventory {str(inv.get('sha256'))[:12]}). Re-run backup and re-convert.")
        elif status == "not_found":
            if inv.get("status") == "not_found":
                it["action"] = "create"
            else:
                it["action"] = "REFUSE"
                refusals.append(f"{it['key']}: inventory says production had a file but it is now gone")
        else:
            it["action"] = "REFUSE"
            refusals.append(f"{it['key']}: could not read production ({detail[:120]})")
    return refusals


def verify_remote(w: Wrangler, key: str, expected_sha: str, expected_rows: int, scratch: str) -> Tuple[bool, str]:
    dest = os.path.join(scratch, "verify", *key.split("/"))
    status, detail = w.get(key, dest)
    if status != "ok":
        return False, f"could not read back ({status}): {detail[:120]}"
    got = sha256_file(dest)
    if got != expected_sha:
        return False, f"read-back hash {got[:12]} != expected {expected_sha[:12]}"
    meta = describe_parquet(dest)
    if meta["schema_issues"] or meta["rows"] != expected_rows or meta["row_groups"] != 1 or str(meta["compression"]).upper() != "SNAPPY":
        return False, f"read-back parquet check failed: {meta}"
    return True, "hash, schema, rows, compression ok"


def cmd_upload(args) -> int:
    mpath = os.path.join(args.out_dir, "manifest.json")
    if not os.path.exists(mpath):
        print(f"REFUSED: {mpath} not found. Run convert_mt5.py first.")
        return 2
    manifest = read_json(mpath)
    inventory, problem = load_inventory(args.old_dir)
    if inventory is None:
        print(f"REFUSED: {problem}")
        return 2
    plan, refusals = build_plan(args, manifest, inventory)
    w = make_wrangler(args)
    mhash = manifest_hash(args.out_dir)
    log_path = os.path.join(args.out_dir, "upload_log.jsonl")

    if args.execute and args.offline:
        print("REFUSED: --offline cannot be combined with --execute (production must be re-read before any write).")
        return 2
    scratch = tempfile.mkdtemp(prefix="r2tools_")
    try:
        if not refusals and not args.offline:
            refusals += preflight_remote(w, plan, scratch)

        print(f"\nPLAN ({'EXECUTE' if args.execute else 'DRY-RUN'}) - bucket {BUCKET} - manifest {mhash}")
        for it in plan:
            print(f"  {it.get('action', '(offline)'):17s} {it['key']:42s} rows={it['rows']}")
        if refusals:
            print("\nREFUSED - nothing was written:")
            for r in refusals:
                print(f"  - {r}")
            return 2
        writes = [it for it in plan if it.get("action") in ("create", "replace")]
        if not args.execute:
            print(f"\nDRY-RUN: nothing was written. {len(writes)} file(s) would be written, "
                  f"{sum(1 for i in plan if i.get('action') == 'already_published')} already published.")
            print(f"To approve exactly this manifest, re-run with:  --execute --approve {mhash}")
            return 0
        if args.approve != mhash:
            print(f"REFUSED: --approve must equal the hash of the manifest you reviewed ({mhash}).")
            return 2

        for it in plan:
            key = it["key"]
            if it["action"] == "already_published":
                log_event(log_path, key=key, result="skipped_already_published", sha256=it["sha256"])
                continue
            status, detail = w.put(key, it["path"])
            if status != "ok":
                log_event(log_path, key=key, result="put_failed", detail=detail)
                print("\nSTOPPED. Nothing is corrupted: a failed put leaves the old file in place. "
                      "Re-run the same command to continue (finished files are skipped).")
                return 3
            ok, vd = verify_remote(w, key, it["sha256"], it["rows"], scratch)
            if not ok:
                log_event(log_path, key=key, result="verify_failed", detail=vd, action=it["action"])
                print(f"\nSTOPPED: {key} was written but failed read-back verification ({vd}).\n"
                      "Run `python r2_tools.py rollback --old-dir ... --out-dir ... --execute` to restore the backed-up files.")
                return 3
            log_event(log_path, key=key, result="uploaded_verified", action=it["action"], sha256=it["sha256"],
                      replaced_sha256=(it["inventory"] or {}).get("sha256"), detail=vd)
        print("\nDONE. All approved files published and verified by read-back.")
        return 0
    finally:
        shutil.rmtree(scratch, ignore_errors=True)


# ─── verify (read-only) ─────────────────────────────────────────────────────
def cmd_verify(args) -> int:
    manifest = read_json(os.path.join(args.out_dir, "manifest.json"))
    w = make_wrangler(args)
    scratch = tempfile.mkdtemp(prefix="r2verify_")
    results, bad = [], 0
    try:
        for r in manifest["instruments"]:
            if not r.get("approved_for_upload") or (args.only and args.only.lower() not in r["instrument"].lower()):
                continue
            for m in r["months"]:
                ok, detail = verify_remote(w, m["key"], m["sha256"], m["rows"], scratch)
                results.append({"key": m["key"], "ok": ok, "detail": detail})
                bad += 0 if ok else 1
                print(f"  {'ok  ' if ok else 'FAIL'} {m['key']}: {detail}")
    finally:
        shutil.rmtree(scratch, ignore_errors=True)
    with open(os.path.join(args.out_dir, "verify_report.json"), "w", encoding="utf-8") as fh:
        json.dump({"checked_utc": now_utc(), "results": results}, fh, indent=2)
    print(f"\n{len(results) - bad}/{len(results)} keys verified.")
    return 0 if results and not bad else 2


# ─── rollback ───────────────────────────────────────────────────────────────
def cmd_rollback(args) -> int:
    log_path = os.path.join(args.out_dir, "upload_log.jsonl")
    if not os.path.exists(log_path):
        print("Nothing to roll back: no upload_log.jsonl")
        return 0
    inventory, problem = load_inventory(args.old_dir)
    if inventory is None:
        print(f"REFUSED: {problem}")
        return 2
    events = [json.loads(line) for line in open(log_path, encoding="utf-8") if line.strip()]
    touched = {e["key"]: e for e in events if e.get("result") in ("uploaded_verified", "verify_failed")}
    replaced = {k: e for k, e in touched.items() if e.get("action") == "replace"}
    created = [k for k, e in touched.items() if e.get("action") == "create"]
    w = make_wrangler(args)
    print(f"Rollback plan ({'EXECUTE' if args.execute else 'DRY-RUN'}): restore {len(replaced)} replaced file(s).")
    problems = []
    for key in sorted(replaced):
        entry = inventory["entries"].get(key, {})
        path = os.path.join(args.old_dir, *key.split("/"))
        if entry.get("status") != "downloaded" or not os.path.exists(path) or sha256_file(path) != entry.get("sha256"):
            problems.append(f"{key}: backed-up original is missing or does not match the inventory")
        print(f"  restore {key}")
    if problems:
        print("REFUSED:\n  - " + "\n  - ".join(problems))
        return 2
    if not args.execute:
        print("DRY-RUN: nothing written. Add --execute to restore.")
    else:
        for key in sorted(replaced):
            status, detail = w.put(key, os.path.join(args.old_dir, *key.split("/")))
            log_event(log_path, key=key, result="rolled_back" if status == "ok" else "rollback_failed", detail=detail)
            if status != "ok":
                return 3
    if created:
        print("\nNewly created keys are NOT removed automatically. Delete them yourself if you want them gone:")
        for k in sorted(created):
            print(f"  wrangler r2 object delete {BUCKET}/{k} --remote")
    return 0


# ─── CLI ────────────────────────────────────────────────────────────────────
def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--wrangler", default="wrangler", help="wrangler executable (default: wrangler)")
    common.add_argument("--npx", action="store_true", help="run `npx wrangler` instead of a wrangler executable")
    common.add_argument("--retries", type=int, default=3)
    common.add_argument("--retry-delay", type=float, default=3.0)
    sub = p.add_subparsers(dest="cmd", required=True)

    b = sub.add_parser("backup", parents=[common], help="download current production files + write the inventory")
    b.add_argument("--old-dir", required=True)
    b.add_argument("--from-month", default="2026-07")
    b.add_argument("--to-month", default=None, help="default: the current UTC month")
    b.add_argument("--only", default=None)
    b.set_defaults(fn=cmd_backup)

    u = sub.add_parser("upload", parents=[common], help="publish approved files (dry-run unless --execute)")
    u.add_argument("--out-dir", required=True, help="the converter output folder (holds manifest.json)")
    u.add_argument("--old-dir", required=True, help="the backup folder (holds backup_index.json)")
    u.add_argument("--execute", action="store_true")
    u.add_argument("--approve", default=None, help="the manifest hash printed by the dry-run")
    u.add_argument("--allow-partial", action="store_true")
    u.add_argument("--offline", action="store_true", help="skip reading production (dry-run only)")
    u.add_argument("--only", default=None)
    u.set_defaults(fn=cmd_upload)

    v = sub.add_parser("verify", parents=[common], help="read back published keys and check them")
    v.add_argument("--out-dir", required=True)
    v.add_argument("--only", default=None)
    v.set_defaults(fn=cmd_verify)

    r = sub.add_parser("rollback", parents=[common], help="restore backed-up files for keys this tool replaced")
    r.add_argument("--out-dir", required=True)
    r.add_argument("--old-dir", required=True)
    r.add_argument("--execute", action="store_true")
    r.set_defaults(fn=cmd_rollback)
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    return args.fn(args)


if __name__ == "__main__":
    sys.exit(main())
