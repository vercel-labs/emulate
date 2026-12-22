import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { connect, type Socket, type AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import type { IncomingMessage } from "node:http";
import { serve } from "../http.js";
import { createServer } from "../server.js";
import type { ServicePlugin } from "../plugin.js";
import { acceptWebSocket, type WebSocketConnection } from "../websocket.js";

/** The key the handshake signs, from RFC 6455 section 1.3. */
const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const KEY = "dGhlIHNhbXBsZSBub25jZQ==";

/** The handshake request a client sends for a path. */
function handshake(path: string): string {
  return [
    `GET ${path} HTTP/1.1`,
    "Host: 127.0.0.1",
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Key: ${KEY}`,
    "Sec-WebSocket-Version: 13",
    "",
    "",
  ].join("\r\n");
}

/** A masked client frame with the given opcode, finish bit, and payload. */
function frameOf(payload: Buffer, opcode: number, fin = true): Buffer {
  const mask = Buffer.from([0x11, 0x22, 0x33, 0x44]);
  const header = payload.length < 126 ? 2 : payload.length < 65536 ? 4 : 10;
  const frame = Buffer.alloc(header + 4 + payload.length);
  frame[0] = (fin ? 0x80 : 0) | opcode;
  if (payload.length < 126) {
    frame[1] = 0x80 | payload.length;
  } else if (payload.length < 65536) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(payload.length, 2);
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  mask.copy(frame, header);
  for (let index = 0; index < payload.length; index += 1) {
    frame[header + 4 + index] = payload[index]! ^ mask[index % 4]!;
  }
  return frame;
}

/** A client frame: masked, with the payload length in the shortest form that fits. */
function clientFrame(text: string, opcode = 0x1): Buffer {
  const payload = Buffer.from(text, "utf8");
  const mask = Buffer.from([0x11, 0x22, 0x33, 0x44]);
  const header = payload.length < 126 ? 2 : payload.length < 65536 ? 4 : 10;
  const frame = Buffer.alloc(header + 4 + payload.length);
  frame[0] = 0x80 | opcode;
  if (payload.length < 126) {
    frame[1] = 0x80 | payload.length;
  } else if (payload.length < 65536) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(payload.length, 2);
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  mask.copy(frame, header);
  for (let index = 0; index < payload.length; index += 1) {
    frame[header + 4 + index] = payload[index]! ^ mask[index % 4]!;
  }
  return frame;
}

/** Reads the frames a server sends after its handshake response: its text messages and close codes. */
function serverFrames(socket: Socket): { messages: string[]; closeCodes: number[]; handshake: () => string } {
  const messages: string[] = [];
  const closeCodes: number[] = [];
  let pending: Buffer = Buffer.alloc(0);
  let opened = false;
  let handshakeText = "";
  socket.on("data", (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    if (!opened) {
      const end = pending.indexOf("\r\n\r\n");
      if (end === -1) return;
      handshakeText = pending.subarray(0, end).toString("utf8");
      pending = pending.subarray(end + 4);
      opened = true;
    }
    for (;;) {
      if (pending.length < 2) return;
      const opcode = pending[0]! & 0x0f;
      let length = pending[1]! & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (pending.length < 4) return;
        length = pending.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (pending.length < 10) return;
        length = Number(pending.readBigUInt64BE(2));
        offset = 10;
      }
      if (pending.length < offset + length) return;
      const payload = pending.subarray(offset, offset + length);
      pending = pending.subarray(offset + length);
      if (opcode === 0x1) messages.push(payload.toString("utf8"));
      if (opcode === 0x8) closeCodes.push(payload.length >= 2 ? payload.readUInt16BE(0) : 1005);
    }
  });
  return { messages, closeCodes, handshake: () => handshakeText };
}

async function connectTo(server: ReturnType<typeof serve>): Promise<Socket> {
  if (!server.listening) await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const socket = connect(port, "127.0.0.1");
  await once(socket, "connect");
  return socket;
}

async function until(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 400 && !check(); attempt += 1) await new Promise((r) => setTimeout(r, 5));
  expect(check()).toBe(true);
}

async function closeServer(server: ReturnType<typeof serve>, sockets: Socket[] = []): Promise<void> {
  for (const socket of sockets) socket.destroy();
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

function pluginWith(upgrade: NonNullable<ServicePlugin["upgrade"]>): ServicePlugin {
  return { name: "test", register() {}, upgrade };
}

describe("WebSocket transport", () => {
  it("accepts a handshake and echoes text messages of every payload length", async () => {
    const connections: WebSocketConnection[] = [];
    const sockets: Socket[] = [];
    const server = serve({
      fetch: () => new Response("http"),
      port: 0,
      upgrade: (request: IncomingMessage, socket: Duplex) => {
        expect((request.url ?? "").split("?")[0]).toBe("/v1/responses");
        const connection = acceptWebSocket(request, socket);
        if (!connection) return;
        connections.push(connection);
        connection.onMessage((text) => connection.send(`echo:${text}`));
      },
    });
    try {
      const socket = await connectTo(server);
      sockets.push(socket);
      const received = serverFrames(socket);
      socket.write(handshake("/v1/responses"));
      await until(() => connections.length === 1 && received.handshake() !== "");
      const expected = createHash("sha1").update(`${KEY}${GUID}`).digest("base64");
      expect(received.handshake()).toContain("HTTP/1.1 101 Switching Protocols");
      expect(received.handshake()).toContain(`Sec-WebSocket-Accept: ${expected}`);

      const wide = "x".repeat(70000);
      socket.write(clientFrame("hi"));
      socket.write(clientFrame(wide));
      await until(() => received.messages.length === 2);
      expect(received.messages[0]).toBe("echo:hi");
      expect(received.messages[1]).toBe(`echo:${wide}`);

      // A ping comes back as a pong, and the connection keeps carrying messages after it.
      socket.write(clientFrame("", 0x9));
      socket.write(clientFrame("after-ping"));
      await until(() => received.messages.length === 3);
      expect(received.messages[2]).toBe("echo:after-ping");

      socket.write(clientFrame("", 0x8));
      await until(() => received.closeCodes.length === 1);
      expect(received.closeCodes).toEqual([1000]);
    } finally {
      await closeServer(server, sockets);
    }
  });

  it("refuses a path the plugin does not serve, and every upgrade when it has no handler", async () => {
    const refused = serve({
      fetch: () => new Response("http"),
      port: 0,
      upgrade: (request: IncomingMessage, socket: Duplex) => {
        if ((request.url ?? "").split("?")[0] === "/v1/responses") acceptWebSocket(request, socket);
        else socket.end("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      },
    });
    const plain = serve({ fetch: () => new Response("http"), port: 0 });
    const sockets: Socket[] = [];
    try {
      const answers: string[] = [];
      for (const server of [refused, plain]) {
        const socket = await connectTo(server);
        sockets.push(socket);
        let received = "";
        socket.on("data", (chunk: Buffer) => (received += chunk.toString("utf8")));
        socket.write(handshake("/v1/other"));
        await until(() => received.includes("\r\n"));
        answers.push(received.split("\r\n")[0] ?? "");
        socket.destroy();
      }
      expect(answers).toEqual(["HTTP/1.1 404 Not Found", "HTTP/1.1 404 Not Found"]);
    } finally {
      await closeServer(refused, sockets);
      await closeServer(plain);
    }
  });

  it("reads a message the client sent in the same packet as its handshake", async () => {
    const server = serve({
      fetch: () => new Response("http"),
      port: 0,
      upgrade: (request: IncomingMessage, socket: Duplex, head: Buffer) => {
        const connection = acceptWebSocket(request, socket, head);
        connection?.onMessage((text) => connection.send(`echo:${text}`));
      },
    });
    const sockets: Socket[] = [];
    try {
      const socket = await connectTo(server);
      sockets.push(socket);
      const received = serverFrames(socket);
      socket.write(Buffer.concat([Buffer.from(handshake("/v1/responses"), "utf8"), clientFrame("early")]));
      await until(() => received.messages.length === 1);
      expect(received.messages).toEqual(["echo:early"]);
    } finally {
      await closeServer(server, sockets);
    }
  });

  it("closes an open connection when the server closes", async () => {
    const server = serve({
      fetch: () => new Response("http"),
      port: 0,
      upgrade: (request: IncomingMessage, socket: Duplex, head: Buffer) => {
        acceptWebSocket(request, socket, head);
      },
    });
    const socket = await connectTo(server);
    const received = serverFrames(socket);
    socket.write(handshake("/v1/responses"));
    await until(() => received.handshake() !== "");

    const ended = new Promise<void>((resolve) => socket.on("close", () => resolve()));
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    const raced = await Promise.race([
      Promise.all([ended, closed]).then(() => "closed" as const),
      new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 2000)),
    ]);
    expect(raced).toBe("closed");
    socket.destroy();
    await closeServer(server);
  });

  it("closes a message that arrives in too many fragments", async () => {
    const messages: string[] = [];
    const server = serve({
      fetch: () => new Response("http"),
      port: 0,
      upgrade: (request: IncomingMessage, socket: Duplex, head: Buffer) => {
        const connection = acceptWebSocket(request, socket, head);
        connection?.onMessage((text) => messages.push(text));
      },
    });
    const sockets: Socket[] = [];
    try {
      const socket = await connectTo(server);
      sockets.push(socket);
      const received = serverFrames(socket);
      socket.write(handshake("/v1/responses"));
      await until(() => received.handshake() !== "");

      // An opening text frame, a flood of empty continuations, and the frame that would finish the message.
      const frames = [frameOf(Buffer.from("hi"), 0x1, false)];
      for (let index = 0; index < 2000; index += 1) frames.push(frameOf(Buffer.alloc(0), 0x0, false));
      frames.push(frameOf(Buffer.alloc(0), 0x0, true));
      socket.write(Buffer.concat(frames));

      await until(() => received.closeCodes.length === 1);
      expect(received.closeCodes).toEqual([1009]);
      expect(messages).toEqual([]);
    } finally {
      await closeServer(server, sockets);
    }
  });

  it("stops reading and tears the socket down once the reader stops", async () => {
    const messages: string[] = [];
    const server = serve({
      fetch: () => new Response("http"),
      port: 0,
      upgrade: (request: IncomingMessage, socket: Duplex, head: Buffer) => {
        const connection = acceptWebSocket(request, socket, head);
        connection?.onMessage((text) => messages.push(text));
      },
    });
    const sockets: Socket[] = [];
    try {
      const socket = await connectTo(server);
      sockets.push(socket);
      socket.on("error", () => undefined);
      let closed = false;
      socket.on("close", () => {
        closed = true;
      });
      const received = serverFrames(socket);
      socket.write(handshake("/v1/responses"));
      await until(() => received.handshake() !== "");

      // An unmasked frame breaks the protocol, which stops the reader and closes the connection.
      socket.write(Buffer.from([0x81, 0x02, 0x68, 0x69]));
      await until(() => received.closeCodes.length === 1);
      expect(received.closeCodes).toEqual([1002]);

      // A peer that keeps writing must not keep the connection open or fill the server's buffers.
      for (let index = 0; index < 200; index += 1) socket.write(Buffer.alloc(4096, 0x41));
      await until(() => closed);
      expect(closed).toBe(true);
      expect(messages).toEqual([]);
    } finally {
      await closeServer(server, sockets);
    }
  });

  it("serves the plugin's upgrade through createServer", async () => {
    const paths: string[] = [];
    const { app, upgrade } = createServer(
      pluginWith((request) => {
        paths.push(request.path);
        const connection = request.accept();
        connection?.onMessage((text) => connection.send(text));
      }),
      { port: 0 },
    );
    const server = serve({ fetch: app.fetch, port: 0, upgrade });
    const sockets: Socket[] = [];
    try {
      const socket = await connectTo(server);
      sockets.push(socket);
      const received = serverFrames(socket);
      socket.write(handshake("/v1/responses?stream=true"));
      await until(() => paths.length === 1);
      expect(paths).toEqual(["/v1/responses"]);
      socket.write(clientFrame("hello"));
      await until(() => received.messages.length === 1);
      expect(received.messages).toEqual(["hello"]);
    } finally {
      await closeServer(server, sockets);
    }
  });
});
