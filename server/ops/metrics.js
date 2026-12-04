import { monitorEventLoopDelay } from "node:perf_hooks";

const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5];
const counters = new Map();
const histograms = new Map();
const loop = monitorEventLoopDelay({ resolution: 20 });
loop.enable();

const labelKey = (labels) => Object.entries(labels).sort().map(([k, v]) => `${k}="${String(v).replace(/["\\\n]/g, "_")}"`).join(",");

export function inc(name, labels = {}, by = 1) {
  const key = `${name}{${labelKey(labels)}}`;
  counters.set(key, (counters.get(key) ?? 0) + by);
}

export function observe(name, labels, seconds) {
  const key = labelKey(labels);
  if (!histograms.has(name)) histograms.set(name, new Map());
  const series = histograms.get(name);
  if (!series.has(key)) series.set(key, { buckets: BUCKETS.map(() => 0), sum: 0, count: 0 });
  const h = series.get(key);
  BUCKETS.forEach((b, i) => { if (seconds <= b) h.buckets[i]++; });
  h.sum += seconds;
  h.count++;
}

export function render(extra = {}) {
  const lines = [];
  const mem = process.memoryUsage();
  lines.push("# TYPE process_resident_memory_bytes gauge", `process_resident_memory_bytes ${mem.rss}`);
  lines.push("# TYPE nodejs_heap_used_bytes gauge", `nodejs_heap_used_bytes ${mem.heapUsed}`);
  lines.push("# TYPE nodejs_eventloop_lag_p99_seconds gauge", `nodejs_eventloop_lag_p99_seconds ${(loop.percentile(99) / 1e9).toFixed(6)}`);
  lines.push("# TYPE process_uptime_seconds gauge", `process_uptime_seconds ${process.uptime().toFixed(0)}`);
  for (const [name, value] of Object.entries(extra)) lines.push(`# TYPE ${name} gauge`, `${name} ${value}`);
  const names = new Set([...counters.keys()].map((k) => k.slice(0, k.indexOf("{"))));
  for (const name of names) {
    lines.push(`# TYPE ${name} counter`);
    for (const [key, v] of counters) if (key.startsWith(`${name}{`)) lines.push(`${key.replace("{}", "")} ${v}`);
  }
  for (const [name, series] of histograms) {
    lines.push(`# TYPE ${name} histogram`);
    for (const [labels, h] of series) {
      const pre = labels ? `${labels},` : "";
      BUCKETS.forEach((b, i) => lines.push(`${name}_bucket{${pre}le="${b}"} ${h.buckets[i]}`));
      lines.push(`${name}_bucket{${pre}le="+Inf"} ${h.count}`, `${name}_sum{${labels}} ${h.sum.toFixed(6)}`,
        `${name}_count{${labels}} ${h.count}`);
    }
  }
  return `${lines.join("\n")}\n`;
}
