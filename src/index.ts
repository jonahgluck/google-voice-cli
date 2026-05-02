/**
 * Programmatic API for gv-sms. Auto-manages the daemon under the hood.
 *
 *   import { send, list, read, health } from "gv-sms";
 *   await send("415-555-1234", "hello");
 */
import { ensureDaemon, sendCommand, daemonRunning, paths } from "./daemon.js";
import { loadCookies } from "./cookies.js";
import { VoiceClient } from "./client.js";
import { listThreads, getThread, type ThreadFolder } from "./voice.js";
import { existsSync } from "node:fs";

export interface SendOptions {
  /** Don't auto-start daemon if absent; throw instead. */
  requireDaemon?: boolean;
  /** Per-call timeout. */
  timeoutMs?: number;
}

export interface ListOptions {
  folder?: ThreadFolder;
}

export class NeedsLoginError extends Error {
  constructor() {
    super("session expired — run `gv login`");
    this.name = "NeedsLoginError";
  }
}

function normalizeE164(input: string): string {
  const digits = input.replace(/\D/g, "");
  if (input.trim().startsWith("+")) return "+" + digits;
  if (digits.length === 10) return "+1" + digits;
  if (digits.length === 11 && digits.startsWith("1")) return "+" + digits;
  return "+" + digits;
}

async function ensureReady(opts: { requireDaemon?: boolean }): Promise<void> {
  if (!daemonRunning()) {
    if (opts.requireDaemon) throw new Error("daemon not running");
    await ensureDaemon();
  }
  if (existsSync(paths.NEEDS_LOGIN)) throw new NeedsLoginError();
}

export async function send(to: string, text: string, opts: SendOptions = {}): Promise<{ ok: true; to: string }> {
  await ensureReady(opts);
  const e164 = normalizeE164(to);
  const r = await sendCommand({ cmd: "send", to: e164, text }, opts.timeoutMs ?? 60000);
  if (!r.ok) throw new Error(r.error ?? "send failed");
  return { ok: true, to: e164 };
}

function getClient(): VoiceClient {
  const cookies = loadCookies(process.env.GV_COOKIES ?? `${paths.STATE_DIR}/cookies.json`);
  return new VoiceClient({ cookies });
}

export async function list(opts: ListOptions = {}) {
  await ensureReady({});
  return listThreads(getClient(), { folder: opts.folder ?? "TEXT_THREADS" });
}

export async function read(threadID: string) {
  await ensureReady({});
  return getThread(getClient(), threadID);
}

export async function health(): Promise<{
  ok: boolean;
  daemonRunning: boolean;
  needsLogin: boolean;
  lastHealthAt?: number;
  lastRefreshAt?: number;
  lastError?: { message: string; at: number };
}> {
  if (!daemonRunning()) {
    return {
      ok: false,
      daemonRunning: false,
      needsLogin: existsSync(paths.NEEDS_LOGIN),
    };
  }
  const r = await sendCommand({ cmd: "health" }, 5000);
  return {
    ok: !!r.ok,
    daemonRunning: true,
    needsLogin: !!r.needsLogin,
    lastHealthAt: r.lastHealthAt,
    lastRefreshAt: r.lastRefreshAt,
    lastError: r.lastError,
  };
}

export { paths } from "./daemon.js";
