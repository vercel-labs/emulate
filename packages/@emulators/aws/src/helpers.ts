import { randomBytes, createHash } from "crypto";
import type { Context } from "@emulators/core";
import type { ContentfulStatusCode } from "@emulators/core";
import type { S3Object } from "./entities.js";

const ACCOUNT_ID = "123456789012";
const DEFAULT_REGION = "us-east-1";

export function generateAwsId(prefix: string): string {
  return prefix + randomBytes(8).toString("hex").toUpperCase();
}

export function generateMessageId(): string {
  return [
    randomBytes(4).toString("hex"),
    randomBytes(2).toString("hex"),
    randomBytes(2).toString("hex"),
    randomBytes(2).toString("hex"),
    randomBytes(6).toString("hex"),
  ].join("-");
}

export function generateReceiptHandle(): string {
  return randomBytes(48).toString("base64url");
}

export function md5(content: string | Uint8Array): string {
  return createHash("md5").update(content).digest("hex");
}

export function decodeS3ObjectBody(object: Pick<S3Object, "body_base64"> & { body?: string }): Buffer {
  if (typeof object.body_base64 === "string") {
    return Buffer.from(object.body_base64, "base64");
  }
  return Buffer.from(object.body ?? "", "utf8");
}

export function getAccountId(): string {
  return ACCOUNT_ID;
}

export function getDefaultRegion(): string {
  return DEFAULT_REGION;
}

export function awsXmlResponse(c: Context, xml: string, status: ContentfulStatusCode = 200) {
  return c.text(xml, status, { "Content-Type": "application/xml" });
}

export function awsErrorXml(c: Context, code: string, message: string, status: ContentfulStatusCode = 400) {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<ErrorResponse>
  <Error>
    <Code>${escapeXml(code)}</Code>
    <Message>${escapeXml(message)}</Message>
  </Error>
  <RequestId>${generateMessageId()}</RequestId>
</ErrorResponse>`;
  return c.text(xml, status, { "Content-Type": "application/xml" });
}

// S3 answers errors under an <Error> root (REST protocol), not the <ErrorResponse> wrapper of the query
// protocol services (SQS, IAM), so S3 clients read the code where S3 puts it.
export function s3ErrorXml(c: Context, code: string, message: string, status: ContentfulStatusCode = 400) {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Error>
  <Code>${escapeXml(code)}</Code>
  <Message>${escapeXml(message)}</Message>
  <RequestId>${generateMessageId()}</RequestId>
</Error>`;
  return c.text(xml, status, { "Content-Type": "application/xml" });
}

export function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

const XML_ENTITIES: Record<string, string> = { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" };

// Decoders raise this for XML they cannot accept, and handlers answer 400
// MalformedXML instead of letting a RangeError surface as a 500.
export class MalformedXmlError extends Error {
  constructor(message = "Malformed XML") {
    super(message);
    this.name = "MalformedXmlError";
  }
}

// XML 1.0 allows code points up to U+10FFFF except NUL and the surrogate range.
// Every other numeric reference makes the document ill-formed, not the text.
function decodeCharacterReference(ref: string): string {
  const hex = ref.startsWith("#x");
  const code = Number.parseInt(ref.slice(hex ? 2 : 1), hex ? 16 : 10);
  if (!Number.isInteger(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
    throw new MalformedXmlError(`Invalid XML character reference &${ref};`);
  }
  return String.fromCodePoint(code);
}

// Decodes one pass of XML character and entity references. Numeric references are
// decoded to their code point, so `&#38;lt;` becomes the literal text `&lt;` rather
// than `<`. A bare `&` or a reference this decoder does not understand is rejected,
// because XML requires every `&` to start a valid reference.
export function unescapeXml(str: string): string {
  if (/&(?!(?:#x[0-9a-fA-F]+|#[0-9]+|lt|gt|quot|apos|amp);)/.test(str)) {
    throw new MalformedXmlError("Invalid XML character reference");
  }
  return str.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|lt|gt|quot|apos|amp);/g, (_, ref: string) =>
    ref.startsWith("#") ? decodeCharacterReference(ref) : XML_ENTITIES[ref],
  );
}

export function parseQueryString(body: string): Record<string, string> {
  const params = new URLSearchParams(body);
  const result: Record<string, string> = {};
  for (const [key, value] of params) {
    result[key] = value;
  }
  return result;
}

// AWS validates request members together and reports every failed constraint
// in one message, for example "1 validation error detected: Value null at
// 'roleArn' failed to satisfy constraint: Member must not be null".
export function validationErrorMessage(failures: string[]): string {
  const count = failures.length === 1 ? "1 validation error" : `${failures.length} validation errors`;
  return `${count} detected: ${failures.join("; ")}`;
}

// Records a required-member or length failure. Sensitive members and binary
// blobs are reported without their value, as AWS does.
export function checkMemberLength(
  failures: string[],
  member: string,
  value: string | Buffer | undefined,
  min: number,
  max: number,
  sensitive = false,
): void {
  if (value === undefined) {
    failures.push(`Value null at '${member}' failed to satisfy constraint: Member must not be null`);
    return;
  }
  const subject = sensitive || typeof value !== "string" ? `Value at '${member}'` : `Value '${value}' at '${member}'`;
  if (value.length < min) {
    failures.push(`${subject} failed to satisfy constraint: Member must have length greater than or equal to ${min}`);
  } else if (value.length > max) {
    failures.push(`${subject} failed to satisfy constraint: Member must have length less than or equal to ${max}`);
  }
}
