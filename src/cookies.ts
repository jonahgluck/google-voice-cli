import { readFileSync, existsSync } from "node:fs";
import type { Cookies } from "./auth.js";

/**
 * Load cookies from cookies.json (object form) or a Netscape-style cookies.txt.
 * cookies.json format: { "SID": "...", "HSID": "...", ... }
 */
export function loadCookies(path = "cookies.json"): Cookies {
  if (!existsSync(path)) {
    throw new Error(
      `${path} not found. Create it with your voice.google.com cookies (SID, HSID, SSID, APISID, SAPISID).`,
    );
  }
  const raw = readFileSync(path, "utf8");
  if (path.endsWith(".json")) {
    return JSON.parse(raw) as Cookies;
  }
  return parseNetscape(raw);
}

function parseNetscape(text: string): Cookies {
  const out: Cookies = {};
  for (const line of text.split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const parts = line.split("\t");
    if (parts.length < 7) continue;
    const [, , , , , name, value] = parts;
    if (name && value) out[name] = value;
  }
  return out;
}
