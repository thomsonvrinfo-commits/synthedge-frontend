import json
from datetime import datetime

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from candle_core import (MINUTE_US, all_instruments, build_table, dt_to_us, iso_from_us, parquet_bytes,
                         read_parquet_bytes, sha256_bytes, table_rows)
from daily_updater import updater
from daily_updater.deriv_client import DerivError
from daily_updater.updater import Config
from fakes import FakeDeriv, FakeStore, series_from_rows
from synth import inst, make_candles

V50 = inst("Volatility 50 Index")
KEY_JUL = f"{V50.prefix}/2026-07.parquet"
KEY_AUG = f"{V50.prefix}/2026-08.parquet"
T0 = datetime(2026, 7, 1)
OLD_END = datetime(2026, 7, 16, 13, 10)


def epoch(dt):
    return dt_to_us(dt) // 1_000_000


def world(old_end=OLD_END, truth_minutes=40 * 1440, existing_months=None):
    """Ground truth from Jul 1; production holds history up to `old_end`."""
    truth = make_candles(T0, truth_minutes, seed=5)
    store = FakeStore()
    old = [r for r in truth if r[0] <= dt_to_us(old_end)]
    by_month = {}
    from candle_core import month_key_from_us
    for r in old:
        by_month.setdefault(month_key_from_us(r[0]), []).append(r)
    for m, rows in by_month.items():
        store.objects[f"{V50.prefix}/{m}.parquet"] = parquet_bytes(build_table(rows))
    return truth, store, FakeDeriv(series_from_rows(truth))


def cfg(**kw):
    base = dict(mode="dry-run", writes_enabled=False)
    base.update(kw)
    return Config(**base)


def go(store, deriv, now, c, only="Volatility 50 Index"):
    report = updater.run(c, store, deriv, now_epoch=now, only=only)
    return report, report["instruments"][0]


NOW = epoch(datetime(2026, 8, 2, 12, 0, 30))
def edge(now=NOW, lag=90):
    return ((now - lag) // 60) * 60 - 60


# ─── verify / dry-run / update gating ───────────────────────────────────────
def test_verify_proves_the_mapping_and_fetches_nothing_forward(tmp_path):
    truth, store, deriv = world()
    rep_all, r = go(store, deriv, NOW, cfg(mode="verify"))
    assert r["status"] == "VERIFIED" and r["symbol_mapping_verified"] is True and r["overlap"]["mismatched"] == 0
    assert deriv.requests_made == 1 and store.writes == []


def test_dry_run_reports_what_would_change_and_writes_nothing():
    truth, store, deriv = world()
    _, r = go(store, deriv, NOW, cfg())
    assert r["status"] == "DRY_RUN_WOULD_UPDATE" and store.writes == []
    assert {f["key"] for f in r["files"]} == {KEY_JUL, KEY_AUG}
    assert {f["action"] for f in r["files"]} == {"replace", "create"}
    assert r["new_range_utc"][0] == "2026-07-16T13:11:00" and r["new_range_utc"][1] == iso_from_us(edge() * 1_000_000)


def test_update_mode_without_the_switch_is_still_a_dry_run():
    truth, store, deriv = world()
    _, r = go(store, deriv, NOW, cfg(mode="update", writes_enabled=False))
    assert r["status"] == "DRY_RUN_WOULD_UPDATE" and store.writes == []
    assert any("CANDLE_WRITES_ENABLED" in n for n in r["notes"])


def test_writes_enabled_alone_is_not_enough_without_update_mode():
    truth, store, deriv = world()
    _, r = go(store, deriv, NOW, cfg(mode="dry-run", writes_enabled=True))
    assert store.writes == [] and r["status"] == "DRY_RUN_WOULD_UPDATE"


# ─── the write itself ───────────────────────────────────────────────────────
def test_update_appends_without_touching_existing_rows_and_keeps_a_backup():
    truth, store, deriv = world()
    old_bytes = store.objects[KEY_JUL]
    old_rows = table_rows(read_parquet_bytes(old_bytes))
    _, r = go(store, deriv, NOW, cfg(mode="update", writes_enabled=True))
    assert r["status"] == "UPDATED"
    new_jul = table_rows(read_parquet_bytes(store.objects[KEY_JUL]))
    assert new_jul[:len(old_rows)] == old_rows                      # existing rows byte-for-byte equal
    assert store.objects[f"_backup/{KEY_JUL}"] == old_bytes          # previous version preserved
    aug = read_parquet_bytes(store.objects[KEY_AUG])
    ts = [x[0] for x in new_jul] + [x[0] for x in table_rows(aug)]
    assert all(b - a == MINUTE_US for a, b in zip(ts, ts[1:]))       # one candle per minute, no gap, no duplicate
    assert ts[-1] == edge() * 1_000_000 and ts[len(old_rows)] == dt_to_us(datetime(2026, 7, 16, 13, 11))
    assert r["symbol_mapping_verified"] is True
    d = pq.ParquetFile(__import__("io").BytesIO(store.objects[KEY_JUL]))
    assert d.metadata.num_row_groups == 1 and d.metadata.row_group(0).column(0).compression == "SNAPPY"


def test_rerun_is_idempotent_and_a_later_run_adds_only_the_new_minutes():
    truth, store, deriv = world()
    c = cfg(mode="update", writes_enabled=True)
    go(store, deriv, NOW, c)
    snapshot = dict(store.objects)
    _, again = go(store, deriv, NOW, c)
    assert again["status"] == "UP_TO_DATE" and store.objects == snapshot
    later = NOW + 3600
    _, r = go(store, deriv, later, c)
    assert r["status"] == "UPDATED" and r["new_rows"] == (edge(later) - edge(NOW)) // 60 == 60
    ts = [x[0] for x in table_rows(read_parquet_bytes(store.objects[KEY_AUG]))]
    assert len(ts) == len(set(ts)) and all(b - a == MINUTE_US for a, b in zip(ts, ts[1:]))


def test_the_minute_still_in_progress_is_never_fetched():
    truth, store, deriv = world()
    now = epoch(datetime(2026, 8, 2, 12, 0, 59))          # 12:00 minute only just closed -> inside the safety lag
    _, r = go(store, deriv, now, cfg())
    assert r["new_range_utc"][1] <= "2026-08-02T11:58:00"


def test_month_rollover_extends_july_and_creates_august():
    truth, store, deriv = world(old_end=datetime(2026, 7, 31, 23, 50))
    _, r = go(store, deriv, epoch(datetime(2026, 8, 1, 0, 30, 30)), cfg(mode="update", writes_enabled=True))
    assert r["status"] == "UPDATED" and {f["action"] for f in r["files"]} == {"replace", "create"}
    jul = table_rows(read_parquet_bytes(store.objects[KEY_JUL]))
    aug = table_rows(read_parquet_bytes(store.objects[KEY_AUG]))
    assert iso_from_us(jul[-1][0]) == "2026-07-31T23:59:00" and iso_from_us(aug[0][0]) == "2026-08-01T00:00:00"


def test_twelve_week_catch_up_in_chunks_creates_all_months_without_gaps():
    truth = make_candles(T0, 100 * 1440, seed=5)
    _, store, _ = world(truth_minutes=100 * 1440)
    deriv = FakeDeriv(series_from_rows(truth))
    now = epoch(datetime(2026, 10, 5, 12, 0, 30))
    _, r = go(store, deriv, now, cfg(mode="update", writes_enabled=True))
    assert r["status"] == "UPDATED"
    assert 20 <= r["requests_for_new_data"] <= 30            # ~81 days of M1 in chunks of 5000
    assert max(c[2] for c in deriv.calls) <= 5000
    rows = []
    for m in ("2026-07", "2026-08", "2026-09", "2026-10"):
        rows += table_rows(read_parquet_bytes(store.objects[f"{V50.prefix}/{m}.parquet"]))
    ts = [x[0] for x in rows]
    assert all(b - a == MINUTE_US for a, b in zip(ts, ts[1:])) and ts[-1] == edge(now) * 1_000_000
    truth_by_ts = {t[0]: t[1:5] for t in truth}
    assert all(truth_by_ts[x[0]] == x[1:5] for x in rows)    # values are Deriv's, unmodified


def test_request_budget_exhaustion_is_partial_and_the_next_run_resumes():
    truth, store, deriv = world()
    c = cfg(mode="update", writes_enabled=True, chunk=2000, max_forward_requests=2)
    _, r1 = go(store, deriv, NOW, c)
    assert r1["status"] == "UPDATED_PARTIAL"
    for _ in range(20):
        _, r = go(store, deriv, NOW, c)
        if r["status"] == "UP_TO_DATE":
            break
    assert r["status"] == "UP_TO_DATE"
    rows = table_rows(read_parquet_bytes(store.objects[KEY_JUL])) + table_rows(read_parquet_bytes(store.objects[KEY_AUG]))
    ts = [x[0] for x in rows]
    assert all(b - a == MINUTE_US for a, b in zip(ts, ts[1:])) and ts[-1] == edge() * 1_000_000


# ─── the safety rails ───────────────────────────────────────────────────────
def test_overlap_value_mismatch_blocks_and_nothing_is_written():
    truth, store, deriv = world()
    e = epoch(OLD_END) - 600
    o, h, l, c = deriv.series[e]
    deriv.override[e] = (o, h + 0.25, l, c)
    _, r = go(store, deriv, NOW, cfg(mode="update", writes_enabled=True))
    assert r["status"] == "OVERLAP_FAILED" and r["symbol_mapping_verified"] is False and store.writes == []
    assert r["overlap"]["mismatched"] == 1


def test_wrong_symbol_mapping_is_caught_by_the_data():
    truth, store, deriv = world()
    deriv.symbol_series[V50.deriv_symbol] = series_from_rows(make_candles(T0, 40 * 1440, seed=99))
    _, r = go(store, deriv, NOW, cfg(mode="update", writes_enabled=True))
    assert r["status"] == "OVERLAP_FAILED" and store.writes == []


def test_stored_timestamps_shifted_by_hours_are_diagnosed():
    truth, store, deriv = world()
    deriv.shift_seconds = 3 * 3600
    _, r = go(store, deriv, NOW, cfg(mode="update", writes_enabled=True))
    assert r["status"] == "OVERLAP_FAILED" and abs(r["overlap"]["suggested_shift_hours"]) == 3 and store.writes == []


def test_deriv_lacking_most_of_the_overlap_window_blocks():
    truth, store, deriv = world()
    last = epoch(OLD_END)
    deriv.drop = {last - 60 * i for i in range(0, 80)}
    _, r = go(store, deriv, NOW, cfg(mode="update", writes_enabled=True))
    assert r["status"] == "OVERLAP_FAILED" and store.writes == []


def test_unknown_symbol_error_is_reported_and_other_instruments_still_run():
    truth, store, deriv = world()
    deriv.error_symbols[V50.deriv_symbol] = ("InvalidSymbol", "Symbol R_50 is invalid")
    report = updater.run(cfg(), store, deriv, now_epoch=NOW)
    by = {r["instrument"]: r for r in report["instruments"]}
    assert by["Volatility 50 Index"]["status"] == "DERIV_ERROR" and "InvalidSymbol" in by["Volatility 50 Index"]["error"]
    assert by["Volatility 10 Index"]["status"] == "NO_EXISTING_DATA"       # others were still processed
    assert report["summary"]["failed"] == 18 and store.writes == []


def test_rate_limit_is_reported_and_nothing_is_written():
    truth, store, deriv = world()
    deriv.rate_limited = True
    _, r = go(store, deriv, NOW, cfg(mode="update", writes_enabled=True))
    assert r["status"] == "RATE_LIMITED" and store.writes == []


def test_small_gap_is_tolerated_and_reported():
    truth, store, deriv = world()
    deriv.drop = {epoch(datetime(2026, 7, 20, 10, 0)) + 60 * i for i in range(3)}
    _, r = go(store, deriv, NOW, cfg(mode="update", writes_enabled=True))
    assert r["status"] == "UPDATED" and r["gaps_in_new_data"]["count"] == 1 and r["gaps_in_new_data"]["missing_minutes_total"] == 3


def test_large_gap_stops_the_instrument_at_the_last_contiguous_candle_then_resumes_when_filled():
    truth, store, deriv = world()
    gap = {epoch(datetime(2026, 7, 20, 10, 0)) + 60 * i for i in range(30)}
    deriv.drop = set(gap)
    c = cfg(mode="update", writes_enabled=True)
    _, r = go(store, deriv, NOW, c)
    assert r["status"] == "BLOCKED_GAP" and r["blocked"]["missing_minutes"] == 30
    stored = table_rows(read_parquet_bytes(store.objects[KEY_JUL]))
    assert iso_from_us(stored[-1][0]) == "2026-07-20T09:59:00"       # nothing written past the hole
    assert KEY_AUG not in store.objects
    _, still = go(store, deriv, NOW, c)
    assert still["status"] == "BLOCKED_GAP" and still["new_rows"] == 0   # reported again, nothing guessed
    deriv.drop = set()                                                # Deriv backfills its data
    _, fixed = go(store, deriv, NOW, c)
    assert fixed["status"] == "UPDATED"
    ts = [x[0] for x in table_rows(read_parquet_bytes(store.objects[KEY_JUL])) + table_rows(read_parquet_bytes(store.objects[KEY_AUG]))]
    assert all(b - a == MINUTE_US for a, b in zip(ts, ts[1:]))


def test_invalid_candle_from_deriv_stops_before_it():
    truth, store, deriv = world()
    bad = epoch(datetime(2026, 7, 22, 8, 0))
    o, h, l, c = deriv.series[bad]
    deriv.override[bad] = (o, l - 1.0, l, c)                         # high below low
    _, r = go(store, deriv, NOW, cfg(mode="update", writes_enabled=True))
    assert r["status"] == "BLOCKED_INVALID" and r["blocked"]["at"] == "2026-07-22T08:00:00"
    assert iso_from_us(table_rows(read_parquet_bytes(store.objects[KEY_JUL]))[-1][0]) == "2026-07-22T07:59:00"


def test_existing_data_problems_are_refused_not_patched():
    truth, store, deriv = world()
    rows = table_rows(read_parquet_bytes(store.objects[KEY_JUL]))
    store.objects[KEY_JUL] = parquet_bytes(build_table(rows + [rows[-1]]))     # duplicate timestamp
    _, r = go(store, deriv, NOW, cfg(mode="update", writes_enabled=True))
    assert r["status"] == "EXISTING_DATA_INVALID" and deriv.requests_made == 0 and len(store.writes) == 0


def test_schema_mismatch_in_stored_file_is_refused():
    truth, store, deriv = world()
    t = read_parquet_bytes(store.objects[KEY_JUL])
    wrong = t.set_column(5, "tick_volume", pa.array([0] * t.num_rows, type=pa.int32()))
    import io
    buf = io.BytesIO(); pq.write_table(wrong, buf, compression="snappy"); store.objects[KEY_JUL] = buf.getvalue()
    _, r = go(store, deriv, NOW, cfg(mode="update", writes_enabled=True))
    assert r["status"] == "SCHEMA_MISMATCH" and store.writes == []


def test_an_instrument_with_no_files_is_never_bootstrapped():
    store, deriv = FakeStore(), FakeDeriv({})
    _, r = go(store, deriv, NOW, cfg(mode="update", writes_enabled=True))
    assert r["status"] == "NO_EXISTING_DATA" and store.writes == [] and deriv.requests_made == 0


def test_failed_readback_restores_the_previous_version():
    truth, store, deriv = world()
    old = store.objects[KEY_JUL]
    store.corrupt_next_put = {KEY_JUL}
    _, r = go(store, deriv, NOW, cfg(mode="update", writes_enabled=True))
    assert r["status"] == "WRITE_VERIFY_FAILED" and store.objects[KEY_JUL] == old
    assert KEY_AUG not in store.objects                                 # stopped before the next file


# ─── CLI wiring ─────────────────────────────────────────────────────────────
def test_main_writes_report_and_returns_nonzero_when_an_instrument_fails(tmp_path, monkeypatch):
    truth, store, deriv = world()
    monkeypatch.delenv("CANDLE_WRITES_ENABLED", raising=False)
    rp = tmp_path / "report.json"
    code = updater.main(["--mode", "dry-run", "--only", "Volatility 50 Index", "--report", str(rp)], store=store, deriv=deriv)
    assert code == 0 and json.load(open(rp))["summary"]["failed"] == 0
    deriv.rate_limited = True
    assert updater.main(["--mode", "dry-run", "--only", "Volatility 50 Index", "--report", str(rp)], store=store, deriv=deriv) == 1


def test_main_update_only_writes_when_the_env_switch_is_true(tmp_path, monkeypatch):
    truth, store, deriv = world()
    rp = str(tmp_path / "r.json")
    monkeypatch.setenv("CANDLE_WRITES_ENABLED", "false")
    updater.main(["--mode", "update", "--only", "Volatility 50 Index", "--report", rp], store=store, deriv=deriv)
    assert store.writes == []
    monkeypatch.setenv("CANDLE_WRITES_ENABLED", "true")
    updater.main(["--mode", "update", "--only", "Volatility 50 Index", "--report", rp], store=store, deriv=deriv)
    assert KEY_AUG in store.objects


def test_missing_r2_credentials_is_a_clear_config_error(tmp_path, monkeypatch):
    for n in ("R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"):
        monkeypatch.delenv(n, raising=False)
    assert updater.main(["--mode", "verify", "--report", str(tmp_path / "r.json")], deriv=FakeDeriv({})) == 2
