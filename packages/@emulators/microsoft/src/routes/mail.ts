import type { Context, RouteContext } from "@emulators/core";
import type { Store } from "@emulators/core";
import type { MicrosoftMailFolder, MicrosoftMessage, MicrosoftUser } from "../entities.js";
import { getMicrosoftStore } from "../store.js";
import {
  MAX_REQUEST_BODY_BYTES,
  MailPayloadError,
  MailQueryError,
  buildRawMimeMessage,
  childFoldersOf,
  createDeltaSnapshot,
  createFolderRecord,
  currentDeltaSeq,
  decodeDeltaToken,
  deliverMessage,
  encodeDeltaToken,
  ensureMailbox,
  evictedTombstoneSeq,
  findDeltaSnapshot,
  findMailFolder,
  findUserByOid,
  findUserForMailbox,
  foldersFor,
  formatMailFolder,
  formatMessage,
  formatSnapshotEntry,
  insertMessage,
  isInefficientFilter,
  messagesFor,
  messagesInFolder,
  moveMessage,
  newThread,
  parseMessageFilter,
  parseMessageInput,
  parseOrderBy,
  parseSelect,
  parseSkip,
  parseTop,
  previewBody,
  removeMessage,
  replyInput,
  replyThread,
  sendDraft,
  sortMessages,
  updateMessage,
  type DeltaSnapshot,
  type DeltaToken,
  type MailFilter,
  type MailOrderBy,
} from "../mail.js";
import { canonicalScope, findAccessToken, type MicrosoftAccessToken } from "../tokens.js";

type MicrosoftMs = ReturnType<typeof getMicrosoftStore>;
type GraphErrorStatus = 400 | 401 | 403 | 404 | 410 | 413 | 422;

type MailOperation = "read" | "write" | "send";

const DELEGATED_SCOPES: Record<MailOperation, string[]> = {
  read: ["mail.read", "mail.readwrite", "mail.read.shared", "mail.readwrite.shared"],
  write: ["mail.readwrite", "mail.readwrite.shared"],
  send: ["mail.send", "mail.send.shared"],
};

const APPLICATION_ROLES: Record<MailOperation, string[]> = {
  read: ["mail.read", "mail.readwrite"],
  write: ["mail.readwrite"],
  send: ["mail.send"],
};

interface MailAuth {
  token: MicrosoftAccessToken;
  user: MicrosoftUser;
}

function graphError(c: Context, status: GraphErrorStatus, code: string, message: string) {
  return c.json({ error: { code, message } }, status);
}

function accessDenied(c: Context, message = "Access is denied. Check credentials and try again.") {
  return graphError(c, 403, "ErrorAccessDenied", message);
}

function invalidToken(c: Context, message = "The access token is invalid.") {
  return graphError(c, 401, "InvalidAuthenticationToken", message);
}

function invalidDeltaToken(c: Context, message: string) {
  return graphError(c, 400, "InvalidDeltaToken", message);
}

function syncStateNotFound(c: Context, message: string) {
  return graphError(c, 410, "SyncStateNotFound", message);
}

/**
 * A delta round too large for the retention budget cannot be paged, and a new
 * sync would produce the same round, so this is reported as an unprocessable
 * request rather than as expired sync state.
 */
function deltaRoundTooLarge(c: Context, message: string) {
  return graphError(c, 422, "DeltaRoundTooLarge", message);
}

class RequestBodyTooLargeError extends Error {}

function bearerToken(c: Context): string {
  const header = (c.req.header("Authorization") ?? "").trim();
  const match = /^(?:Bearer|token)\s+(.+)$/i.exec(header);
  return match ? match[1].trim() : "";
}

/**
 * A delegated token reaches a mailbox only when it carries the mail scope the operation
 * needs. A token whose authorization request omitted `scope` holds no grants at all, and
 * `<resource>/.default` is an application grant, so neither one opens a mailbox. This
 * matches the documented Mail.Read, Mail.ReadWrite, and Mail.Send permission model.
 */
function delegatedScopesAllow(scopes: string[], operation: MailOperation): boolean {
  const granted = scopes.map(canonicalScope);
  return DELEGATED_SCOPES[operation].some((scope) => granted.includes(scope));
}

function applicationRolesAllow(roles: string[], operation: MailOperation): boolean {
  const granted = roles.map(canonicalScope);
  return APPLICATION_ROLES[operation].some((role) => granted.includes(role));
}

/**
 * Resolves the caller and the mailbox for a route. Only access tokens issued by this
 * emulator are accepted: the core middleware's generic fallback principal is never
 * trusted for a bearer value that is missing from the Microsoft token registry.
 */
function authorize(c: Context, ms: MicrosoftMs, store: Store, operation: MailOperation): MailAuth | Response {
  const presented = bearerToken(c);
  if (!presented) return invalidToken(c, "Access token is empty.");
  const token = findAccessToken(store, presented);
  if (!token) return invalidToken(c);

  const requested = (c.req.param("userId") || "me").trim();

  if (token.tokenType === "application") {
    const client = ms.oauthClients.findOneBy("client_id", token.clientId);
    if (!client) {
      return accessDenied(c, "Application tokens require a registered client with a mail app role.");
    }
    if (!applicationRolesAllow(token.roles, operation)) {
      return accessDenied(c, "The application is not granted a mail app role for this operation.");
    }
    if (requested.toLowerCase() === "me") {
      return graphError(c, 400, "BadRequest", "This API is not supported for application-only tokens.");
    }
    const user = findUserForMailbox(ms, requested);
    if (!user) {
      return graphError(c, 404, "Request_ResourceNotFound", `Resource '${requested}' does not exist.`);
    }
    return { token, user };
  }

  if (!delegatedScopesAllow(token.scopes, operation)) {
    return accessDenied(c, "The access token does not carry a mail scope for this operation.");
  }

  const signedIn = token.userOid ? findUserByOid(ms, token.userOid) : undefined;
  if (!signedIn) return invalidToken(c);

  if (requested.toLowerCase() === "me") return { token, user: signedIn };

  const user = findUserForMailbox(ms, requested);
  if (!user) {
    return graphError(c, 404, "Request_ResourceNotFound", `Resource '${requested}' does not exist.`);
  }
  if (user.oid !== signedIn.oid) {
    return accessDenied(c);
  }
  return { token, user };
}

function resolveFolder(c: Context, ms: MicrosoftMs, user: MicrosoftUser): MicrosoftMailFolder | Response {
  const folder = findMailFolder(ms, user, c.req.param("folderId") ?? "");
  if (!folder) {
    return graphError(c, 404, "ErrorItemNotFound", "The specified object was not found in the store.");
  }
  return folder;
}

function findMessage(ms: MicrosoftMs, user: MicrosoftUser, messageId: string): MicrosoftMessage | undefined {
  return ms.messages.findBy("user_email", user.email).find((message) => message.graph_id === messageId);
}

function expandAttachments(c: Context): boolean {
  const expand = new URL(c.req.url).searchParams.get("$expand") ?? "";
  return expand
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .some((value) => value === "attachments" || value.startsWith("attachments("));
}

function queryFailure(c: Context, parameter: string, error: unknown): Response {
  if (error instanceof MailQueryError || error instanceof MailPayloadError) {
    return graphError(c, 400, "BadRequest", `Invalid ${parameter}: ${error.message}`);
  }
  throw error;
}

function payloadFailure(c: Context, error: unknown): Response {
  if (error instanceof MailPayloadError) {
    return graphError(c, 400, error.code, error.message);
  }
  throw error;
}

function payloadTooLarge(c: Context): Response {
  return graphError(c, 413, "RequestEntityTooLarge", "The request body is too large.");
}

/** Reads the request body as UTF-8 text, aborting as soon as it passes the size cap. */
async function readCappedText(c: Context): Promise<string | Response> {
  const declared = Number(c.req.header("Content-Length") ?? "");
  if (Number.isFinite(declared) && declared > MAX_REQUEST_BODY_BYTES) return payloadTooLarge(c);

  const stream = c.req.raw.body;
  if (!stream) return "";

  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > MAX_REQUEST_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      return payloadTooLarge(c);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readJsonBody(c: Context): Promise<Record<string, unknown> | Response> {
  const text = await readCappedText(c);
  if (text instanceof Response) return text;
  if (!text.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // A malformed body is treated as empty, matching Graph's tolerance for empty payloads.
  }
  return {};
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function literalDollar(url: string): string {
  return url.replace(/%24/g, "$");
}

function withCursorParameter(rawUrl: string, name: "$deltatoken" | "$skiptoken", value: string): string {
  const url = new URL(rawUrl);
  url.searchParams.delete("$deltatoken");
  url.searchParams.delete("$skiptoken");
  url.searchParams.delete("$skip");
  url.searchParams.set(name, value);
  return literalDollar(url.toString());
}

function listMessages(c: Context, messages: MicrosoftMessage[], context: string): Response {
  const url = new URL(c.req.url);
  const top = parseTop(url.searchParams.get("$top"), 10);
  const skip = parseSkip(url.searchParams.get("$skip"));
  const select = parseSelect(url.searchParams.get("$select"));
  const filterRaw = url.searchParams.get("$filter");
  const orderByRaw = url.searchParams.get("$orderby");
  const includeAttachments = expandAttachments(c);

  let filter: MailFilter | null;
  try {
    filter = parseMessageFilter(filterRaw);
  } catch (error) {
    return queryFailure(c, "$filter", error);
  }

  let orderBy: MailOrderBy;
  try {
    orderBy = parseOrderBy(orderByRaw);
  } catch (error) {
    return queryFailure(c, "$orderby", error);
  }

  if (filterRaw && filterRaw.trim() && orderByRaw && orderByRaw.trim() && isInefficientFilter(filterRaw, orderByRaw)) {
    return graphError(c, 400, "InefficientFilter", "The restriction or sort order is too complex for this operation.");
  }

  const matching = sortMessages(
    messages.filter((message) => !filter || filter(message)),
    orderBy,
  );
  const page = matching.slice(skip, skip + top);

  const envelope: Record<string, unknown> = {
    "@odata.context": context,
    value: page.map((message) => formatMessage(message, { select, includeAttachments })),
  };

  if (skip + top < matching.length) {
    const next = new URL(c.req.url);
    next.searchParams.set("$skip", String(skip + top));
    envelope["@odata.nextLink"] = literalDollar(next.toString());
  }

  return c.json(envelope);
}

function hasRecipients(message: MicrosoftMessage): boolean {
  return message.to_recipients.length + message.cc_recipients.length + message.bcc_recipients.length > 0;
}

/**
 * Registers the mailbox routes under both Graph prefixes: `/v1.0/me/...` for the
 * signed-in user and `/v1.0/users/:userId/...` for an explicit mailbox.
 */
export function mailRoutes({ app, store, baseUrl }: RouteContext): void {
  const ms = getMicrosoftStore(store);

  const createReply = async (c: Context): Promise<Response> => {
    const auth = authorize(c, ms, store, "write");
    if (auth instanceof Response) return auth;
    const user = auth.user;
    ensureMailbox(ms, user);

    const original = findMessage(ms, user, c.req.param("messageId"));
    if (!original) {
      return graphError(c, 404, "ErrorItemNotFound", "The specified object was not found in the store.");
    }
    if (c.req.param("folderId")) {
      const folder = resolveFolder(c, ms, user);
      if (folder instanceof Response) return folder;
      if (original.folder_id !== folder.folder_id) {
        return graphError(c, 404, "ErrorItemNotFound", "The specified object was not found in the store.");
      }
    }

    const contentType = c.req.header("Content-Type");
    if (contentType && contentType.toLowerCase().startsWith("text/plain")) {
      return graphError(c, 400, "BadRequest", "The emulator only accepts a JSON body for createReply, not MIME.");
    }

    const body = await readJsonBody(c);
    if (body instanceof Response) return body;
    if (body.comment !== undefined && body.comment !== null && typeof body.comment !== "string") {
      return graphError(c, 400, "BadRequest", "The comment parameter must be a string.");
    }
    const comment = typeof body.comment === "string" ? body.comment : undefined;
    const overrides = body.message === undefined || body.message === null ? {} : asRecord(body.message);
    if (!overrides) {
      return graphError(c, 400, "BadRequest", "The message parameter must be an object.");
    }
    if (comment !== undefined && overrides.body !== undefined) {
      return graphError(
        c,
        400,
        "BadRequest",
        "Specify either a comment or the body property of the message parameter, not both.",
      );
    }

    const drafts = findMailFolder(ms, user, "drafts");
    if (!drafts) {
      return graphError(c, 404, "ErrorItemNotFound", "The Drafts folder was not found in the store.");
    }

    let input;
    try {
      input = replyInput(original, comment, overrides);
    } catch (error) {
      return payloadFailure(c, error);
    }

    const draft = insertMessage(ms, store, user, drafts, { ...input, isDraft: true, thread: replyThread(original) });
    return c.json(
      {
        "@odata.context": `${baseUrl}/v1.0/$metadata#users('${user.email}')/messages/$entity`,
        ...formatMessage(draft, { includeAttachments: true }),
      },
      201,
    );
  };

  for (const prefix of ["/v1.0/me", "/v1.0/users/:userId"]) {
    // ---------- Mail folders ----------

    app.get(`${prefix}/mailFolders`, (c) => {
      const auth = authorize(c, ms, store, "read");
      if (auth instanceof Response) return auth;
      const user = auth.user;
      ensureMailbox(ms, user);

      const url = new URL(c.req.url);
      const top = parseTop(url.searchParams.get("$top"), 100);
      const select = parseSelect(url.searchParams.get("$select"));
      const folders = foldersFor(ms, user)
        .filter((folder) => folder.parent_folder_id === null)
        .sort((left, right) => left.display_name.localeCompare(right.display_name));

      return c.json({
        "@odata.context": `${baseUrl}/v1.0/$metadata#users('${user.email}')/mailFolders`,
        value: folders.slice(0, top).map((folder) => formatMailFolder(ms, folder, select)),
      });
    });

    app.post(`${prefix}/mailFolders`, async (c) => {
      const auth = authorize(c, ms, store, "write");
      if (auth instanceof Response) return auth;
      const user = auth.user;
      ensureMailbox(ms, user);

      const body = await readJsonBody(c);
      if (body instanceof Response) return body;
      const displayName = typeof body.displayName === "string" ? body.displayName.trim() : "";
      if (!displayName) {
        return graphError(c, 400, "BadRequest", "The request body must contain a displayName property.");
      }

      let parent: MicrosoftMailFolder | null = null;
      if (typeof body.parentFolderId === "string" && body.parentFolderId.trim()) {
        const found = findMailFolder(ms, user, body.parentFolderId);
        if (!found) {
          return graphError(c, 404, "ErrorItemNotFound", "The specified parent folder was not found in the store.");
        }
        parent = found;
      }

      const folder = createFolderRecord(ms, user, displayName, parent);
      return c.json(
        {
          "@odata.context": `${baseUrl}/v1.0/$metadata#users('${user.email}')/mailFolders/$entity`,
          ...formatMailFolder(ms, folder),
        },
        201,
      );
    });

    app.get(`${prefix}/mailFolders/:folderId`, (c) => {
      const auth = authorize(c, ms, store, "read");
      if (auth instanceof Response) return auth;
      const user = auth.user;
      ensureMailbox(ms, user);

      const folder = resolveFolder(c, ms, user);
      if (folder instanceof Response) return folder;

      const select = parseSelect(new URL(c.req.url).searchParams.get("$select"));
      return c.json({
        "@odata.context": `${baseUrl}/v1.0/$metadata#users('${user.email}')/mailFolders/$entity`,
        ...formatMailFolder(ms, folder, select),
      });
    });

    app.get(`${prefix}/mailFolders/:folderId/childFolders`, (c) => {
      const auth = authorize(c, ms, store, "read");
      if (auth instanceof Response) return auth;
      const user = auth.user;
      ensureMailbox(ms, user);

      const folder = resolveFolder(c, ms, user);
      if (folder instanceof Response) return folder;

      const url = new URL(c.req.url);
      const top = parseTop(url.searchParams.get("$top"), 100);
      const select = parseSelect(url.searchParams.get("$select"));
      const children = childFoldersOf(ms, folder).sort((left, right) =>
        left.display_name.localeCompare(right.display_name),
      );

      return c.json({
        "@odata.context": `${baseUrl}/v1.0/$metadata#users('${user.email}')/mailFolders('${folder.folder_id}')/childFolders`,
        value: children.slice(0, top).map((child) => formatMailFolder(ms, child, select)),
      });
    });

    // ---------- Messages in a folder ----------

    app.get(`${prefix}/mailFolders/:folderId/messages`, (c) => {
      const auth = authorize(c, ms, store, "read");
      if (auth instanceof Response) return auth;
      const user = auth.user;
      ensureMailbox(ms, user);

      const folder = resolveFolder(c, ms, user);
      if (folder instanceof Response) return folder;

      return listMessages(
        c,
        messagesInFolder(ms, folder),
        `${baseUrl}/v1.0/$metadata#users('${user.email}')/mailFolders('${folder.folder_id}')/messages`,
      );
    });

    app.get(`${prefix}/messages`, (c) => {
      const auth = authorize(c, ms, store, "read");
      if (auth instanceof Response) return auth;
      const user = auth.user;
      ensureMailbox(ms, user);

      return listMessages(c, messagesFor(ms, user), `${baseUrl}/v1.0/$metadata#users('${user.email}')/messages`);
    });

    // ---------- Delta sync ----------

    app.get(`${prefix}/mailFolders/:folderId/messages/delta`, (c) => {
      const auth = authorize(c, ms, store, "read");
      if (auth instanceof Response) return auth;
      const user = auth.user;
      ensureMailbox(ms, user);

      const folder = resolveFolder(c, ms, user);
      if (folder instanceof Response) return folder;

      const url = new URL(c.req.url);
      const hasDeltaToken = url.searchParams.has("$deltatoken");
      const hasSkipToken = url.searchParams.has("$skiptoken");
      const deltaTokenValue = (url.searchParams.get("$deltatoken") ?? "").trim();
      const skipTokenValue = (url.searchParams.get("$skiptoken") ?? "").trim();

      if (hasDeltaToken && hasSkipToken) {
        return invalidDeltaToken(c, "Provide either $deltatoken or $skiptoken, not both.");
      }
      if (hasDeltaToken && !deltaTokenValue) return invalidDeltaToken(c, "The $deltatoken parameter is empty.");
      if (hasSkipToken && !skipTokenValue) return invalidDeltaToken(c, "The $skiptoken parameter is empty.");

      const top = parseTop(url.searchParams.get("$top"), 100);
      const select = parseSelect(url.searchParams.get("$select"));
      const includeAttachments = expandAttachments(c);
      const filterRaw = url.searchParams.get("$filter");

      let filter: MailFilter | null;
      try {
        filter = parseMessageFilter(filterRaw);
      } catch (error) {
        return queryFailure(c, "$filter", error);
      }

      const binding = {
        filter: (filterRaw ?? "").trim(),
        select: (select ?? []).join(","),
        expand: includeAttachments ? "attachments" : "",
        top,
      };

      const rawToken = hasDeltaToken ? deltaTokenValue : hasSkipToken ? skipTokenValue : "";
      let cursor = 0;
      let offset = 0;
      let snapshot: DeltaSnapshot | undefined;

      if (rawToken) {
        const token = decodeDeltaToken(store, rawToken);
        if (!token) return invalidDeltaToken(c, "The delta token is invalid.");
        if (hasSkipToken && token.kind !== "next") {
          return invalidDeltaToken(c, "The $skiptoken value is not a continuation token.");
        }
        if (hasDeltaToken && token.kind !== "delta") {
          return invalidDeltaToken(c, "The $deltatoken value is not a delta token.");
        }
        if (token.mailbox !== user.oid) {
          return syncStateNotFound(c, "The delta token is no longer valid for this mailbox.");
        }
        if (token.folder !== folder.folder_id) {
          return syncStateNotFound(c, "The delta token is no longer valid for this folder.");
        }
        if (
          token.filter !== binding.filter ||
          token.select !== binding.select ||
          token.expand !== binding.expand ||
          (token.kind === "next" && token.top !== binding.top)
        ) {
          return invalidDeltaToken(c, "The delta token does not match the query parameters.");
        }
        if (token.cursor < evictedTombstoneSeq(store, user.email, folder.folder_id)) {
          return syncStateNotFound(c, "The delta token predates the change history that is still available.");
        }

        cursor = token.cursor;
        if (token.kind === "next") {
          snapshot = findDeltaSnapshot(store, token.snapshot);
          if (!snapshot) return syncStateNotFound(c, "The delta continuation token has expired.");
          offset = token.offset;
        }
      }

      if (!snapshot) {
        const created = createDeltaSnapshot(ms, store, folder, {
          mailbox: user.oid,
          cursor,
          highWater: currentDeltaSeq(store),
          initial: !rawToken,
          filter,
          filterKey: binding.filter,
          pageSize: top,
        });
        if (!created) {
          return deltaRoundTooLarge(
            c,
            "This delta round holds more changes than the emulator retains for one mailbox, so it cannot be paged. " +
              "Narrow the round with a $filter, or page through the folder with " +
              "GET /v1.0/me/mailFolders/{folderId}/messages, then start a new sync.",
          );
        }
        snapshot = created;
        offset = 0;
      }

      const page = snapshot.entries.slice(offset, offset + top);
      const envelope: Record<string, unknown> = {
        "@odata.context": `${baseUrl}/v1.0/$metadata#Collection(microsoft.graph.message)`,
        value: page.map((entry) => formatSnapshotEntry(ms, user, folder, entry, { select, includeAttachments })),
      };

      const nextOffset = offset + top;

      const common = {
        version: 2 as const,
        mailbox: user.oid,
        folder: folder.folder_id,
        cursor: snapshot.high_water,
        ...binding,
      };

      if (nextOffset < snapshot.entries.length) {
        const nextToken: DeltaToken = {
          ...common,
          kind: "next",
          snapshot: snapshot.id,
          offset: nextOffset,
        };
        envelope["@odata.nextLink"] = withCursorParameter(c.req.url, "$skiptoken", encodeDeltaToken(store, nextToken));
      } else {
        const deltaLink: DeltaToken = {
          ...common,
          kind: "delta",
          snapshot: "",
          offset: 0,
        };
        envelope["@odata.deltaLink"] = withCursorParameter(
          c.req.url,
          "$deltatoken",
          encodeDeltaToken(store, deltaLink),
        );
      }

      return c.json(envelope);
    });

    // ---------- Single messages ----------

    app.get(`${prefix}/messages/:messageId`, (c) => {
      const auth = authorize(c, ms, store, "read");
      if (auth instanceof Response) return auth;
      const user = auth.user;
      ensureMailbox(ms, user);

      const message = findMessage(ms, user, c.req.param("messageId") ?? "");
      if (!message) {
        return graphError(c, 404, "ErrorItemNotFound", "The specified object was not found in the store.");
      }

      const select = parseSelect(new URL(c.req.url).searchParams.get("$select"));
      return c.json({
        "@odata.context": `${baseUrl}/v1.0/$metadata#users('${user.email}')/messages/$entity`,
        ...formatMessage(message, { select, includeAttachments: expandAttachments(c) }),
      });
    });

    app.get(`${prefix}/messages/:messageId/$value`, (c) => {
      const auth = authorize(c, ms, store, "read");
      if (auth instanceof Response) return auth;
      const user = auth.user;
      ensureMailbox(ms, user);

      const message = findMessage(ms, user, c.req.param("messageId") ?? "");
      if (!message) {
        return graphError(c, 404, "ErrorItemNotFound", "The specified object was not found in the store.");
      }

      const mime = buildRawMimeMessage(message);
      const bytes = new ArrayBuffer(mime.byteLength);
      new Uint8Array(bytes).set(mime);
      return c.body(bytes, 200, {
        "Content-Type": "message/rfc822",
        "Content-Length": String(mime.byteLength),
      });
    });

    // ---------- Message mutations ----------

    app.post(`${prefix}/messages/:messageId/createReply`, createReply);
    app.post(`${prefix}/mailFolders/:folderId/messages/:messageId/createReply`, createReply);

    app.post(`${prefix}/messages`, async (c) => {
      const auth = authorize(c, ms, store, "write");
      if (auth instanceof Response) return auth;
      const user = auth.user;
      ensureMailbox(ms, user);

      const drafts = findMailFolder(ms, user, "drafts");
      if (!drafts) {
        return graphError(c, 404, "ErrorItemNotFound", "The Drafts folder was not found in the store.");
      }

      const body = await readJsonBody(c);
      if (body instanceof Response) return body;

      let input;
      try {
        input = parseMessageInput(body);
      } catch (error) {
        return payloadFailure(c, error);
      }

      const message = insertMessage(ms, store, user, drafts, { ...input, isDraft: true, thread: newThread() });

      return c.json(
        {
          "@odata.context": `${baseUrl}/v1.0/$metadata#users('${user.email}')/messages/$entity`,
          ...formatMessage(message, { includeAttachments: true }),
        },
        201,
      );
    });

    app.post(`${prefix}/messages/:messageId/send`, (c) => {
      const auth = authorize(c, ms, store, "send");
      if (auth instanceof Response) return auth;
      const user = auth.user;
      ensureMailbox(ms, user);

      const message = findMessage(ms, user, c.req.param("messageId") ?? "");
      if (!message) {
        return graphError(c, 404, "ErrorItemNotFound", "The specified object was not found in the store.");
      }
      if (!message.is_draft) {
        return graphError(c, 400, "ErrorInvalidRequest", "Message is not a draft.");
      }
      if (!hasRecipients(message)) {
        return graphError(c, 400, "ErrorInvalidRecipients", "The message has no recipients.");
      }

      const sentItems = findMailFolder(ms, user, "sentitems");
      if (!sentItems) {
        return graphError(c, 404, "ErrorItemNotFound", "The Sent Items folder was not found in the store.");
      }

      const sent = sendDraft(ms, store, user, sentItems, message);
      deliverMessage(ms, store, sent);

      return c.body(null, 202);
    });

    app.post(`${prefix}/sendMail`, async (c) => {
      const auth = authorize(c, ms, store, "send");
      if (auth instanceof Response) return auth;
      const user = auth.user;
      ensureMailbox(ms, user);

      const body = await readJsonBody(c);
      if (body instanceof Response) return body;
      const messageBody = asRecord(body.message) ?? body;

      let input;
      try {
        input = parseMessageInput(messageBody);
      } catch (error) {
        return payloadFailure(c, error);
      }

      if (input.to.length + input.cc.length + input.bcc.length === 0) {
        return graphError(c, 400, "ErrorInvalidRecipients", "The message has no recipients.");
      }

      const sentItems = findMailFolder(ms, user, "sentitems");
      if (!sentItems) {
        return graphError(c, 404, "ErrorItemNotFound", "The Sent Items folder was not found in the store.");
      }

      const sentAt = new Date().toISOString();
      const message = insertMessage(ms, store, user, sentItems, {
        ...input,
        isDraft: false,
        sentAt,
        receivedAt: sentAt,
        thread: newThread(),
      });
      deliverMessage(ms, store, message);

      if (body.saveToSentItems === false) {
        removeMessage(ms, store, message);
      }

      return c.body(null, 202);
    });

    app.patch(`${prefix}/messages/:messageId`, async (c) => {
      const auth = authorize(c, ms, store, "write");
      if (auth instanceof Response) return auth;
      const user = auth.user;
      ensureMailbox(ms, user);

      const message = findMessage(ms, user, c.req.param("messageId") ?? "");
      if (!message) {
        return graphError(c, 404, "ErrorItemNotFound", "The specified object was not found in the store.");
      }

      const body = await readJsonBody(c);
      if (body instanceof Response) return body;
      const patch: Partial<MicrosoftMessage> = {};

      if (typeof body.isRead === "boolean") patch.is_read = body.isRead;
      if (typeof body.subject === "string") patch.subject = body.subject;
      if (typeof body.importance === "string") patch.importance = body.importance;

      const bodyRecord = asRecord(body.body);
      if (bodyRecord) {
        const contentType =
          typeof bodyRecord.contentType === "string" && bodyRecord.contentType.toLowerCase() === "html"
            ? "html"
            : "text";
        const content = typeof bodyRecord.content === "string" ? bodyRecord.content : "";
        patch.body_content_type = contentType;
        patch.body_content = content;
        patch.body_preview = previewBody(contentType, content);
      }

      const updated = Object.keys(patch).length > 0 ? updateMessage(ms, store, message, patch) : message;
      return c.json({
        "@odata.context": `${baseUrl}/v1.0/$metadata#users('${user.email}')/messages/$entity`,
        ...formatMessage(updated),
      });
    });

    app.delete(`${prefix}/messages/:messageId`, (c) => {
      const auth = authorize(c, ms, store, "write");
      if (auth instanceof Response) return auth;
      const user = auth.user;
      ensureMailbox(ms, user);

      const message = findMessage(ms, user, c.req.param("messageId") ?? "");
      if (!message) {
        return graphError(c, 404, "ErrorItemNotFound", "The specified object was not found in the store.");
      }

      const deletedItems = findMailFolder(ms, user, "deleteditems");
      if (deletedItems && message.folder_id !== deletedItems.folder_id) {
        moveMessage(ms, store, message, deletedItems);
      } else {
        removeMessage(ms, store, message);
      }

      return c.body(null, 204);
    });
  }
}
