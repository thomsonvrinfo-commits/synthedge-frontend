"""Shared building blocks for the SynthEdge candle tools.

Used by the one-time MT5 converter (convert_mt5.py) and the daily Deriv updater
(daily_updater/). Everything that defines "what a valid production candle file
is" lives here so both tools agree.

Established production format (from the alignment brief):
    timestamp: timestamp[us] | open/high/low/close: double | tick_volume: int64 | spread: int64
    SNAPPY compression, one row group per monthly file, VOL column excluded.
"""
from __future__ import annotations

import hashlib
import io
import math
import re
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Dict, Iterable, List, Optional, Sequence, Tuple

import pyarrow as pa
import pyarrow.parquet as pq

BUCKET = "synthetic-candles"
COMPRESSION = "snappy"
MINUTE_US = 60_000_000
HOUR_US = 3_600_000_000
EPOCH = datetime(1970, 1, 1)

SCHEMA = pa.schema(
    [
        ("timestamp", pa.timestamp("us")),
        ("open", pa.float64()),
        ("high", pa.float64()),
        ("low", pa.float64()),
        ("close", pa.float64()),
        ("tick_volume", pa.int64()),
        ("spread", pa.int64()),
    ]
)
COLUMNS = SCHEMA.names
PRICE_FIELDS = ("open", "high", "low", "close")
ALL_FIELDS = PRICE_FIELDS + ("tick_volume", "spread")

VOL_NUMBERS = (5, 10, 15, 25, 30, 50, 75, 90, 100)


# ─── Instruments ────────────────────────────────────────────────────────────
@dataclass(frozen=True)
class Instrument:
    name: str  # MT5 symbol name, e.g. "Volatility 90 (1s) Index"
    prefix: str  # R2 prefix, e.g. "volatility-90/s1"  (family folder, NOT a timeframe)
    deriv_symbol: str  # Deriv API code. UNVERIFIED for some (see README).


def all_instruments() -> List[Instrument]:
    out: List[Instrument] = []
    for n in VOL_NUMBERS:
        out.append(Instrument(f"Volatility {n} Index", f"volatility-{n}/m1", f"R_{n}"))
    for n in VOL_NUMBERS:
        out.append(Instrument(f"Volatility {n} (1s) Index", f"volatility-{n}/s1", f"1HZ{n}V"))
    return out


_FILENAME_RE = re.compile(r"^(?P<name>Volatility \d+(?: \(1s\))? Index)_M1_")


def instrument_from_filename(filename: str) -> Optional[Instrument]:
    """Strict match. Anything else (e.g. 'High Frequency' exports) returns None."""
    m = _FILENAME_RE.match(filename)
    if not m:
        return None
    wanted = m.group("name")
    for inst in all_instruments():
        if inst.name == wanted:
            return inst
    return None


# ─── Time helpers ───────────────────────────────────────────────────────────
def dt_to_us(dt: datetime) -> int:
    return (dt - EPOCH) // timedelta(microseconds=1)


def us_to_dt(us: int) -> datetime:
    return EPOCH + timedelta(microseconds=us)


def month_key_from_us(us: int) -> str:
    return us_to_dt(us).strftime("%Y-%m")


def iso_from_us(us: int) -> str:
    return us_to_dt(us).strftime("%Y-%m-%dT%H:%M:%S")


# ─── Row validation / gap analysis ──────────────────────────────────────────
Row = Tuple[int, float, float, float, float, int, int]  # ts_us, o, h, l, c, tick_volume, spread


def check_row(o: float, h: float, l: float, c: float, tv: int, sp: int) -> Optional[str]:
    """Return a reason string if the candle is not valid, else None."""
    for v in (o, h, l, c):
        if not math.isfinite(v):
            return "non_finite_price"
    if min(o, h, l, c) <= 0:
        return "non_positive_price"
    if h < l or h < max(o, c) or l > min(o, c):
        return "ohlc_inconsistent"
    if tv < 0 or sp < 0:
        return "negative_volume_or_spread"
    return None


def find_gaps(sorted_ts_us: Sequence[int]) -> List[Tuple[int, int, int]]:
    """Return (last_before_gap, first_after_gap, missing_minutes) for every hole."""
    gaps = []
    for a, b in zip(sorted_ts_us, sorted_ts_us[1:]):
        d = b - a
        if d > MINUTE_US:
            gaps.append((a, b, d // MINUTE_US - 1))
    return gaps


def summarize_gaps(gaps, max_samples: int = 50) -> dict:
    return {
        "count": len(gaps),
        "missing_minutes_total": int(sum(g[2] for g in gaps)),
        "largest_missing_minutes": int(max((g[2] for g in gaps), default=0)),
        "samples": [
            {"after": iso_from_us(a), "next": iso_from_us(b), "missing_minutes": int(m)}
            for a, b, m in gaps[:max_samples]
        ],
    }


# ─── Parquet helpers ────────────────────────────────────────────────────────
def build_table(rows: Iterable[Row]) -> pa.Table:
    rows = list(rows)
    cols = list(zip(*rows)) if rows else [[]] * 7
    arrays = [
        pa.array(cols[0], type=pa.timestamp("us")),
        pa.array(cols[1], type=pa.float64()),
        pa.array(cols[2], type=pa.float64()),
        pa.array(cols[3], type=pa.float64()),
        pa.array(cols[4], type=pa.float64()),
        pa.array(cols[5], type=pa.int64()),
        pa.array(cols[6], type=pa.int64()),
    ]
    return pa.Table.from_arrays(arrays, schema=SCHEMA)


def _write_kwargs(num_rows: int) -> dict:
    return dict(compression=COMPRESSION, row_group_size=max(num_rows, 1))


def write_parquet(table: pa.Table, path: str) -> None:
    pq.write_table(table, path, **_write_kwargs(table.num_rows))


def parquet_bytes(table: pa.Table) -> bytes:
    buf = io.BytesIO()
    pq.write_table(table, buf, **_write_kwargs(table.num_rows))
    return buf.getvalue()


def read_parquet_bytes(data: bytes) -> pa.Table:
    return pq.read_table(io.BytesIO(data))


def schema_issues(schema: pa.Schema) -> List[str]:
    """Compare names and types with the production schema (ignores metadata/nullability)."""
    issues = []
    got = [(f.name, f.type) for f in schema]
    want = [(f.name, f.type) for f in SCHEMA]
    if got != want:
        issues.append(f"schema mismatch: got {[(n, str(t)) for n, t in got]}, want {[(n, str(t)) for n, t in want]}")
    return issues


def describe_parquet(source) -> dict:
    """Metadata check for a path or bytes: rows, row groups, compression, schema issues."""
    f = pq.ParquetFile(io.BytesIO(source) if isinstance(source, (bytes, bytearray)) else source)
    md = f.metadata
    comp = md.row_group(0).column(0).compression if md.num_row_groups else None
    return {
        "rows": md.num_rows,
        "row_groups": md.num_row_groups,
        "compression": comp,
        "schema_issues": schema_issues(f.schema_arrow),
    }


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def table_to_dict(table: pa.Table, fields: Sequence[str]) -> Dict[int, tuple]:
    """timestamp(us) -> tuple(values of `fields`)."""
    ts = table.column("timestamp").cast(pa.int64()).to_pylist()
    cols = [table.column(f).to_pylist() for f in fields]
    return {t: tuple(vals) for t, vals in zip(ts, zip(*cols))} if ts else {}


def table_rows(table: pa.Table) -> List[Row]:
    ts = table.column("timestamp").cast(pa.int64()).to_pylist()
    cols = [table.column(f).to_pylist() for f in ALL_FIELDS]
    return [(t, *vals) for t, vals in zip(ts, zip(*cols))] if ts else []
