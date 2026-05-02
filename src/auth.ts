import { createHash } from "node:crypto";

export type Cookies = Record<string, string>;

/**
 * SAPISIDHASH = SHA1(timestamp + " " + SAPISID + " " + origin)
 * Header: Authorization: SAPISIDHASH <ts>_<hash>
 * This is what voice.google.com's web client sends.
 */
export function sapisidHash(sapisid: string, origin: string, now = Date.now()): string {
  const ts = Math.floor(now / 1000).toString();
  const hash = createHash("sha1").update(`${ts} ${sapisid} ${origin}`).digest("hex");
  return `SAPISIDHASH ${ts}_${hash}`;
}

export function cookieHeader(cookies: Cookies): string {
  return Object.entries(cookies)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

const REQUIRED = ["SID", "HSID", "SSID", "APISID", "SAPISID"] as const;

export function assertCookies(cookies: Cookies): void {
  const missing = REQUIRED.filter((k) => !cookies[k]);
  if (missing.length) {
    throw new Error(`Missing required cookies: ${missing.join(", ")}`);
  }
}
