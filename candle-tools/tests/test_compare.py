from datetime import datetime

from candle_core import ALL_FIELDS, MINUTE_US, PRICE_FIELDS, build_table, table_to_dict
from compare import GapFillPolicy, compare_candles, is_approved
from synth import make_candles


def d(rows, fields=ALL_FIELDS):
    return table_to_dict(build_table(rows), fields)


ROWS = make_candles(datetime(2026, 7, 1), 600)


def test_identical_passes_and_is_approvable():
    r = compare_candles(d(ROWS), d(ROWS))
    assert r.status == "PASS" and r.identical == 600 and is_approved(r)


def test_empty_old_is_not_a_pass():
    r = compare_candles({}, d(ROWS))
    assert r.status == "FAIL" and not is_approved(r)


def test_value_mismatch_fails_and_is_sampled():
    new = list(ROWS)
    t = new[10]
    new[10] = (t[0], t[1], t[2] + 0.001, t[3], t[4], t[5], t[6])
    r = compare_candles(d(ROWS), d(new))
    assert r.status == "FAIL" and r.mismatched == 1 and r.sample_mismatches[0]["time"].startswith("2026-07-01T00:10")
    assert not is_approved(r)


def test_missing_candle_fails():
    r = compare_candles(d(ROWS), d(ROWS[:100] + ROWS[101:]))
    assert r.status == "FAIL" and r.missing_in_new == 1 and not is_approved(r)


def hole(n_start, n):
    return ROWS[:n_start] + ROWS[n_start + n:]


def test_extra_timestamps_inside_old_range_are_not_a_pass_by_default():
    r = compare_candles(d(hole(200, 3)), d(ROWS))
    assert r.status == "REVIEW" and r.extra_unexplained == 3 and not is_approved(r)
    assert "no gap-fill policy" in r.extra_runs[0]["why_not"][0]


def test_gap_fill_accepted_only_under_policy_and_when_it_exactly_fills_a_hole():
    r = compare_candles(d(hole(200, 3)), d(ROWS), gap_fill=GapFillPolicy(10, 60))
    assert r.status == "PASS_GAP_FILLED" and r.extra_explained == 3 and is_approved(r)
    assert r.extra_runs[0]["explained"] is True


def test_gap_fill_run_too_long_is_review():
    r = compare_candles(d(hole(200, 30)), d(ROWS), gap_fill=GapFillPolicy(10, 60))
    assert r.status == "REVIEW" and any("max_run_minutes" in w for w in r.extra_runs[0]["why_not"])


def test_gap_fill_total_budget_is_review():
    old = ROWS[:100] + ROWS[108:200] + ROWS[208:300] + ROWS[308:]       # three 8-minute holes
    r = compare_candles(d(old), d(ROWS), gap_fill=GapFillPolicy(10, 16))
    assert r.status == "REVIEW" and r.extra_explained == 16 and r.extra_unexplained == 8


def test_partial_fill_of_a_hole_is_not_explained():
    old = hole(200, 6)                                    # hole of 6 minutes
    new = ROWS[:203] + ROWS[206:]                          # new fills only the first 3 of them... (203..205 absent) 
    new_rows = [r for r in ROWS if not (203 <= ROWS.index(r) < 206)]
    r = compare_candles(d(old), d(new_rows), gap_fill=GapFillPolicy(10, 60))
    assert r.status == "REVIEW" and "exactly fill one hole" in r.extra_runs[0]["why_not"][0]


def test_gap_fill_with_differing_neighbour_is_a_fail_not_a_fill():
    new = list(ROWS)
    t = new[199]                                         # neighbour before the hole differs
    new[199] = (t[0], t[1] + 0.5, t[2] + 0.5, t[3], t[4], t[5], t[6])
    r = compare_candles(d(hole(200, 3)), d(new), gap_fill=GapFillPolicy(10, 60))
    assert r.status == "FAIL"


def test_candles_after_old_range_are_ignored():
    r = compare_candles(d(ROWS[:300]), d(ROWS))
    assert r.status == "PASS" and r.extra_in_new == 0


def test_price_tolerance_applies_to_prices_only():
    new = list(ROWS)
    t = new[5]
    new[5] = (t[0], t[1] + 1e-7, t[2], t[3], t[4], t[5] + 1, t[6])
    assert compare_candles(d(ROWS), d(new), tol=1e-6).status == "FAIL"       # tick_volume differs -> exact
    new[5] = (t[0], t[1] + 1e-7, t[2], t[3], t[4], t[5], t[6])
    assert compare_candles(d(ROWS), d(new), tol=1e-6).status == "PASS"
    assert compare_candles(d(ROWS), d(new), tol=0.0).status == "FAIL"


def test_price_only_comparison_ignores_volume_columns():
    """Deriv candles have no tick_volume/spread; boundary-2 compares prices only."""
    new = [(r[0], r[1], r[2], r[3], r[4], 0, 0) for r in ROWS]
    assert compare_candles(d(ROWS, PRICE_FIELDS), d(new, PRICE_FIELDS), fields=PRICE_FIELDS).status == "PASS"
    assert compare_candles(d(ROWS), d(new)).status == "FAIL"


def test_hour_shift_is_detected_in_both_directions():
    H = 3_600_000_000
    for s in (3, -2):
        shifted = [(r[0] + s * H, *r[1:]) for r in ROWS]
        r = compare_candles(d(ROWS), d(shifted))
        assert r.status == "FAIL" and r.suggested_shift_hours == s and r.shift_match_ratio > 0.99
        assert f"{s:+d}" in r.notes[0]
