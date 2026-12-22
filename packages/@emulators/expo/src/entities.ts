import type { Entity } from "@emulators/core";

/** Error values the Expo Push Service puts in `details.error` of a ticket or a receipt. */
export const EXPO_PUSH_ERRORS = [
  "DeviceNotRegistered",
  "MessageTooBig",
  "MessageRateExceeded",
  "MismatchSenderId",
  "InvalidCredentials",
] as const;

export type ExpoPushError = (typeof EXPO_PUSH_ERRORS)[number];

export type ExpoPushTicket =
  | { status: "ok"; id: string }
  | { status: "error"; message: string; details: { error: ExpoPushError } };

export type ExpoPushReceipt =
  | { status: "ok" }
  | { status: "error"; message: string; details: { error: ExpoPushError } };

export type ExpoPushPlatform = "ios" | "android";

/** A recipient device. Well-formed tokens are accepted even when no device row exists. */
export interface ExpoDevice extends Entity {
  token: string;
  /** Expo project (`@owner/slug`). One request cannot mix tokens from two projects. */
  project: string | null;
  platform: ExpoPushPlatform | null;
  /** When false, the ticket is `ok` and the receipt reports `DeviceNotRegistered`, as the real service does. */
  registered: boolean;
}

/** One HTTP call to a data route. Rejected calls are recorded too. */
export interface ExpoRequestRecord extends Entity {
  path: string;
  status: number;
  /** Recipients after expanding `to` arrays; 0 when the request was rejected. */
  recipients: number;
  /** Code of the request-level error, or null. */
  error_code: string | null;
}

/** One recipient of one message, as the service saw it. */
export interface ExpoMessageRecord extends Entity {
  request_id: number;
  /** Position in the expanded recipient list, which matches the ticket index in the response. */
  index: number;
  token: string;
  /** The message as sent, with `to` narrowed to this one recipient. */
  message: Record<string, unknown>;
  ticket: ExpoPushTicket;
  /** Null for an error ticket, which has no receipt. */
  receipt: ExpoPushReceipt | null;
}

export type ExpoFault =
  | { at: "ok" }
  | { at: "ticket" | "receipt"; error: ExpoPushError; message?: string }
  | { at: "request"; status?: number; code?: string; message?: string };

export interface ExpoMatch {
  token?: string;
  /** Substring of `title`. */
  title?: string;
  /** Substring of `body`. */
  body?: string;
  channelId?: string;
  /** Every listed key must equal the same key of `data`. */
  data?: Record<string, unknown>;
}

export interface ExpoRule {
  id: string;
  match: ExpoMatch;
  /** Apply to the first N matching recipients only. */
  times?: number;
  /** One fault, or several that cycle in a seed-shuffled order. */
  fail: ExpoFault | ExpoFault[];
}
