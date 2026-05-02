# Linking Gmail (durable read path)

Setting this up once buys you indefinite-duration reads of incoming SMS. The
refresh token Google issues lasts ~6 months of inactivity (longer if used
regularly) and only invalidates on explicit revoke or password change — not
on the routine "suspicious activity" checks that kill cookie sessions.

## What you'll do once

1. **Create a Google Cloud project** at
   <https://console.cloud.google.com/> (any project name).
2. **Enable Gmail API**: APIs & Services → Library → "Gmail API" → Enable.
3. **Configure OAuth consent**: APIs & Services → OAuth consent screen.
   - User Type: External
   - App name: anything (e.g., "gv-sms")
   - User support email: your email
   - Scopes: add `https://www.googleapis.com/auth/gmail.readonly`
   - Test users: add your Gmail address
   - Status: leave in "Testing"; that's fine for personal use
4. **Create credentials**: APIs & Services → Credentials → + Create
   Credentials → OAuth client ID → Application type: Desktop app → name it.
5. Note the **Client ID** and **Client Secret** Google shows you.

## Then on your machine

```sh
export GV_OAUTH_CLIENT_ID=...
export GV_OAUTH_CLIENT_SECRET=...
gv link-gmail
```

A browser window opens, you sign in, approve the Gmail read-only scope, and
the page closes. Your refresh token is saved to `~/.gv-sms/oauth.json`
(0600). You're done; you'll never re-link unless you revoke or change
passwords.

## Turn on Voice → Gmail forwarding

Gmail can only see SMS that Voice forwards there. In voice.google.com:

1. Settings (gear icon) → **Messages**
2. Toggle on **"Forward messages to email"**
3. Optional: Settings → Voicemail → "Forward voicemails to email" if you
   want voicemail transcripts too

From now on every inbound SMS arrives in your Gmail. `gv list` and
`gv read` use it automatically (they fall back to the cookie API if
no OAuth token is configured).

## Verifying

```sh
gv list                    # should show "source": "gmail" in --json output
gv list --via-cookies      # forces the cookie path for comparison
gv read g.+14155551234     # read a Gmail-sourced thread
```

## Watching for new messages (streaming for openclaw)

`gv watch` polls Gmail every N seconds and prints one JSON object per new
SMS on stdout:

```sh
gv watch --interval 15 --since "2026-04-29T00:00:00Z"
```

Output is line-delimited JSON, designed for piping:

```json
{"type":"sms","from":"+14155551234","fromName":"Alice","text":"hi","timestamp":1745800000000,"gmailId":"abc123"}
```

openclaw can spawn this as a subprocess, read stdout line by line, and
react. Errors (transient) come on stderr as JSON; the loop keeps running.

## What you don't get from Gmail

- **Outbound messages.** Voice doesn't email you copies of texts you sent.
  If openclaw sent the message, it already knows what it sent — no problem.
  If you need outbound history for some other reason, use `gv list --full`
  to hit the Voice cookie API.
- **History from before you turned on forwarding.** Once. Use the cookie
  API for that one-time backfill if you need it.
- **Sending.** Gmail OAuth only grants read. Sends still go through the
  cookie/daemon path.
