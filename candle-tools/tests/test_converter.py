import json
import os
from datetime import datetime, timedelta

import pyarrow.parquet as pq
import pytest

import convert_mt5
from candle_core import (COLUMNS, SCHEMA, all_instruments, describe_parquet, dt_to_us, instrument_from_filename,
                         sha256_file, table_rows)
from synth import (JUL1, OLD_END, args_for, downloaded, inst, load_manifest, make_candles, make_env, month_rows,
                   upto, write_csv, write_inventory, write_old_month)


def run(e, *extra, offset=None):
    return convert_mt5.main(args_for(e, *extra, offset=offset))


def month(m, key):
    return next(x for x in m["instruments"][0]["months"] if x["key"].endswith(key))


# ─── registry / naming ──────────────────────────────────────────────────────
def test_registry_has_18_distinct_instruments_with_separate_identities():
    insts = all_instruments()
    assert len(insts) == 18
    assert len({i.prefix for i in insts}) == 18 and len({i.name for i in insts}) == 18
    assert len({i.deriv_symbol for i in insts}) == 18
    for i in insts:
        if "(1s)" in i.name:
            assert i.prefix.endswith("/s1") and i.deriv_symbol.startswith("1HZ")
        else:
            assert i.prefix.endswith("/m1") and i.deriv_symbol.startswith("R_")
    assert instrument_from_filename("Volatility 90 Index_M1_1_2.csv").prefix == "volatility-90/m1"
    assert instrument_from_filename("Volatility 90 (1s) Index_M1_1_2.csv").prefix == "volatility-90/s1"


@pytest.mark.parametrize("bad", [
    "Volatility 90 Index.csv", "Volatility 90 Index_M5_1_2.csv", "volatility 90 index_M1_1_2.csv",
    "Volatility 90 High Frequency Index_M1_1_2.csv", "Volatility 150 Index_M1_1_2.csv",
    "Crash 500 Index_M1_1_2.csv", "Volatility 90 (1s)_M1_1_2.csv", "Volatility 9 Index_M1_1_2.csv",
])
def test_unknown_or_ambiguous_filenames_are_not_recognised(bad):
    assert instrument_from_filename(bad) is None


# ─── happy path ─────────────────────────────────────────────────────────────
def test_happy_path_writes_production_format_and_approves(tmp_path):
    e = make_env(tmp_path)
    assert run(e) == 0
    m = load_manifest(e)
    r = m["instruments"][0]
    assert r["approved_for_upload"] and m["summary"]["all_approved"]
    assert r["offset_verified_by_existing_data"] is True
    jul, aug = month(m, "2026-07.parquet"), month(m, "2026-08.parquet")
    assert jul["approved"] and aug["approved"]
    assert "matches old file" in jul["reason"] and "offset verified" in aug["reason"]

    # production format
    path = os.path.join(e.out_dir, "volatility-50", "m1", "2026-07.parquet")
    meta = describe_parquet(path)
    assert meta["schema_issues"] == [] and meta["row_groups"] == 1 and str(meta["compression"]).upper() == "SNAPPY"
    tbl = pq.read_table(path)
    assert [(f.name, str(f.type)) for f in tbl.schema] == [(f.name, str(f.type)) for f in SCHEMA]
    assert tbl.column_names == COLUMNS and "vol" not in [c.lower() for c in tbl.column_names]
    # July holds all of July in UTC; August starts at the right minute
    assert tbl.num_rows == 31 * 1440
    assert month(m, "2026-07.parquet")["min_utc"] == "2026-07-01T00:00:00"
    assert month(m, "2026-07.parquet")["max_utc"] == "2026-07-31T23:59:00"
    assert aug["min_utc"] == "2026-08-01T00:00:00"
    # hashes in the manifest are real
    assert jul["sha256"] == sha256_file(path)


def test_values_roundtrip_exactly_and_vol_column_is_dropped(tmp_path):
    e = make_env(tmp_path)
    run(e)
    got = table_rows(pq.read_table(os.path.join(e.out_dir, "volatility-50", "m1", "2026-07.parquet")))
    want = month_rows(e.candles, "2026-07")
    assert got == want


def test_1s_named_instrument_goes_to_s1_and_is_kept_separate_from_standard(tmp_path):
    e1 = make_env(tmp_path / "a", name="Volatility 90 Index", seed=1)
    e2 = make_env(tmp_path / "b", name="Volatility 90 (1s) Index", seed=2)
    assert run(e1) == 0 and run(e2) == 0
    assert os.path.exists(os.path.join(e1.out_dir, "volatility-90", "m1", "2026-07.parquet"))
    assert os.path.exists(os.path.join(e2.out_dir, "volatility-90", "s1", "2026-07.parquet"))
    assert not os.path.exists(os.path.join(e2.out_dir, "volatility-90", "m1"))


# ─── the UTC offset ─────────────────────────────────────────────────────────
def test_wrong_offset_blocks_everything_and_suggests_the_fix(tmp_path):
    e = make_env(tmp_path, offset=3.0)
    assert run(e, offset=0) == 2
    m = load_manifest(e)
    r = m["instruments"][0]
    assert not r["approved_for_upload"] and not m["summary"]["all_approved"]
    jul = month(m, "2026-07.parquet")
    assert jul["comparison_status"] == "FAIL" and not jul["approved"]
    assert jul["comparison_with_old"]["suggested_shift_hours"] == -3 or jul["comparison_with_old"]["suggested_shift_hours"] == 3
    # the brand-new month must NOT be approved just because it is "new"
    aug = month(m, "2026-08.parquet")
    assert not aug["approved"] and "NOT verified" in aug["reason"]


def test_following_the_suggested_offset_then_passes(tmp_path):
    e = make_env(tmp_path, offset=3.0)
    run(e, offset=0)
    shift = load_manifest(e)["instruments"][0]["months"][0]["comparison_with_old"]["suggested_shift_hours"]
    # new = old + shift  ->  add shift to the offset
    assert run(e, offset=0 + shift) == 0


def test_new_months_alone_cannot_prove_the_offset(tmp_path):
    """No overlap with existing data means the offset is unproven, so nothing is approved."""
    e = make_env(tmp_path)
    # production has NO July file at all; the inventory confirms that
    os.remove(e.old_july)
    write_inventory(e.old_dir, {f"{e.inst.prefix}/{m}.parquet": {"status": "not_found"}
                                for m in ("2026-07", "2026-08", "2026-09", "2026-10")})
    assert run(e) == 2
    assert all(not x["approved"] and "NOT verified" in x["reason"] for x in load_manifest(e)["instruments"][0]["months"])


# ─── inventory / backups: missing or doubtful records are a hard failure ────
def test_missing_inventory_blocks_everything(tmp_path):
    e = make_env(tmp_path, write_inventory_file=False)
    assert run(e) == 2
    m = load_manifest(e)
    assert any("INVENTORY MISSING" in b for b in m["approval_blockers"])
    assert all(not x["approved"] for x in m["instruments"][0]["months"])


def test_inventory_error_entry_blocks_the_whole_instrument(tmp_path):
    e = make_env(tmp_path)
    e.entries[f"{e.inst.prefix}/2026-08.parquet"] = {"status": "error", "detail": "network"}
    write_inventory(e.old_dir, e.entries)
    assert run(e) == 2
    m = load_manifest(e)
    assert month(m, "2026-07.parquet")["approved"] is True       # July itself is fine...
    assert month(m, "2026-08.parquet")["approved"] is False
    assert m["instruments"][0]["approved_for_upload"] is False    # ...but the instrument is all-or-nothing


def test_inventory_hash_mismatch_blocks(tmp_path):
    e = make_env(tmp_path)
    e.entries[e.key_july]["sha256"] = "0" * 64
    write_inventory(e.old_dir, e.entries)
    assert run(e) == 2
    assert "does not match the hash" in month(load_manifest(e), "2026-07.parquet")["reason"]


def test_inventory_without_a_record_for_a_key_blocks(tmp_path):
    e = make_env(tmp_path, new_months_not_found=())     # no records for Aug/Sep/Oct
    assert run(e) == 2
    assert "no inventory record" in month(load_manifest(e), "2026-08.parquet")["reason"]


def test_inventory_says_absent_but_a_file_exists_blocks(tmp_path):
    e = make_env(tmp_path)
    e.entries[e.key_july] = {"status": "not_found"}
    write_inventory(e.old_dir, e.entries)
    assert run(e) == 2
    assert "inconsistent" in month(load_manifest(e), "2026-07.parquet")["reason"]


def test_inventory_says_downloaded_but_file_missing_blocks(tmp_path):
    e = make_env(tmp_path)
    os.remove(e.old_july)
    assert run(e) == 2
    assert "missing from --old-dir" in month(load_manifest(e), "2026-07.parquet")["reason"]


def test_corrupt_inventory_blocks(tmp_path):
    e = make_env(tmp_path)
    with open(os.path.join(e.old_dir, "backup_index.json"), "w") as fh:
        fh.write("{not json")
    assert run(e) == 2


# ─── comparison outcomes ────────────────────────────────────────────────────
def test_unexpected_value_difference_in_overlap_blocks(tmp_path):
    e = make_env(tmp_path)
    bad = list(e.old_rows)
    t = bad[500]
    bad[500] = (t[0], t[1], t[2] + 0.25, t[3], t[4], t[5], t[6])
    write_old_month(e.old_dir, e.inst.prefix, "2026-07", bad)
    e.entries[e.key_july] = downloaded(e.old_july)
    write_inventory(e.old_dir, e.entries)
    assert run(e) == 2
    jul = month(load_manifest(e), "2026-07.parquet")
    assert jul["comparison_status"] == "FAIL" and jul["comparison_with_old"]["mismatched"] == 1


def test_candle_missing_from_new_but_present_in_old_blocks(tmp_path):
    e = make_env(tmp_path)
    csv_rows = [r for i, r in enumerate(e.candles) if i != 700]    # drop one minute from the CSV only
    write_csv(e.csv_path, csv_rows, e.offset)
    assert run(e) == 2
    assert month(load_manifest(e), "2026-07.parquet")["comparison_with_old"]["missing_in_new"] == 1


def _old_with_hole(e, start_idx, length):
    old = [r for i, r in enumerate(e.old_rows) if not (start_idx <= i < start_idx + length)]
    write_old_month(e.old_dir, e.inst.prefix, "2026-07", old)
    e.entries[e.key_july] = downloaded(e.old_july)
    write_inventory(e.old_dir, e.entries)


def test_extra_timestamps_inside_old_range_do_not_pass_by_default(tmp_path):
    e = make_env(tmp_path)
    _old_with_hole(e, 1000, 5)
    assert run(e) == 2
    jul = month(load_manifest(e), "2026-07.parquet")
    assert jul["comparison_status"] == "REVIEW" and not jul["approved"]
    assert jul["comparison_with_old"]["extra_unexplained"] == 5


def test_legitimate_gap_filling_passes_only_with_explicit_policy(tmp_path):
    e = make_env(tmp_path)
    _old_with_hole(e, 1000, 5)
    assert run(e, "--allow-gap-fill") == 0
    jul = month(load_manifest(e), "2026-07.parquet")
    assert jul["comparison_status"] == "PASS_GAP_FILLED" and jul["approved"]
    assert "filled" in jul["reason"]


def test_gap_fill_longer_than_policy_is_still_blocked(tmp_path):
    e = make_env(tmp_path)
    _old_with_hole(e, 1000, 30)
    assert run(e, "--allow-gap-fill", "--max-gap-fill-run", "10") == 2
    assert month(load_manifest(e), "2026-07.parquet")["comparison_status"] == "REVIEW"


def test_gap_fill_total_budget_is_enforced(tmp_path):
    e = make_env(tmp_path)
    old = [r for i, r in enumerate(e.old_rows) if not (1000 <= i < 1008 or 2000 <= i < 2008 or 3000 <= i < 3008)]
    write_old_month(e.old_dir, e.inst.prefix, "2026-07", old)
    e.entries[e.key_july] = downloaded(e.old_july)
    write_inventory(e.old_dir, e.entries)
    assert run(e, "--allow-gap-fill", "--max-gap-fill-run", "10", "--max-gap-fill-total", "16") == 2


# ─── source-data validation ─────────────────────────────────────────────────
def fatal(m):
    return m["instruments"][0]["fatal"]


def test_gaps_in_the_source_are_reported_not_fatal(tmp_path):
    gap_candles = make_candles(JUL1, 32 * 1440)
    gap_candles = [r for i, r in enumerate(gap_candles) if not (20000 <= i < 20003)]    # 3 missing minutes, after Jul 16
    e = make_env(tmp_path, old_rows=upto(month_rows(gap_candles, "2026-07"), OLD_END))
    write_csv(e.csv_path, gap_candles, e.offset)
    assert run(e) == 0
    r = load_manifest(e)["instruments"][0]
    assert r["gaps"]["count"] == 1 and r["gaps"]["missing_minutes_total"] == 3 and r["valid"]


def test_large_gap_is_flagged_and_can_be_made_blocking(tmp_path):
    cs = make_candles(JUL1, 32 * 1440)
    cs = [r for i, r in enumerate(cs) if not (30000 <= i < 30200)]
    e = make_env(tmp_path, old_rows=upto(month_rows(cs, "2026-07"), OLD_END))
    write_csv(e.csv_path, cs, e.offset)
    assert run(e) == 0 and any("longer than" in w for w in load_manifest(e)["instruments"][0]["warnings"])
    assert run(e, "--block-on-large-gaps") == 2


def test_identical_duplicates_dropped_and_reported(tmp_path):
    e = make_env(tmp_path)
    dup = e.candles[:60] + [e.candles[10]] + e.candles[60:]
    write_csv(e.csv_path, dup, e.offset)
    assert run(e) == 0
    assert load_manifest(e)["instruments"][0]["duplicates_identical_dropped"] == 1


def test_conflicting_duplicates_are_fatal(tmp_path):
    e = make_env(tmp_path)
    t = e.candles[10]
    conflicting = (t[0], t[1] + 0.01, t[2] + 0.5, t[3], t[4], t[5], t[6])
    write_csv(e.csv_path, e.candles[:60] + [conflicting] + e.candles[60:], e.offset)
    assert run(e) == 2
    m = load_manifest(e)
    assert any("conflicting duplicate" in f for f in fatal(m)) and not m["instruments"][0]["months"]


@pytest.mark.parametrize("mutate,reason", [
    (lambda t: (t[0], t[1], t[1] - 1.0, t[3], t[4], t[5], t[6]), "ohlc"),          # high below open
    (lambda t: (t[0], t[1], t[2], t[2] + 1.0, t[4], t[5], t[6]), "ohlc"),          # low above high
    (lambda t: (t[0], -5.0, t[2], t[3], t[4], t[5], t[6]), "price"),               # negative price
    (lambda t: (t[0], t[1], t[2], t[3], 0.0, t[5], t[6]), "price"),                # zero close
    (lambda t: (t[0], t[1], t[2], t[3], t[4], -1, t[6]), "negative"),              # negative tick volume
])
def test_invalid_candles_are_fatal(tmp_path, mutate, reason):
    e = make_env(tmp_path)
    rows = list(e.candles)
    rows[40000] = mutate(rows[40000])
    write_csv(e.csv_path, rows, e.offset)
    assert run(e) == 2
    assert any("invalid candle" in f for f in fatal(load_manifest(e)))


def test_quarantine_flag_excludes_the_bad_row_visibly(tmp_path):
    e = make_env(tmp_path)
    rows = list(e.candles)
    t = rows[40000]
    rows[40000] = (t[0], t[1], t[1] - 1.0, t[3], t[4], t[5], t[6])
    write_csv(e.csv_path, rows, e.offset)
    assert run(e, "--quarantine-invalid") == 0
    r = load_manifest(e)["instruments"][0]
    assert any("quarantined" in w for w in r["warnings"])
    assert os.path.exists(os.path.join(e.out_dir, "_quarantine", "volatility-50_m1.csv"))
    assert r["gaps"]["missing_minutes_total"] == 1      # the excluded minute is a reported hole, not hidden


def test_nonzero_seconds_are_rejected(tmp_path):
    e = make_env(tmp_path)
    write_csv(e.csv_path, e.candles[:100], e.offset)
    with open(e.csv_path, "a") as fh:
        fh.write("2026.07.03\t10:00:30\t1.000\t1.100\t0.900\t1.050\t5\t0\t1\r\n")
    assert run(e) == 2


def test_unsorted_source_is_sorted_and_flagged(tmp_path):
    e = make_env(tmp_path)
    shuffled = list(e.candles)
    shuffled[100], shuffled[200] = shuffled[200], shuffled[100]
    write_csv(e.csv_path, shuffled, e.offset)
    assert run(e) == 0
    assert load_manifest(e)["instruments"][0]["was_unsorted_in_source"] is True


# ─── empty / incomplete files ───────────────────────────────────────────────
def test_header_only_file_is_fatal(tmp_path):
    e = make_env(tmp_path)
    write_csv(e.csv_path, [], e.offset)
    assert run(e) == 2 and any("no valid rows" in f for f in fatal(load_manifest(e)))


def test_zero_byte_file_is_fatal(tmp_path):
    e = make_env(tmp_path)
    open(e.csv_path, "w").close()
    assert run(e) == 2 and fatal(load_manifest(e))


def test_truncated_final_line_is_fatal(tmp_path):
    e = make_env(tmp_path)
    write_csv(e.csv_path, e.candles, e.offset)
    with open(e.csv_path, "a") as fh:
        fh.write("2026.08.02\t03:00:00\t1000.1")        # cut off mid-row
    assert run(e) == 2 and any("unparseable" in f for f in fatal(load_manifest(e)))


def test_missing_required_column_is_fatal(tmp_path):
    e = make_env(tmp_path)
    with open(e.csv_path, "w") as fh:
        fh.write("<DATE>\t<TIME>\t<OPEN>\t<HIGH>\t<LOW>\t<CLOSE>\r\n2026.07.01\t03:00:00\t1\t2\t0.5\t1.5\r\n")
    assert run(e) == 2 and any("missing required column" in f for f in fatal(load_manifest(e)))


def test_csv_that_starts_mid_month_cannot_replace_the_old_file(tmp_path):
    """The classic mistake: exporting from Jul 16 would replace Jul 1-16 with nothing."""
    e = make_env(tmp_path)
    late = [r for r in e.candles if r[0] >= dt_to_us(datetime(2026, 7, 16, 13, 11))]
    write_csv(e.csv_path, late, e.offset)
    assert run(e) == 2
    jul = month(load_manifest(e), "2026-07.parquet")
    assert jul["comparison_status"] == "FAIL" and jul["comparison_with_old"]["missing_in_new"] == len(e.old_rows)


# ─── parsing variants ───────────────────────────────────────────────────────
@pytest.mark.parametrize("kw", [
    {"delim": ","}, {"delim": ";"}, {"delim": " "}, {"header": False}, {"encoding": "utf-16"},
])
def test_csv_formats_parse_identically(tmp_path, kw):
    e = make_env(tmp_path)
    write_csv(e.csv_path, e.candles, e.offset, **kw)
    assert run(e) == 0


# ─── month boundaries ───────────────────────────────────────────────────────
def test_month_boundary_follows_utc_not_the_csv_clock(tmp_path):
    e = make_env(tmp_path, new_months_not_found=("2026-08",))
    run(e)
    p = {x["key"].split("/")[-1]: x for x in load_manifest(e)["instruments"][0]["months"]}
    # With a +3h CSV clock, 2026-07-31 21:00..23:59 UTC reads as 2026-08-01 00:00..02:59 locally.
    assert p["2026-07.parquet"]["max_utc"] == "2026-07-31T23:59:00"
    assert p["2026-08.parquet"]["min_utc"] == "2026-08-01T00:00:00"
    assert p["2026-07.parquet"]["rows"] + p["2026-08.parquet"]["rows"] == len(e.candles)   # nothing lost or duplicated


def test_replace_from_never_emits_earlier_months(tmp_path):
    e = make_env(tmp_path)
    early = make_candles(datetime(2026, 6, 28), 3 * 1440, seed=9, price0=500.0) + e.candles
    write_csv(e.csv_path, early, e.offset)
    run(e)
    r = load_manifest(e)["instruments"][0]
    assert r.get("skipped_months_before_replace_from") == ["2026-06"]
    assert not os.path.exists(os.path.join(e.out_dir, "volatility-50", "m1", "2026-06.parquet"))


# ─── instrument identification / completeness ───────────────────────────────
def test_two_csvs_for_one_instrument_is_ambiguous_and_blocks(tmp_path):
    e = make_env(tmp_path)
    write_csv(os.path.join(e.csv_dir, "Volatility 50 Index_M1_202607010300_202608020300 (1).csv"), e.candles, e.offset)
    assert run(e) == 2
    m = load_manifest(e)
    assert m["ambiguous_instruments"] and any("more than one CSV" in b for b in m["approval_blockers"])


def test_unrecognised_csv_names_are_ignored_and_listed_never_guessed(tmp_path):
    e = make_env(tmp_path)
    write_csv(os.path.join(e.csv_dir, "Volatility 50 High Frequency Index_M1_1_2.csv"), e.candles, e.offset)
    write_csv(os.path.join(e.csv_dir, "Crash 500 Index_M1_1_2.csv"), e.candles, e.offset)
    assert run(e) == 0
    ignored = load_manifest(e)["ignored_csv_files"]
    assert "Volatility 50 High Frequency Index_M1_1_2.csv" in ignored and "Crash 500 Index_M1_1_2.csv" in ignored


def test_running_without_only_requires_all_18_instruments(tmp_path):
    e = make_env(tmp_path)
    code = convert_mt5.main(["--csv-dir", e.csv_dir, "--out-dir", e.out_dir, "--old-dir", e.old_dir,
                             "--csv-utc-offset-hours", "3"])
    m = load_manifest(e)
    assert code == 2 and len(m["missing_instruments"]) == 17 and not m["summary"]["all_approved"]


def test_offset_argument_is_mandatory(tmp_path):
    e = make_env(tmp_path)
    with pytest.raises(SystemExit):
        convert_mt5.main(["--csv-dir", e.csv_dir, "--out-dir", e.out_dir, "--old-dir", e.old_dir])
