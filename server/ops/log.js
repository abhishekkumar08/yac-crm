const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };
const SENSITIVE = /pass|secret|token|cookie|authorization|email|phone|name|ip$|^ip|address|body|code/i;

let threshold = LEVELS[process.env.LOG_LEVEL ?? (process.env.NODE_ENV === "test" ? "silent" : "info")] ?? LEVELS.info;
let sink = (line) => process.stdout.write(`${line}\n`);

export function setLogLevel(level) {
  threshold = LEVELS[level] ?? threshold;
}

export function setLogSink(fn) {
  sink = fn;
}

function scrub(fields) {
  const out = {};
  for (const [k, v] of Object.entries(fields ?? {})) {
    if (v === undefined) continue;
    out[k] = SENSITIVE.test(k) && k !== "orgId" ? "[redacted]" : v;
  }
  return out;
}

function write(level, msg, fields) {
  if (LEVELS[level] < threshold) return;
  sink(JSON.stringify({ time: new Date().toISOString(), level, msg, ...scrub(fields) }));
}

export const log = {
  debug: (msg, fields) => write("debug", msg, fields),
  info: (msg, fields) => write("info", msg, fields),
  warn: (msg, fields) => write("warn", msg, fields),
  error: (msg, fields) => write("error", msg, fields),
};
