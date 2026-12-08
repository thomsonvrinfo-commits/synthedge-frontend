"""In-memory stand-ins for R2 and Deriv. TEST USE ONLY."""
from candle_core import iso_from_us
from daily_updater.deriv_client import DerivError, RateLimited


class FakeStore:
    def __init__(self):
        self.objects = {}
        self.writes = []            # (key, sha) in order
        self.corrupt_next_put = set()

    def list_keys(self, prefix):
        return sorted(k for k in self.objects if k.startswith(prefix))

    def get_bytes(self, key):
        return self.objects.get(key)

    def exists(self, key):
        return key in self.objects

    def put_bytes(self, key, data):
        self.writes.append(key)
        if key in self.corrupt_next_put:
            self.corrupt_next_put.discard(key)
            data = data[:-6] + b"XXXXXX"
        self.objects[key] = data


class FakeDeriv:
    """Serves M1 candles from a ground-truth series {epoch_s: (o,h,l,c)} with optional faults."""

    def __init__(self, series, shift_seconds=0):
        self.series = dict(series)
        self.requests_made = 0
        self.rate_limit_hits = 0
        self.calls = []
        self.rate_limited = False
        self.error_symbols = {}      # symbol -> (code, message)
        self.drop = set()            # epochs Deriv "does not have"
        self.override = {}           # epoch -> (o,h,l,c) differing values
        self.shift_seconds = shift_seconds
        self.symbol_series = {}      # symbol -> a different series (wrong mapping)

    def candles(self, symbol, end_epoch, count):
        self.requests_made += 1
        self.calls.append((symbol, end_epoch, count))
        if self.rate_limited:
            self.rate_limit_hits += 1
            raise RateLimited("RateLimit", "You have reached the rate limit for ticks_history.")
        if symbol in self.error_symbols:
            raise DerivError(*self.error_symbols[symbol])
        series = self.symbol_series.get(symbol, self.series)
        epochs = sorted(e for e in series if e <= end_epoch and e not in self.drop)
        out = []
        for e in epochs[-count:]:
            o, h, l, c = self.override.get(e, series[e])
            out.append((e + self.shift_seconds, o, h, l, c))
        return out


def series_from_rows(rows):
    return {r[0] // 1_000_000: (r[1], r[2], r[3], r[4]) for r in rows}
