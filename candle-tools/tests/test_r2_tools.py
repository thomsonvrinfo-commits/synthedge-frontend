import json
import os
import shutil
import stat

import pytest

import convert_mt5
import r2_tools
from candle_core import sha256_file
from synth import args_for, load_manifest, make_env

FAKE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fake_wrangler.py")


class FakeR2:
    def __init__(self, root, cfg_path):
        self.root, self.cfg_path = root, cfg_path

    def path(self, key):
        return os.path.join(self.root, "synthetic-candles", *key.split("/"))

    def put(self, key, src):
        os.makedirs(os.path.dirname(self.path(key)), exist_ok=True)
        shutil.copyfile(src, self.path(key))

    def exists(self, key):
        return os.path.exists(self.path(key))

    def sha(self, key):
        return sha256_file(self.path(key))

    def config(self, **cfg):
        json.dump(cfg, open(self.cfg_path, "w"))


@pytest.fixture
def fake(tmp_path, monkeypatch):
    root = tmp_path / "fake_r2"
    (root / "synthetic-candles").mkdir(parents=True)
    cfg = tmp_path / "fake_cfg.json"
    cfg.write_text("{}")
    monkeypatch.setenv("FAKE_R2_DIR", str(root))
    monkeypatch.setenv("FAKE_R2_CONFIG", str(cfg))
    os.chmod(FAKE, os.stat(FAKE).st_mode | stat.S_IXUSR)
    return FakeR2(str(root), str(cfg))


def r2(*args):
    return r2_tools.main([args[0], "--wrangler", FAKE, "--retry-delay", "0", *args[1:]])


def prepare(tmp_path, fake):
    """Seed production with the old July file, take the inventory the real way, convert, expect approval."""
    e = make_env(tmp_path)
    fake.put(e.key_july, e.old_july)
    e.old_dir = str(tmp_path / "old_real")
    assert r2("backup", "--old-dir", e.old_dir, "--from-month", "2026-07", "--to-month", "2026-09", "--only", e.inst.name) == 0
    assert convert_mt5.main(args_for(e)) == 0
    e.keys = [x["key"] for x in load_manifest(e)["instruments"][0]["months"]]
    e.mhash = r2_tools.manifest_hash(e.out_dir)
    e.base = ["--out-dir", e.out_dir, "--old-dir", e.old_dir]
    return e


# ─── backup / inventory ─────────────────────────────────────────────────────
def test_backup_classifies_present_absent_and_writes_inventory(tmp_path, fake, capsys):
    e = prepare(tmp_path, fake)
    inv = json.load(open(os.path.join(e.old_dir, "backup_index.json")))["entries"]
    assert inv[e.key_july]["status"] == "downloaded" and inv[e.key_july]["sha256"] == fake.sha(e.key_july)
    assert inv[f"{e.inst.prefix}/2026-08.parquet"] == {"status": "not_found"}
    assert inv[f"{e.inst.prefix}/2026-09.parquet"] == {"status": "not_found"}


def test_read_errors_are_errors_never_treated_as_new_months(tmp_path, fake):
    e = make_env(tmp_path)
    fake.put(e.key_july, e.old_july)
    fake.config(get_error="2026-08")
    old = str(tmp_path / "old_real")
    code = r2("backup", "--old-dir", old, "--from-month", "2026-07", "--to-month", "2026-08", "--only", e.inst.name)
    inv = json.load(open(os.path.join(old, "backup_index.json")))["entries"]
    assert code == 2 and inv[f"{e.inst.prefix}/2026-08.parquet"]["status"] == "error"
    e.old_dir = old
    assert convert_mt5.main(args_for(e)) == 2         # converter blocks on the error entry


def test_missing_wrangler_is_an_error_not_a_not_found(tmp_path, monkeypatch):
    old = str(tmp_path / "old")
    code = r2_tools.main(["backup", "--wrangler", str(tmp_path / "no_such_wrangler"), "--old-dir", old,
                          "--from-month", "2026-07", "--to-month", "2026-07", "--only", "Volatility 50 Index"])
    inv = json.load(open(os.path.join(old, "backup_index.json")))["entries"]
    assert code == 2 and all(v["status"] == "error" for v in inv.values())


def test_wrong_bucket_message_is_not_mistaken_for_missing_key(tmp_path, fake, monkeypatch):
    w = r2_tools.Wrangler(FAKE, retries=1)
    monkeypatch.setattr(r2_tools, "BUCKET", "some-other-bucket")
    status, _ = w.get("volatility-50/m1/2026-07.parquet", str(tmp_path / "x.parquet"))
    assert status == "error"


# ─── upload: dry-run, approval, refusals ────────────────────────────────────
def test_dry_run_writes_nothing_and_prints_the_approval_hash(tmp_path, fake, capsys):
    e = prepare(tmp_path, fake)
    before = fake.sha(e.key_july)
    assert r2("upload", *e.base) == 0
    out = capsys.readouterr().out
    assert "DRY-RUN" in out and f"--approve {e.mhash}" in out
    assert fake.sha(e.key_july) == before and not fake.exists(f"{e.inst.prefix}/2026-08.parquet")
    assert not os.path.exists(os.path.join(e.out_dir, "upload_log.jsonl"))


def test_execute_requires_the_right_approval_hash(tmp_path, fake):
    e = prepare(tmp_path, fake)
    assert r2("upload", *e.base, "--execute") == 2
    assert r2("upload", *e.base, "--execute", "--approve", "deadbeef0000") == 2
    assert not fake.exists(f"{e.inst.prefix}/2026-08.parquet")


def test_execute_publishes_verifies_and_is_idempotent(tmp_path, fake, capsys):
    e = prepare(tmp_path, fake)
    old_july_sha = fake.sha(e.key_july)
    assert r2("upload", *e.base, "--execute", "--approve", e.mhash) == 0
    for key in e.keys:
        local = os.path.join(e.out_dir, *key.split("/"))
        assert fake.exists(key) and fake.sha(key) == sha256_file(local)
    assert fake.sha(e.key_july) != old_july_sha                        # July really was replaced
    events = [json.loads(l) for l in open(os.path.join(e.out_dir, "upload_log.jsonl"))]
    assert {x["action"] for x in events} == {"replace", "create"} and all(x["result"] == "uploaded_verified" for x in events)
    # re-running changes nothing and skips everything
    assert r2("upload", *e.base, "--execute", "--approve", e.mhash) == 0
    again = [json.loads(l) for l in open(os.path.join(e.out_dir, "upload_log.jsonl"))][len(events):]
    assert all(x["result"] == "skipped_already_published" for x in again)


def test_production_changed_since_backup_refuses_everything(tmp_path, fake):
    e = prepare(tmp_path, fake)
    other = tmp_path / "other.parquet"
    shutil.copyfile(os.path.join(e.out_dir, *e.keys[1].split("/")), other)      # some different bytes
    fake.put(e.key_july, str(other))                                           # production July changed behind our back
    assert r2("upload", *e.base, "--execute", "--approve", e.mhash) == 2
    assert not fake.exists(f"{e.inst.prefix}/2026-08.parquet")                 # nothing at all was written


def test_a_key_that_appeared_after_the_backup_refuses(tmp_path, fake):
    e = prepare(tmp_path, fake)
    fake.put(f"{e.inst.prefix}/2026-08.parquet", e.old_july)                    # Aug appeared (e.g. the daily job ran)
    assert r2("upload", *e.base, "--execute", "--approve", e.mhash) == 2


def test_local_file_edited_after_validation_refuses(tmp_path, fake):
    e = prepare(tmp_path, fake)
    with open(os.path.join(e.out_dir, *e.keys[0].split("/")), "ab") as fh:
        fh.write(b"tamper")
    assert r2("upload", *e.base) == 2


def test_manifest_edited_after_review_invalidates_the_approval(tmp_path, fake):
    e = prepare(tmp_path, fake)
    mp = os.path.join(e.out_dir, "manifest.json")
    m = json.load(open(mp))
    m["generated_utc"] = "2000-01-01T00:00:00Z"
    json.dump(m, open(mp, "w"))
    assert r2("upload", *e.base, "--execute", "--approve", e.mhash) == 2


def test_unapproved_manifest_cannot_be_published(tmp_path, fake):
    e = make_env(tmp_path)
    fake.put(e.key_july, e.old_july)
    e.old_dir = str(tmp_path / "old_real")
    r2("backup", "--old-dir", e.old_dir, "--from-month", "2026-07", "--to-month", "2026-09", "--only", e.inst.name)
    assert convert_mt5.main(args_for(e, offset=0)) == 2                        # wrong offset -> blocked
    base = ["--out-dir", e.out_dir, "--old-dir", e.old_dir]
    assert r2("upload", *base) == 2
    mh = r2_tools.manifest_hash(e.out_dir)
    assert r2("upload", *base, "--execute", "--approve", mh) == 2
    assert r2("upload", *base, "--execute", "--approve", mh, "--allow-partial") == 2    # still nothing approved
    assert not fake.exists(f"{e.inst.prefix}/2026-08.parquet")


def test_missing_inventory_refuses_upload(tmp_path, fake):
    e = prepare(tmp_path, fake)
    os.remove(os.path.join(e.old_dir, "backup_index.json"))
    assert r2("upload", *e.base) == 2


def test_offline_cannot_execute(tmp_path, fake):
    e = prepare(tmp_path, fake)
    assert r2("upload", *e.base, "--offline", "--execute", "--approve", e.mhash) == 2
    assert r2("upload", *e.base, "--offline") == 0


# ─── interrupted uploads, retries, corruption, rollback ─────────────────────
def test_transient_put_failure_is_retried_and_succeeds(tmp_path, fake):
    e = prepare(tmp_path, fake)
    fake.config(put_fail={"2026-08": 2})
    assert r2("upload", *e.base, "--execute", "--approve", e.mhash) == 0
    assert fake.exists(f"{e.inst.prefix}/2026-08.parquet")


def test_interrupted_upload_leaves_old_data_intact_and_resumes(tmp_path, fake):
    e = prepare(tmp_path, fake)
    aug = f"{e.inst.prefix}/2026-08.parquet"
    fake.config(put_fail_all_after=fake_puts_so_far(fake) + 1)          # July gets through, August is interrupted
    assert r2("upload", *e.base, "--execute", "--approve", e.mhash) == 3
    assert fake.sha(e.key_july) == sha256_file(os.path.join(e.out_dir, *e.key_july.split("/")))
    assert not fake.exists(aug)                                         # no half-written August
    fake.config()                                                       # connectivity restored
    assert r2("upload", *e.base, "--execute", "--approve", e.mhash) == 0
    events = [json.loads(l) for l in open(os.path.join(e.out_dir, "upload_log.jsonl"))]
    assert "skipped_already_published" in [x["result"] for x in events] and fake.exists(aug)


def fake_puts_so_far(fake):
    p = os.path.join(fake.root, "_state.json")
    return json.load(open(p))["puts_ok"] if os.path.exists(p) else 0


def test_silent_corruption_is_caught_by_readback_and_rollback_restores(tmp_path, fake):
    e = prepare(tmp_path, fake)
    old_sha = fake.sha(e.key_july)
    fake.config(put_corrupt="2026-07")
    assert r2("upload", *e.base, "--execute", "--approve", e.mhash) == 3        # verify_failed -> stop
    events = [json.loads(l) for l in open(os.path.join(e.out_dir, "upload_log.jsonl"))]
    assert events[-1]["result"] == "verify_failed"
    assert not fake.exists(f"{e.inst.prefix}/2026-08.parquet")                   # stopped before touching anything else
    fake.config()
    assert r2("rollback", *e.base) == 0 and fake.sha(e.key_july) != old_sha      # dry-run changes nothing
    assert r2("rollback", *e.base, "--execute") == 0 and fake.sha(e.key_july) == old_sha


def test_rollback_reports_created_keys_without_deleting_them(tmp_path, fake, capsys):
    e = prepare(tmp_path, fake)
    assert r2("upload", *e.base, "--execute", "--approve", e.mhash) == 0
    capsys.readouterr()
    assert r2("rollback", *e.base, "--execute") == 0
    out = capsys.readouterr().out
    assert "wrangler r2 object delete" in out and fake.exists(f"{e.inst.prefix}/2026-08.parquet")


def test_verify_passes_after_upload_and_fails_after_tampering(tmp_path, fake):
    e = prepare(tmp_path, fake)
    r2("upload", *e.base, "--execute", "--approve", e.mhash)
    assert r2("verify", "--out-dir", e.out_dir) == 0
    with open(fake.path(e.keys[0]), "ab") as fh:
        fh.write(b"x")
    assert r2("verify", "--out-dir", e.out_dir) == 2
