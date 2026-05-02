import type { GmailMessage } from "./gmail.js";

export type VoiceMailKind = "sms" | "voicemail" | "missed_call" | "unknown";

export interface ParsedVoiceMail {
  kind: VoiceMailKind;
  /** Sender's display name from subject ("New text message from <name>") */
  fromName?: string;
  /** Sender's E.164 phone (parsed from body or headers) */
  fromPhone?: string;
  /** Message body (SMS text) or transcript (voicemail) */
  text: string;
  timestamp: number; // unix ms
  gmailId: string;
  gmailThreadId: string;
}

const SUBJECT_SMS = /New text message(?: from (.+?))?\s*$/i;
const SUBJECT_VM = /New voicemail(?: from (.+?))?\s*$/i;
const SUBJECT_MISSED = /Missed call(?: from (.+?))?\s*$/i;

// Voice's body has the message text on its own lines, then the phone in parentheses
// like "(415) 555-1234" or as a tel link. We try several heuristics.
const PHONE_PAREN = /\((\+?\d[\d\-\s().]{7,})\)/;
const PHONE_TEL = /tel:(\+?\d+)/;
const PHONE_BARE = /(?:^|\s|\n)(\+?1?[-.\s]?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4})/;

function normalizePhone(raw: string): string | undefined {
  const digits = raw.replace(/\D/g, "");
  if (!digits) return undefined;
  if (digits.length === 10) return "+1" + digits;
  if (digits.length === 11 && digits.startsWith("1")) return "+" + digits;
  if (digits.length > 11) return "+" + digits;
  return "+" + digits;
}

function extractPhone(body: string, headers: Record<string, string>): string | undefined {
  // Voice sometimes sets a Reply-To with the number in the local-part.
  const replyTo = headers["reply-to"] ?? headers["from"] ?? "";
  const match = replyTo.match(/(\+?\d{10,15})@/);
  if (match) return normalizePhone(match[1]);

  const m1 = body.match(PHONE_TEL);
  if (m1) return normalizePhone(m1[1]);
  const m2 = body.match(PHONE_PAREN);
  if (m2) return normalizePhone(m2[1]);
  const m3 = body.match(PHONE_BARE);
  if (m3) return normalizePhone(m3[1]);
  return undefined;
}

/**
 * Voice's plaintext body for SMS looks roughly like:
 *
 *   <message text on one or more lines>
 *
 *   --
 *   <phone display>
 *   You can reply to this email to respond to <name>.
 *   <unsubscribe / footer>
 *
 * We strip the footer starting at the first line that begins with "--" or
 * contains "You can reply to this email" / "voice.google.com/about".
 */
function extractSmsText(body: string): string {
  const stop = body.search(
    /(?:^|\n)(?:--\s*\n|You can reply to this email|To respond to this text|<https:\/\/voice\.google\.com)/i,
  );
  const head = stop >= 0 ? body.slice(0, stop) : body;
  return head.trim().replace(/\n{3,}/g, "\n\n");
}

export function parseVoiceMail(msg: GmailMessage): ParsedVoiceMail {
  const subj = msg.headers["subject"] ?? "";
  let kind: VoiceMailKind = "unknown";
  let fromName: string | undefined;

  let m = subj.match(SUBJECT_SMS);
  if (m) {
    kind = "sms";
    fromName = m[1]?.trim();
  } else if ((m = subj.match(SUBJECT_VM))) {
    kind = "voicemail";
    fromName = m[1]?.trim();
  } else if ((m = subj.match(SUBJECT_MISSED))) {
    kind = "missed_call";
    fromName = m[1]?.trim();
  }

  const fromPhone = extractPhone(msg.bodyText, msg.headers);
  // If display name is just the phone in formatted form, drop it.
  if (fromName && /^[\d\s\-+()]+$/.test(fromName)) fromName = undefined;

  let text = msg.bodyText;
  if (kind === "sms") text = extractSmsText(msg.bodyText);
  else if (kind === "voicemail") {
    // Voicemail body: transcript section, often labeled "Transcript:".
    const t = msg.bodyText.match(/Transcript:\s*([\s\S]+?)(?:\n\n|--|Call|$)/i);
    text = (t?.[1] ?? msg.snippet).trim();
  } else if (kind === "missed_call") {
    text = "(missed call)";
  }

  return {
    kind,
    fromName,
    fromPhone,
    text,
    timestamp: msg.internalDate,
    gmailId: msg.id,
    gmailThreadId: msg.threadId,
  };
}
