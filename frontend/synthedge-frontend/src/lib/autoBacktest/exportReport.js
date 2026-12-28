/** Downloads of a backtest report: a PDF to read or share, and a CSV of every trade for Excel. */
import { FEATURES, featureText } from "./setups";
import { fmtDay, fmtDayTime, fmtMoney, fmtPrice, fmtSignedMoney, fmtTimes, resultText } from "./report";

const fileStem = (report) => {
  const slug = report.meta.symbol.replace(/[()]/g, "").replace(/\s+/g, "-");
  const day = (e) => new Date(e * 1000).toISOString().slice(0, 10);
  return `SynthEdge-${slug}-${day(report.meta.coverageStart)}-to-${day(report.meta.coverageEnd)}`;
};

const traitCells = (x) => (x ? [...FEATURES.map((f) => featureText(f.key, x[f.key])), x.best.toFixed(2)] : []);

export function buildCsv(report) {
  const rows = [["Number", "Type", "Opened (UTC)", "Closed (UTC)", "Entry", "Stop loss", "Target", "Result", "Times risk", "Balance after", ...FEATURES.map((f) => f.label), "Best profit reached (times risk)"]];
  const stamp = (e) => (e ? new Date(e * 1000).toISOString().slice(0, 16).replace("T", " ") : "");
  report.trades.forEach((t, i) => {
    const balance = report.balanceAfter.get(t.id);
    rows.push([
      i + 1, t.direction === "buy" ? "Buy" : "Sell", stamp(t.entryTime), stamp(t.exitTime),
      fmtPrice(t.entry), fmtPrice(t.sl), fmtPrice(t.tp),
      t.result === "win" ? "Won" : t.result === "loss" ? "Lost" : "Still open",
      t.r === null ? "" : Number(t.r.toFixed(2)),
      balance === undefined ? "" : balance.toFixed(2),
      ...traitCells(report.traits?.get(t.id)),
    ]);
  });
  return rows.map((r) => r.join(",")).join("\r\n");
}

function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function downloadCsv(report) {
  // The BOM makes Excel read the file as UTF-8.
  saveBlob(new Blob(["\ufeff", buildCsv(report)], { type: "text/csv;charset=utf-8" }), `${fileStem(report)}.csv`);
}

// ─── PDF ────────────────────────────────────────────────────────────────────

const INK = [15, 21, 36];
const MUTED = [88, 96, 114];
const LINE = [225, 228, 234];
const BLUE = [18, 96, 221];
const GREEN = [31, 157, 85];
const RED = [207, 51, 51];
const PAGE_W = 210;
const LEFT = 14;
const WIDTH = PAGE_W - LEFT * 2;

/** Draws the report onto a jsPDF document (A4, millimetres). */
export function drawPdf(doc, report) {
  const text = (value, x, y, { size = 9, color = INK, bold = false, align = "left" } = {}) => {
    doc.setFont("helvetica", bold ? "bold" : "normal");
    doc.setFontSize(size);
    doc.setTextColor(...color);
    doc.text(String(value), x, y, { align });
  };
  const rule = (x1, y1, x2, y2, color = LINE, width = 0.2) => {
    doc.setDrawColor(...color);
    doc.setLineWidth(width);
    doc.line(x1, y1, x2, y2);
  };
  const box = (x, y, w, h, color) => {
    doc.setFillColor(...color);
    doc.rect(x, y, w, h, "F");
  };

  const { meta } = report;
  text("SynthEdge · Backtest report", LEFT, 16, { size: 10, bold: true });
  rule(LEFT, 19, LEFT + WIDTH, 19, BLUE, 0.6);
  text(meta.symbol, LEFT, 30, { size: 20, bold: true });
  text(`${fmtDay(meta.coverageStart)} to ${fmtDay(meta.coverageEnd)} · ${meta.entryLabel} · times in UTC`, LEFT, 36, { color: MUTED });

  box(LEFT, 41, WIDTH, 30, [243, 244, 247]);
  text(report.verdict, LEFT + 5, 49, { size: 12, bold: true });
  text(`${fmtMoney(report.startBalance)} would have become ${fmtMoney(report.endBalance)}`, LEFT + 5, 59, { size: 19, bold: true });
  text(`${report.returnPct >= 0 ? "+" : ""}${report.returnPct.toFixed(1)}% · risking 1% of the balance on each trade`, LEFT + 5, 66, { color: MUTED });

  const cards = [
    ["Trades won", `${report.winPct}%`, `${report.wins} of ${report.closed}`],
    ["A win is worth", report.wins ? `${fmtTimes(report.avgWin)} losses` : "-", "Average win"],
    ["Biggest fall", `-${Math.round(report.biggestFallPct)}%`, "From a high point"],
    ["Losses in a row", String(report.lossRun), "Longest run"],
  ];
  const cardW = (WIDTH - 6) / 4;
  cards.forEach(([label, value, sub], i) => {
    const x = LEFT + i * (cardW + 2);
    doc.setDrawColor(...LINE);
    doc.setLineWidth(0.2);
    doc.rect(x, 75, cardW, 21, "S");
    text(label, x + 3, 81, { size: 8, color: MUTED });
    text(value, x + 3, 89, { size: 14, bold: true });
    text(sub, x + 3, 93.5, { size: 7, color: MUTED });
  });

  let y = 104;
  for (const note of report.notes) { text(note, LEFT, y, { color: MUTED }); y += 5; }

  // Balance chart, placed by time.
  y += 5;
  text("Balance over time", LEFT, y, { size: 11, bold: true });
  const top = y + 4;
  const height = 48;
  const plotW = WIDTH - 18;
  const values = report.curve.map((p) => p.balance);
  const lo = Math.min(report.startBalance, ...values);
  const hi = Math.max(report.startBalance, ...values);
  const pad = (hi - lo) * 0.08 || 50;
  const Y = (v) => top + ((hi + pad - v) / (hi - lo + pad * 2)) * height;
  const span = meta.coverageEnd - meta.coverageStart || 1;
  const X = (t) => LEFT + ((t - meta.coverageStart) / span) * plotW;
  for (const v of new Set([lo, report.startBalance, hi])) {
    rule(LEFT, Y(v), LEFT + plotW, Y(v));
    text(fmtMoney(v), LEFT + plotW + 2, Y(v) + 1, { size: 7, color: MUTED });
  }
  for (let i = 1; i < report.curve.length; i++) {
    const a = report.curve[i - 1];
    const b = report.curve[i];
    rule(X(a.time), Y(a.balance), X(b.time), Y(b.balance), BLUE, 0.4);
  }
  text(fmtDay(meta.coverageStart), LEFT, top + height + 4, { size: 7, color: MUTED });
  text(fmtDay(meta.coverageEnd), LEFT + plotW, top + height + 4, { size: 7, color: MUTED, align: "right" });

  // Month or year bars.
  y = top + height + 12;
  const { unit, items } = report.periods;
  text(unit === "month" ? "Month by month" : "Year by year", LEFT, y, { size: 11, bold: true });
  const biggest = Math.max(1, ...items.map((p) => Math.abs(p.change)));
  const zero = y + 22;
  const slot = WIDTH / items.length;
  const barW = Math.min(10, slot * 0.7);
  rule(LEFT, zero, LEFT + WIDTH, zero);
  items.forEach((p, i) => {
    const cx = LEFT + slot * (i + 0.5);
    const h = (Math.abs(p.change) / biggest) * 13;
    if (h > 0) box(cx - barW / 2, p.change >= 0 ? zero - h : zero, barW, h, p.change >= 0 ? GREEN : RED);
    if (items.length <= 13) text(fmtSignedMoney(p.change), cx, p.change >= 0 ? zero - h - 1.5 : zero + h + 3.5, { size: 6.5, color: MUTED, align: "center" });
    const every = Math.ceil(items.length / 13);
    if (i % every === 0) text(p.label, cx, zero + 21, { size: 7, color: MUTED, align: "center" });
  });

  y = zero + 29;
  text("Settings used", LEFT, y, { size: 11, bold: true });
  y += 6;
  meta.settingsList.forEach(([label, value], i) => {
    const x = LEFT + (i % 2) * (WIDTH / 2 + 2);
    const row = y + Math.floor(i / 2) * 5;
    text(label, x, row, { size: 8, color: MUTED });
    text(value, x + WIDTH / 2 - 4, row, { size: 8, align: "right" });
  });

  // Trade list.
  const columns = [["#", 0], ["Type", 11], ["Opened", 23], ["Entry", 62], ["Stop loss", 87], ["Target", 112], ["Result", 137], ["Balance", 160]];
  const header = () => {
    columns.forEach(([label, dx]) => text(label, LEFT + dx, y, { size: 8, color: MUTED }));
    rule(LEFT, y + 2, LEFT + WIDTH, y + 2, MUTED, 0.3);
    y += 7;
  };
  const newPage = () => { doc.addPage(); y = 16; };
  if (report.trades.length) {
    newPage();
    text(`All trades (${report.trades.length})`, LEFT, y, { size: 11, bold: true });
    y += 8;
    header();
    report.trades.forEach((t, i) => {
      if (y > 280) { newPage(); header(); }
      const balance = report.balanceAfter.get(t.id);
      const cells = [i + 1, t.direction === "buy" ? "Buy" : "Sell", fmtDayTime(t.entryTime), fmtPrice(t.entry), fmtPrice(t.sl), fmtPrice(t.tp), resultText(t), balance === undefined ? "-" : fmtMoney(balance)];
      cells.forEach((cell, c) => text(cell, LEFT + columns[c][1], y, { size: 8, color: c === 6 && t.result === "win" ? GREEN : c === 6 && t.result === "loss" ? RED : INK }));
      y += 5;
    });
  }

  const pages = doc.getNumberOfPages();
  for (let p = 1; p <= pages; p++) {
    doc.setPage(p);
    text("Past results on historical data are not a promise of future results and not financial advice.", LEFT, 290, { size: 7, color: MUTED });
    text(`Page ${p} of ${pages}`, LEFT + WIDTH, 290, { size: 7, color: MUTED, align: "right" });
  }
  return doc;
}

export async function downloadPdf(report) {
  const { jsPDF } = await import("jspdf"); // loaded only when someone asks for a PDF
  const doc = drawPdf(new jsPDF({ unit: "mm", format: "a4" }), report);
  doc.save(`${fileStem(report)}.pdf`);
}
