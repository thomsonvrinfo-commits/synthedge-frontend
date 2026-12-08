# SynthEdge candle tools - playbook

Everything here was tested **offline against synthetic data and fakes**. Nothing has been run against
your real R2 bucket, real MT5 exports, or Deriv's live service. Section 7 lists exactly what that means.

What the tools do:

| Tool | Purpose |
|---|---|
| `daily_updater/updater.py` | Daily job: fetches new closed M1 candles from Deriv and appends them to R2 |
| `convert_mt5.py` | One-time/repair: MT5 CSV exports -> validated monthly parquet + `manifest.json` |
| `r2_tools.py` | `backup` (inventory), `upload` (guarded), `verify`, `rollback` through `wrangler` |
| `github/daily-candles.yml` | The scheduled GitHub Actions workflow (copy to `.github/workflows/`) |

Instrument identity: `Volatility 90 Index` -> `volatility-90/m1/`, `Volatility 90 (1s) Index` -> `volatility-90/s1/`.
Both are M1 candles; `(1s)` is part of the instrument name, not a timeframe.

---------------------------------------------------------------------------------------------------

## 1. One-time setup (about 20 minutes)

1. Put the `candle-tools` folder at the **root of your repository** (next to `workers/` and `frontend/`).
2. Copy `candle-tools/github/daily-candles.yml` to `.github/workflows/daily-candles.yml` in the repository.
   (Your zip snapshot had no `.github` folder, so this is a new file. If your current repo already has one, check
   there is no workflow with the same name.)
3. Create an R2 API token in the Cloudflare dashboard: **R2 -> Manage R2 API Tokens -> Create API token**
   (menu wording may differ slightly). Permission **Object Read & Write**, restricted to the bucket `synthetic-candles`.
   Keep the **Access Key ID** and **Secret Access Key**; your **Account ID** is shown on the R2 overview page.
4. In GitHub: repository **Settings -> Secrets and variables -> Actions -> Secrets**, add three secrets, named exactly:
   `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`.
   Never paste these into a chat, a file, or a commit.
5. Commit and push. Scheduled workflows only run from the repository's default branch.

Optional, on your Windows PC (only needed for the CSV import in section 4 and for local test runs):

```powershell
cd <your-repo>\candle-tools
python -m pip install -r requirements.txt
python -m pytest tests -q        # expect: all tests pass (about 2-3 minutes)
```

---------------------------------------------------------------------------------------------------

## 2. Bring the daily updater live (safe order)

The workflow is **safe by default**: it cannot write to R2 until you add the repository variable
`CANDLE_WRITES_ENABLED` with the value `true`.

**Step A - verify the symbol mappings (18 Deriv requests, writes nothing).**
GitHub -> **Actions** -> **Daily candle update** -> **Run workflow** -> mode `verify`.
Open the finished run and read the table at the bottom of the run page.

| Status | Meaning | Action |
|---|---|---|
| `VERIFIED` | Deriv's candles for that symbol match what R2 holds exactly | good |
| `OVERLAP_FAILED` | Deriv's data does not match R2 for that symbol | **stop**, see section 5 |
| `RATE_LIMITED` | Deriv refused repeatedly | re-run later; see section 5 |
| `DERIV_ERROR` | Deriv rejected the symbol code (e.g. `InvalidSymbol`) | that code is wrong; do not enable writes |
| `NO_EXISTING_DATA` | nothing in R2 under that prefix; the updater never creates an instrument | check the prefix exists |

Some Deriv symbol codes (`R_5`, `R_15`, `R_30`, `R_90` and the `1HZ..V` ones) were copied from your frontend's symbol map and
have **not** been confirmed against Deriv. This step is what confirms them, using your own data.

**Step B - dry run (fetches and validates everything, writes nothing).**
Run workflow -> mode `dry-run`. Per instrument you get `DRY_RUN_WOULD_UPDATE` (with the files and row counts it would write)
or `UP_TO_DATE`. Download the `candle-update-report` artifact for full detail (`report.json`).
Check `new_range_utc` starts right after `last_stored_utc` and `gaps_in_new_data` is empty or tiny.

**Step C - one real write.**
Only when A and B look right for all 18: add the repository variable
**Settings -> Secrets and variables -> Actions -> Variables -> New repository variable**:
name `CANDLE_WRITES_ENABLED`, value `true`.
Then Run workflow -> mode `update`. Statuses `UPDATED` / `UPDATED_PARTIAL` mean it wrote.
`UPDATED_PARTIAL` is normal for a big catch-up: each run does at most 40 Deriv requests per instrument
(about 138 days of M1) and the next run continues from where it stopped.

**Step D - check the result in the app/API (section 3), then leave it.**
From then on it runs by itself every day at 01:20 UTC. GitHub emails you if a run fails. To pause writes at any time,
delete the variable or set it to anything other than `true`; runs then become dry runs.

Before an overwrite, the previous version of a month file is copied to `_backup/<same key>` in the bucket (one rolling copy).

---------------------------------------------------------------------------------------------------

## 3. Verify through the existing candles API

Real endpoint (from your frontend): `https://synthedge-candles-api.thomsonvr-info.workers.dev/candles`
with query parameters `symbol`, `timeframe`, `from`, `to` (epoch seconds) and a `Bearer` token.

1. Log in to the app in your browser, open DevTools (F12) -> Console, run:
   `localStorage.getItem("synthedge_access_token")` and copy the value (keep it private; it expires).
2. In PowerShell:

```powershell
$token = "<paste token>"
$from  = [DateTimeOffset]::Parse("2026-07-01T00:00:00Z").ToUnixTimeSeconds()
$to    = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
$names = 5,10,15,25,30,50,75,90,100 | ForEach-Object { "Volatility $_ Index"; "Volatility $_ (1s) Index" }
foreach ($n in $names) {
  $u = "https://synthedge-candles-api.thomsonvr-info.workers.dev/candles?symbol=$([uri]::EscapeDataString($n))&timeframe=M1&from=$from&to=$to"
  $r = Invoke-RestMethod -Uri $u -Headers @{ Authorization = "Bearer $token" }
  "{0,-28} restricted={1} count={2} last={3:u}" -f $n, $r.restricted, $r.count, [DateTimeOffset]::FromUnixTimeSeconds($r.candles[-1].timestamp).UtcDateTime
}
```

What to expect: `restricted=False` (full access; if `True` the response is limited to the latest 1,000 candles and
this check is only partly meaningful), and `last=` within about a day of now. The app's live Deriv fill covers the last
day, so the chart edge is effectively current.

---------------------------------------------------------------------------------------------------

## 4. Historical CSV import (only if you need to repair or backfill history)

Use this when the daily job cannot catch up on its own (for example a long gap you want taken from MT5 data) or R2 needs repair.
Work folders below are examples; change them freely.

```powershell
$CT   = "<your-repo>\candle-tools"
$WORK = "C:\Users\hp\Desktop\synthedge-candles"      # csv\  old\  out\  live here
wrangler whoami                                       # must show you are logged in (else: wrangler login)
cd $CT
```

1. **Place the 18 MT5 exports** in `$WORK\csv`, one per instrument, keeping MT5's file names, for example
   `Volatility 90 Index_M1_202607010000_202612070000.csv` and `Volatility 90 (1s) Index_M1_....csv`.
   Start the export on the **1st of the first month you want to replace** (never mid-month). Files that do not match the
   expected names are ignored and listed, never guessed.
2. **Snapshot production** (read-only; also writes the inventory the converter requires):
   `python r2_tools.py backup --old-dir $WORK\old --from-month 2026-07`
   Add `--to-month YYYY-MM` if your CSVs run past the current month.
3. **Convert and validate**:
   `python convert_mt5.py --csv-dir $WORK\csv --out-dir $WORK\out --old-dir $WORK\old --csv-utc-offset-hours 0`
   The offset is **mandatory** and I do not know your established MT5 rule. Start with `0` and let the comparison tell you:
   a wrong offset is reported as `suggested_shift_hours`; add that number to the value you used and re-run.
4. **Read the result.** The console ends with `APPROVED` / `BLOCKED` per instrument and `BLOCKER` lines. Details are in
   `$WORK\out\manifest.json`:
   - `summary.all_approved` must be `true`
   - per instrument: `rows_valid`, `range_utc`, `gaps`, `duplicates_identical_dropped`, `warnings`
   - per month: `rows`, `min_utc`, `max_utc`, `sha256`, `approved`, `reason`, and `comparison_with_old` (what changed vs production)
5. **If something is blocked** - see section 5.
6. **Publish dry run** (reads production, writes nothing):
   `python r2_tools.py upload --out-dir $WORK\out --old-dir $WORK\old`
   It prints each key as `create`, `replace`, or `already_published`, and the line
   `To approve exactly this manifest, re-run with: --execute --approve <hash>`.
7. **Approve and upload** (this is the only step that writes production):
   `python r2_tools.py upload --out-dir $WORK\out --old-dir $WORK\old --execute --approve <hash>`
   It re-reads every destination first and refuses everything if production changed since your backup. Each file is read back
   and hash/schema-checked before the next one starts. If it stops, just run the same command again.
8. **Verify**: `python r2_tools.py verify --out-dir $WORK\out`, then section 3.
9. **Undo, if needed**: `python r2_tools.py rollback --out-dir $WORK\out --old-dir $WORK\old --execute`
   (restores replaced files from your backup; prints delete commands for newly created keys but does not delete them).

Keep `$WORK\old` until you are satisfied; it is your backup.

---------------------------------------------------------------------------------------------------

## 5. When something fails

| You see | Meaning | What to do |
|---|---|---|
| Converter: `INVENTORY MISSING` / `no inventory record` / `does not match the hash` | Cannot prove what production holds | Re-run `r2_tools.py backup` (with a month range covering the CSVs) |
| Converter month `FAIL` + `suggested_shift_hours` | UTC offset wrong | Add the suggested number to `--csv-utc-offset-hours` |
| Converter month `FAIL`, mismatched candles | New export differs from what production holds for the same minutes | Look at `sample_mismatches`; do not publish until explained |
| Converter month `FAIL`, `missing_in_new` | Export does not cover the old range (e.g. starts mid-month) | Re-export from the 1st of the month |
| Converter month `REVIEW` | New data has timestamps inside the old range that old lacks | Inspect `extra_runs`; if genuinely filled holes use `--allow-gap-fill` (limits: `--max-gap-fill-run`, `--max-gap-fill-total`) |
| Converter: new month `UTC offset is NOT verified` | No overlap with existing data proved the offset | Include a month that already exists in R2 (start on the 1st) |
| Converter: `conflicting duplicate`, `invalid candle` | Bad source rows | Fix the export; `--quarantine-invalid` excludes them visibly (they become reported holes) |
| Publisher: `REFUSED ... production has changed since the backup` | Something wrote to R2 after your backup (e.g. the daily job) | Re-run `backup`, `convert_mt5.py`, then upload again |
| Updater `OVERLAP_FAILED` | Wrong Deriv symbol code, shifted timestamps, or genuinely different data | Read `overlap.sample_mismatches` and `suggested_shift_hours` in `report.json`; nothing was written |
| Updater `RATE_LIMITED` | Deriv's `ticks_history` limit | Re-run later. If it persists from GitHub, run the same updater from your PC (below) |
| Updater `BLOCKED_GAP` | Deriv has a hole bigger than 5 minutes | Nothing past the hole is written; reported daily until Deriv fills it |
| Updater `BLOCKED_INVALID` | Deriv returned a malformed candle | Same: stops before it and retries next run |

Run the updater from your PC instead of GitHub (same code):

```powershell
cd <your-repo>\candle-tools
$env:R2_ACCOUNT_ID="..."; $env:R2_ACCESS_KEY_ID="..."; $env:R2_SECRET_ACCESS_KEY="..."
python -m daily_updater.updater --mode verify            # or dry-run
# writing additionally needs:  $env:CANDLE_WRITES_ENABLED="true"; python -m daily_updater.updater --mode update
```

---------------------------------------------------------------------------------------------------

## 6. Decisions you should know about

- **Volume/spread:** Deriv's candle API has no tick volume or spread, so Deriv-sourced rows are stored with `tick_volume=0`, `spread=0`
  (the production schema requires the columns). The chart does not appear to use them, but your journal/other code might; check if you care.
- **Gaps are never filled or invented.** Small ones (up to 5 minutes) are kept and reported; larger ones stop that instrument at the hole.
- **MT5 vs Deriv:** candles from the two sources are joined where they overlap. The updater re-checks the last 120 stored candles
  against Deriv every run and refuses to write if they do not match exactly.
- **Backups in the bucket:** `_backup/<key>` holds one rolling previous copy per overwritten month file.

## 7. Status: what is and is not proven

**Implemented and tested offline (synthetic data / fakes):** CSV parsing and validation, UTC offset detection, month partitioning,
production schema + Snappy + single row group, manifest, comparison rules (including gap-fill and REVIEW), inventory checks, publisher
(dry-run, approval hash, refusals, retries, interrupted uploads, silent corruption, rollback), updater (gating, merge safety, catch-up in
chunks across months, rollover, rate limits, gaps, invalid data, idempotence), Deriv client (backoff, pacing), workflow configuration checks,
and **your deployed candles worker reading the files these tools write** (`worker-compat/pyarrow-compat.test.ts`).

**Implemented but never run against live services:** Deriv's real responses and rate limits; the real R2 S3 API (`daily_updater/r2_store.py`);
real `wrangler r2 object get/put` behaviour and wording; the GitHub Actions workflow itself; the validity of Deriv symbol codes.

**Not known / not done:** your MT5 timestamp rule; what R2 holds today; whether GitHub's servers get rate-limited by Deriv;
the existing repo's current `.github/` contents (I only had a September snapshot).
