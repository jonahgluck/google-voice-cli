import { request } from "undici";
import { sapisidHash, cookieHeader, assertCookies, type Cookies } from "./auth.js";

const ORIGIN = "https://voice.google.com";
const API_BASE = "https://clients6.google.com/voice/v1/voiceclient";
const WAA_BASE = "https://waa-pa.clients6.google.com/$rpc/google.internal.waa.v1.Waa";
// Public API keys embedded in the Voice web client. Not secrets.
const DEFAULT_API_KEY = "AIzaSyDTYc1N4xiODyrQYK0Kl6g_y279LjYkrBg";
const WAA_API_KEY = "AIzaSyBGb5fGAyC-pRcRU6MUHb__b_vKha71HRE";
const CLIENT_VERSION = "665865172";

export interface ClientOptions {
  cookies: Cookies;
  apiKey?: string;
  authUser?: string;
}

function decodeMaybeBase64(buf: Buffer): Buffer {
  if (buf.length === 0) return buf;
  // Base64 chars only, length multiple of 4 (with optional padding) → likely base64.
  const text = buf.toString("ascii");
  if (/^[A-Za-z0-9+/=\s]+$/.test(text)) {
    try {
      return Buffer.from(text.replace(/\s+/g, ""), "base64");
    } catch {
      return buf;
    }
  }
  return buf;
}

export class VoiceClient {
  constructor(private opts: ClientOptions) {
    assertCookies(opts.cookies);
  }

  private apiKey(): string {
    return this.opts.apiKey ?? DEFAULT_API_KEY;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    const sapisid = this.opts.cookies.SAPISID;
    return {
      authorization: sapisidHash(sapisid, ORIGIN),
      cookie: cookieHeader(this.opts.cookies),
      origin: ORIGIN,
      referer: `${ORIGIN}/`,
      "x-goog-authuser": this.opts.authUser ?? "0",
      "x-client-version": CLIENT_VERSION,
      "x-javascript-user-agent": "google-api-javascript-client/1.1.0",
      "x-requested-with": "XMLHttpRequest",
      "x-goog-encode-response-if-executable": "base64",
      "user-agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      accept: "*/*",
      "sec-fetch-site": "same-site",
      "sec-fetch-mode": "cors",
      "sec-fetch-dest": "empty",
      ...extra,
    };
  }

  /** POST a protobuf-encoded request to a voiceclient endpoint, return raw response bytes. */
  async post(path: string, body: Uint8Array): Promise<Buffer> {
    const url = new URL(`${API_BASE}/${path}`);
    url.searchParams.set("alt", "proto");
    url.searchParams.set("key", this.apiKey());

    const res = await request(url, {
      method: "POST",
      headers: this.headers({ "content-type": "application/x-protobuf" }),
      body,
    });

    const raw = Buffer.from(await res.body.arrayBuffer());
    if (res.statusCode !== 200) {
      throw new Error(`HTTP ${res.statusCode}: ${raw.toString("utf8").slice(0, 500)}`);
    }
    // Server returns base64-encoded protobuf when X-Goog-Encode-Response-If-Executable: base64 is set.
    return decodeMaybeBase64(raw);
  }

  /** POST a pblite (JSON+protobuf) request, with exponential backoff on transient errors. */
  async postPblite(path: string, body: any[]): Promise<Buffer> {
    const url = new URL(`${API_BASE}/${path}`);
    url.searchParams.set("alt", "proto");
    url.searchParams.set("key", this.apiKey());

    const maxAttempts = 4;
    let lastErr: any;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const res = await request(url, {
        method: "POST",
        headers: this.headers({ "content-type": "application/json+protobuf" }),
        body: JSON.stringify(body),
      });
      const raw = Buffer.from(await res.body.arrayBuffer());
      if (res.statusCode === 200) return decodeMaybeBase64(raw);
      const errMsg = `HTTP ${res.statusCode}: ${raw.toString("utf8").slice(0, 500)}`;

      // Don't retry on terminal errors — they require human intervention or a code fix.
      if (res.statusCode === 401 || res.statusCode === 403 || res.statusCode === 400) {
        throw new Error(errMsg);
      }
      // 429 / 5xx → exponential backoff + jitter, honor Retry-After if present.
      lastErr = new Error(errMsg);
      if (attempt === maxAttempts - 1) break;
      const ra = parseInt(String(res.headers["retry-after"] ?? ""), 10);
      const backoff = Number.isFinite(ra) && ra > 0
        ? ra * 1000
        : Math.min(30_000, 1000 * Math.pow(2, attempt)) + Math.floor(Math.random() * 500);
      await new Promise((r) => setTimeout(r, backoff));
    }
    throw lastErr;
  }

  /** POST to a waa-pa endpoint. Returns parsed pblite JSON (an array). */
  async postWaaJson(method: "Create" | "Ping", body: any[]): Promise<any> {
    const buf = await this.postWaaRaw(method, body);
    return JSON.parse(buf.toString("utf8"));
  }

  private async postWaaRaw(method: "Create" | "Ping", body: any[]): Promise<Buffer> {
    const url = `${WAA_BASE}/${method}`;
    const sapisid = this.opts.cookies.SAPISID;
    const res = await request(url, {
      method: "POST",
      headers: {
        authorization: sapisidHash(sapisid, ORIGIN),
        cookie: cookieHeader(this.opts.cookies),
        origin: ORIGIN,
        referer: `${ORIGIN}/`,
        "x-goog-api-key": WAA_API_KEY,
        "x-user-agent": "grpc-web-javascript/0.1",
        "content-type": "application/json+protobuf",
        "user-agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        accept: "*/*",
      },
      body: JSON.stringify(body),
    });
    const raw = Buffer.from(await res.body.arrayBuffer());
    if (res.statusCode !== 200) {
      throw new Error(`WAA HTTP ${res.statusCode}: ${raw.toString("utf8").slice(0, 500)}`);
    }
    return raw;
  }

  getCookies(): Cookies {
    return this.opts.cookies;
  }

  /** Sanity check: hits the inbox page to confirm cookies are alive. */
  async ping(): Promise<{ ok: boolean; status: number }> {
    const res = await request(`${ORIGIN}/u/0/about`, {
      method: "GET",
      headers: this.headers(),
    });
    await res.body.dump();
    return { ok: res.statusCode === 200, status: res.statusCode };
  }
}
