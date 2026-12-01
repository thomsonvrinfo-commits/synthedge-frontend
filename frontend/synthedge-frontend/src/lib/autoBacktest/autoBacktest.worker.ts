/**
 * Runs the auto-backtest off the main thread so the page stays responsive on phones.
 * Message in:  { id, h1, m5?, config, spread? }
 * Message out: { id, ok: true, result } or { id, ok: false, error }
 */
import { runBacktest } from "./engine";
import { runMtf } from "./mtf";

const ctx: any = self;

ctx.onmessage = (e: MessageEvent) => {
  const { id, h1, m5, config, spread } = e.data;
  try {
    const result = m5 && m5.length ? runMtf(h1, m5, config, spread ?? 0) : runBacktest(h1, config);
    ctx.postMessage({ id, ok: true, result });
  } catch (err: any) {
    ctx.postMessage({ id, ok: false, error: String(err?.message || err) });
  }
};
