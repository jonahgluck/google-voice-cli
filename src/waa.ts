import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { createHash } from "node:crypto";
import protobuf from "protobufjs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { VoiceClient } from "./client.js";
import { encodeMessage, decodeMessage } from "./pblite.js";
import type { Cookies } from "./auth.js";

const here = dirname(fileURLToPath(import.meta.url));
const protoDir = join(here, "..", "proto");

let waaRoot: Promise<protobuf.Root> | null = null;
function loadWaaProto() {
  if (!waaRoot) waaRoot = protobuf.load(join(protoDir, "waa.proto"));
  return waaRoot;
}

export interface WaaInit {
  scriptURL: string;
  interpreterHash: string;
  program: string;
  globalName: string;
}

const WAA_REQUEST_KEY = "/JR8jsAkqotcKsEKhXic";

export async function createWaa(client: VoiceClient): Promise<WaaInit> {
  const root = await loadWaaProto();
  const ReqCreateWaa = root.lookupType("waa.ReqCreateWaa");
  const RespCreateWaa = root.lookupType("waa.RespCreateWaa");

  const body = encodeMessage(ReqCreateWaa, { requestKey: WAA_REQUEST_KEY });
  const json = await client.postWaaJson("Create", body);
  const obj = decodeMessage(RespCreateWaa, json);
  const waa = obj.waa ?? {};
  const url = waa.interpreterURL?.URL ?? "";
  return {
    scriptURL: url.startsWith("//") ? "https:" + url : url,
    interpreterHash: waa.interpreterHash,
    program: waa.program,
    globalName: waa.globalName,
  };
}

export async function pingWaa(client: VoiceClient, signature: string): Promise<void> {
  const root = await loadWaaProto();
  const ReqPingWaa = root.lookupType("waa.ReqPingWaa");
  const i2 = Math.floor(Math.random() * 2_000_000_000);
  const body = encodeMessage(ReqPingWaa, {
    requestKey: WAA_REQUEST_KEY,
    payload: signature,
    i1: 72,
    i2,
  });
  await client.postWaaJson("Ping", body);
}

/** Stays alive across calls; one Playwright browser per signer. */
export class WaaSigner {
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private init: WaaInit | null = null;
  private initedAt = 0;

  constructor(
    private client: VoiceClient,
    private opts: { headless?: boolean } = {},
  ) {}

  private async ensure(): Promise<void> {
    if (this.page && this.init && Date.now() - this.initedAt < 50 * 60 * 1000) return;
    await this.close();

    this.browser = await chromium.launch({ headless: this.opts.headless ?? true });
    this.context = await this.browser.newContext({
      userAgent:
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    });
    await this.context.addCookies(toPlaywrightCookies(this.client.getCookies()));

    this.page = await this.context.newPage();
    await this.page.goto("https://voice.google.com/about", { waitUntil: "domcontentloaded" });

    this.init = await createWaa(this.client);
    if (!this.init.scriptURL || !this.init.globalName) {
      throw new Error("CreateWaa returned incomplete init data");
    }

    await this.page.evaluate(
      ({ scriptURL }) =>
        new Promise<void>((resolve, reject) => {
          const tag = document.createElement("script");
          tag.src = scriptURL;
          tag.onload = () => resolve();
          tag.onerror = (e) => reject(new Error("script load failed: " + String(e)));
          document.head.appendChild(tag);
        }),
      { scriptURL: this.init.scriptURL },
    );

    this.initedAt = Date.now();

    // Warmup ping (mautrix does this; without it sends sometimes fail).
    try {
      const blank = await this.signRaw(undefined);
      await pingWaa(this.client, blank);
    } catch (e) {
      // Non-fatal; sends may still work.
      console.error("waa ping failed (non-fatal):", e instanceof Error ? e.message : e);
    }
  }

  private async signRaw(payload: any): Promise<string> {
    if (!this.page || !this.init) throw new Error("waa not initialized");
    const result = await this.page.evaluate(
      ({ payload, program, globalName }) => {
        const w = window as any;
        return new Promise<string>((resolve, reject) => {
          try {
            new Promise<any>((res) => {
              w[globalName].a(
                program,
                (fn1: any, fn2: any, fn3: any, fn4: any) => res({ fn1, fn2, fn3, fn4 }),
                true,
                undefined,
                () => {},
              );
            }).then((fns: any) => {
              fns.fn1(
                (sig: string) => resolve(sig),
                [payload, undefined, undefined, undefined],
              );
            }, reject);
          } catch (e) {
            reject(e);
          }
        });
      },
      { payload, program: this.init.program, globalName: this.init.globalName },
    );
    return result;
  }

  async sign(threadID: string, recipients: string[], txnID: number | string): Promise<string> {
    await this.ensure();
    const sha256 = (s: string) =>
      createHash("sha256").update(s).digest("base64");
    const payload = {
      thread_id: sha256(threadID),
      destinations: sha256(recipients.join("|")),
      message_ids: sha256(String(txnID)),
    };
    return this.signRaw(payload);
  }

  async close(): Promise<void> {
    try {
      await this.page?.close();
    } catch {}
    try {
      await this.context?.close();
    } catch {}
    try {
      await this.browser?.close();
    } catch {}
    this.page = null;
    this.context = null;
    this.browser = null;
    this.init = null;
  }
}

function toPlaywrightCookies(cookies: Cookies) {
  const now = Math.floor(Date.now() / 1000);
  const expires = now + 60 * 60 * 24 * 30;
  const out = [];
  for (const [name, value] of Object.entries(cookies)) {
    out.push({
      name,
      value,
      domain: name.startsWith("__Secure-") ? ".google.com" : ".google.com",
      path: "/",
      expires,
      httpOnly: name.startsWith("__Secure-1P") || name.startsWith("__Secure-3P") || ["SID", "HSID", "SSID"].includes(name),
      secure: true,
      sameSite: "None" as const,
    });
  }
  return out;
}
