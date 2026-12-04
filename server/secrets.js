import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { log } from "./ops/log.js";

let warned = false;
let devKey = null;

function masterKey() {
  const raw = process.env.CRM_SECRET_KEY;
  if (raw && raw.length >= 32) return createHash("sha256").update(raw).digest();
  if (process.env.NODE_ENV === "production") throw new Error("CRM_SECRET_KEY must be set (32+ characters) in production.");
  if (!warned && process.env.NODE_ENV !== "test") {
    log.warn("CRM_SECRET_KEY is not set; using a random key for this process (tokens and stored secrets will not survive a restart)");
    warned = true;
  }
  devKey ??= randomBytes(32);
  return devKey;
}

const subKey = (purpose) => createHmac("sha256", masterKey()).update(purpose).digest();

export function encryptSecret(plain) {
  if (plain === null || plain === undefined || plain === "") return null;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", subKey("enc"), iv);
  const body = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
  return `v1.${iv.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}.${body.toString("base64url")}`;
}

export function decryptSecret(boxed) {
  if (!boxed) return null;
  const [v, iv, tag, body] = String(boxed).split(".");
  if (v !== "v1") return null;
  try {
    const decipher = createDecipheriv("aes-256-gcm", subKey("enc"), Buffer.from(iv, "base64url"));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(body, "base64url")), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

export function sign(purpose, payload, ttlSeconds) {
  const body = Buffer.from(JSON.stringify({ ...payload, exp: Date.now() + ttlSeconds * 1000 })).toString("base64url");
  const mac = createHmac("sha256", subKey(`sig:${purpose}`)).update(body).digest("base64url");
  return `${body}.${mac}`;
}

export function verify(purpose, token) {
  const [body, mac] = String(token ?? "").split(".");
  if (!body || !mac) return null;
  const expected = createHmac("sha256", subKey(`sig:${purpose}`)).update(body).digest();
  const given = Buffer.from(mac, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  return payload.exp > Date.now() ? payload : null;
}

export const randomToken = (bytes = 32) => randomBytes(bytes).toString("base64url");
export const hashToken = (token) => createHash("sha256").update(String(token)).digest("hex");
