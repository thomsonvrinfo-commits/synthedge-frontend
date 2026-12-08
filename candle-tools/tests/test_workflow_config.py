"""Configuration checks for the GitHub Actions workflow: safe defaults, no hard-coded secrets."""
import os
import re

import yaml

HERE = os.path.dirname(os.path.abspath(__file__))
PATH = os.path.join(os.path.dirname(HERE), "github", "daily-candles.yml")
TEXT = open(PATH, encoding="utf-8").read()
WF = yaml.safe_load(TEXT)
TRIGGERS = WF.get(True, WF.get("on"))           # PyYAML reads the key `on` as boolean True


def test_runs_daily_and_can_be_started_manually():
    assert TRIGGERS["schedule"][0]["cron"].split()[2:] == ["*", "*", "*"]
    assert "workflow_dispatch" in TRIGGERS


def test_overlapping_runs_are_prevented_without_cancelling_a_writer():
    c = WF["concurrency"]
    assert c["group"] and c["cancel-in-progress"] is False


def test_least_privilege_and_bounded_runtime():
    assert WF["permissions"] == {"contents": "read"}
    assert 0 < WF["jobs"]["update"]["timeout-minutes"] <= 360


def test_secrets_come_only_from_the_secrets_context_and_none_are_hardcoded():
    for name in ("R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"):
        assert re.search(rf"{name}:\s*\$\{{\{{\s*secrets\.{name}\s*\}}\}}", TEXT)
    assert not re.search(r"(?i)(secret|token|key)\s*[:=]\s*['\"]?[A-Za-z0-9/+]{24,}", TEXT.replace("secrets.", ""))
    assert "echo $R2" not in TEXT and "printenv" not in TEXT


def test_production_writes_are_off_unless_the_repo_variable_says_true():
    env_block = next(s for s in WF["jobs"]["update"]["steps"] if s.get("name") == "Update candles")["env"]
    assert env_block["CANDLE_WRITES_ENABLED"] == "${{ vars.CANDLE_WRITES_ENABLED }}"
    assert "'dry-run'" in env_block["MODE"] and "vars.CANDLE_WRITES_ENABLED == 'true'" in env_block["MODE"]
    inputs = TRIGGERS["workflow_dispatch"]["inputs"]["mode"]
    assert inputs["default"] == "dry-run"


def test_tests_run_before_the_updater_and_the_report_is_kept_even_on_failure():
    steps = WF["jobs"]["update"]["steps"]
    names = [s.get("name", s.get("uses", "")) for s in steps]
    assert names.index("Run the offline test suite (the job refuses to run if the safety tests fail)") < names.index("Update candles")
    last = steps[-1]
    assert last["if"] == "always()" and "upload-artifact" in last["uses"]


def test_user_input_is_passed_through_env_not_interpolated_into_the_shell():
    run = next(s for s in WF["jobs"]["update"]["steps"] if s.get("name") == "Update candles")["run"]
    assert "${{" not in run and '"$MODE"' in run and '"$ONLY"' in run
