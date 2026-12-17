import type { Context } from "@emulators/core";
import type { GoogleCalendarEventInput } from "./calendar-helpers.js";
import type { GoogleDriveItemInput } from "./drive-helpers.js";
import type { GoogleMessageInput } from "./helpers.js";
import { getAuthenticatedEmail, googleApiError, matchesRequestedUser } from "./helpers.js";

const maxDecodedBodyBytes = 2 * 1024 * 1024;

/** Thrown when a request body cannot be decoded, so callers can answer 400 without inspecting the payload. */
export class GoogleBodyError extends Error {
  readonly status = 400;

  constructor(message: string) {
    super(message);
    this.name = "GoogleBodyError";
  }
}

export function requireGoogleAuth(c: Context): string | Response {
  const authEmail = getAuthenticatedEmail(c);
  if (!authEmail) {
    return googleApiError(c, 401, "Request had invalid authentication credentials.", "authError", "UNAUTHENTICATED");
  }

  return authEmail;
}

export function requireGmailUser(c: Context): string | Response {
  const authEmail = requireGoogleAuth(c);
  if (authEmail instanceof Response) {
    return authEmail;
  }

  if (!matchesRequestedUser(c.req.param("userId") ?? "", authEmail)) {
    return googleApiError(c, 404, "Requested entity was not found.", "notFound", "NOT_FOUND");
  }

  return authEmail;
}

/** Reads the request body as text, decoding gzip bodies within the decoded size limit. */
async function readBodyText(c: Context): Promise<string> {
  if (c.req.header("Content-Encoding")?.toLowerCase() !== "gzip") return c.req.text();

  try {
    const sourceStream = c.req.raw.body ?? new Blob([await c.req.arrayBuffer()]).stream();
    const stream = sourceStream.pipeThrough(new DecompressionStream("gzip"));
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxDecodedBodyBytes) {
          await reader.cancel();
          throw new GoogleBodyError("Request body exceeds the decoded size limit.");
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const output = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      output.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder().decode(output);
  } catch (error) {
    if (error instanceof GoogleBodyError) throw error;
    throw new GoogleBodyError("Request body is not valid gzip or exceeds the decoded size limit.");
  }
}

export async function parseGoogleBody(c: Context): Promise<Record<string, unknown>> {
  const contentType = c.req.header("Content-Type") ?? "";
  const rawText = await readBodyText(c);

  if (!rawText) return {};

  let parsed: Record<string, unknown>;

  if (contentType.includes("application/json")) {
    let json: unknown;
    try {
      json = JSON.parse(rawText);
    } catch {
      throw new GoogleBodyError("Request body is not valid JSON.");
    }

    if (!json || typeof json !== "object" || Array.isArray(json)) {
      throw new GoogleBodyError("Request body must be a JSON object.");
    }

    parsed = json as Record<string, unknown>;
  } else if (contentType.includes("application/x-www-form-urlencoded")) {
    parsed = Object.fromEntries(new URLSearchParams(rawText));
  } else {
    parsed = {
      raw: Buffer.from(rawText, "utf8").toString("base64url"),
    };
  }

  const nestedBody = parsed.requestBody;
  if (nestedBody && typeof nestedBody === "object" && !Array.isArray(nestedBody)) {
    return nestedBody as Record<string, unknown>;
  }

  return parsed;
}

export function getStringArray(body: Record<string, unknown>, field: string): string[] {
  const value = body[field];
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string" && item.length > 0);
  }

  if (typeof value === "string" && value.length > 0) {
    return [value];
  }

  return [];
}

export function getString(body: Record<string, unknown>, ...fields: string[]): string | undefined {
  for (const field of fields) {
    const value = body[field];
    if (typeof value === "string") return value;
  }

  return undefined;
}

export function getRecord(body: Record<string, unknown>, ...fields: string[]): Record<string, unknown> | undefined {
  for (const field of fields) {
    const value = body[field];
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  }

  return undefined;
}

export function getRecordArray(body: Record<string, unknown>, ...fields: string[]): Record<string, unknown>[] {
  for (const field of fields) {
    const value = body[field];
    if (!Array.isArray(value)) continue;

    return value.filter(
      (item): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && !Array.isArray(item),
    );
  }

  return [];
}

export function parseMessageInputFromBody(
  body: Record<string, unknown>,
  defaults?: { from?: string },
): Omit<GoogleMessageInput, "user_email"> {
  return {
    raw: getString(body, "raw"),
    thread_id: getString(body, "threadId", "thread_id"),
    from: getString(body, "from") ?? defaults?.from,
    to: getString(body, "to"),
    cc: getString(body, "cc") ?? null,
    bcc: getString(body, "bcc") ?? null,
    reply_to: getString(body, "replyTo", "reply_to") ?? null,
    subject: getString(body, "subject"),
    snippet: getString(body, "snippet"),
    body_text: getString(body, "body_text", "text") ?? null,
    body_html: getString(body, "body_html", "html") ?? null,
    date: getString(body, "date"),
    internal_date: getString(body, "internalDate", "internal_date"),
    message_id: getString(body, "messageId", "message_id"),
    references: getString(body, "references") ?? null,
    in_reply_to: getString(body, "inReplyTo", "in_reply_to") ?? null,
  };
}

export function parseCalendarEventInputFromBody(
  body: Record<string, unknown>,
): Omit<GoogleCalendarEventInput, "user_email" | "calendar_google_id"> {
  const recurrence = body.recurrence;
  if (recurrence != null && (!Array.isArray(recurrence) || recurrence.length > 0)) {
    throw new GoogleBodyError("Recurring events are not supported.");
  }

  const start = getRecord(body, "start");
  const end = getRecord(body, "end");
  const hasConferenceData =
    Object.prototype.hasOwnProperty.call(body, "conferenceData") && body.conferenceData !== undefined;
  const conferenceData = getRecord(body, "conferenceData");
  const conferenceEntryPoints = getRecordArray(conferenceData ?? {}, "entryPoints")
    .map((entry) => ({
      entry_point_type: getString(entry, "entryPointType") ?? "video",
      uri: getString(entry, "uri") ?? "",
      label: getString(entry, "label") ?? null,
    }))
    .filter((entry) => entry.uri.length > 0);
  const videoUri = conferenceEntryPoints.find((entry) => entry.entry_point_type === "video")?.uri;

  return {
    google_id: getString(body, "id"),
    status: getString(body, "status") ?? "confirmed",
    summary: getString(body, "summary"),
    description: getString(body, "description") ?? null,
    location: getString(body, "location") ?? null,
    start_date_time: getString(start ?? {}, "dateTime") ?? null,
    start_date: getString(start ?? {}, "date") ?? null,
    end_date_time: getString(end ?? {}, "dateTime") ?? null,
    end_date: getString(end ?? {}, "date") ?? null,
    attendees: getRecordArray(body, "attendees")
      .map((entry) => ({
        email: getString(entry, "email") ?? "",
        display_name: getString(entry, "displayName") ?? null,
        response_status: getString(entry, "responseStatus") ?? null,
        organizer: entry.organizer === true,
        self: entry.self === true,
      }))
      .filter((attendee) => attendee.email.length > 0),
    conference_entry_points: conferenceEntryPoints,
    hangout_link: hasConferenceData ? (videoUri ?? null) : (getString(body, "hangoutLink") ?? null),
    transparency: getString(body, "transparency") ?? null,
  };
}

export function parseDriveItemInputFromBody(
  body: Record<string, unknown>,
  defaults?: { mimeType?: string },
): Omit<GoogleDriveItemInput, "user_email" | "size" | "data"> {
  const parentIds = getStringArray(body, "parents");

  return {
    name: getString(body, "name")?.trim() || "Untitled",
    mime_type: getString(body, "mimeType") ?? defaults?.mimeType ?? "application/octet-stream",
    parent_google_ids: parentIds.length > 0 ? parentIds : ["root"],
  };
}
