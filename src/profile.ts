import { chromium, type BrowserContext, type Page } from "playwright";
import { mkdirSync, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Cookies } from "./auth.js";

const DEFAULT_PROFILE_DIR = join(homedir(), ".gv-sms", "profile");

export function profileDir(): string {
  const dir = process.env.GV_PROFILE_DIR ?? DEFAULT_PROFILE_DIR;
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return dir;
}

export interface ProfileSession {
  context: BrowserContext;
  page: Page;
  close: () => Promise<void>;
}

/**
 * Open the persistent Playwright Chromium profile.
 * Cookies live inside the profile and are auto-rotated by Chrome on each navigation.
 */
export async function openProfile(opts: { headless?: boolean; seedFromCookiesFile?: string } = {}): Promise<ProfileSession> {
  const dir = profileDir();

  // Optional residential / outbound proxy.
  const proxyServer = process.env.GV_PROXY;
  const proxy = proxyServer
    ? {
        server: proxyServer,
        username: process.env.GV_PROXY_USER,
        password: process.env.GV_PROXY_PASS,
      }
    : undefined;

  const context = await chromium.launchPersistentContext(dir, {
    headless: opts.headless ?? true,
    viewport: { width: 1280, height: 800 },
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    locale: process.env.GV_LOCALE ?? "en-US",
    timezoneId: process.env.GV_TZ ?? "America/Los_Angeles",
    proxy,
    args: [
      // Strip the most obvious "this is automation" tell.
      "--disable-blink-features=AutomationControlled",
      // Match real Chrome a bit better.
      "--disable-features=IsolateOrigins,site-per-process",
    ],
    ignoreDefaultArgs: ["--enable-automation"],
  });

  // Override navigator.webdriver, plug a few common detection holes. Runs before any page script.
  await context.addInitScript(() => {
    try {
      Object.defineProperty(navigator, "webdriver", { get: () => undefined });
    } catch {}
    // Pretend we have plugins (real browsers do; headless doesn't).
    try {
      Object.defineProperty(navigator, "plugins", {
        get: () => [1, 2, 3, 4, 5],
      });
    } catch {}
    // Pretend chrome runtime exists.
    try {
      // @ts-ignore
      window.chrome = window.chrome ?? { runtime: {} };
    } catch {}
    // permissions.query for notifications often returns "default" in headless; real Chrome returns "default" too but the inconsistency check trips bots.
    const orig = navigator.permissions?.query?.bind(navigator.permissions);
    if (orig) {
      navigator.permissions.query = (parameters: any) =>
        parameters?.name === "notifications"
          ? Promise.resolve({ state: Notification.permission } as any)
          : orig(parameters);
    }
  });

  // First-run seeding: if profile has no Voice cookies but a cookies.json exists, inject them.
  const seedPath = opts.seedFromCookiesFile;
  if (seedPath && existsSync(seedPath)) {
    const existing = await context.cookies("https://voice.google.com/");
    const hasAuth = existing.some((c) => c.name === "SAPISID");
    if (!hasAuth) {
      const cookies = JSON.parse(readFileSync(seedPath, "utf8")) as Cookies;
      const expires = Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 30;
      await context.addCookies(
        Object.entries(cookies).map(([name, value]) => ({
          name,
          value,
          domain: ".google.com",
          path: "/",
          expires,
          httpOnly: name.startsWith("__Secure-") || ["SID", "HSID", "SSID"].includes(name),
          secure: true,
          sameSite: "None" as const,
        })),
      );
    }
  }

  const page = context.pages()[0] ?? (await context.newPage());
  return {
    context,
    page,
    close: async () => {
      try {
        await context.close();
      } catch {}
    },
  };
}

const RELEVANT = new Set([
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
]);

/**
 * Pull current Google cookies from the profile context. Optionally hits voice.google.com first
 * to force Chromium to rotate any short-lived cookies.
 */
export async function getProfileCookies(
  context: BrowserContext,
  refresh = false,
): Promise<Cookies> {
  if (refresh) {
    const page = context.pages()[0] ?? (await context.newPage());
    try {
      await page.goto("https://voice.google.com/u/0/about", {
        waitUntil: "domcontentloaded",
        timeout: 20000,
      });
    } catch {
      // Even a partial load is enough to rotate cookies.
    }
  }
  const all = await context.cookies("https://voice.google.com/");
  const out: Cookies = {};
  for (const c of all) {
    if (RELEVANT.has(c.name)) out[c.name] = c.value;
  }
  return out;
}

export async function isLoggedIn(page: Page): Promise<boolean> {
  await page.goto("https://voice.google.com/u/0/messages", {
    waitUntil: "domcontentloaded",
    timeout: 20000,
  });
  return /voice\.google\.com\/u\/\d+\/messages/.test(page.url());
}
