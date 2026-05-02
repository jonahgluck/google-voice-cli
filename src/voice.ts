import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import protobuf from "protobufjs";
import { createHash } from "node:crypto";
import { VoiceClient } from "./client.js";
import { encodeMessage } from "./pblite.js";
import type { WaaSigner } from "./waa.js";

const here = dirname(fileURLToPath(import.meta.url));
const protoDir = join(here, "..", "proto");

let rootPromise: Promise<protobuf.Root> | null = null;
function loadRoot(): Promise<protobuf.Root> {
  if (!rootPromise) {
    rootPromise = protobuf.load([
      join(protoDir, "account.proto"),
      join(protoDir, "contacts.proto"),
      join(protoDir, "threads.proto"),
      join(protoDir, "requests.proto"),
      join(protoDir, "responses.proto"),
    ]);
  }
  return rootPromise;
}

export type ThreadFolder =
  | "ALL_THREADS"
  | "TEXT_THREADS"
  | "ALL_VOICEMAIL_THREADS"
  | "ALL_SPAM_THREADS"
  | "ALL_ARCHIVED_THREADS";

export interface ListThreadsOptions {
  folder?: ThreadFolder;
  versionToken?: string;
}

export interface ThreadSummary {
  id: string;
  read: boolean;
  isText: boolean;
  phoneNumbers: string[];
  contactName?: string;
  lastMessage?: {
    text?: string;
    timestamp?: number;
    type?: string;
  };
}

export async function listThreads(
  client: VoiceClient,
  opts: ListThreadsOptions = {},
): Promise<{ threads: ThreadSummary[]; versionToken?: string; raw: any }> {
  const root = await loadRoot();
  const ReqListThreads = root.lookupType("requests.ReqListThreads");
  const RespListThreads = root.lookupType("responses.RespListThreads");

  const folder = opts.folder ?? "TEXT_THREADS";
  const versionToken = opts.versionToken ?? "";

  const body = encodeMessage(ReqListThreads, {
    folder,
    unknownInt2: versionToken ? 10 : 20,
    unknownInt3: 15,
    versionToken,
    unknownWrapper: { unknownInt2: 1, unknownInt3: 1 },
  });

  const respBytes = await client.postPblite("api2thread/list", body);
  const decoded = RespListThreads.decode(respBytes);
  const obj: any = RespListThreads.toObject(decoded, {
    longs: Number,
    enums: String,
    defaults: false,
  });

  const threads: ThreadSummary[] = (obj.threads ?? []).map((t: any) => {
    const last = (t.messages ?? []).at(-1);
    const contact = (t.contacts ?? [])[0];
    return {
      id: t.ID,
      read: !!t.read,
      isText: !!t.isText,
      phoneNumbers: t.phoneNumbers ?? [],
      contactName: contact?.name,
      lastMessage: last
        ? { text: last.text, timestamp: last.timestamp, type: last.type }
        : undefined,
    };
  });

  return { threads, versionToken: obj.versionToken, raw: obj };
}

export interface SendResult {
  threadID: string;
  threadItemID?: string;
  timestampMS?: number;
}

export async function sendSMS(
  client: VoiceClient,
  recipientE164: string,
  text: string,
  threadID = "",
  signer?: WaaSigner,
): Promise<SendResult> {
  const root = await loadRoot();
  const ReqSendSMS = root.lookupType("requests.ReqSendSMS");
  const RespSendSMS = root.lookupType("responses.RespSendSMS");

  const txn = Math.floor(Math.random() * 99_999_999_999_999);
  const recipients = threadID ? [] : [recipientE164];
  let trackingData = { data: "!" };
  if (signer) {
    try {
      const sig = await signer.sign(threadID, recipients.length ? recipients : [recipientE164], txn);
      trackingData = { data: sig };
    } catch (e) {
      console.error("waa sign failed, falling back to placeholder:", e instanceof Error ? e.message : e);
    }
  }
  const body = encodeMessage(ReqSendSMS, {
    text,
    threadID,
    recipients,
    transactionID: { ID: txn },
    trackingData,
  });

  const respBytes = await client.postPblite("api2thread/sendsms", body);
  const decoded = RespSendSMS.decode(respBytes);
  const obj: any = RespSendSMS.toObject(decoded, { longs: Number, enums: String, defaults: false });

  return {
    threadID: obj.threadID,
    threadItemID: obj.threadItemID,
    timestampMS: obj.timestampMS,
  };
}

export interface MessageSummary {
  id: string;
  type: string;
  timestamp?: number;
  text?: string;
  from?: string;
}

export async function getThread(
  client: VoiceClient,
  threadID: string,
  messageCount = 100,
  paginationToken = "",
): Promise<{ messages: MessageSummary[]; raw: any }> {
  const root = await loadRoot();
  const ReqGetThread = root.lookupType("requests.ReqGetThread");
  const RespGetThread = root.lookupType("responses.RespGetThread");

  const body = encodeMessage(ReqGetThread, {
    threadID,
    maybeMessageCount: messageCount,
    paginationToken,
    unknownWrapper: { unknownInt2: 1, unknownInt3: 1 },
  });

  const respBytes = await client.postPblite("api2thread/get", body);
  const decoded = RespGetThread.decode(respBytes);
  const obj: any = RespGetThread.toObject(decoded, {
    longs: Number,
    enums: String,
    defaults: false,
  });

  const messages: MessageSummary[] = (obj.thread?.messages ?? []).map((m: any) => ({
    id: m.ID,
    type: m.type,
    timestamp: m.timestamp,
    text: m.text ?? m.MMS?.text,
    from: m.contact?.phoneNumber ?? m.contact?.name,
  }));

  return { messages, raw: obj };
}
