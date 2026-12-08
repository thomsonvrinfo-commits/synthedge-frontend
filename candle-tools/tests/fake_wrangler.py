#!/usr/bin/env python3
"""A stand-in for `wrangler r2 object get|put|delete` backed by a local folder. TEST USE ONLY.

Env: FAKE_R2_DIR (bucket root), FAKE_R2_CONFIG (json) with optional failure injection:
  put_fail: {"<key substring>": n}   fail the first n put attempts for matching keys
  put_fail_all_after: N              after N successful puts, every put fails (interrupted upload)
  put_corrupt: "<key substring>"     put silently stores wrong bytes
  get_error: "<key substring>"       get fails with a generic error (not 'key does not exist')
"""
import json
import os
import shutil
import sys

root = os.environ["FAKE_R2_DIR"]
cfgp = os.environ.get("FAKE_R2_CONFIG")
cfg = json.load(open(cfgp)) if cfgp and os.path.exists(cfgp) else {}
statep = os.path.join(root, "_state.json")
state = json.load(open(statep)) if os.path.exists(statep) else {"puts_ok": 0, "fails": {}}


def save():
    json.dump(state, open(statep, "w"))


def die(msg, code=1):
    sys.stderr.write(msg + "\n")
    sys.exit(code)


a = sys.argv[1:]
if a[:2] != ["r2", "object"] or a[2] not in ("get", "put", "delete"):
    die("fake wrangler: unsupported command " + " ".join(a))
op, target = a[2], a[3]
fpath = a[a.index("--file") + 1] if "--file" in a else None
bucket, key = target.split("/", 1)
if bucket != "synthetic-candles":
    die("✘ [ERROR] The specified bucket does not exist. [code: 10006]")
obj = os.path.join(root, bucket, *key.split("/"))

if op == "get":
    if any(sub in key for sub in [cfg.get("get_error")] if sub):
        die("✘ [ERROR] A request to the Cloudflare API failed. [code: 10000]")
    if not os.path.exists(obj):
        die("✘ [ERROR] The specified key does not exist. [code: 10007]")
    os.makedirs(os.path.dirname(fpath), exist_ok=True)
    shutil.copyfile(obj, fpath)
elif op == "put":
    limit = cfg.get("put_fail_all_after")
    if limit is not None and state["puts_ok"] >= limit:
        die("✘ [ERROR] simulated interruption")
    for sub, n in (cfg.get("put_fail") or {}).items():
        if sub in key and state["fails"].get(sub, 0) < n:
            state["fails"][sub] = state["fails"].get(sub, 0) + 1
            save()
            die("✘ [ERROR] simulated transient failure")
    os.makedirs(os.path.dirname(obj), exist_ok=True)
    if cfg.get("put_corrupt") and cfg["put_corrupt"] in key:
        data = open(fpath, "rb").read()
        open(obj, "wb").write(data[:-8] + b"XXXXXXXX")
    else:
        shutil.copyfile(fpath, obj)
    state["puts_ok"] += 1
    save()
elif op == "delete":
    if os.path.exists(obj):
        os.remove(obj)
