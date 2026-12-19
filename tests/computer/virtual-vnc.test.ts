/**
 * End-to-end tests for the pure-Node RFB 3.8 / VNC off-screen virtual display
 * backend using clean transport dependency injection (no global mutable test
 * hooks, no host GUI touched).
 */

import { afterEach, describe, expect, it } from "vitest";
import { Duplex, PassThrough } from "node:stream";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { readPngSize } from "../../src/computer/png.ts";
import { createComputerTools } from "../../src/computer/tools.ts";
import { ComputerVirtualSessionManager, MAX_VIRTUAL_SESSIONS } from "../../src/computer/virtual/manager.ts";
import { vncEncryptChallenge } from "../../src/computer/virtual/rfb-des.ts";
import { isLoopbackHost, type VncTransportFactory } from "../../src/computer/virtual/vnc-client.ts";
import type { CanonicalToolContext, ToolResult } from "../../src/platform/types.ts";

interface RecordedPointer { mask: number; x: number; y: number }
interface RecordedKey { down: boolean; keysym: number }

interface MockVncServer {
  transport: VncTransportFactory;
  pointers: RecordedPointer[];
  keys: RecordedKey[];
  resizeOnlyNextFrame: (w: number, h: number) => void;
  close: () => void;
}

function createDuplexPair(): { client: Duplex; server: Duplex } {
  const c2s = new PassThrough();
  const s2c = new PassThrough();
  const client = new Duplex({
    read() {},
    write(chunk, _enc, cb) { c2s.write(chunk, cb); },
    final(cb) { c2s.end(cb); },
  });
  const server = new Duplex({
    read() {},
    write(chunk, _enc, cb) { s2c.write(chunk, cb); },
    final(cb) { s2c.end(cb); },
  });
  s2c.on("data", chunk => client.push(chunk));
  s2c.on("end", () => client.push(null));
  c2s.on("data", chunk => server.push(chunk));
  c2s.on("end", () => server.push(null));
  return { client, server };
}

function createMockRfbServer(options: { width?: number; height?: number; password?: string; connectDelayMs?: number } = {}): MockVncServer {
  let width = options.width ?? 64;
  let height = options.height ?? 48;
  let pendingResizeOnly: { w: number; h: number } | null = null;
  const pointers: RecordedPointer[] = [];
  const keys: RecordedKey[] = [];
  const sockets = new Set<Duplex>();

  const attachServerSide = (socket: Duplex) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let buf: Buffer = Buffer.alloc(0);
    let state: "version" | "sec-choice" | "vnc-auth" | "client-init" | "ready" = "version";
    const challenge = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);

    socket.write("RFB 003.008\n", "ascii");

    const consume = (n: number): Buffer | null => {
      if (buf.length < n) return null;
      const out = Buffer.from(buf.subarray(0, n));
      buf = Buffer.from(buf.subarray(n));
      return out;
    };

    const sendServerInit = () => {
      const name = Buffer.from("Mock Offscreen Desktop", "utf8");
      const init = Buffer.alloc(24 + name.length, 0);
      init.writeUInt16BE(width, 0);
      init.writeUInt16BE(height, 2);
      init[4] = 32; init[5] = 24; init[6] = 0; init[7] = 1;
      init.writeUInt16BE(255, 8); init.writeUInt16BE(255, 10); init.writeUInt16BE(255, 12);
      init[14] = 0; init[15] = 8; init[16] = 16;
      init.writeUInt32BE(name.length, 20);
      name.copy(init, 24);
      socket.write(init);
    };

    const sendFrame = () => {
      if (pendingResizeOnly !== null) {
        // Send ONLY a DesktopSize pseudo-rectangle (no pixel rect!), verifying the client re-requests pixels!
        width = pendingResizeOnly.w;
        height = pendingResizeOnly.h;
        pendingResizeOnly = null;
        const header = Buffer.alloc(4);
        header[0] = 0;
        header.writeUInt16BE(1, 2);
        const resizeRect = Buffer.alloc(12);
        resizeRect.writeUInt16BE(0, 0);
        resizeRect.writeUInt16BE(0, 2);
        resizeRect.writeUInt16BE(width, 4);
        resizeRect.writeUInt16BE(height, 6);
        resizeRect.writeInt32BE(-223, 8);
        socket.write(Buffer.concat([header, resizeRect]));
        return;
      }
      const header = Buffer.alloc(4);
      header[0] = 0;
      header.writeUInt16BE(1, 2);
      const rawHdr = Buffer.alloc(12);
      rawHdr.writeUInt16BE(0, 0);
      rawHdr.writeUInt16BE(0, 2);
      rawHdr.writeUInt16BE(width, 4);
      rawHdr.writeUInt16BE(height, 6);
      rawHdr.writeInt32BE(0, 8);
      const pixels = Buffer.alloc(width * height * 4);
      for (let i = 0; i < width * height; i++) {
        pixels[i * 4] = 0x22;
        pixels[i * 4 + 1] = 0x88;
        pixels[i * 4 + 2] = 0xcc;
        pixels[i * 4 + 3] = 0xff;
      }
      socket.write(Buffer.concat([header, rawHdr, pixels]));
    };

    const process = () => {
      while (true) {
        if (state === "version") {
          const v = consume(12);
          if (!v) return;
          socket.write(Buffer.from([1, options.password ? 2 : 1]));
          state = "sec-choice";
        } else if (state === "sec-choice") {
          const choice = consume(1);
          if (!choice) return;
          if (choice[0] === 2) {
            socket.write(challenge);
            state = "vnc-auth";
          } else {
            socket.write(Buffer.alloc(4, 0));
            state = "client-init";
          }
        } else if (state === "vnc-auth") {
          const response = consume(16);
          if (!response) return;
          const expected = vncEncryptChallenge(options.password ?? "", challenge);
          if (response.equals(expected)) {
            socket.write(Buffer.alloc(4, 0));
            state = "client-init";
          } else {
            const reason = Buffer.from("invalid password", "utf8");
            const fail = Buffer.alloc(8 + reason.length);
            fail.writeUInt32BE(1, 0);
            fail.writeUInt32BE(reason.length, 4);
            reason.copy(fail, 8);
            socket.write(fail);
            socket.end();
            return;
          }
        } else if (state === "client-init") {
          const init = consume(1);
          if (!init) return;
          sendServerInit();
          state = "ready";
        } else {
          if (buf.length < 1) return;
          const msgType = buf[0]!;
          if (msgType === 0) {
            if (!consume(20)) return;
          } else if (msgType === 2) {
            if (buf.length < 4) return;
            const count = buf.readUInt16BE(2);
            if (!consume(4 + count * 4)) return;
          } else if (msgType === 3) {
            if (!consume(10)) return;
            sendFrame();
          } else if (msgType === 4) {
            const msg = consume(8);
            if (!msg) return;
            keys.push({ down: msg[1] !== 0, keysym: msg.readUInt32BE(4) });
          } else if (msgType === 5) {
            const msg = consume(6);
            if (!msg) return;
            pointers.push({ mask: msg[1]!, x: msg.readUInt16BE(2), y: msg.readUInt16BE(4) });
          } else {
            return;
          }
        }
      }
    };

    socket.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      process();
    });
  };

  const transport: VncTransportFactory = async () => {
    if (options.connectDelayMs) await new Promise(r => setTimeout(r, options.connectDelayMs));
    const pair = createDuplexPair();
    attachServerSide(pair.server);
    return pair.client;
  };

  return {
    transport,
    pointers,
    keys,
    resizeOnlyNextFrame(w: number, h: number) { pendingResizeOnly = { w, h }; },
    close() {
      for (const s of sockets) s.destroy();
    },
  };
}

/** Decode first pixel RGBA from our uncompressed IDAT PNG to prove DesktopSize re-fetched real pixels (not blank black). */
function readFirstPngPixel(png: Buffer): [number, number, number, number] {
  let offset = 8;
  while (offset < png.length) {
    const len = png.readUInt32BE(offset);
    const type = png.subarray(offset + 4, offset + 8).toString("ascii");
    if (type === "IDAT") {
      const raw = inflateSync(png.subarray(offset + 8, offset + 8 + len));
      // byte 0 is filter byte (0), bytes 1..4 are first pixel RGBA
      return [raw[1]!, raw[2]!, raw[3]!, raw[4]!];
    }
    offset += 12 + len;
  }
  throw new Error("no IDAT chunk found");
}

const tempDirs: string[] = [];
const managers: ComputerVirtualSessionManager[] = [];
const servers: MockVncServer[] = [];

function makeWorktree(): string {
  const dir = mkdtempSync(join(tmpdir(), "rolebox-vnc-test-"));
  tempDirs.push(dir);
  return dir;
}

function makeContext(worktree: string, sessionID = "session-vnc"): CanonicalToolContext {
  return {
    sessionID,
    messageID: "message-vnc",
    agent: "agent-vnc",
    directory: worktree,
    worktree,
    abort: new AbortController().signal,
    metadata() {},
    async ask() {},
  };
}

function structured(result: ToolResult): Exclude<ToolResult, string> {
  if (typeof result === "string") throw new Error(`expected structured result, got: ${result}`);
  return result;
}

afterEach(() => {
  while (managers.length > 0) managers.pop()!.stopAll();
  while (servers.length > 0) servers.pop()!.close();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("computer_virtual VNC/RFB off-screen sessions", () => {
  it("runs screenshot, screenshot_id mapping, click, move, drag, scroll, type, key, DesktopSize re-fetch and stop off-screen", async () => {
    const server = createMockRfbServer({ width: 80, height: 60 });
    servers.push(server);
    const manager = new ComputerVirtualSessionManager({ vncTransport: server.transport });
    managers.push(manager);
    const worktree = makeWorktree();
    const ctx = makeContext(worktree);
    const tools = createComputerTools({ virtualSessions: manager });

    const started = structured(await tools.computer_virtual!.execute(
      { action: "start", kind: "vnc", host: "127.0.0.1", port: 5901, name: "offscreen-1" },
      ctx,
    ));
    const sessionId = started.metadata!.session_id as string;
    expect(sessionId).toBeTruthy();
    expect(started.metadata).toMatchObject({ kind: "vnc", width: 80, height: 60, open: true });

    const displays = structured(await tools.computer_displays!.execute({ session_id: sessionId }, ctx));
    expect(JSON.parse(displays.output)).toEqual([
      { id: 0, x: 0, y: 0, width: 80, height: 60, scale: 1, primary: true, name: "Mock Offscreen Desktop" },
    ]);

    const shot = structured(await tools.computer_screenshot!.execute({ session_id: sessionId }, ctx));
    const pngBytes = readFileSync(shot.metadata!.path as string);
    expect(readPngSize(pngBytes)).toEqual({ width: 80, height: 60 });
    expect(readFirstPngPixel(pngBytes)).toEqual([0x22, 0x88, 0xcc, 0xff]);
    const screenshotId = shot.metadata!.screenshot_id as string;

    // screenshot_id auto-resolves virtual session_id
    const clicked = structured(await tools.computer_click!.execute({ screenshot_id: screenshotId, x: 25, y: 15, button: "left", clicks: 1, observe: false }, ctx));
    expect(clicked.metadata).toMatchObject({ driver: "vnc", session_id: sessionId, effective_delivery: "virtual" });
    expect(server.pointers).toContainEqual({ mask: 1, x: 25, y: 15 });

    await tools.computer_move!.execute({ session_id: sessionId, x: 40, y: 30, observe: false }, ctx);
    await tools.computer_scroll!.execute({ session_id: sessionId, direction: "down", amount: 2, observe: false }, ctx);
    expect(server.pointers).toContainEqual({ mask: 1 << 4, x: 40, y: 30 });

    await tools.computer_drag!.execute({ session_id: sessionId, from_x: 5, from_y: 5, to_x: 35, to_y: 25, duration_ms: 100, observe: false }, ctx);
    expect(server.pointers).toContainEqual({ mask: 1, x: 35, y: 25 });

    await tools.computer_type!.execute({ session_id: sessionId, text: "Ab\n", observe: false }, ctx);
    expect(server.keys).toContainEqual({ down: true, keysym: 0x41 });
    expect(server.keys).toContainEqual({ down: true, keysym: 0xff0d });

    await tools.computer_key!.execute({ session_id: sessionId, keys: ["ctrl", "c"], observe: false }, ctx);
    expect(server.keys).toContainEqual({ down: true, keysym: 0xffe3 });
    expect(server.keys).toContainEqual({ down: true, keysym: 0x63 });

    // DesktopSize-only update MUST re-request real pixels (not return a blank all-zero PNG!)
    server.resizeOnlyNextFrame(64, 48);
    const resizedShot = structured(await tools.computer_screenshot!.execute({ session_id: sessionId }, ctx));
    const resizedPng = readFileSync(resizedShot.metadata!.path as string);
    expect(readPngSize(resizedPng)).toEqual({ width: 64, height: 48 });
    expect(readFirstPngPixel(resizedPng)).toEqual([0x22, 0x88, 0xcc, 0xff]);

    // Old screenshot_id must now be rejected as stale!
    const staleClick = structured(await tools.computer_click!.execute({ screenshot_id: screenshotId, x: 10, y: 10, observe: false }, ctx));
    expect(staleClick.output).toContain("screenshot geometry changed");

    // Eager validation in computer_record rejects window_id on VNC session at start time!
    const badRec = structured(await tools.computer_record!.execute({ action: "start", session_id: sessionId, window_id: 12 }, ctx));
    expect(badRec.output).toContain("Error:");
    expect(badRec.output).toContain("VNC virtual sessions");

    const stopped = structured(await tools.computer_virtual!.execute({ action: "stop", session_id: sessionId }, ctx));
    expect(stopped.metadata).toMatchObject({ session_id: sessionId, open: false });
  });

  it("automatically observes VNC actions with a fresh screenshot and rejects host window_id before observation", async () => {
    const server = createMockRfbServer({ width: 80, height: 60 });
    servers.push(server);
    const manager = new ComputerVirtualSessionManager({ vncTransport: server.transport });
    managers.push(manager);
    const worktree = makeWorktree();
    const ctx = makeContext(worktree);
    const tools = createComputerTools({ virtualSessions: manager });

    const started = structured(await tools.computer_virtual!.execute(
      { action: "start", kind: "vnc", host: "127.0.0.1", port: 5901, name: "observed-vnc" },
      ctx,
    ));
    const sessionId = started.metadata!.session_id as string;

    const clicked = structured(await tools.computer_click!.execute(
      { session_id: sessionId, x: 20, y: 10, button: "left", clicks: 1 },
      ctx,
    ));
    expect(clicked.title).toBe("click");
    expect(clicked.output).toContain("(vnc:");
    expect(clicked.output).toContain("[image: image/png,");
    expect(clicked.metadata).toMatchObject({
      driver: "vnc",
      action: "click",
      session_id: sessionId,
      effective_delivery: "virtual",
      observed: true,
    });
    const observation = clicked.metadata!.observation as Record<string, any>;
    expect(observation).toMatchObject({
      driver: "vnc",
      action: "screenshot",
      session_id: sessionId,
      effective_delivery: "virtual",
      width: 80,
      height: 60,
      target: { default: true },
      screenshot_id: expect.any(String),
    });
    expect(clicked.attachments).toHaveLength(1);
    expect(server.pointers).toContainEqual({ mask: 1, x: 20, y: 10 });

    const rejected = structured(await tools.computer_click!.execute(
      { session_id: sessionId, window_id: 12, x: 5, y: 5 },
      ctx,
    ));
    expect(rejected.output).toContain("do not accept host window_id");
    expect(rejected.metadata).not.toHaveProperty("observed");
    expect(rejected.attachments).toBeUndefined();

    const chained = structured(await tools.computer_click!.execute(
      { screenshot_id: observation.screenshot_id, x: 10, y: 5, button: "left", clicks: 1 },
      ctx,
    ));
    expect(chained.output).not.toMatch(/^Error:/);
    expect(chained.metadata).toMatchObject({
      session_id: sessionId,
      screenshot_id: observation.screenshot_id,
      observed: true,
    });
    expect(server.pointers).toContainEqual({ mask: 1, x: 10, y: 5 });

    await tools.computer_virtual!.execute({ action: "stop", session_id: sessionId }, ctx);
  });

  it("authenticates via password_env only (never accepts plaintext password) and validates arguments strictly", async () => {
    const server = createMockRfbServer({ width: 32, height: 32, password: "s3cr3t!" });
    servers.push(server);
    const manager = new ComputerVirtualSessionManager({ vncTransport: server.transport });
    managers.push(manager);
    const worktree = makeWorktree();
    const ctx = makeContext(worktree);
    const tools = createComputerTools({ virtualSessions: manager });

    // Strict per-action/kind validation rejects irrelevant args (width on vnc, host on list)
    const badVncArg = structured(await tools.computer_virtual!.execute(
      { action: "start", kind: "vnc", host: "127.0.0.1", width: 1280 },
      ctx,
    ));
    expect(badVncArg.output).toContain("Error: unsupported argument(s)");
    expect(badVncArg.output).toContain("width");

    const badListArg = structured(await tools.computer_virtual!.execute(
      { action: "list", host: "127.0.0.1" },
      ctx,
    ));
    expect(badListArg.output).toContain("Error: unsupported argument(s)");

    // stop dry_run validates session ownership consistently!
    const badStopDry = structured(await tools.computer_virtual!.execute(
      { action: "stop", session_id: "does-not-exist", dry_run: true },
      ctx,
    ));
    expect(badStopDry.output).toContain("Error:");

    // password_env authenticates cleanly without leaking secret
    process.env.ROLEBOX_TEST_VNC_PASS = "s3cr3t!";
    try {
      const dry = structured(await tools.computer_virtual!.execute(
        { action: "start", kind: "vnc", host: "127.0.0.1", port: 5901, password_env: "ROLEBOX_TEST_VNC_PASS", dry_run: true },
        ctx,
      ));
      expect(dry.output).not.toContain("s3cr3t!");
      expect(JSON.parse(dry.output)).toMatchObject({ has_password: true, password_env: "ROLEBOX_TEST_VNC_PASS" });

      const ok = structured(await tools.computer_virtual!.execute(
        { action: "start", kind: "vnc", host: "127.0.0.1", port: 5901, password_env: "ROLEBOX_TEST_VNC_PASS" },
        ctx,
      ));
      expect(ok.metadata).toMatchObject({ kind: "vnc", open: true });
      expect(ok.output).not.toContain("s3cr3t!");
    } finally {
      delete process.env.ROLEBOX_TEST_VNC_PASS;
    }
  });

  it("enforces strict loopback validation and concurrent MAX_VIRTUAL_SESSIONS reservation", async () => {
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("::1")).toBe(true);
    expect(isLoopbackHost("[::1]")).toBe(true);
    expect(isLoopbackHost("0:0:0:0:0:0:0:1")).toBe(true);
    expect(isLoopbackHost("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackHost("127.999.999.999")).toBe(false);
    expect(isLoopbackHost("192.0.2.10")).toBe(false);

    const server = createMockRfbServer({ width: 32, height: 32, connectDelayMs: 40 });
    servers.push(server);
    const manager = new ComputerVirtualSessionManager({ vncTransport: server.transport });
    managers.push(manager);
    const owner = { sessionID: "concurrent", worktree: makeWorktree() };

    const attempts = await Promise.allSettled(
      Array.from({ length: MAX_VIRTUAL_SESSIONS + 2 }, () => manager.start(owner, { kind: "vnc", host: "127.0.0.1", port: 5901 })),
    );
    const succeeded = attempts.filter(a => a.status === "fulfilled");
    const rejected = attempts.filter(a => a.status === "rejected");
    expect(succeeded).toHaveLength(MAX_VIRTUAL_SESSIONS);
    expect(rejected).toHaveLength(2);
    expect(manager.activeCount(owner)).toBe(MAX_VIRTUAL_SESSIONS);
  });
});
