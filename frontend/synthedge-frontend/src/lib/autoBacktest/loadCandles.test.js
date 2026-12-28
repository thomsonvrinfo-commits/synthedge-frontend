import { describe, it, expect } from "vitest";
import { monthChunks, dedupeSort, trimTo, findMissingMonths } from "./loadCandles";

const utc = (y, m, d, h = 0) => Date.UTC(y, m, d, h) / 1000;

describe("monthChunks", () => {
  it("splits a range into UTC months with exact boundaries", () => {
    const ch = monthChunks(utc(2026, 0, 15), utc(2026, 2, 10));
    expect(ch.length).toBe(3);
    expect(ch[0].from).toBe(utc(2026, 0, 15));
    expect(ch[0].to).toBe(utc(2026, 1, 1) - 1);
    expect(ch[1].from).toBe(utc(2026, 1, 1));
    expect(ch[2].to).toBe(utc(2026, 2, 10));
    expect(ch.every((c) => c.from <= c.to)).toBe(true);
  });
  it("crosses a year boundary", () => {
    const ch = monthChunks(utc(2025, 10, 20), utc(2026, 0, 5));
    expect(ch.map((c) => new Date(c.monthStart * 1000).getUTCMonth())).toEqual([10, 11, 0]);
  });
});

describe("dedupeSort / trimTo", () => {
  it("sorts, removes duplicate times and trims", () => {
    const rows = [{ time: 3 }, { time: 1 }, { time: 3 }, { time: 2 }];
    expect(dedupeSort(rows).map((r) => r.time)).toEqual([1, 2, 3]);
    expect(trimTo(dedupeSort(rows), 2).map((r) => r.time)).toEqual([1, 2]);
  });
});

describe("findMissingMonths", () => {
  it("reports gaps inside the history, not months before it starts", () => {
    const chunks = monthChunks(utc(2015, 0, 1), utc(2015, 4, 20));
    const candles = [{ time: utc(2015, 1, 3) }, { time: utc(2015, 3, 3) }];
    expect(findMissingMonths(chunks, candles)).toEqual([utc(2015, 2, 1)]);
  });
});
