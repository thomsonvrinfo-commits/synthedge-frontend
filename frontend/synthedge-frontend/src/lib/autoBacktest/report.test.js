import { describe, it, expect } from "vitest";
import { buildReport, periodChanges, fmtMoney, resultText } from "./report";
import { buildCsv } from "./exportReport";

const t = (id, entry, exit, r) => ({ id, setupId: id, direction: id % 2 ? "buy" : "sell", entryIndex: id, entryTime: entry, exitIndex: exit === null ? null : id * 10, exitTime: exit, entry: 100, sl: 99, tp: 105, result: r === null ? "open" : r > 0 ? "win" : "loss", r });
const utc = (y, m, d) => Date.UTC(y, m, d) / 1000;
const meta = { symbol: "Volatility 50 (1s)", coverageStart: utc(2026, 0, 1), coverageEnd: utc(2026, 2, 31) };
const trades = [t(1, utc(2026, 0, 5), utc(2026, 0, 6), 5), t(2, utc(2026, 0, 10), utc(2026, 1, 3), -1), t(3, utc(2026, 1, 10), utc(2026, 1, 11), -1), t(4, utc(2026, 2, 20), null, null)];
const result = { trades, setups: [], stats: { open: 1, winRate: 1 / 3, avgR: 1, totalR: 3, profitFactor: 2.5, maxDrawdownR: 2 } };

describe("buildReport", () => {
  const report = buildReport(result, meta);
  it("compounds 1% risk on $1,000", () => {
    expect(report.endBalance).toBeCloseTo(1000 * 1.05 * 0.99 * 0.99, 6);
    expect(report.verdict).toBe("This would have made money");
    expect(report.closed).toBe(3);
    expect(report.open).toBe(1);
    expect(report.wins).toBe(1);
    expect(report.avgWin).toBe(5);
    expect(report.lossRun).toBe(2);
    expect(report.curve.length).toBe(4);
  });
  it("splits the balance change by month, and the parts add up", () => {
    expect(report.periods.unit).toBe("month");
    expect(report.periods.items.map((p) => p.label)).toEqual(["Jan", "Feb", "Mar"]);
    expect(report.periods.items.reduce((s, p) => s + p.change, 0)).toBeCloseTo(report.endBalance - 1000, 6);
  });
  it("uses years for long periods", () => {
    const p = periodChanges([{ time: utc(2015, 0, 1), balance: 1000 }], utc(2015, 0, 1), utc(2026, 11, 1));
    expect(p.unit).toBe("year");
    expect(p.items.length).toBe(12);
  });
  it("writes one spreadsheet row per trade", () => {
    const rows = buildCsv(report).split("\r\n");
    expect(rows.length).toBe(5);
    expect(rows[1]).toBe("1,Buy,2026-01-05 00:00,2026-01-06 00:00,100.000,99.0000,105.000,Won,5,1050.00");
    expect(rows[4]).toContain("Still open,,");
  });
  it("formats money and results", () => {
    expect(fmtMoney(7708.74)).toBe("$7,709");
    expect(fmtMoney(2500000)).toBe("$2.5M");
    expect(resultText(trades[0])).toBe("Won 5×");
  });
});
