import { createServer } from "node:http";
import { randomBytes, createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { exec } from "node:child_process";
import { request } from "undici";

const STATE_DIR = join(homedir(), ".gv-sms");
const TOKEN_FILE = join(STATE_DIR, "oauth.json");

const SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
const AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";

export interface OAuthCreds {
  client_id: string;
  client_secret: string;
}

export interface StoredTokens {
  access_token: string;
  refresh_token: string;
  expires_at: number; // unix ms
  scope: string;
  client_id: string;
}

function ensureDir() {
  if (!existsSync(STATE_DIR)) mkdirSync(STATE_DIR, { recursive: true });
}

function b64url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function pkce(): { verifier: string; challenge: string } {
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

function readCreds(args: string[]): OAuthCreds {
  const flag = (name: string) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const client_id = flag("--client-id") ?? process.env.GV_OAUTH_CLIENT_ID;
  const client_secret = flag("--client-secret") ?? process.env.GV_OAUTH_CLIENT_SECRET;
  if (!client_id || !client_secret) {
    throw new Error(
      "OAuth client missing. Pass --client-id and --client-secret, or set " +
        "GV_OAUTH_CLIENT_ID and GV_OAUTH_CLIENT_SECRET. See SERVER.md for setup.",
    );
  }
  return { client_id, client_secret };
}

function openBrowser(url: string) {
  const cmd =
    process.platform === "darwin" ? `open "${url}"` :
    process.platform === "win32" ? `start "" "${url}"` :
    `xdg-open "${url}"`;
  exec(cmd, () => {});
}

export async function linkGmail(args: string[]): Promise<StoredTokens> {
  const creds = readCreds(args);
  const { verifier, challenge } = pkce();
  const expectedState = b64url(randomBytes(16));

  // Spin up loopback server on a random port.
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  const port = (server.address() as any).port;
  const redirectUri = `http://127.0.0.1:${port}/callback`;

  const codePromise = new Promise<string>((resolve, reject) => {
    server.on("request", (req, res) => {
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
      if (url.pathname !== "/callback") {
        res.writeHead(404).end();
        return;
      }
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      const error = url.searchParams.get("error");
      if (error || !code || state !== expectedState) {
        res.writeHead(400, { "content-type": "text/html" }).end(
          `<h1>Auth failed</h1><pre>${error ?? "missing code or bad state"}</pre>`,
        );
        reject(new Error(error ?? "oauth callback bad state"));
        return;
      }
      res.writeHead(200, { "content-type": "text/html" }).end(
        `<h1>Authenticated</h1><p>You can close this tab and return to the terminal.</p>`,
      );
      resolve(code);
    });
  });

  const authURL = new URL(AUTH_ENDPOINT);
  authURL.searchParams.set("client_id", creds.client_id);
  authURL.searchParams.set("redirect_uri", redirectUri);
  authURL.searchParams.set("response_type", "code");
  authURL.searchParams.set("scope", SCOPE);
  authURL.searchParams.set("code_challenge", challenge);
  authURL.searchParams.set("code_challenge_method", "S256");
  authURL.searchParams.set("state", expectedState);
  authURL.searchParams.set("access_type", "offline");
  authURL.searchParams.set("prompt", "consent");

  console.error("Opening browser for Google sign-in...");
  console.error("If it doesn't open automatically, paste this URL:\n  " + authURL.toString());
  openBrowser(authURL.toString());

  const code = await codePromise.finally(() => server.close());

  // Exchange code for tokens.
  const body = new URLSearchParams({
    client_id: creds.client_id,
    client_secret: creds.client_secret,
    code,
    code_verifier: verifier,
    grant_type: "authorization_code",
    redirect_uri: redirectUri,
  });
  const res = await request(TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  const json = (await res.body.json()) as any;
  if (!json.access_token || !json.refresh_token) {
    throw new Error(`token exchange failed: ${JSON.stringify(json)}`);
  }

  const tokens: StoredTokens = {
    access_token: json.access_token,
    refresh_token: json.refresh_token,
    expires_at: Date.now() + (json.expires_in - 60) * 1000,
    scope: json.scope ?? SCOPE,
    client_id: creds.client_id,
  };
  saveTokens(tokens, creds.client_secret);
  return tokens;
}

function saveTokens(t: StoredTokens, clientSecret: string) {
  ensureDir();
  // Persist client_secret alongside so refresh can happen without flags.
  writeFileSync(TOKEN_FILE, JSON.stringify({ ...t, client_secret: clientSecret }, null, 2), {
    mode: 0o600,
  });
}

export function loadTokens(): (StoredTokens & { client_secret: string }) | null {
  if (!existsSync(TOKEN_FILE)) return null;
  try {
    return JSON.parse(readFileSync(TOKEN_FILE, "utf8"));
  } catch {
    return null;
  }
}

export async function refreshIfNeeded(): Promise<string> {
  const t = loadTokens();
  if (!t) throw new Error("not linked to Gmail — run `gv link-gmail`");
  if (Date.now() < t.expires_at) return t.access_token;

  const body = new URLSearchParams({
    client_id: t.client_id,
    client_secret: t.client_secret,
    refresh_token: t.refresh_token,
    grant_type: "refresh_token",
  });
  const res = await request(TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  const json = (await res.body.json()) as any;
  if (!json.access_token) {
    throw new Error(`token refresh failed: ${JSON.stringify(json)}`);
  }
  const updated: StoredTokens = {
    ...t,
    access_token: json.access_token,
    expires_at: Date.now() + (json.expires_in - 60) * 1000,
  };
  saveTokens(updated, t.client_secret);
  return updated.access_token;
}

export const oauthPaths = { TOKEN_FILE };
