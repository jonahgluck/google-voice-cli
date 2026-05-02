import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createDecipheriv, pbkdf2Sync } from "node:crypto";
import Database from "better-sqlite3";
import type { Cookies } from "./auth.js";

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

const HOSTS = [".google.com", "google.com", "voice.google.com", ".voice.google.com"];

export interface ExtractOptions {
  browser?: "chrome" | "chrome-canary" | "brave" | "edge";
  profile?: string;
}

function cookiesDbPath(opts: ExtractOptions): { path: string; service: string; account: string } {
  const home = homedir();
  const profile = opts.profile ?? "Default";
  switch (opts.browser ?? "chrome") {
    case "chrome":
      return {
        path: join(home, "Library/Application Support/Google/Chrome", profile, "Cookies"),
        service: "Chrome Safe Storage",
        account: "Chrome",
      };
    case "chrome-canary":
      return {
        path: join(home, "Library/Application Support/Google/Chrome Canary", profile, "Cookies"),
        service: "Chrome Safe Storage",
        account: "Chrome",
      };
    case "brave":
      return {
        path: join(home, "Library/Application Support/BraveSoftware/Brave-Browser", profile, "Cookies"),
        service: "Brave Safe Storage",
        account: "Brave",
      };
    case "edge":
      return {
        path: join(home, "Library/Application Support/Microsoft Edge", profile, "Cookies"),
        service: "Microsoft Edge Safe Storage",
        account: "Microsoft Edge",
      };
  }
}

function getKeychainPassword(service: string, account: string): string {
  try {
    const out = execFileSync(
      "/usr/bin/security",
      ["find-generic-password", "-w", "-s", service, "-a", account],
      { encoding: "utf8" },
    );
    return out.trim();
  } catch (e: any) {
    throw new Error(
      `Keychain lookup failed for "${service}" / "${account}". ` +
        `If a prompt appeared and you denied it, run again and click Always Allow. ` +
        `Original: ${e.message ?? e}`,
    );
  }
}

function deriveKey(password: string): Buffer {
  return pbkdf2Sync(password, "saltysalt", 1003, 16, "sha1");
}

function decryptCookie(encrypted: Buffer, key: Buffer): string {
  if (encrypted.length === 0) return "";
  const prefix = encrypted.subarray(0, 3).toString("utf8");
  if (prefix !== "v10" && prefix !== "v11") {
    return encrypted.toString("utf8");
  }
  const iv = Buffer.alloc(16, 0x20);
  const decipher = createDecipheriv("aes-128-cbc", key, iv);
  decipher.setAutoPadding(true);
  const body = encrypted.subarray(3);
  const decrypted = Buffer.concat([decipher.update(body), decipher.final()]);
  // Chrome 80+ prefixes plaintext with a 32-byte SHA256 of the host. Strip if present.
  if (decrypted.length >= 32) {
    const tail = decrypted.subarray(32).toString("utf8");
    if (/^[\x20-\x7E]*$/.test(tail)) return tail;
  }
  return decrypted.toString("utf8");
}

export function extractCookies(opts: ExtractOptions = {}): Cookies {
  const { path, service, account } = cookiesDbPath(opts);
  if (!existsSync(path)) {
    throw new Error(`Cookies DB not found at ${path}. Wrong profile? Try --profile "Profile 1".`);
  }

  const password = getKeychainPassword(service, account);
  const key = deriveKey(password);

  const tmp = mkdtempSync(join(tmpdir(), "gv-cookies-"));
  const dbCopy = join(tmp, "Cookies");
  copyFileSync(path, dbCopy);

  const db = new Database(dbCopy, { readonly: true });
  const placeholders = HOSTS.map(() => "?").join(",");
  const namePlaceholders = NEEDED.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT host_key, name, value, encrypted_value FROM cookies
       WHERE host_key IN (${placeholders}) AND name IN (${namePlaceholders})`,
    )
    .all(...HOSTS, ...NEEDED) as Array<{
    host_key: string;
    name: string;
    value: string;
    encrypted_value: Buffer;
  }>;
  db.close();

  // Prefer values from .google.com / google.com over voice-scoped duplicates.
  const priority = (host: string) => (host === ".google.com" || host === "google.com" ? 0 : 1);
  rows.sort((a, b) => priority(a.host_key) - priority(b.host_key));

  const out: Cookies = {};
  for (const row of rows) {
    if (out[row.name]) continue;
    const value = row.value || decryptCookie(row.encrypted_value, key);
    if (value) out[row.name] = value;
  }

  const required = ["SID", "HSID", "SSID", "APISID", "SAPISID"];
  const missing = required.filter((k) => !out[k]);
  if (missing.length) {
    throw new Error(
      `Missing cookies after extract: ${missing.join(", ")}. ` +
        `Make sure you're signed in to https://voice.google.com in the chosen browser/profile.`,
    );
  }
  return out;
}

export function writeCookiesJson(cookies: Cookies, path = "cookies.json"): void {
  writeFileSync(path, JSON.stringify(cookies, null, 2) + "\n", { mode: 0o600 });
}
