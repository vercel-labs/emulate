import { createHash, randomUUID } from "node:crypto";
import type { Context, RouteContext } from "@emulators/core";
import type { AttachmentRecord, AttachmentRef, Board } from "./types.js";
import type { Identity, Session } from "./context.js";
import { bodyOf, boardOf, fail, identityOf, now, sessionOf, teamOf } from "./context.js";
import { ApiFault } from "./faults.js";

/** How large one file may be, as the SDK's own upload takes them. */
const ATTACHMENT_BYTES_MAX = 25 * 1024 * 1024;

function isFailure(value: unknown): value is Response {
  return value instanceof Response;
}

function originOf(c: Context, session: Session): string {
  const proto = c.req.header("x-forwarded-proto") ?? "http";
  const host = c.req.header("host") ?? new URL(session.baseUrl).host;
  return `${proto}://${host}`;
}

/** The name a file is stored under, or 400 invalid_attachment for one no board keeps. */
function checkedName(value: unknown): string {
  if (typeof value !== "string") throw new ApiFault(400, "invalid_attachment", "an upload names its file");
  const name = value.trim();
  if (
    name.length === 0 ||
    name.length > 255 ||
    name.startsWith(".") ||
    name.includes("/") ||
    name.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(name)
  )
    throw new ApiFault(
      400,
      "invalid_attachment",
      `a file is named for itself, not for a path: ${JSON.stringify(value)}`,
    );
  return name;
}

function checkedType(value: unknown): string {
  if (value === undefined || value === null) return "application/octet-stream";
  if (typeof value !== "string" || value.length === 0 || value.length > 255)
    throw new ApiFault(400, "invalid_attachment", "a file names its media type");
  return value;
}

function checkedSize(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0)
    throw new ApiFault(400, "invalid_attachment", "a file says its size");
  if (value > ATTACHMENT_BYTES_MAX)
    throw new ApiFault(413, "too_large", `attachments are at most ${ATTACHMENT_BYTES_MAX / 1024 / 1024} MB`);
  return value;
}

function fileOf(attachment: AttachmentRecord): AttachmentRef {
  return { id: attachment.uid, name: attachment.name, type: attachment.type, size: attachment.size };
}

function findAttachment(session: Session, id: string): AttachmentRecord | undefined {
  return session.ms.attachments.findOneBy("uid", id);
}

/** The files a post or reply names, as the board holds them, or 400 invalid_attachment. */
export function resolveAttachments(session: Session, board: Board, ids: unknown): AttachmentRef[] {
  if (ids === undefined) return [];
  if (!Array.isArray(ids)) throw new ApiFault(400, "invalid_attachment", "attachments is a list of file IDs");
  const out: AttachmentRef[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (typeof id !== "string" || seen.has(id)) continue;
    seen.add(id);
    const found = findAttachment(session, id);
    if (!found || found.boardId !== board.uid || !found.uploaded)
      throw new ApiFault(400, "invalid_attachment", `${id} isn't a file on this board`);
    out.push(fileOf(found));
  }
  return out;
}

export function attachmentRoutes(context: RouteContext): void {
  const session = sessionOf(context);
  const app = context.app;
  const identified = (c: Context): { identity: Identity; board: Board } | Response => {
    const team = teamOf(c, session.vs);
    const identity = identityOf(c, session, team);
    if (isFailure(identity)) return identity;
    const board = boardOf(c, session, identity);
    if (isFailure(board)) return board;
    return { identity, board };
  };

  app.post("/v1/messageboard/boards/:board/attachments", async (c) => {
    const found = identified(c);
    if (isFailure(found)) return found;
    const body = await bodyOf(c);
    if (body === null) return fail(c, 400, "invalid_request", "The request body isn't JSON.");
    try {
      const name = checkedName(body.name);
      const type = checkedType(body.type);
      const size = checkedSize(body.size);
      const sha256 = typeof body.sha256 === "string" ? body.sha256 : "";
      const id = `att_${randomUUID()}`;
      const uploadToken = randomUUID();
      const downloadToken = randomUUID();
      const attachment = session.ms.attachments.insert({
        uid: id,
        boardId: found.board.uid,
        name,
        type,
        size,
        sha256,
        uploadToken,
        downloadToken,
        uploaded: false,
        createdAt: now(),
      });
      const origin = originOf(c, session);
      const expiresAt = new Date(Date.now() + 60 * 60_000).toISOString();
      return c.json({
        attachment: fileOf(attachment),
        upload: {
          url: `${origin}/v1/messageboard/attachments/${id}/upload?token=${uploadToken}`,
          method: "PUT",
          headers: { "content-type": type, "x-content-sha256": sha256 },
          expiresAt,
        },
      });
    } catch (error) {
      if (error instanceof ApiFault) return fail(c, error.status, error.code, error.message);
      throw error;
    }
  });

  app.put("/v1/messageboard/attachments/:id/upload", async (c) => {
    const attachment = findAttachment(session, c.req.param("id"));
    if (!attachment || attachment.uploadToken !== (c.req.query("token") ?? ""))
      return fail(c, 404, "attachment_not_found");
    const length = Number(c.req.header("content-length") ?? 0);
    if (Number.isFinite(length) && length > ATTACHMENT_BYTES_MAX)
      return fail(c, 413, "too_large", `attachments are at most ${ATTACHMENT_BYTES_MAX / 1024 / 1024} MB`);
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    if (bytes.byteLength > ATTACHMENT_BYTES_MAX)
      return fail(c, 413, "too_large", `attachments are at most ${ATTACHMENT_BYTES_MAX / 1024 / 1024} MB`);
    if (bytes.byteLength !== attachment.size)
      return fail(c, 400, "invalid_attachment", "the uploaded bytes aren't the size the upload named");
    if (attachment.sha256) {
      const digest = createHash("sha256").update(bytes).digest("base64");
      if (digest !== attachment.sha256)
        return fail(c, 400, "invalid_attachment", "the uploaded bytes aren't the SHA-256 the upload named");
    }
    session.ms.attachments.update(attachment.id, { bytes, uploaded: true });
    return c.json({ ok: true });
  });

  app.post("/v1/messageboard/boards/:board/attachments/:id/complete", (c) => {
    const found = identified(c);
    if (isFailure(found)) return found;
    const attachment = findAttachment(session, c.req.param("id"));
    if (!attachment || attachment.boardId !== found.board.uid) return fail(c, 404, "attachment_not_found");
    if (!attachment.uploaded) return fail(c, 400, "invalid_attachment", "the file's bytes never landed");
    return c.json({ attachment: fileOf(attachment) });
  });

  app.get("/v1/messageboard/boards/:board/attachments/:id", (c) => {
    const found = identified(c);
    if (isFailure(found)) return found;
    const attachment = findAttachment(session, c.req.param("id"));
    if (!attachment || attachment.boardId !== found.board.uid || !attachment.uploaded)
      return fail(c, 404, "attachment_not_found");
    const origin = originOf(c, session);
    return c.json({
      attachment: fileOf(attachment),
      url: `${origin}/v1/messageboard/attachments/${attachment.uid}/content?token=${attachment.downloadToken}`,
    });
  });

  app.get("/v1/messageboard/attachments/:id/content", (c) => {
    const attachment = findAttachment(session, c.req.param("id"));
    if (!attachment || attachment.downloadToken !== (c.req.query("token") ?? "") || !attachment.bytes)
      return fail(c, 404, "attachment_not_found");
    return new Response(attachment.bytes, {
      status: 200,
      headers: {
        "content-type": attachment.type,
        "content-length": String(attachment.bytes.byteLength),
        "content-disposition": `inline; filename="${attachment.name.replace(/["\\]/g, "")}"`,
      },
    });
  });
}
