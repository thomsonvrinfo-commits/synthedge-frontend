import { runBacktest } from "./engine";
import { runMtf } from "./mtf";

let worker = null;
let nextId = 1;
const pending = new Map();

function failAll(message) {
  for (const { reject } of pending.values()) reject(new Error(message));
  pending.clear();
  if (worker) worker.terminate();
  worker = null;
}

function getWorker() {
  if (worker) return worker;
  if (typeof Worker === "undefined") return null;
  worker = new Worker(new URL("./autoBacktest.worker.ts", import.meta.url), { type: "module" });
  worker.onmessage = (e) => {
    const { id, ok, result, error } = e.data;
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    if (ok) p.resolve(result);
    else p.reject(new Error(error));
  };
  worker.onerror = () => failAll("The backtest worker crashed. Try again.");
  return worker;
}

function runHere({ h1, m5, config, spread }) {
  return m5 && m5.length ? runMtf(h1, m5, config, spread ?? 0) : runBacktest(h1, config);
}

/** Runs a backtest in a Web Worker (falls back to the main thread if workers are unavailable). */
export function runAutoBacktest(input) {
  return new Promise((resolve, reject) => {
    let w = null;
    try { w = getWorker(); } catch { w = null; }
    if (!w) {
      try { resolve(runHere(input)); } catch (err) { reject(err); }
      return;
    }
    const id = nextId++;
    pending.set(id, { resolve, reject });
    w.postMessage({ id, ...input });
  });
}
