import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Cookies } from "./auth.js";

/**
 * Parse Safari's Cookies.binarycookies format.
 * Reference: http://it.toolbox.com/blogs/locutus/safari-and-binarycookies-23735
 */

interface ParsedCookie {
  domain: string;
  name: string;
  path: string;
  value: string;
  expires: number;
}

function readCString(buf: Buffer, offset: number): string {
  const end = buf.indexOf(0, offset);
  return buf.subarray(offset, end < 0 ? buf.length : end).toString("utf8");
}

export function parseBinaryCookies(buf: Buffer): ParsedCookie[] {
  if (buf.subarray(0, 4).toString("ascii") !== "cook") {
    throw new Error("not a Safari binarycookies file (bad magic)");
  }

  const numPages = buf.readUInt32BE(4);
  const pageSizes: number[] = [];
  for (let i = 0; i < numPages; i++) {
    pageSizes.push(buf.readUInt32BE(8 + i * 4));
  }

  let cursor = 8 + numPages * 4;
  const cookies: ParsedCookie[] = [];

  for (let p = 0; p < numPages; p++) {
    const page = buf.subarray(cursor, cursor + pageSizes[p]);
    cursor += pageSizes[p];

    // Page header is 0x00000100 (BE) — confirm.
    const pageTag = page.readUInt32BE(0);
    if (pageTag !== 0x00000100) continue;

    const numCookies = page.readUInt32LE(4);
    const cookieOffsets: number[] = [];
    for (let i = 0; i < numCookies; i++) {
      cookieOffsets.push(page.readUInt32LE(8 + i * 4));
    }

    for (const off of cookieOffsets) {
      const cookie = page.subarray(off);
      const size = cookie.readUInt32LE(0);
      const urlOffset = cookie.readUInt32LE(16);
      const nameOffset = cookie.readUInt32LE(20);
      const pathOffset = cookie.readUInt32LE(24);
      const valueOffset = cookie.readUInt32LE(28);
      // Mac epoch (2001-01-01) seconds; convert to JS ms by + 978307200 then *1000.
      const expirySec = cookie.readDoubleLE(40);
      const expires = (expirySec + 978307200) * 1000;

      const data = cookie.subarray(0, size);
      cookies.push({
        domain: readCString(data, urlOffset),
        name: readCString(data, nameOffset),
        path: readCString(data, pathOffset),
        value: readCString(data, valueOffset),
        expires,
      });
    }
  }

  return cookies;
}

const NEEDED = [
  "SID",
  "HSID",
  "SSID",
  "APISID",
  "SAPISID",
  "__Secure-1PSID",
  "__Secure-1PSIDTS",
  "__Secure-1PAPISID",
  "__Secure-3PSID",
  "__Secure-3PAPISID",
];

const HOST_RE = /(^|\.)google\.com$/;

export function safariCookiePaths(): string[] {
  const home = homedir();
  return [
    join(home, "Library/Containers/com.apple.Safari/Data/Library/Cookies/Cookies.binarycookies"),
    join(home, "Library/Cookies/Cookies.binarycookies"),
  ];
}

export function extractSafariCookies(): Cookies {
  let lastErr: unknown;
  for (const path of safariCookiePaths()) {
    try {
      const buf = readFileSync(path);
      const all = parseBinaryCookies(buf);
      const matching = all.filter(
        (c) => HOST_RE.test(c.domain.replace(/^\./, "")) && NEEDED.includes(c.name),
      );
      // Prefer .google.com over voice.google.com when duplicates exist.
      matching.sort((a, b) => {
        const ad = a.domain.replace(/^\./, "");
        const bd = b.domain.replace(/^\./, "");
        return (ad === "google.com" ? 0 : 1) - (bd === "google.com" ? 0 : 1);
      });

      const out: Cookies = {};
      for (const c of matching) {
        if (!out[c.name]) out[c.name] = c.value;
      }

      const required = ["SID", "HSID", "SSID", "APISID", "SAPISID"];
      const missing = required.filter((k) => !out[k]);
      if (missing.length === 0) return out;
      lastErr = new Error(
        `Found Safari cookies file (${path}) but missing required cookies: ${missing.join(", ")}. ` +
          `Sign in to https://voice.google.com in Safari first.`,
      );
    } catch (e: any) {
      if (e.code === "ENOENT") continue;
      if (e.code === "EPERM" || e.code === "EACCES") {
        throw new Error(
          `Permission denied reading ${path}. Grant your terminal Full Disk Access in ` +
            `System Settings → Privacy & Security → Full Disk Access, then relaunch.`,
        );
      }
      lastErr = e;
    }
  }
  throw lastErr ?? new Error("no Safari cookies file found");
}
