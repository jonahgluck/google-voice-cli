# gv-sms — Agent reference

This document is for AI agents and machine consumers. For humans, see `README.md`.

Every fact below is a contract you can rely on. If reality diverges, the code
is wrong, not this doc.

## TL;DR decision tree

```
need to send SMS?           → call `gv send <phone> <text>` (CLI) or send() (lib)
need to read messages?      → call `gv read <id>` / `gv list`
need to know if it works?   → call `gv health`
got exit 3 or needsLogin?   → STOP. Surface to human. Only `gv login` fixes it.
got exit 2?                 → daemon died. `gv daemon start` or wait for service.
got exit 1?                 → transient. Read stderr. Retry once.
```

Never silently retry on exit 3. Never call `gv login` unattended — it
requires interactive sign-in.

## Invocation

CLI binary: `gv` (after `npm run build` + `npm link`, or via `npx tsx src/cli.ts`).

All commands accept `--json` to switch to machine-readable output. Without
`--json`, output is human prose; never parse it.

## Exit codes (binding contract)

| Code | Meaning | Agent action |
|---|---|---|
| 0 | success | proceed |
| 1 | generic transient error | retry once with backoff |
| 2 | daemon down or unhealthy | call `gv daemon start`, then retry |
| 3 | re-auth required (`needsLogin`) | escalate to human; do not retry |

## Commands

### `gv send <phone> <text> [--no-daemon] [--show-browser] [--json]`

**Pre-conditions:** Voice account has a sending number, daemon healthy or
spawnable, no `~/.gv-sms/needs-login` flag.

**Effect:** Sends an SMS using the warm headless browser.

**Output (`--json`, exit 0):**
```json
{ "ok": true, "to": "+14155551234" }
```

**Output (exit 3):**
```json
{ "error": "needs-login", "hint": "run `gv login`" }
```

**Phone normalization:** non-digit chars stripped; bare 10 digits prefixed
with `+1`; otherwise `+` is preserved. Always echoes the normalized E.164
back as `to`.

**Latency:** ~1s warm, ~3s cold (daemon spawn).

### `gv list [--json]`

**Pre-conditions:** Cookies file (`~/.gv-sms/cookies.json`) is fresh, OR
daemon running and willing to refresh, OR profile signed in.

**Effect:** Reads thread list. Pure read, no side effects.

**Output (`--json`):**
```json
{
  "threads": [
    {
      "id": "t.+14155551234",
      "read": true,
      "isText": true,
      "phoneNumbers": ["+14155551234"],
      "contactName": "optional, missing if no contact",
      "lastMessage": {
        "text": "...",
        "timestamp": 1745800000000,
        "type": "SMS_IN" | "SMS_OUT" | "VOICEMAIL" | "MISSED_CALL" | ...
      }
    }
  ],
  "versionToken": "opaque cursor for pagination (not yet wired)"
}
```

**Folder selection:** `GV_FOLDER` env var. Values:
`TEXT_THREADS` (default), `ALL_THREADS`, `ALL_VOICEMAIL_THREADS`,
`ALL_SPAM_THREADS`, `ALL_ARCHIVED_THREADS`.

### `gv read <threadID> [--json]`

**Pre-conditions:** Same as `list`. `threadID` looks like `t.+14155551234`
(text threads) or `c.<base32>` (legacy/converted).

**Output (`--json`):**
```json
[
  {
    "id": "message-id",
    "type": "SMS_IN" | "SMS_OUT" | "MMS_IN" | "MMS_OUT" | ...,
    "timestamp": 1745800000000,
    "text": "message body (may be missing for MMS without caption)",
    "from": "+14155551234"
  }
]
```

Order: newest first (descending timestamp).

### `gv health`

**Effect:** Pure read of daemon state. No side effects.

**Output:**
```json
{
  "ok": true,
  "needsLogin": false,
  "lastHealthAt": 1745800000000,
  "lastRefreshAt": 1745799700000,
  "lastError": { "message": "...", "at": 1745799000000 }
}
```

If daemon is down:
```json
{ "ok": false, "daemonRunning": false, "needsLogin": false }
```

Exit 2 if `ok=false`. Use this as a probe before batches of work.

### `gv login`

**INTERACTIVE.** Opens a non-headless browser. Requires a human at the
keyboard. Never run this from an automation that can't display a window.

If you detect this is needed: write the situation to your alert channel and
stop.

### `gv init`

**INTERACTIVE.** One-time setup wizard: `login` + `service install` +
verify. Same caveat as `login`.

### `gv daemon <subcmd>`

| Subcmd | Effect | Output |
|---|---|---|
| `start` | Spawn detached daemon, wait for socket | `{"ok":true}` or `{"ok":true,"alreadyRunning":true}` |
| `stop` | RPC `shutdown` to daemon | `{"ok":true,"shutting_down":true}` |
| `status` | Probe socket | `{"running":bool,"ok":bool,"needsLogin":bool,...}` |
| `logs` | Stream `~/.gv-sms/daemon.log` to stdout | plain text (NOT JSON) |
| `run` | Run daemon in foreground | logs to stderr, blocks until killed |

### `gv service <install|uninstall|status>`

Manages launchd (macOS) or systemd --user (Linux) unit so the daemon
auto-starts on boot.

**`install`** writes the unit and loads it. Idempotent.
**`status`** output:
```json
{ "installed": bool, "platform": "launchd" | "systemd", "path": "...", "running": bool }
```

### `gv refresh`

Force a cookie refresh. Useful when you suspect cookies are stale and want
to fail fast rather than retry. Output: `{"ok":true,"path":"..."}`.

### `gv extract [--safari|--profile-export|--browser <name>] [--out <path>]`

Manual cookie export, fallback path. The recommended way is `gv login`.
Don't use this unless `login` is unavailable.

## Environment variables

| Var | Default | Effect |
|---|---|---|
| `GV_COOKIES` | `~/.gv-sms/cookies.json` | Path to cookies JSON file |
| `GV_FOLDER` | `TEXT_THREADS` | Folder filter for `list` |
| `GV_PROFILE_DIR` | `~/.gv-sms/profile` | Playwright profile directory |
| `GV_AUTH_USER` | `0` | Multi-account index (Google's `/u/0/`) |
| `GV_DEBUG` | unset | Verbose timing logs from sendUI |

## File system contract

```
~/.gv-sms/
├── profile/            Playwright profile (cookies, localStorage)
├── cookies.json        JSON {name: value} of relevant Google cookies
├── daemon.sock         Unix socket (IPC; line-delimited JSON)
├── daemon.pid          PID of the running daemon (text)
├── daemon.log          Activity log (text, append-only)
├── state.json          { startedAt, sendsTotal, sendsFailed, restarts,
│                         lastRefreshAt, lastHealthAt, needsLogin, lastError }
└── needs-login         If exists: re-auth required. Contents: ISO timestamp.
```

External monitors can poll `state.json` and `needs-login` without IPC.

## IPC protocol

Newline-delimited JSON over `~/.gv-sms/daemon.sock`. Single request, single
response, then close.

Requests:
```json
{"cmd":"ping"}
{"cmd":"health"}
{"cmd":"state"}
{"cmd":"send","to":"+14155551234","text":"hi"}
{"cmd":"shutdown"}
```

Responses always have `ok: bool`. On `ok: false`, an `error: string` field
explains. Don't parse the error string for control flow — use exit codes
or `needsLogin`.

## Library API

```ts
import { send, list, read, health, NeedsLoginError, paths } from "gv-sms";

// send: throws on failure. Auto-spawns daemon. Throws NeedsLoginError
// (instanceof) when re-auth required.
await send(to: string, text: string, opts?: { requireDaemon?: boolean; timeoutMs?: number }): Promise<{ok:true; to:string}>;

// list / read: same as CLI, returns parsed objects.
await list(opts?: { folder?: ThreadFolder }): Promise<{threads, versionToken}>;
await read(threadID: string): Promise<{messages}>;

// health: never throws; returns the same shape as `gv health --json`.
await health(): Promise<{ok, daemonRunning, needsLogin, lastHealthAt?, lastRefreshAt?, lastError?}>;

// paths: paths object exposing STATE_DIR, SOCK, PIDFILE, NEEDS_LOGIN, STATE_FILE, LOGFILE
```

Catch `NeedsLoginError` specifically; it's the only error that an agent
should NOT retry.

## Recovery playbook

| Symptom | Diagnosis | Fix |
|---|---|---|
| `gv health` exit 2, daemon down | Service not installed or crashed | `gv daemon start`; if persists, `gv service install` |
| `needsLogin: true` | Google invalidated the session | Page a human; only `gv login` recovers |
| Send timeout, daemon healthy | UI selector drift | Inspect with `--show-browser`; patch `src/sendUI.ts` |
| `gv list` 401, daemon healthy | Cookies stale despite daemon | `gv refresh`; if still 401 → `needsLogin` path |
| Daemon won't start | Port/socket conflict | `rm ~/.gv-sms/daemon.{sock,pid}`, retry |
| Profile broken | Corrupted Chromium state | `rm -rf ~/.gv-sms/profile`, then `gv login` |

## Stability promises (and non-promises)

We promise:
- Exit codes 0/1/2/3 mean what's documented above.
- `--json` output keys won't be removed without a major version bump.
- File paths under `~/.gv-sms/` are stable.

We don't promise:
- Latency. Google's UI can get slow.
- The exact set of cookies in `cookies.json`.
- That `t.+E164` thread IDs are forever; Google can mint new formats.
- Behavior under rate-limiting (we don't paper over it; you'll see the
  HTTP error in the response).

## Non-goals

- This is **not** a Google-approved API client. Don't ship it as one.
- We don't compute Google's WAA signature ourselves. UI automation is the
  only reliable way to send right now.
- We don't handle MMS attachments yet. `read` returns the text caption;
  attachment URLs require additional plumbing.
