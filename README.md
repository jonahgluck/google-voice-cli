# gv-sms

A hands-off Google Voice SMS CLI. Reads use the undocumented `voiceclient`
API; sends drive a warm headless Chromium against voice.google.com (which
sidesteps Google's anti-bot signature requirement). A small daemon keeps the
browser alive and the cookies fresh so you can leave it running on a server.

## What it does

- **Read** all your SMS threads and messages in JSON or a human-readable list
- **Send** SMS in about a second once the daemon is warm
- **Stay alive** for weeks at a time without manual cookie refresh
- **Signal** clearly when something a human has to fix breaks (re-auth)

It's both a CLI (`gv`) and a Node library (`import { send } from 'gv-sms'`).

## Quick start

```sh
git clone git@github.com:jonahgluck/google-voice-cli.git
cd google-voice-cli
./bin/setup     # installs deps, Chromium, builds, drops `gv` on PATH
gv init         # interactive: sign in, install autostart service
```

That's it. From now on:

```sh
gv send 415-555-1234 "hello"
gv list
gv read t.+14155551234
```

`./bin/setup` is idempotent and safe to re-run.

## Why a daemon?

Google's web client constantly rotates a short-lived cookie
(`__Secure-1PSIDTS`). If nothing visits voice.google.com for a few hours,
that cookie goes stale and your session breaks. The daemon is a long-running
headless Chromium that reloads voice.google.com every 5 minutes — that's
enough to keep the rotating cookie evergreen forever, as long as the daemon
itself stays up. The installed service makes sure it does, even across reboots.

## Commands

| Command | What it does |
|---|---|
| `gv init` | Login + install autostart service (one-time) |
| `gv send <phone> <text>` | Send an SMS; auto-spawns daemon if needed |
| `gv list [--json]` | List SMS threads |
| `gv read <id> [--json]` | Print messages in a thread |
| `gv health` | Daemon + auth health; exit 2 if unhealthy |
| `gv login` | Re-auth in a browser window |
| `gv refresh` | Force a cookie refresh |
| `gv daemon start\|stop\|status\|logs` | Lifecycle controls |
| `gv service install\|uninstall\|status` | Manage the autostart unit |

`--json` works on every command for machine-readable output.

## Library

```ts
import { send, list, read, health } from "gv-sms";

await send("415-555-1234", "hello");
const { threads } = await list();
const { messages } = await read("t.+14155551234");

if ((await health()).needsLogin) {
  // page a human — only manual login can fix this
}
```

The library spawns the daemon on first use; subsequent calls reuse it.

## When something goes wrong

- **`gv health` returns exit 2** — daemon's gone or auth died. Read
  `~/.gv-sms/daemon.log` for what happened.
- **`gv health` says `needsLogin: true`** — Google forced a re-auth
  (new device check, 2FA prompt, password change). Only a human can fix this.
  Run `gv login` interactively. The flag file at `~/.gv-sms/needs-login`
  tells you when this happened.
- **Sends time out** — Google probably shipped a UI change. Selectors live in
  `src/sendUI.ts`. Run with `--show-browser` to watch the flow visually.

## What lives where

```
~/.gv-sms/
├── profile/            Playwright Chromium profile (the long-lived session)
├── cookies.json        Exported cookies for the API client (rewritten every refresh)
├── daemon.sock         Unix socket — IPC for the CLI/library
├── daemon.pid          Daemon PID
├── daemon.log          Activity log (readable plain text)
├── state.json          Health counters, last-error, last-refresh timestamp
└── needs-login         Created when re-auth is required; delete after `gv login`
```

## Caveats

- The account needs a Google Voice number to send. Reads work without one.
- Initial login should happen on the same machine that'll run the daemon.
  Logging in from your laptop and shipping cookies to a server IP often gets
  the session invalidated for "suspicious activity" within hours.
- Google can change the endpoints, protos, or UI without notice. Protos are
  vendored from [mautrix/gvoice](https://github.com/mautrix/gvoice). UI
  selectors are in `src/sendUI.ts`.
- macOS Safari cookie extract (an older fallback path) requires Full Disk
  Access on whatever terminal runs it. The recommended path is `gv login`.
