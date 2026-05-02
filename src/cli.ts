#!/usr/bin/env node
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadCookies } from "./cookies.js";
import { VoiceClient } from "./client.js";
import { listThreads, getThread, type ThreadFolder } from "./voice.js";
import { extractCookies, writeCookiesJson } from "./extract.js";
import { extractSafariCookies } from "./safari.js";
import { openProfile, getProfileCookies } from "./profile.js";
import { runDaemon, ensureDaemon, sendCommand, daemonRunning, paths } from "./daemon.js";
import { installService, uninstallService, serviceStatus } from "./service.js";
import { linkGmail, loadTokens } from "./oauth.js";
import { listGmailThreads, readGmailThread } from "./reader.js";
import type { Cookies } from "./auth.js";

function flagValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function normalizeE164(input: string): string {
  const digits = input.replace(/\D/g, "");
  if (input.trim().startsWith("+")) return "+" + digits;
  if (digits.length === 10) return "+1" + digits;
  if (digits.length === 11 && digits.startsWith("1")) return "+" + digits;
  return "+" + digits;
}

const COOKIE_TTL_MS = 30 * 60 * 1000;
const DEFAULT_COOKIES = process.env.GV_COOKIES ?? join(paths.STATE_DIR, "cookies.json");

function jsonOut(obj: any) {
  console.log(JSON.stringify(obj));
}

function jsonErr(obj: any, code = 1): never {
  console.error(JSON.stringify(obj));
  process.exit(code);
}

async function getCookies(args: string[]): Promise<{ cookies: Cookies }> {
  const file = flagValue(args, "--cookies");
  if (file) return { cookies: loadCookies(file) };

  const fs = await import("node:fs");
  const path = DEFAULT_COOKIES;
  if (fs.existsSync(path)) {
    const age = Date.now() - fs.statSync(path).mtimeMs;
    if (age < COOKIE_TTL_MS && !args.includes("--refresh")) {
      return { cookies: loadCookies(path) };
    }
  }
  // Fall through: ask daemon to refresh, or open profile directly.
  if (daemonRunning()) {
    // Daemon writes cookies on its refresh cycle; trigger a state pull (forces it to update if old).
    try { await sendCommand({ cmd: "ping" }, 1000); } catch {}
    if (fs.existsSync(path)) return { cookies: loadCookies(path) };
  }
  const session = await openProfile({ headless: true, seedFromCookiesFile: path });
  try {
    const cookies = await getProfileCookies(session.context, true);
    if (!cookies.SAPISID) {
      throw new Error("profile is not signed in — run `gv login`");
    }
    writeCookiesJson(cookies, path);
    return { cookies };
  } finally {
    await session.close();
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const [cmd, ...args] = argv;
  const useJson = argv.includes("--json");

  switch (cmd) {
    case "init": {
      // One-time setup: login → install service → verify
      const session = await openProfile({ headless: false });
      console.error("\n  ➜ Sign in to Google Voice in the opened window.");
      console.error("  ➜ When the inbox is fully visible, close the window.\n");
      await new Promise<void>((resolve) => session.context.on("close", () => resolve()));
      const svc = installService();
      console.error(`Service installed: ${svc.path} (${svc.platform})`);
      console.error("Daemon will auto-start. Verifying...");
      await new Promise((r) => setTimeout(r, 4000));
      const h = daemonRunning() ? await sendCommand({ cmd: "health" }, 5000) : { ok: false };
      jsonOut({ initialized: true, service: svc, health: h });
      return;
    }

    case "login": {
      const session = await openProfile({ headless: false });
      console.error("Sign in, then close the window.");
      await new Promise<void>((resolve) => session.context.on("close", () => resolve()));
      // Cookies are now in the profile; trigger daemon restart so it picks them up.
      if (daemonRunning()) {
        try { await sendCommand({ cmd: "shutdown" }, 5000); } catch {}
        await new Promise((r) => setTimeout(r, 1000));
        await ensureDaemon();
      }
      jsonOut({ ok: true });
      return;
    }

    case "service": {
      const sub = args[0];
      if (sub === "install") {
        const r = installService();
        jsonOut(r);
        return;
      }
      if (sub === "uninstall") {
        uninstallService();
        jsonOut({ ok: true });
        return;
      }
      if (sub === "status" || !sub) {
        jsonOut(serviceStatus());
        return;
      }
      jsonErr({ error: "usage: gv service <install|uninstall|status>" });
    }

    case "daemon": {
      const sub = args[0];
      if (sub === "stop") {
        try {
          const r = await sendCommand({ cmd: "shutdown" }, 5000);
          jsonOut(r);
        } catch {
          jsonErr({ error: "daemon not running" });
        }
        return;
      }
      if (sub === "status") {
        const running = daemonRunning();
        let h: any;
        if (running) try { h = await sendCommand({ cmd: "health" }, 2000); } catch {}
        jsonOut({ running, ...(h ?? {}) });
        return;
      }
      if (sub === "logs") {
        if (!existsSync(paths.LOGFILE)) {
          jsonErr({ error: "no log file yet" });
        }
        const fs = await import("node:fs");
        process.stdout.write(fs.readFileSync(paths.LOGFILE, "utf8"));
        return;
      }
      if (sub === "start") {
        if (daemonRunning()) { jsonOut({ ok: true, alreadyRunning: true }); return; }
        await ensureDaemon();
        jsonOut({ ok: true });
        return;
      }
      if (sub === "run") {
        await runDaemon();
        return;
      }
      jsonErr({ error: "usage: gv daemon <start|stop|status|logs|run>" });
    }

    case "health": {
      if (!daemonRunning()) {
        jsonOut({ ok: false, daemonRunning: false, needsLogin: existsSync(paths.NEEDS_LOGIN) });
        process.exit(2);
      }
      const r = await sendCommand({ cmd: "health" }, 5000);
      jsonOut(r);
      if (!r.ok) process.exit(2);
      return;
    }

    case "send": {
      const positional = args.filter((a) => !a.startsWith("--"));
      const to = positional[0];
      const text = positional.slice(1).join(" ");
      if (!to || !text) jsonErr({ error: "usage: gv send <phone> <text>" });
      const e164 = normalizeE164(to);

      // Auto-start daemon for fast send.
      if (!args.includes("--no-daemon")) {
        try {
          await ensureDaemon();
          if (existsSync(paths.NEEDS_LOGIN)) {
            jsonErr({ error: "needs-login", hint: "run `gv login`" }, 3);
          }
          const r = await sendCommand({ cmd: "send", to: e164, text }, 60000);
          if (!r.ok) jsonErr({ error: r.error ?? "send failed" });
          jsonOut(r);
          return;
        } catch (e: any) {
          if (args.includes("--strict")) jsonErr({ error: e?.message ?? String(e) });
          // fall through to one-shot
        }
      }

      // One-shot fallback.
      const session = await openProfile({ headless: !args.includes("--show-browser"), seedFromCookiesFile: DEFAULT_COOKIES });
      try {
        const { sendUIWithPage } = await import("./sendUI.js");
        await sendUIWithPage(session.page, e164, text);
        jsonOut({ ok: true, to: e164 });
      } finally {
        await session.close();
      }
      return;
    }

    case "link-gmail": {
      const tokens = await linkGmail(args);
      jsonOut({ ok: true, scope: tokens.scope, expires_at: tokens.expires_at });
      return;
    }

    case "watch": {
      // Long-running: polls Gmail every N seconds, emits one JSON line per new SMS on stdout.
      if (!loadTokens()) jsonErr({ error: "not linked to Gmail — run `gv link-gmail`" });
      const intervalSec = parseInt(flagValue(args, "--interval") ?? "30", 10);
      const sinceFlag = flagValue(args, "--since");
      let cutoff = sinceFlag ? new Date(sinceFlag).getTime() : Date.now();
      const seen = new Set<string>();
      while (true) {
        try {
          const threads = await listGmailThreads({ smsOnly: !args.includes("--include-vm") });
          // Flatten newest messages from each thread, filter by cutoff.
          const news = threads
            .map((t) => t.lastMessage)
            .filter((m) => m.timestamp > cutoff && !seen.has(m.gmailId));
          news.sort((a, b) => a.timestamp - b.timestamp);
          for (const m of news) {
            seen.add(m.gmailId);
            cutoff = Math.max(cutoff, m.timestamp);
            console.log(JSON.stringify({
              type: m.kind,
              from: m.fromPhone ?? null,
              fromName: m.fromName ?? null,
              text: m.text,
              timestamp: m.timestamp,
              gmailId: m.gmailId,
            }));
          }
        } catch (e: any) {
          console.error(JSON.stringify({ error: e?.message ?? String(e), at: Date.now() }));
        }
        await new Promise((r) => setTimeout(r, intervalSec * 1000));
      }
    }

    case "list": {
      const useFull = args.includes("--full");
      const useGmail = !args.includes("--via-cookies") && !useFull && loadTokens();
      if (useGmail) {
        const threads = await listGmailThreads({ smsOnly: !args.includes("--include-vm") });
        if (useJson) {
          jsonOut({ source: "gmail", threads });
        } else {
          for (const t of threads) {
            const who = t.contactName ?? t.phone ?? t.id;
            const ts = new Date(t.lastMessage.timestamp).toISOString().slice(0, 16).replace("T", " ");
            const text = t.lastMessage.text.replace(/\s+/g, " ").slice(0, 60);
            console.log(`  ${ts}  ${who.padEnd(24)}  ${text}`);
          }
        }
        return;
      }
      const folder = (process.env.GV_FOLDER ?? "TEXT_THREADS") as ThreadFolder;
      const { cookies } = await getCookies(args);
      const client = new VoiceClient({ cookies });
      const { threads, versionToken } = await listThreads(client, { folder });
      if (useJson) {
        jsonOut({ source: "voice-api", threads, versionToken });
      } else {
        for (const t of threads) {
          const who = t.contactName ?? t.phoneNumbers.join(",") ?? t.id;
          const flag = t.read ? " " : "*";
          const ts = t.lastMessage?.timestamp
            ? new Date(t.lastMessage.timestamp).toISOString().slice(0, 16).replace("T", " ")
            : "                ";
          const text = (t.lastMessage?.text ?? "").replace(/\s+/g, " ").slice(0, 60);
          console.log(`${flag} ${ts}  ${who.padEnd(24)}  ${text}`);
        }
      }
      return;
    }

    case "read": {
      const threadID = args.find((a) => !a.startsWith("--"));
      if (!threadID) jsonErr({ error: "usage: gv read <threadID>" });

      // g.* IDs come from Gmail; t.* / c.* from the Voice API.
      const useGmail = threadID!.startsWith("g.");
      if (useGmail) {
        if (!loadTokens()) jsonErr({ error: "not linked to Gmail — run `gv link-gmail`" });
        const messages = await readGmailThread(threadID!);
        if (useJson) {
          jsonOut({ source: "gmail", messages });
        } else {
          for (const m of messages) {
            const ts = new Date(m.timestamp).toISOString().slice(0, 16).replace("T", " ");
            console.log(`${ts} ← ${(m.fromPhone ?? m.fromName ?? "?").padEnd(16)} ${m.text}`);
          }
        }
        return;
      }
      const { cookies } = await getCookies(args);
      const client = new VoiceClient({ cookies });
      const { messages } = await getThread(client, threadID!);
      if (useJson) {
        jsonOut({ source: "voice-api", messages });
      } else {
        for (const m of messages) {
          const ts = m.timestamp
            ? new Date(m.timestamp).toISOString().slice(0, 16).replace("T", " ")
            : "                ";
          const dir = m.type === "SMS_OUT" ? "→" : "←";
          console.log(`${ts} ${dir} ${(m.from ?? "").padEnd(16)} ${m.text ?? ""}`);
        }
      }
      return;
    }

    case "ping": {
      const { cookies } = await getCookies(args);
      const client = new VoiceClient({ cookies });
      const r = await client.ping();
      jsonOut(r);
      return;
    }

    case "refresh": {
      await getCookies([...args, "--refresh"]);
      jsonOut({ ok: true, path: DEFAULT_COOKIES });
      return;
    }

    case "extract": {
      const out = flagValue(args, "--out") ?? DEFAULT_COOKIES;
      let cookies;
      if (args.includes("--safari")) cookies = extractSafariCookies();
      else if (args.includes("--profile-export")) {
        const session = await openProfile({ headless: true });
        cookies = await getProfileCookies(session.context, true);
        await session.close();
      } else {
        const browser = (flagValue(args, "--browser") ?? "chrome") as any;
        const profile = flagValue(args, "--profile") ?? "Default";
        cookies = extractCookies({ browser, profile });
      }
      writeCookiesJson(cookies, out);
      jsonOut({ ok: true, count: Object.keys(cookies).length, path: out });
      return;
    }

    default:
      console.error(`gv-sms — Google Voice SMS CLI

Setup (one-time):
  gv init                             login + install autostart service
  gv link-gmail [--client-id ID --client-secret S]
                                      OAuth Gmail (durable read path)

Commands:
  gv send <phone> <text>              send SMS (auto-starts daemon)
  gv list [--json] [--via-cookies]    list threads (Gmail by default if linked)
  gv read <id> [--json]               read a thread (g.* via Gmail, t.* via API)
  gv health                           daemon health (exit 2 if unhealthy)

Lifecycle:
  gv login                            re-auth in browser window
  gv refresh                          force cookie refresh
  gv daemon <start|stop|status|logs>  control the background daemon
  gv service <install|uninstall|status>

Config:
  GV_COOKIES         cookies.json path (default ~/.gv-sms/cookies.json)
  GV_FOLDER          TEXT_THREADS|ALL_THREADS|ALL_VOICEMAIL_THREADS (default TEXT_THREADS)
`);
      process.exit(cmd ? 1 : 0);
  }
}

main().catch((e) => {
  if (process.argv.includes("--json")) {
    console.error(JSON.stringify({ error: e?.message ?? String(e) }));
  } else {
    console.error(e instanceof Error ? e.message : e);
  }
  process.exit(1);
});
