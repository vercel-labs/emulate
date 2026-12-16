import { createHash } from "node:crypto";
import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

/** The key the WebSocket handshake signs, from RFC 6455 section 1.3. */
const HANDSHAKE_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/** Frame opcodes the server reads and writes, from RFC 6455 section 5.2. */
const OPCODE = {
  continuation: 0x0,
  text: 0x1,
  binary: 0x2,
  close: 0x8,
  ping: 0x9,
  pong: 0xa,
} as const;

const CLOSE_NORMAL = 1000;
const CLOSE_PROTOCOL_ERROR = 1002;
const CLOSE_UNSUPPORTED_DATA = 1003;
const CLOSE_TOO_LARGE = 1009;

/** The largest message the server accepts before closing the connection, in bytes. */
const MAX_MESSAGE_BYTES = 32 * 1024 * 1024;

/** A WebSocket the server accepted: text messages in, text messages out. */
export interface WebSocketConnection {
  /** Sends one text message. Messages sent after the connection closes are dropped. */
  send(text: string): void;
  /** Closes the connection, with a code and reason the client receives. */
  close(code?: number, reason?: string): void;
  /** Runs for each complete text message. A binary message closes the connection. */
  onMessage(handler: (text: string) => void): void;
  /** Runs once when either side closes the connection. */
  onClose(handler: () => void): void;
  readonly open: boolean;
}

/**
 * A client's upgrade request, handed to the plugin that serves its path. The handshake completes only when the plugin
 * accepts, so a plugin refuses a path it does not serve without the client seeing a WebSocket.
 */
export interface WebSocketUpgrade {
  /** The request path, without its query string. */
  readonly path: string;
  /** The headers the client upgraded with, including its authorization. */
  readonly headers: IncomingHttpHeaders;
  /** Completes the handshake. Returns undefined when the request is not a valid WebSocket upgrade. */
  accept(): WebSocketConnection | undefined;
  /** Refuses the upgrade with an HTTP status and an empty body. */
  refuse(status: number): void;
}

function headerValue(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
}

/** Whether a request asks for a WebSocket upgrade this server can complete: version 13 with a key to sign. */
export function isWebSocketUpgrade(headers: IncomingHttpHeaders): boolean {
  const upgrade = headerValue(headers, "upgrade");
  const key = headerValue(headers, "sec-websocket-key");
  const version = headerValue(headers, "sec-websocket-version");
  return upgrade?.toLowerCase() === "websocket" && typeof key === "string" && key.length > 0 && version === "13";
}

function acceptKey(key: string): string {
  return createHash("sha1").update(`${key}${HANDSHAKE_GUID}`).digest("base64");
}

/** A close frame's payload: a two-byte code, then a UTF-8 reason. */
function closePayload(code: number, reason: string): Buffer {
  const text = Buffer.from(reason, "utf8");
  const payload = Buffer.allocUnsafe(2 + text.length);
  payload.writeUInt16BE(code, 0);
  text.copy(payload, 2);
  return payload;
}

/** One frame the server sends: fin set, an opcode, and the payload length in the shortest form that fits. */
function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  const headerLength = length < 126 ? 2 : length < 65536 ? 4 : 10;
  const frame = Buffer.allocUnsafe(headerLength + length);
  frame[0] = 0x80 | opcode;
  if (length < 126) {
    frame[1] = length;
  } else if (length < 65536) {
    frame[1] = 126;
    frame.writeUInt16BE(length, 2);
  } else {
    frame[1] = 127;
    frame.writeBigUInt64BE(BigInt(length), 2);
  }
  payload.copy(frame, headerLength);
  return frame;
}

interface FrameHandlers {
  /** Writes a frame the server controls, such as a pong or a close. */
  write(opcode: number, payload: Buffer): void;
  message(text: string): void;
  /** Ends the connection once, carrying the code the server closes with. */
  end(code: number): void;
}

/**
 * Reads frames off a socket and reassembles messages. Clients mask their frames and the server never does, which is the
 * whole of the difference RFC 6455 draws between the two directions.
 */
function frameReader(handlers: FrameHandlers) {
  let pending: Buffer = Buffer.alloc(0);
  let partial: Buffer[] = [];
  let inMessage = false;

  const consume = (): void => {
    while (pending.length >= 2) {
      const first = pending[0]!;
      const second = pending[1]!;
      const fin = (first & 0x80) !== 0;
      const opcode = first & 0x0f;
      let length = second & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (pending.length < 4) return;
        length = pending.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (pending.length < 10) return;
        const wide = pending.readBigUInt64BE(2);
        if (wide > BigInt(MAX_MESSAGE_BYTES)) {
          handlers.end(CLOSE_TOO_LARGE);
          return;
        }
        length = Number(wide);
        offset = 10;
      }
      // A client frame that is not masked breaks the protocol, and a zero-byte message still carries a mask.
      if ((second & 0x80) === 0) {
        handlers.end(CLOSE_PROTOCOL_ERROR);
        return;
      }
      if (length > MAX_MESSAGE_BYTES) {
        handlers.end(CLOSE_TOO_LARGE);
        return;
      }
      if (pending.length < offset + 4 + length) return;
      const mask = pending.subarray(offset, offset + 4);
      const payload = Buffer.from(pending.subarray(offset + 4, offset + 4 + length));
      for (let index = 0; index < payload.length; index += 1) payload[index]! ^= mask[index % 4]!;
      pending = pending.subarray(offset + 4 + length);

      if (opcode === OPCODE.close) {
        // The server's close frame echoes the code the client sent, or a normal close when it sent none.
        handlers.end(payload.length >= 2 ? payload.readUInt16BE(0) : CLOSE_NORMAL);
        return;
      }
      if (opcode === OPCODE.ping) {
        handlers.write(OPCODE.pong, payload);
        continue;
      }
      if (opcode === OPCODE.pong) continue;
      if (opcode === OPCODE.binary) {
        handlers.end(CLOSE_UNSUPPORTED_DATA);
        return;
      }
      if (opcode === OPCODE.text) {
        if (inMessage) {
          handlers.end(CLOSE_PROTOCOL_ERROR);
          return;
        }
        if (fin) {
          handlers.message(payload.toString("utf8"));
          continue;
        }
        inMessage = true;
        partial = [payload];
        continue;
      }
      if (opcode === OPCODE.continuation) {
        if (!inMessage) {
          handlers.end(CLOSE_PROTOCOL_ERROR);
          return;
        }
        partial.push(payload);
        const total = partial.reduce((sum, chunk) => sum + chunk.length, 0);
        if (total > MAX_MESSAGE_BYTES) {
          handlers.end(CLOSE_TOO_LARGE);
          return;
        }
        if (!fin) continue;
        const whole = Buffer.concat(partial);
        partial = [];
        inMessage = false;
        handlers.message(whole.toString("utf8"));
        continue;
      }
      handlers.end(CLOSE_PROTOCOL_ERROR);
      return;
    }
  };

  return {
    push(chunk: Buffer): void {
      pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
      consume();
    },
  };
}

/**
 * Completes the WebSocket handshake on an upgraded socket and returns the connection. Returns undefined when the
 * request is not a valid upgrade, in which case the caller answers with an HTTP error.
 */
export function acceptWebSocket(
  request: IncomingMessage,
  socket: Duplex,
  head?: Buffer,
): WebSocketConnection | undefined {
  const key = headerValue(request.headers, "sec-websocket-key");
  if (key === undefined || !isWebSocketUpgrade(request.headers)) return undefined;

  const messages: Array<(text: string) => void> = [];
  const closes: Array<() => void> = [];
  /** Messages that arrived before a handler was subscribed, such as one that came with the handshake. */
  const early: string[] = [];
  let open = true;

  const write = (opcode: number, payload: Buffer): void => {
    if (open) socket.write(encodeFrame(opcode, payload));
  };

  const end = (code: number): void => {
    if (!open) return;
    write(OPCODE.close, closePayload(code, ""));
    open = false;
    for (const handler of closes) handler();
    socket.end();
  };

  socket.on("error", () => end(CLOSE_NORMAL));
  socket.on("close", () => end(CLOSE_NORMAL));
  socket.on("end", () => end(CLOSE_NORMAL));

  const reader = frameReader({
    write,
    end,
    message(text) {
      if (messages.length === 0) {
        early.push(text);
        return;
      }
      for (const handler of messages) handler(text);
    },
  });

  // The response carries no Sec-WebSocket-Extensions header, so the client sends uncompressed frames.
  socket.write(
    [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${acceptKey(key)}`,
      "",
      "",
    ].join("\r\n"),
  );
  socket.on("data", (chunk: Buffer) => reader.push(chunk));
  // Bytes the client sent in the same packet as its handshake arrive with the upgrade, not on the socket.
  if (head !== undefined && head.length > 0) reader.push(head);

  return {
    get open() {
      return open;
    },
    send(text: string) {
      write(OPCODE.text, Buffer.from(text, "utf8"));
    },
    close(code = CLOSE_NORMAL, reason = "") {
      if (!open) return;
      write(OPCODE.close, closePayload(code, reason));
      open = false;
      for (const handler of closes) handler();
      socket.end();
    },
    onMessage(handler) {
      messages.push(handler);
      while (early.length > 0) handler(early.shift() as string);
    },
    onClose(handler) {
      closes.push(handler);
    },
  };
}
