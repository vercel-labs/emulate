import { Readable } from "node:stream";
import { createGunzip, createInflate } from "node:zlib";
import type { ContentfulStatusCode, Context } from "@emulators/core";
import type { ExpoPushError } from "./entities.js";

/** The most recipients one send request may address, after expanding `to` arrays. */
export const MAX_RECIPIENTS_PER_REQUEST = 100;
/** The most ticket ids one receipt request may ask about. */
export const MAX_RECEIPT_IDS = 1000;
/** Payload limit on iOS and Android, from the Expo docs. */
export const MAX_PAYLOAD_BYTES = 4096;
/** The most bytes a request body may occupy on the wire, before decompression. */
export const MAX_BODY_BYTES = 2 * 1024 * 1024;
/** The most bytes a request body may occupy after decompression. */
export const MAX_DECODED_BODY_BYTES = 4 * 1024 * 1024;

export interface ExpoErrorBody {
  code: string;
  message: string;
  details?: unknown;
}

/** Renders a request-level failure in the Expo shape: `{ errors: [{ code, message }] }`. */
export function requestError(c: Context, status: number, code: string, message: string, details?: unknown): Response {
  const error: ExpoErrorBody = { code, message, ...(details === undefined ? {} : { details }) };
  // A body rejected by a size cap is not read to the end, so the connection cannot be reused.
  if (status === 413) c.header("Connection", "close");
  return c.json({ errors: [error] }, status as ContentfulStatusCode);
}

/** The same check as `Expo.isExpoPushToken` in expo-server-sdk. */
export function isExpoPushToken(token: unknown): token is string {
  if (typeof token !== "string") return false;
  const bracketed =
    (token.startsWith("ExponentPushToken[") || token.startsWith("ExpoPushToken[")) && token.endsWith("]");
  return bracketed || /^[a-z\d]{8}-[a-z\d]{4}-[a-z\d]{4}-[a-z\d]{4}-[a-z\d]{12}$/i.test(token);
}

export function pushErrorMessage(error: ExpoPushError, token: string, stage: "ticket" | "receipt"): string {
  switch (error) {
    case "DeviceNotRegistered":
      return stage === "ticket"
        ? `"${token}" is not a registered push notification recipient`
        : "The recipient device is not registered with the push provider.";
    case "MessageTooBig":
      return `Message too big: the total notification payload must be at most ${MAX_PAYLOAD_BYTES} bytes.`;
    case "MessageRateExceeded":
      return "Too many messages are being sent to this device. Retry with exponential backoff.";
    case "MismatchSenderId":
      return "The push token was registered with a different sender id than the credentials of this project.";
    case "InvalidCredentials":
      return "The push credentials of this project are invalid.";
  }
}

export type JsonBodyResult =
  | { ok: true; value: unknown }
  | { ok: false; status: 400 | 413; code: "VALIDATION_ERROR" | "PAYLOAD_TOO_LARGE"; message: string };

type BodyFailure = Extract<JsonBodyResult, { ok: false }>;

function tooLarge(message: string): BodyFailure {
  return { ok: false, status: 413, code: "PAYLOAD_TOO_LARGE", message };
}

function invalid(message: string): BodyFailure {
  return { ok: false, status: 400, code: "VALIDATION_ERROR", message };
}

/** Reads the request body in chunks, so a body over the wire limit is never fully buffered. */
async function readWireBody(c: Context): Promise<{ ok: true; raw: Buffer } | BodyFailure> {
  const stream = c.req.raw.body;
  if (!stream) return { ok: true, raw: Buffer.alloc(0) };

  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value.byteLength === 0) continue;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      return tooLarge(`Request body must be at most ${MAX_BODY_BYTES} bytes`);
    }
    chunks.push(Buffer.from(value));
  }
  return { ok: true, raw: Buffer.concat(chunks, total) };
}

/** Inflates the body with a streaming decoder, stopping once the decoded size passes its limit. */
async function decodeBody(raw: Buffer, encoding: string): Promise<{ ok: true; value: Buffer } | BodyFailure> {
  if (encoding === "" || encoding === "identity") return { ok: true, value: raw };
  if (encoding !== "gzip" && encoding !== "deflate") {
    return invalid(`Unsupported content-encoding "${encoding}"`);
  }

  const decoder = encoding === "gzip" ? createGunzip() : createInflate();
  const stream = Readable.from(raw.length === 0 ? [] : [raw]).pipe(decoder);
  const chunks: Buffer[] = [];
  let total = 0;
  let overflow = false;
  try {
    for await (const chunk of stream) {
      total += (chunk as Buffer).byteLength;
      if (total > MAX_DECODED_BODY_BYTES) {
        overflow = true;
        break;
      }
      chunks.push(chunk as Buffer);
    }
  } catch {
    if (!overflow) return invalid(`Request body is not valid ${encoding} data`);
  } finally {
    stream.destroy();
  }
  if (overflow) return tooLarge(`Decompressed request body must be at most ${MAX_DECODED_BODY_BYTES} bytes`);
  return { ok: true, value: Buffer.concat(chunks, total) };
}

/**
 * Reads a JSON body, inflating gzip or deflate first: expo-server-sdk compresses
 * bodies larger than 1 KiB and sets `Content-Encoding`. Both the wire bytes and
 * the decompressed bytes are capped, and an exceeded cap answers 413.
 */
export async function readJsonBody(c: Context): Promise<JsonBodyResult> {
  const wire = await readWireBody(c);
  if (!wire.ok) return wire;

  const encoding = (c.req.header("content-encoding") ?? "").toLowerCase().trim();
  const decoded = await decodeBody(wire.raw, encoding);
  if (!decoded.ok) return decoded;

  if (decoded.value.length === 0) return invalid("Request body must be JSON");
  try {
    return { ok: true, value: JSON.parse(decoded.value.toString("utf8")) };
  } catch {
    return invalid("Request body must be valid JSON");
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const STRING_FIELDS = [
  "title",
  "body",
  "subtitle",
  "channelId",
  "categoryId",
  "icon",
  "targetContentId",
  "filterCriteria",
] as const;
const NUMBER_FIELDS = ["ttl", "expiration", "badge", "relevanceScore"] as const;
const BOOLEAN_FIELDS = ["mutableContent", "contentAvailable", "_contentAvailable"] as const;
const PRIORITIES = ["default", "normal", "high"] as const;
const INTERRUPTION_LEVELS = ["active", "critical", "passive", "time-sensitive"] as const;

/** Returns the first violation of the documented message fields, or null. */
export function validateMessage(message: unknown): string | null {
  if (!isPlainObject(message)) return "Each message must be a JSON object";

  const to = message.to;
  if (to === undefined || to === null) return `"to" is required`;
  if (typeof to !== "string" && !(Array.isArray(to) && to.length > 0 && to.every((t) => typeof t === "string"))) {
    return `"to" must be a string or a non-empty array of strings`;
  }

  for (const field of STRING_FIELDS) {
    if (message[field] !== undefined && typeof message[field] !== "string") return `"${field}" must be a string`;
  }
  for (const field of NUMBER_FIELDS) {
    if (message[field] !== undefined && (typeof message[field] !== "number" || !Number.isFinite(message[field]))) {
      return `"${field}" must be a number`;
    }
  }
  for (const field of BOOLEAN_FIELDS) {
    if (message[field] !== undefined && typeof message[field] !== "boolean") return `"${field}" must be a boolean`;
  }

  const sound = message.sound;
  if (sound !== undefined && sound !== null && typeof sound !== "string") {
    if (!isPlainObject(sound)) return `"sound" must be a string, null, or an object`;
    if (sound.critical !== undefined && typeof sound.critical !== "boolean") {
      return `"sound.critical" must be a boolean`;
    }
    if (sound.name !== undefined && sound.name !== null && typeof sound.name !== "string") {
      return `"sound.name" must be a string or null`;
    }
    if (sound.volume !== undefined && (typeof sound.volume !== "number" || !Number.isFinite(sound.volume))) {
      return `"sound.volume" must be a number`;
    }
  }

  if (message.data !== undefined && !isPlainObject(message.data)) return `"data" must be an object`;
  if (message.richContent !== undefined && !isPlainObject(message.richContent)) {
    return `"richContent" must be an object`;
  }
  if (message.priority !== undefined && !PRIORITIES.includes(message.priority as (typeof PRIORITIES)[number])) {
    return `"priority" must be one of [${PRIORITIES.join(", ")}]`;
  }
  if (
    message.interruptionLevel !== undefined &&
    !INTERRUPTION_LEVELS.includes(message.interruptionLevel as (typeof INTERRUPTION_LEVELS)[number])
  ) {
    return `"interruptionLevel" must be one of [${INTERRUPTION_LEVELS.join(", ")}]`;
  }
  return null;
}

function mix(state: number): number {
  state = (Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x297a2d39) >>> 0;
  state = (Math.imul(state ^ (state >>> 12), 0x297a2d39) + 0x2c1b3c6d) >>> 0;
  return (state ^ (state >>> 15)) >>> 0;
}

function hashText(text: string): number {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619) >>> 0;
  return hash;
}

/**
 * A version 4 shaped UUID derived from the seed and an ordinal, so a replayed
 * scenario sees the same ticket ids on every run.
 */
export function seededUuid(seed: number, ordinal: number): string {
  let state = mix((seed >>> 0) ^ Math.imul(ordinal, 0x9e3779b1));
  const words: number[] = [];
  for (let i = 0; i < 4; i += 1) {
    state = mix(state + i + 1);
    words.push(state);
  }
  const hex = words.map((word) => word.toString(16).padStart(8, "0")).join("");
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Index of the variant a rule uses on its nth hit: one seed-shuffled order, cycled. */
export function variantIndex(seed: number, ruleId: string, hit: number, length: number): number {
  if (length <= 1) return 0;
  let state = (seed ^ hashText(ruleId)) >>> 0;
  const order = Array.from({ length }, (_, index) => index);
  for (let index = length - 1; index > 0; index -= 1) {
    state = (Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x297a2d39) >>> 0;
    const swap = state % (index + 1);
    const value = order[index];
    order[index] = order[swap];
    order[swap] = value;
  }
  return order[hit % length];
}
