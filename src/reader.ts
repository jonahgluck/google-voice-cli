import { listVoiceMessages, getMessage } from "./gmail.js";
import { parseVoiceMail, type ParsedVoiceMail } from "./vmail.js";

export interface GmailThread {
  id: string; // synthesized: "g.<phone>" so it's distinct from cookie-API "t.<phone>"
  phone?: string;
  contactName?: string;
  lastMessage: ParsedVoiceMail;
  messageCount: number;
}

/**
 * Fetch recent forwarded SMS from Gmail, group by sender phone, and return
 * one row per conversation with the latest message.
 */
export async function listGmailThreads(
  opts: { maxFetch?: number; smsOnly?: boolean } = {},
): Promise<GmailThread[]> {
  const max = opts.maxFetch ?? 100;
  const { messages } = await listVoiceMessages({ maxResults: max });
  if (!messages.length) return [];

  // Fetch in parallel (small batches to avoid quota whiplash).
  const parsed: ParsedVoiceMail[] = [];
  const concurrency = 5;
  for (let i = 0; i < messages.length; i += concurrency) {
    const batch = messages.slice(i, i + concurrency);
    const results = await Promise.all(batch.map((m) => getMessage(m.id).then(parseVoiceMail)));
    parsed.push(...results);
  }

  const filtered = opts.smsOnly ? parsed.filter((p) => p.kind === "sms") : parsed;

  // Group by phone (or fall back to gmailThreadId when phone is unknown).
  const groups = new Map<string, ParsedVoiceMail[]>();
  for (const p of filtered) {
    const key = p.fromPhone ?? `gthread:${p.gmailThreadId}`;
    const arr = groups.get(key) ?? [];
    arr.push(p);
    groups.set(key, arr);
  }

  const threads: GmailThread[] = [];
  for (const [key, msgs] of groups) {
    msgs.sort((a, b) => b.timestamp - a.timestamp);
    const last = msgs[0];
    threads.push({
      id: last.fromPhone ? `g.${last.fromPhone}` : `g.${key}`,
      phone: last.fromPhone,
      contactName: last.fromName,
      lastMessage: last,
      messageCount: msgs.length,
    });
  }

  threads.sort((a, b) => b.lastMessage.timestamp - a.lastMessage.timestamp);
  return threads;
}

/** Read messages for a synthesized thread id ("g.<phone>") */
export async function readGmailThread(threadID: string, maxFetch = 200): Promise<ParsedVoiceMail[]> {
  if (!threadID.startsWith("g.")) {
    throw new Error(`not a Gmail thread id: ${threadID} (expected "g.<phone>")`);
  }
  const phone = threadID.slice(2);

  // Search by sender phone (Gmail's q= supports the digits-only form too).
  const phoneDigits = phone.replace(/\D/g, "");
  const q =
    `from:(txt.voice.google.com OR voice-noreply@google.com) ` +
    `(${phone} OR ${phoneDigits} OR "${phone}")`;

  const { messages } = await listVoiceMessages({ query: q, maxResults: maxFetch });
  const parsed: ParsedVoiceMail[] = [];
  const concurrency = 5;
  for (let i = 0; i < messages.length; i += concurrency) {
    const batch = messages.slice(i, i + concurrency);
    const results = await Promise.all(batch.map((m) => getMessage(m.id).then(parseVoiceMail)));
    parsed.push(...results);
  }
  // Filter to actual matches by parsed phone, drop nones.
  const matching = parsed.filter((p) => p.fromPhone === phone);
  matching.sort((a, b) => b.timestamp - a.timestamp);
  return matching;
}
