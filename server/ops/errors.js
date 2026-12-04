import { log } from "./log.js";

let reporter = null;

export function setErrorReporter(fn) {
  reporter = typeof fn === "function" ? fn : null;
}

export function reportError(err, context = {}) {
  log.error("unhandled error", { error: String(err?.message ?? err), stack: err?.stack?.split("\n").slice(0, 6).join(" | "), ...context });
  if (!reporter) return;
  try {
    reporter(err, context);
  } catch (hookErr) {
    log.error("error reporter failed", { error: String(hookErr?.message ?? hookErr) });
  }
}
