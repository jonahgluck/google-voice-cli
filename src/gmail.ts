import { request } from "undici";
import { refreshIfNeeded } from "./oauth.js";

const API = "https://gmail.googleapis.com/gmail/v1/users/me";

export interface GmailMessageMeta {
  id: string;
  threadId: string;
}

export interface GmailMessage {
  id: string;
  threadId: string;
  internalDate: number;
  snippet: string;
  headers: Record<string, string>;
  bodyText: string;
  labelIds: string[];
}

async function get(path: string, query: Record<string, string> = {}): Promise<any> {
  const token = await refreshIfNeeded();
  const url = new URL(`${API}${path}`);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  const res = await request(url, { headers: { authorization: `Bearer ${token}` } });
  if (res.statusCode !== 200) {
    const body = await res.body.text();
    throw new Error(`Gmail HTTP ${res.statusCode}: ${body.slice(0, 500)}`);
  }
  return res.body.json();
}

function decodeBody(data: string): string {
  const norm = data.replace(/-/g, "+").replace(/_/g, "/");
  return Buffer.from(norm, "base64").toString("utf8");
}

function extractText(payload: any): string {
  if (!payload) return "";
  if (payload.mimeType === "text/plain" && payload.body?.data) {
    return decodeBody(payload.body.data);
  }
  if (Array.isArray(payload.parts)) {
    // Prefer text/plain.
    for (const p of payload.parts) {
      if (p.mimeType === "text/plain" && p.body?.data) return decodeBody(p.body.data);
    }
    for (const p of payload.parts) {
      const sub = extractText(p);
      if (sub) return sub;
    }
  }
  if (payload.body?.data) return decodeBody(payload.body.data);
  return "";
}

export async function listVoiceMessages(opts: { query?: string; maxResults?: number; pageToken?: string } = {}): Promise<{
  messages: GmailMessageMeta[];
  nextPageToken?: string;
}> {
  // Voice forwards from txt.voice.google.com (SMS) and voice-noreply@google.com (voicemails).
  const q = opts.query ?? "from:(txt.voice.google.com OR voice-noreply@google.com)";
  const r = await get("/messages", {
    q,
    maxResults: String(opts.maxResults ?? 100),
    ...(opts.pageToken ? { pageToken: opts.pageToken } : {}),
  });
  return { messages: r.messages ?? [], nextPageToken: r.nextPageToken };
}

export async function getMessage(id: string): Promise<GmailMessage> {
  const r = await get(`/messages/${id}`, { format: "full" });
  const headers: Record<string, string> = {};
  for (const h of r.payload?.headers ?? []) headers[h.name.toLowerCase()] = h.value;
  return {
    id: r.id,
    threadId: r.threadId,
    internalDate: parseInt(r.internalDate, 10),
    snippet: r.snippet ?? "",
    headers,
    bodyText: extractText(r.payload).trim(),
    labelIds: r.labelIds ?? [],
  };
}
