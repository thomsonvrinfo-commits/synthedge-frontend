import json

import pytest

from daily_updater.deriv_client import DerivClient, DerivError, RateLimited, DERIV_WS_URL


class ScriptedWS:
    """One connection that answers a single request with the next scripted reply."""
    def __init__(self, script, sent):
        self.script, self.sent = script, sent

    def send(self, data):
        self.sent.append(json.loads(data))

    def recv(self, timeout=None):
        item = self.script.pop(0)
        if isinstance(item, Exception):
            raise item
        return json.dumps(item)

    def close(self):
        pass


def client(script, **kw):
    sent, sleeps, now = [], [], [0.0]

    def sleep(s):
        sleeps.append(s)
        now[0] += s

    c = DerivClient(connect=lambda: ScriptedWS(script, sent), sleep=sleep, clock=lambda: now[0],
                    rng=lambda: 0.0, **kw)
    return c, sent, sleeps


OK = {"msg_type": "candles", "candles": [
    {"epoch": 120, "open": 2, "high": 3, "low": 1, "close": 2.5}, {"epoch": 60, "open": 1, "high": 2, "low": 0.5, "close": 1.5}]}
RATE = {"error": {"code": "RateLimit", "message": "You have reached the rate limit for ticks_history."}, "msg_type": "ticks_history"}


def test_request_shape_matches_the_frontend_client_and_candles_are_sorted():
    c, sent, _ = client([OK], min_interval=0)
    out = c.candles("R_50", 1_700_000_000, 5000)
    assert out == [(60, 1.0, 2.0, 0.5, 1.5), (120, 2.0, 3.0, 1.0, 2.5)]
    assert sent[0] == {"ticks_history": "R_50", "style": "candles", "granularity": 60, "count": 5000,
                       "end": "1700000000", "adjust_start_time": 1}
    assert DERIV_WS_URL == "wss://api.derivws.com/trading/v1/options/ws/public"


def test_rate_limit_is_retried_with_growing_backoff_then_succeeds():
    c, sent, sleeps = client([RATE, RATE, OK], min_interval=0, base_delay=10)
    assert len(c.candles("R_50", 1, 5)) == 2
    assert [s for s in sleeps if s >= 10] == [10, 20] and c.rate_limit_hits == 2 and len(sent) == 3


def test_persistent_rate_limit_raises_after_max_retries():
    c, _, _ = client([RATE] * 4, min_interval=0, max_retries=3, base_delay=1)
    with pytest.raises(RateLimited):
        c.candles("R_50", 1, 5)
    assert c.rate_limit_hits == 4


def test_backoff_is_capped():
    c, _, sleeps = client([RATE] * 6 + [OK], min_interval=0, max_retries=6, base_delay=100, )
    c.max_delay = 250
    c.candles("R_50", 1, 5)
    assert max(sleeps) == 250


def test_other_errors_are_not_retried():
    c, sent, _ = client([{"error": {"code": "InvalidSymbol", "message": "bad"}}], min_interval=0)
    with pytest.raises(DerivError) as e:
        c.candles("R_5", 1, 5)
    assert e.value.code == "InvalidSymbol" and not isinstance(e.value, RateLimited) and len(sent) == 1


def test_network_errors_are_retried_then_reported():
    c, _, sleeps = client([ConnectionResetError("boom"), OK], min_interval=0, base_delay=2)
    assert len(c.candles("R_50", 1, 5)) == 2 and 2 in sleeps
    c2, _, _ = client([TimeoutError("t")] * 3, min_interval=0, max_retries=2, base_delay=1)
    with pytest.raises(DerivError) as e:
        c2.candles("R_50", 1, 5)
    assert e.value.code == "NetworkError"


def test_reply_without_candles_is_a_bad_response():
    c, _, _ = client([{"msg_type": "history", "history": {}}], min_interval=0)
    with pytest.raises(DerivError) as e:
        c.candles("R_50", 1, 5)
    assert e.value.code == "BadResponse"


def test_requests_are_paced():
    c, _, sleeps = client([OK, OK, OK], min_interval=3.0)
    for _ in range(3):
        c.candles("R_50", 1, 5)
    assert sleeps.count(3.0) == 2 and c.requests_made == 3
