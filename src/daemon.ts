import { createServer, createConnection } from "node:net";
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { BrowserContext, Page } from "playwright";
import { openProfile, getProfileCookies, type ProfileSession } from "./profile.js";
import { sendUIWithPage } from "./sendUI.js";
import { writeCookiesJson } from "./extract.js";
import { VoiceClient } from "./client.js";
import { listThreads } from "./voice.js";

const STATE_DIR = join(homedir(), ".gv-sms");
const SOCK = join(STATE_DIR, "daemon.sock");
const PIDFILE = join(STATE_DIR, "daemon.pid");
const NEEDS_LOGIN = join(STATE_DIR, "needs-login");
const STATE_FILE = join(STATE_DIR, "state.json");
const LOGFILE = join(STATE_DIR, "daemon.log");

const REFRESH_INTERVAL_MS = 5 * 60 * 1000;
const HEALTH_INTERVAL_MS = 5 * 60 * 1000;
const JITTER_MS = 60 * 1000; // up to ±60s

function jitter(): number {
  return Math.floor((Math.random() - 0.5) * 2 * JITTER_MS);
}

interface DaemonState {
  startedAt: number;
  lastRefreshAt?: number;
  lastHealthAt?: number;
  lastError?: { message: string; at: number };
  needsLogin?: boolean;
  sendsTotal: number;
  sendsFailed: number;
  restarts: number;
}

interface ReqSend { cmd: "send"; to: string; text: string; }
interface ReqPing { cmd: "ping"; }
interface ReqHealth { cmd: "health"; }
interface ReqShutdown { cmd: "shutdown"; }
interface ReqState { cmd: "state"; }
type Req = ReqSend | ReqPing | ReqHealth | ReqShutdown | ReqState;

function ensureStateDir() {
  if (!existsSync(STATE_DIR)) mkdirSync(STATE_DIR, { recursive: true });
}

function logLine(line: string) {
  ensureStateDir();
  const stamp = new Date().toISOString();
  try {
    writeFileSync(LOGFILE, `${stamp} ${line}\n`, { flag: "a" });
  } catch {}
}

function readState(): DaemonState {
  try {
    return JSON.parse(readFileSync(STATE_FILE, "utf8")) as DaemonState;
  } catch {
    return { startedAt: Date.now(), sendsTotal: 0, sendsFailed: 0, restarts: 0 };
  }
}

function writeState(s: DaemonState) {
  ensureStateDir();
  writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));
}

class BrowserManager {
  session: ProfileSession | null = null;
  cookiesPath: string;
  state: DaemonState;
  starting: Promise<void> | null = null;

  constructor(cookiesPath: string, state: DaemonState) {
    this.cookiesPath = cookiesPath;
    this.state = state;
  }

  async ensure(): Promise<ProfileSession> {
    if (this.session && !this.session.context.browser()?.isConnected?.() && !this.session.page.isClosed()) {
      // Healthy.
      return this.session;
    }
    if (this.session && this.session.page && !this.session.page.isClosed()) {
      return this.session;
    }
    if (this.starting) await this.starting;
    if (this.session && !this.session.page.isClosed()) return this.session;

    this.starting = (async () => {
      logLine("[browser] starting");
      this.session = await openProfile({
        headless: true,
        seedFromCookiesFile: this.cookiesPath,
      });
      // Pre-load /messages.
      try {
        await this.session.page.goto("https://voice.google.com/u/0/messages", {
          waitUntil: "domcontentloaded",
          timeout: 45000,
        });
      } catch (e) {
        logLine(`[browser] preload failed: ${(e as Error).message}`);
      }
      this.state.restarts++;
      writeState(this.state);
      logLine("[browser] ready");
    })();
    try {
      await this.starting;
    } finally {
      this.starting = null;
    }
    return this.session!;
  }

  async restart(reason: string): Promise<void> {
    logLine(`[browser] restart: ${reason}`);
    try {
      await this.session?.close();
    } catch {}
    this.session = null;
    await this.ensure();
  }

  async close() {
    try {
      await this.session?.close();
    } catch {}
    this.session = null;
  }
}

async function withRetry<T>(
  bm: BrowserManager,
  label: string,
  fn: (page: Page) => Promise<T>,
  attempts = 2,
): Promise<T> {
  let lastErr: any;
  for (let i = 0; i < attempts; i++) {
    const session = await bm.ensure();
    try {
      return await fn(session.page);
    } catch (e: any) {
      lastErr = e;
      const msg = e?.message ?? String(e);
      logLine(`[op] ${label} attempt ${i + 1} failed: ${msg}`);
      const transient =
        /Target closed|disconnected|crashed|Navigation|Timeout|Execution context was destroyed/i.test(msg);
      if (transient && i < attempts - 1) {
        await bm.restart(`retry after ${label}`);
        continue;
      }
      throw e;
    }
  }
  throw lastErr;
}

export async function runDaemon(): Promise<void> {
  ensureStateDir();
  if (existsSync(SOCK)) {
    try {
      await sendCommand({ cmd: "ping" }, 1000);
      console.error("daemon already running");
      process.exit(1);
    } catch {
      try { unlinkSync(SOCK); } catch {}
    }
  }

  const cookiesPath = process.env.GV_COOKIES ?? join(STATE_DIR, "cookies.json");
  const state: DaemonState = readState();
  state.startedAt = Date.now();
  state.needsLogin = false;
  writeState(state);
  if (existsSync(NEEDS_LOGIN)) try { unlinkSync(NEEDS_LOGIN); } catch {}

  const bm = new BrowserManager(cookiesPath, state);
  await bm.ensure();

  // Initial cookie write.
  try {
    const c = await getProfileCookies(bm.session!.context, false);
    if (c.SAPISID) writeCookiesJson(c, cookiesPath);
  } catch {}

  // Refresh: reload Voice page, write fresh cookies, write state.
  const refresh = async () => {
    try {
      await withRetry(bm, "refresh", async (page) => {
        await page.reload({ waitUntil: "domcontentloaded", timeout: 30000 });
      });
      const c = await getProfileCookies(bm.session!.context, false);
      if (c.SAPISID) writeCookiesJson(c, cookiesPath);
      state.lastRefreshAt = Date.now();
      writeState(state);
    } catch (e: any) {
      logLine(`[refresh] failed: ${e?.message ?? e}`);
    }
  };

  // Health: API call to /list. If 401, mark needs-login.
  const healthCheck = async () => {
    try {
      const cookies = await getProfileCookies(bm.session!.context, false);
      if (!cookies.SAPISID) throw new Error("no SAPISID in profile");
      const client = new VoiceClient({ cookies });
      await listThreads(client, { folder: "TEXT_THREADS" });
      state.needsLogin = false;
      state.lastHealthAt = Date.now();
      delete state.lastError;
      writeState(state);
      if (existsSync(NEEDS_LOGIN)) try { unlinkSync(NEEDS_LOGIN); } catch {}
    } catch (e: any) {
      const msg = e?.message ?? String(e);
      logLine(`[health] failed: ${msg}`);
      state.lastError = { message: msg, at: Date.now() };
      if (/401|invalid authentication|UNAUTHENTICATED/i.test(msg)) {
        state.needsLogin = true;
        try { writeFileSync(NEEDS_LOGIN, new Date().toISOString() + "\n"); } catch {}
      }
      writeState(state);
    }
  };

  await healthCheck();

  // Self-rescheduling with jitter so we don't fire on the dot.
  let backoffMs = 0;
  const scheduleRefresh = () => {
    const delay = Math.max(60_000, REFRESH_INTERVAL_MS + jitter() + backoffMs);
    refreshTimer = setTimeout(async () => {
      await refresh();
      scheduleRefresh();
    }, delay);
  };
  const scheduleHealth = () => {
    const delay = Math.max(60_000, HEALTH_INTERVAL_MS + jitter() + backoffMs);
    healthTimer = setTimeout(async () => {
      await healthCheck();
      // If health failed with non-401 (likely 429/5xx), back off; otherwise reset.
      if (state.lastError && !/401|UNAUTHENTICATED/i.test(state.lastError.message)) {
        backoffMs = Math.min((backoffMs || 30_000) * 2, 30 * 60_000);
        logLine(`[backoff] increased to ${backoffMs}ms`);
      } else {
        if (backoffMs) logLine("[backoff] reset");
        backoffMs = 0;
      }
      scheduleHealth();
    }, delay);
  };

  let refreshTimer: NodeJS.Timeout | undefined;
  let healthTimer: NodeJS.Timeout | undefined;
  scheduleRefresh();
  scheduleHealth();

  const server = createServer((sock) => {
    let buf = "";
    sock.on("data", async (chunk) => {
      buf += chunk.toString("utf8");
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        let req: Req;
        try {
          req = JSON.parse(line);
        } catch {
          sock.write(JSON.stringify({ ok: false, error: "bad json" }) + "\n");
          continue;
        }
        try {
          const resp = await handle(req, bm, state);
          sock.write(JSON.stringify(resp) + "\n");
          if (req.cmd === "shutdown") {
            setTimeout(async () => {
              if (refreshTimer) clearTimeout(refreshTimer);
              if (healthTimer) clearTimeout(healthTimer);
              await bm.close();
              server.close();
              if (existsSync(PIDFILE)) try { unlinkSync(PIDFILE); } catch {}
              if (existsSync(SOCK)) try { unlinkSync(SOCK); } catch {}
              process.exit(0);
            }, 100);
          }
        } catch (e: any) {
          state.lastError = { message: e?.message ?? String(e), at: Date.now() };
          writeState(state);
          sock.write(JSON.stringify({ ok: false, error: e?.message ?? String(e) }) + "\n");
        }
      }
    });
    sock.on("error", () => {});
  });

  server.listen(SOCK, () => {
    writeFileSync(PIDFILE, String(process.pid));
    logLine(`listening on ${SOCK} (pid ${process.pid})`);
    console.error(`[daemon] listening on ${SOCK} (pid ${process.pid})`);
  });

  const exit = async () => {
    if (refreshTimer) clearTimeout(refreshTimer);
    if (healthTimer) clearTimeout(healthTimer);
    await bm.close();
    if (existsSync(SOCK)) try { unlinkSync(SOCK); } catch {}
    if (existsSync(PIDFILE)) try { unlinkSync(PIDFILE); } catch {}
    process.exit(0);
  };
  process.on("SIGTERM", exit);
  process.on("SIGINT", exit);
}

async function handle(req: Req, bm: BrowserManager, state: DaemonState): Promise<any> {
  switch (req.cmd) {
    case "ping":
      return { ok: true };
    case "state":
      return { ok: true, state };
    case "health":
      return {
        ok: !state.needsLogin,
        needsLogin: !!state.needsLogin,
        lastHealthAt: state.lastHealthAt,
        lastRefreshAt: state.lastRefreshAt,
        lastError: state.lastError,
      };
    case "send": {
      state.sendsTotal++;
      try {
        await withRetry(bm, "send", async (page) => {
          if (!/voice\.google\.com\/u\/\d+\/messages/.test(page.url())) {
            await page.goto("https://voice.google.com/u/0/messages", { waitUntil: "domcontentloaded" });
          }
          await sendUIWithPage(page, req.to, req.text, { timeoutMs: 30000 });
        });
        writeState(state);
        return { ok: true, to: req.to };
      } catch (e: any) {
        state.sendsFailed++;
        writeState(state);
        throw e;
      }
    }
    case "shutdown":
      return { ok: true, shutting_down: true };
  }
}

export function sendCommand(req: Req, timeoutMs = 60000): Promise<any> {
  return new Promise((resolve, reject) => {
    if (!existsSync(SOCK)) {
      reject(new Error("daemon not running"));
      return;
    }
    const sock = createConnection(SOCK);
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error("daemon timeout"));
    }, timeoutMs);
    let buf = "";
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const idx = buf.indexOf("\n");
      if (idx >= 0) {
        clearTimeout(timer);
        sock.end();
        try {
          resolve(JSON.parse(buf.slice(0, idx)));
        } catch (e) {
          reject(e);
        }
      }
    });
    sock.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    sock.write(JSON.stringify(req) + "\n");
  });
}

export function daemonRunning(): boolean {
  if (!existsSync(PIDFILE) || !existsSync(SOCK)) return false;
  try {
    const pid = parseInt(readFileSync(PIDFILE, "utf8"), 10);
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function ensureDaemon(timeoutMs = 60000): Promise<void> {
  if (daemonRunning()) {
    try {
      await sendCommand({ cmd: "ping" }, 2000);
      return;
    } catch {}
  }
  // Spawn detached.
  const { spawn } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const me = fileURLToPath(import.meta.url);
  // me is .../src/daemon.ts when running via tsx; use cli.ts entrypoint.
  const cli = me.replace(/daemon\.ts$/, "cli.ts").replace(/daemon\.js$/, "cli.js");
  const child = spawn(process.execPath, ["--import", "tsx", cli, "daemon", "run"], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  // Wait for socket to appear.
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (existsSync(SOCK)) {
      try {
        await sendCommand({ cmd: "ping" }, 1500);
        return;
      } catch {}
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("failed to start daemon within " + timeoutMs + "ms");
}

export const paths = {
  STATE_DIR,
  SOCK,
  PIDFILE,
  NEEDS_LOGIN,
  STATE_FILE,
  LOGFILE,
};
