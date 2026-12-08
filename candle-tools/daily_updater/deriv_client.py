"""Minimal blocking client for Deriv's public candle endpoint.

Endpoint and request shape are the ones SynthEdge's browser client already uses
(frontend src/lib/derivWebSocket.js): wss://api.derivws.com/trading/v1/options/ws/public,
no app_id and no token for market data.

Deriv rate-limits ticks_history ("RateLimit"). We pace requests, back off with jitter, and
give up with RateLimited after max_retries so the run can report it and the next day resumes.
"""
from __future__ import annotations

import json
import random
import time
from typing import Callable, List, Optional, Tuple

DERIV_WS_URL = "wss://api.derivws.com/trading/v1/options/ws/public"

Candle = Tuple[int, float, float, float, float]  # epoch_s, open, high, low, close


class DerivError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(f"{code}: {message}")
        self.code, self.message = code, message


class RateLimited(DerivError):
    pass


def default_connect():
    from websockets.sync.client import connect  # imported lazily so tests need no network library

    return connect(DERIV_WS_URL, open_timeout=20, close_timeout=5)


class DerivClient:
    def __init__(self, connect: Optional[Callable] = None, sleep: Callable[[float], None] = time.sleep,
                 clock: Callable[[], float] = time.monotonic, min_interval: float = 3.0, max_retries: int = 6,
                 base_delay: float = 10.0, max_delay: float = 300.0, jitter: float = 0.25, rng=random.random):
        self._connect = connect or default_connect
        self.sleep, self.clock = sleep, clock
        self.min_interval, self.max_retries = min_interval, max_retries
        self.base_delay, self.max_delay, self.jitter, self.rng = base_delay, max_delay, jitter, rng
        self._last = None
        self.requests_made = 0
        self.rate_limit_hits = 0

    def _pace(self) -> None:
        if self._last is not None:
            wait = self.min_interval - (self.clock() - self._last)
            if wait > 0:
                self.sleep(wait)
        self._last = self.clock()

    def _backoff(self, attempt: int) -> float:
        return min(self.base_delay * (2 ** attempt), self.max_delay) * (1 + self.jitter * self.rng())

    def _round_trip(self, payload: dict) -> dict:
        ws = self._connect()
        try:
            ws.send(json.dumps(payload))
            return json.loads(ws.recv(timeout=30))
        finally:
            try:
                ws.close()
            except Exception:
                pass

    def candles(self, symbol: str, end_epoch: int, count: int) -> List[Candle]:
        """M1 candles: up to `count` candles ending at/before end_epoch, ascending."""
        payload = {"ticks_history": symbol, "style": "candles", "granularity": 60, "count": int(count),
                   "end": str(int(end_epoch)), "adjust_start_time": 1}
        attempt = 0
        while True:
            self._pace()
            self.requests_made += 1
            try:
                msg = self._round_trip(payload)
            except Exception as exc:  # network trouble: transient
                if attempt >= self.max_retries:
                    raise DerivError("NetworkError", f"{type(exc).__name__}: {exc}") from exc
                self.sleep(self._backoff(attempt))
                attempt += 1
                continue
            err = msg.get("error")
            if err:
                code, text = err.get("code", "Unknown"), err.get("message", "")
                if code == "RateLimit":
                    self.rate_limit_hits += 1
                    if attempt >= self.max_retries:
                        raise RateLimited(code, text)
                    self.sleep(self._backoff(attempt))
                    attempt += 1
                    continue
                raise DerivError(code, text)
            if "candles" not in msg:
                raise DerivError("BadResponse", f"no 'candles' in reply (msg_type={msg.get('msg_type')})")
            out = []
            for c in msg["candles"]:
                out.append((int(c["epoch"]), float(c["open"]), float(c["high"]), float(c["low"]), float(c["close"])))
            out.sort()
            return out
