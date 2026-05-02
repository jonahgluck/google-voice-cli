# Running gv-sms reliably on a server

The technical setup is one command (`gv init`). The hard parts aren't
technical — they're about not getting flagged by Google's risk engine.

## What kills server sessions, in order of frequency

1. **Cookies were minted on a different IP than where they're used.**
   Logging in from your laptop and shipping cookies to a datacenter IP
   triggers an "unusual sign-in" within hours. **Always run `gv init` on the
   server itself.**
2. **Headless browser fingerprint.** Google checks `navigator.webdriver`,
   missing plugins, `chrome.runtime`, screen size oddities, etc. The patches
   in `src/profile.ts` cover the common tells, but they're an arms race.
3. **Bare datacenter IP.** AWS/GCP/DO IPs are pre-tagged. A residential
   proxy or a small home server (Raspberry Pi, NAS on home internet) is
   dramatically more durable.
4. **Periodic Google security checks.** Once every few weeks Google may
   require a 2FA prompt or a "new device" challenge. No code can fix this;
   the daemon detects it and writes `~/.gv-sms/needs-login`.

## Step by step

### Linux server

```sh
# On the server, as the user that will own the daemon:
git clone <repo> ~/gv-sms && cd ~/gv-sms
npm install
npx playwright install chromium

# Optional but recommended: route browser traffic through a residential proxy.
# (Skip if the server itself is on a residential connection.)
export GV_PROXY=http://proxy.example.com:8080
export GV_PROXY_USER=foo
export GV_PROXY_PASS=bar

# Open a Chromium UI on the server. You'll need either X11 forwarding
# (`ssh -X`), VNC, or a Wayland session.
./node_modules/.bin/tsx src/cli.ts login

# After logging in, install the systemd unit and start the service.
./node_modules/.bin/tsx src/cli.ts service install
systemctl --user status gv-sms.service
```

If you can't display a browser on the server, the next-best option is to
copy the `~/.gv-sms/profile/` directory from a machine where you logged in
*through the same proxy* (so Google sees the same outbound IP both times).
Anything less and you'll be re-authing constantly.

### macOS server / Mac mini

```sh
# Same as above, but use launchd:
tsx src/cli.ts login
tsx src/cli.ts service install   # writes a launchd plist
```

For Mac minis used as servers, **disable sleep**:

```sh
sudo systemsetup -setsleep Never
sudo systemsetup -setcomputersleep Never
```

Or use `caffeinate -dis &` in your login items.

## Configuration knobs

Set these in the systemd unit's `Environment=` lines or the launchd plist's
`EnvironmentVariables` dict.

| Var | Effect |
|---|---|
| `GV_PROXY` | HTTP/SOCKS proxy URL (e.g., `http://res.proxy:8080`) |
| `GV_PROXY_USER` / `GV_PROXY_PASS` | Proxy auth |
| `GV_LOCALE` | Browser locale, default `en-US` |
| `GV_TZ` | Browser timezone, default `America/Los_Angeles`. Match this to your residential IP's actual timezone — mismatches are a flag. |
| `GV_COOKIES` | Path to cookies.json |

## Monitoring from outside

The daemon exposes state without IPC. A monitoring agent should poll:

- **`~/.gv-sms/state.json`** — `lastHealthAt`, `lastRefreshAt`, `lastError`,
  `needsLogin`, `sendsTotal`, `sendsFailed`, `restarts`.
- **`~/.gv-sms/needs-login`** — file existence indicates re-auth required.
- **`gv health --json`** — same info via CLI; exit code 0/2/3 is the
  cleanest signal.

Recommended alerting thresholds:

- `needs-login` exists for >5 min → page on-call
- `lastHealthAt` >30 min stale → daemon stuck or dead
- `sendsFailed` rate >20% over 1h → UI selector probably drifted
- `restarts` jumped by >5 in an hour → browser is crashing repeatedly

## What you cannot automate around

- **First login from a new IP.** Even if you ssh-tunnel back to your laptop
  for the login, Google sees the destination IP. There's no shortcut.
- **2FA challenges.** Recovery requires a real human with the trusted device
  or backup codes. Treat re-auth as a manual procedure.
- **Account suspension.** Google can decide your account is doing something
  it doesn't like. There is no appeal process for free Voice accounts.

## Honest expectations

With a clean residential IP, the daemon, and the stealth patches, the
session typically lasts weeks to months between forced re-auths. On a bare
datacenter IP without a proxy, expect days to weeks. The variance is large
and unpredictable; don't ship anything where a 6-hour outage of your gv-sms
session would be a crisis.
