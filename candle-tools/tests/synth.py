"""Synthetic data helpers for tests. Nothing here resembles real market data."""
import json
import os
import random
from datetime import datetime, timedelta

from candle_core import (all_instruments, build_table, dt_to_us, month_key_from_us, sha256_file,
                         us_to_dt, write_parquet)

JUL1 = datetime(2026, 7, 1)
OLD_END = datetime(2026, 7, 16, 13, 10)


def make_candles(start: datetime, minutes: int, seed: int = 1, price0: float = 1000.0):
    """Deterministic valid M1 candles (UTC, naive datetimes), one per minute."""
    rnd = random.Random(seed)
    p = price0
    rows = []
    for i in range(minutes):
        o = round(p, 3)
        c = round(max(1.0, o + rnd.uniform(-1, 1)), 3)
        h = round(max(o, c) + rnd.uniform(0, 0.5), 3)
        l = round(max(0.5, min(o, c) - rnd.uniform(0, 0.5)), 3)
        rows.append((dt_to_us(start + timedelta(minutes=i)), o, h, l, c, rnd.randint(1, 60), rnd.randint(0, 3)))
        p = c
    return rows


def csv_parts(row, offset_hours):
    local = us_to_dt(row[0]) + timedelta(hours=offset_hours)
    return [local.strftime("%Y.%m.%d"), local.strftime("%H:%M:%S"),
            f"{row[1]:.3f}", f"{row[2]:.3f}", f"{row[3]:.3f}", f"{row[4]:.3f}", str(row[5]), "0", str(row[6])]


def write_csv(path, rows, offset_hours=0, delim="\t", header=True, encoding="utf-8", extra_lines=None):
    lines = []
    if header:
        lines.append(delim.join(["<DATE>", "<TIME>", "<OPEN>", "<HIGH>", "<LOW>", "<CLOSE>", "<TICKVOL>", "<VOL>", "<SPREAD>"]))
    for r in rows:
        lines.append(delim.join(csv_parts(r, offset_hours)))
    if extra_lines:
        lines.extend(extra_lines)
    with open(path, "w", encoding=encoding, newline="") as fh:
        fh.write("\r\n".join(lines) + "\r\n")


def upto(rows, dt):
    cut = dt_to_us(dt)
    return [r for r in rows if r[0] <= cut]


def month_rows(rows, month):
    return [r for r in rows if month_key_from_us(r[0]) == month]


def inst(name):
    return next(i for i in all_instruments() if i.name == name)


def write_old_month(old_dir, prefix, month, rows):
    path = os.path.join(old_dir, *prefix.split("/"), f"{month}.parquet")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    write_parquet(build_table(rows), path)
    return path


def write_inventory(old_dir, entries):
    os.makedirs(old_dir, exist_ok=True)
    with open(os.path.join(old_dir, "backup_index.json"), "w") as fh:
        json.dump({"bucket": "synthetic-candles", "entries": entries}, fh)


def downloaded(path):
    return {"status": "downloaded", "sha256": sha256_file(path)}


class Env:
    pass


def make_env(tmp_path, name="Volatility 50 Index", offset=3.0, minutes=32 * 1440, seed=1,
             old_rows=None, new_months_not_found=("2026-08", "2026-09", "2026-10"), write_inventory_file=True):
    """One instrument: a CSV covering Jul 1 .. ~Aug 2 (UTC), an old July file ending Jul 16 13:10, and an inventory."""
    e = Env()
    e.inst = inst(name)
    e.candles = make_candles(JUL1, minutes, seed)
    e.csv_dir = str(tmp_path / "csv")
    e.out_dir = str(tmp_path / "out")
    e.old_dir = str(tmp_path / "old")
    os.makedirs(e.csv_dir, exist_ok=True)
    e.offset = offset
    e.csv_path = os.path.join(e.csv_dir, f"{name}_M1_202607010300_202608020300.csv")
    write_csv(e.csv_path, e.candles, offset)
    e.old_rows = old_rows if old_rows is not None else upto(month_rows(e.candles, "2026-07"), OLD_END)
    e.old_july = write_old_month(e.old_dir, e.inst.prefix, "2026-07", e.old_rows)
    e.key_july = f"{e.inst.prefix}/2026-07.parquet"
    e.entries = {e.key_july: downloaded(e.old_july)}
    for m in new_months_not_found:
        e.entries[f"{e.inst.prefix}/{m}.parquet"] = {"status": "not_found"}
    if write_inventory_file:
        write_inventory(e.old_dir, e.entries)
    return e


def args_for(e, *extra, offset=None):
    off = e.offset if offset is None else offset
    return ["--csv-dir", e.csv_dir, "--out-dir", e.out_dir, "--old-dir", e.old_dir,
            "--csv-utc-offset-hours", str(off), "--only", e.inst.name, *extra]


def load_manifest(e):
    with open(os.path.join(e.out_dir, "manifest.json")) as fh:
        return json.load(fh)
