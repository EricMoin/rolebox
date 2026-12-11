/**
 * Pure-Node RFB 3.3 / 3.7 / 3.8 (RFC 6143) VNC client for off-screen virtual
 * desktop operation without touching the host mouse, keyboard or focus.
 *
 * Supports Security Types 1 (None) and 2 (VNC Authentication), Raw, CopyRect
 * and DesktopSize encodings, full pointer gestures (click, double-click, move,
 * scroll, drag), Unicode keyboard input, and async private PNG capture.
 */

import { constants, open } from "node:fs/promises";
import { createConnection, isIP, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import type { ComputerCaptureGeometry, ComputerDisplay, ComputerRegion } from "../../platform/system/types.ts";
import { encodeRgbaPngAsync } from "./png-encode.ts";
import { vncEncryptChallenge } from "./rfb-des.ts";
import { charToKeysym, resolveRfbKeyCombo } from "./rfb-keysym.ts";

const RFB_ENCODING_RAW = 0;
const RFB_ENCODING_COPYRECT = 1;
const RFB_ENCODING_DESKTOP_SIZE = -223;

const MAX_REASON_BYTES = 4096;
const MAX_SERVER_NAME_BYTES = 4096;
const MAX_SERVER_NAME_DRAIN_BYTES = 64 * 1024;
const MAX_CUT_TEXT_BYTES = 1024 * 1024;
const MAX_FRAMEBUFFER_DIM = 8192;
const MAX_FRAMEBUFFER_BYTES = 64 * 1024 * 1024;
const MAX_RECTS_PER_UPDATE = 4096;

const BUTTON_MASKS: Record<"left" | "middle" | "right", number> = {
  left: 1 << 0,
  middle: 1 << 1,
  right: 1 << 2,
};

const SCROLL_MASKS: Record<"up" | "down" | "left" | "right", number> = {
  up: 1 << 3,
  down: 1 << 4,
  left: 1 << 5,
  right: 1 << 6,
};

export type VncTransportFactory = (host: string, port: number, timeoutMs: number, signal?: AbortSignal) => Promise<Duplex>;

export interface VncConnectOptions {
  readonly host: string;
  readonly port: number;
  readonly password?: string;
  readonly allowRemote?: boolean;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  /** Optional stream factory for dependency injection (defaults to TCP socket). */
  readonly transport?: VncTransportFactory;
}

function isIpv4Loopback(ip: string): boolean {
  if (isIP(ip) !== 4) return false;
  const parts = ip.split(".").map(Number);
  return parts.length === 4 && parts[0] === 127 && parts.every(n => Number.isInteger(n) && n >= 0 && n <= 255);
}

function isIpv6Loopback(ip: string): boolean {
  if (isIP(ip) !== 6) return false;
  const lower = ip.toLowerCase();
  if (lower.startsWith("::ffff:")) return isIpv4Loopback(lower.slice(7));
  const halves = lower.split("::");
  if (halves.length > 2) return false;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves[1] ? halves[1].split(":") : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0) return false;
  const groups = [...left, ...Array<string>(missing).fill("0"), ...right];
  if (groups.length !== 8) return false;
  for (let i = 0; i < 7; i++) {
    if (parseInt(groups[i]!, 16) !== 0) return false;
  }
  return parseInt(groups[7]!, 16) === 1;
}

/** Strict loopback check covering `localhost`, valid `127.0.0.0/8`, `::1`, expanded IPv6 loopback, and IPv4-mapped IPv6 loopback. */
export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (normalized === "localhost") return true;
  return isIpv4Loopback(normalized) || isIpv6Loopback(normalized);
}

function remainingMs(deadline: number, totalTimeoutMs: number): number {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error(`VNC operation exceeded total deadline of ${totalTimeoutMs}ms`);
  return remaining;
}

function assertValidFramebufferSize(width: number, height: number): void {
  if (width <= 0 || height <= 0 || width > MAX_FRAMEBUFFER_DIM || height > MAX_FRAMEBUFFER_DIM) {
    throw new Error(`VNC server reported invalid framebuffer dimensions ${width}x${height} (maximum ${MAX_FRAMEBUFFER_DIM}x${MAX_FRAMEBUFFER_DIM})`);
  }
  if (width * height * 4 > MAX_FRAMEBUFFER_BYTES) {
    throw new Error(`VNC framebuffer ${width}x${height} exceeds ${MAX_FRAMEBUFFER_BYTES} byte safety limit`);
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error("VNC operation was cancelled")); return; }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("VNC operation was cancelled"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

class SocketByteReader {
  private chunks: Buffer[] = [];
  private buffered = 0;
  private closedError: Error | null = null;
  private waiter: {
    need: number;
    resolve: (buf: Buffer) => void;
    reject: (err: Error) => void;
    cleanup: () => void;
  } | null = null;

  constructor(private readonly socket: Duplex) {
    socket.on("data", (chunk: Buffer) => {
      this.chunks.push(chunk);
      this.buffered += chunk.byteLength;
      this.flush();
    });
    socket.on("error", err => this.fail(err instanceof Error ? err : new Error(String(err))));
    socket.on("close", () => this.fail(new Error("VNC server closed the connection")));
  }

  private fail(err: Error): void {
    if (this.closedError === null) this.closedError = err;
    if (this.waiter !== null) {
      const waiter = this.waiter;
      this.waiter = null;
      waiter.cleanup();
      waiter.reject(this.closedError);
    }
  }

  private take(n: number): Buffer {
    if (n === 0) return Buffer.alloc(0);
    const merged = this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks, this.buffered);
    const out = Buffer.from(merged.subarray(0, n));
    const rest = merged.subarray(n);
    this.chunks = rest.byteLength > 0 ? [rest] : [];
    this.buffered = rest.byteLength;
    return out;
  }

  private flush(): void {
    if (this.waiter !== null && this.buffered >= this.waiter.need) {
      const waiter = this.waiter;
      this.waiter = null;
      waiter.cleanup();
      waiter.resolve(this.take(waiter.need));
    }
  }

  readExact(n: number, deadline: number, totalTimeoutMs: number, signal?: AbortSignal): Promise<Buffer> {
    if (this.waiter !== null) {
      return Promise.reject(new Error("Concurrent read on VNC stream is not permitted"));
    }
    if (n === 0) return Promise.resolve(Buffer.alloc(0));
    if (this.buffered >= n) return Promise.resolve(this.take(n));
    if (this.closedError !== null) return Promise.reject(this.closedError);
    if (signal?.aborted) return Promise.reject(new Error("VNC operation was cancelled"));
    const timeoutMs = remainingMs(deadline, totalTimeoutMs);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.waiter?.resolve === resolve) this.waiter = null;
        cleanup();
        reject(new Error(`VNC server did not respond within ${totalTimeoutMs}ms`));
      }, timeoutMs);
      const onAbort = () => {
        if (this.waiter?.resolve === resolve) this.waiter = null;
        cleanup();
        reject(new Error("VNC operation was cancelled"));
      };
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiter = { need: n, resolve, reject, cleanup };
    });
  }

  async discardExact(n: number, maxAllowed: number, label: string, deadline: number, totalTimeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (n > maxAllowed) {
      throw new Error(`VNC server sent ${label} of ${n} bytes exceeding safety limit of ${maxAllowed} bytes`);
    }
    let left = n;
    while (left > 0) {
      const step = Math.min(left, 16 * 1024);
      await this.readExact(step, deadline, totalTimeoutMs, signal);
      left -= step;
    }
  }
}

export class VncClient {
  private socket: Duplex;
  private reader: SocketByteReader;
  private width: number;
  private height: number;
  private desktopName: string;
  private framebuffer: Buffer;
  private pointerX = 0;
  private pointerY = 0;
  private closed = false;

  private constructor(
    socket: Duplex,
    reader: SocketByteReader,
    width: number,
    height: number,
    desktopName: string,
    readonly host: string,
    readonly port: number,
  ) {
    this.socket = socket;
    this.reader = reader;
    this.width = width;
    this.height = height;
    this.desktopName = desktopName;
    this.framebuffer = Buffer.alloc(width * height * 4, 0);
    socket.on("close", () => { this.closed = true; });
  }

  static async connect(options: VncConnectOptions): Promise<VncClient> {
    const host = options.host.trim();
    const port = options.port;
    const timeoutMs = options.timeoutMs ?? 15_000;
    const deadline = Date.now() + timeoutMs;
    if (host.length === 0) throw new Error("VNC host must not be empty");
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("VNC port must be an integer from 1 to 65535");
    if (options.allowRemote !== true && !isLoopbackHost(host)) {
      throw new Error(`Refusing non-loopback VNC host "${host}" without allowRemote enabled`);
    }

    const socket: Duplex = options.transport !== undefined
      ? await options.transport(host, port, remainingMs(deadline, timeoutMs), options.signal)
      : await new Promise<Socket>((resolve, reject) => {
          if (options.signal?.aborted) { reject(new Error("VNC connection cancelled")); return; }
          const conn = createConnection({ host, port });
          conn.setNoDelay(true);
          const timer = setTimeout(() => {
            cleanup();
            conn.destroy();
            reject(new Error(`Could not connect to VNC server at ${host}:${port} within ${timeoutMs}ms`));
          }, remainingMs(deadline, timeoutMs));
          const onAbort = () => {
            cleanup();
            conn.destroy();
            reject(new Error("VNC connection cancelled"));
          };
          const onError = (err: Error) => {
            cleanup();
            conn.destroy();
            reject(new Error(`Could not connect to VNC server at ${host}:${port}: ${err.message}`));
          };
          const onConnect = () => {
            cleanup();
            resolve(conn);
          };
          const cleanup = () => {
            clearTimeout(timer);
            options.signal?.removeEventListener("abort", onAbort);
            conn.off("error", onError);
            conn.off("connect", onConnect);
          };
          options.signal?.addEventListener("abort", onAbort, { once: true });
          conn.once("error", onError);
          conn.once("connect", onConnect);
        });

    const reader = new SocketByteReader(socket);
    const readReason = async (maxMs?: number): Promise<string> => {
      const localDeadline = maxMs === undefined ? deadline : Math.min(deadline, Date.now() + maxMs);
      const reasonLen = (await reader.readExact(4, localDeadline, timeoutMs, options.signal)).readUInt32BE(0);
      if (reasonLen > MAX_REASON_BYTES) {
        throw new Error(`VNC server sent an oversized error reason (${reasonLen} bytes)`);
      }
      return (await reader.readExact(reasonLen, localDeadline, timeoutMs, options.signal)).toString("utf8");
    };

    try {
      const versionBuf = await reader.readExact(12, deadline, timeoutMs, options.signal);
      const versionStr = versionBuf.toString("ascii");
      const match = /^RFB (\d{3})\.(\d{3})\n$/.exec(versionStr);
      if (match === null) throw new Error(`Unexpected RFB greeting from ${host}:${port}`);
      const major = Number(match[1]);
      const minor = Number(match[2]);
      if (major < 3) throw new Error(`Unsupported RFB protocol version ${major}.${minor}`);
      const clientMinor = minor >= 8 ? 8 : minor >= 7 ? 7 : 3;
      socket.write(`RFB 003.00${clientMinor}\n`, "ascii");

      let chosenType: number;
      if (clientMinor >= 7) {
        const count = (await reader.readExact(1, deadline, timeoutMs, options.signal))[0]!;
        if (count === 0) {
          throw new Error(`VNC server rejected connection: ${await readReason()}`);
        }
        const types = [...(await reader.readExact(count, deadline, timeoutMs, options.signal))];
        if (options.password !== undefined && options.password.length > 0 && types.includes(2)) {
          chosenType = 2;
        } else if (types.includes(1)) {
          chosenType = 1;
        } else if (types.includes(2)) {
          chosenType = 2;
        } else {
          throw new Error(`VNC server offered unsupported security types [${types.join(", ")}] (supported: None=1, VNC Auth=2)`);
        }
        socket.write(Buffer.from([chosenType]));
      } else {
        chosenType = (await reader.readExact(4, deadline, timeoutMs, options.signal)).readUInt32BE(0);
        if (chosenType === 0) {
          throw new Error(`VNC server rejected connection: ${await readReason()}`);
        }
        if (chosenType !== 1 && chosenType !== 2) {
          throw new Error(`VNC server required unsupported security type ${chosenType} (supported: None=1, VNC Auth=2)`);
        }
      }

      if (chosenType === 2) {
        if (options.password === undefined || options.password.length === 0) {
          throw new Error("VNC server requires authentication (security type 2), but no password was provided");
        }
        const challenge = await reader.readExact(16, deadline, timeoutMs, options.signal);
        socket.write(vncEncryptChallenge(options.password, challenge));
      }

      if (clientMinor >= 8 || chosenType === 2) {
        const result = (await reader.readExact(4, deadline, timeoutMs, options.signal)).readUInt32BE(0);
        if (result !== 0) {
          let detail = "authentication failed";
          if (clientMinor >= 8) {
            try { detail = await readReason(2000); } catch { /* server closed without reason */ }
          }
          throw new Error(`VNC authentication failed: ${detail}`);
        }
      }

      // ClientInit (shared = 1)
      socket.write(Buffer.from([1]));
      const initHeader = await reader.readExact(24, deadline, timeoutMs, options.signal);
      const width = initHeader.readUInt16BE(0);
      const height = initHeader.readUInt16BE(2);
      assertValidFramebufferSize(width, height);
      const nameLength = initHeader.readUInt32BE(20);
      const keepLen = Math.min(nameLength, MAX_SERVER_NAME_BYTES);
      const nameBuf = await reader.readExact(keepLen, deadline, timeoutMs, options.signal);
      if (nameLength > keepLen) {
        await reader.discardExact(nameLength - keepLen, MAX_SERVER_NAME_DRAIN_BYTES, "desktop name", deadline, timeoutMs, options.signal);
      }

      // SetPixelFormat: 32bpp RGBX little-endian -> [R, G, B, pad]
      const setPixelFormat = Buffer.alloc(20, 0);
      setPixelFormat[0] = 0;
      setPixelFormat[4] = 32;
      setPixelFormat[5] = 24;
      setPixelFormat[6] = 0;
      setPixelFormat[7] = 1;
      setPixelFormat.writeUInt16BE(255, 8);
      setPixelFormat.writeUInt16BE(255, 10);
      setPixelFormat.writeUInt16BE(255, 12);
      setPixelFormat[14] = 0;
      setPixelFormat[15] = 8;
      setPixelFormat[16] = 16;
      socket.write(setPixelFormat);

      // SetEncodings: Raw, CopyRect, DesktopSize
      const encodings = [RFB_ENCODING_RAW, RFB_ENCODING_COPYRECT, RFB_ENCODING_DESKTOP_SIZE];
      const setEncodings = Buffer.alloc(4 + encodings.length * 4, 0);
      setEncodings[0] = 2;
      setEncodings.writeUInt16BE(encodings.length, 2);
      for (let i = 0; i < encodings.length; i++) setEncodings.writeInt32BE(encodings[i]!, 4 + i * 4);
      socket.write(setEncodings);

      return new VncClient(socket, reader, width, height, nameBuf.toString("utf8") || `vnc-${host}:${port}`, host, port);
    } catch (error) {
      socket.destroy();
      throw error;
    }
  }

  get isOpen(): boolean {
    return !this.closed && !this.socket.destroyed;
  }

  displays(): ComputerDisplay[] {
    return [{
      id: 0,
      x: 0,
      y: 0,
      width: this.width,
      height: this.height,
      scale: 1,
      primary: true,
      name: this.desktopName,
    }];
  }

  private ensureOpen(): void {
    if (!this.isOpen) throw new Error("VNC session is closed");
  }

  private writePointerEvent(mask: number, x: number, y: number): void {
    this.ensureOpen();
    const clampedX = Math.max(0, Math.min(this.width - 1, Math.round(x)));
    const clampedY = Math.max(0, Math.min(this.height - 1, Math.round(y)));
    this.pointerX = clampedX;
    this.pointerY = clampedY;
    const msg = Buffer.alloc(6);
    msg[0] = 5;
    msg[1] = mask & 0xff;
    msg.writeUInt16BE(clampedX, 2);
    msg.writeUInt16BE(clampedY, 4);
    this.socket.write(msg);
  }

  private writeKeyEvent(down: boolean, keysym: number): void {
    this.ensureOpen();
    const msg = Buffer.alloc(8);
    msg[0] = 4;
    msg[1] = down ? 1 : 0;
    msg.writeUInt32BE(keysym >>> 0, 4);
    this.socket.write(msg);
  }

  private requestFramebufferUpdate(incremental: boolean, x: number, y: number, w: number, h: number): void {
    this.ensureOpen();
    const msg = Buffer.alloc(10);
    msg[0] = 3;
    msg[1] = incremental ? 1 : 0;
    msg.writeUInt16BE(x, 2);
    msg.writeUInt16BE(y, 4);
    msg.writeUInt16BE(w, 6);
    msg.writeUInt16BE(h, 8);
    this.socket.write(msg);
  }

  private async readFramebufferUpdate(
    deadline: number,
    totalTimeoutMs: number,
    signal?: AbortSignal,
  ): Promise<{ resized: boolean; paintedAfterResize: boolean }> {
    while (true) {
      const type = (await this.reader.readExact(1, deadline, totalTimeoutMs, signal))[0]!;
      if (type === 0) {
        const header = await this.reader.readExact(3, deadline, totalTimeoutMs, signal);
        const rectCount = header.readUInt16BE(1);
        if (rectCount > MAX_RECTS_PER_UPDATE) {
          throw new Error(`VNC server sent ${rectCount} rectangles in one update (limit ${MAX_RECTS_PER_UPDATE})`);
        }
        let resized = false;
        let paintedAfterResize = false;
        for (let r = 0; r < rectCount; r++) {
          const rect = await this.reader.readExact(12, deadline, totalTimeoutMs, signal);
          const rx = rect.readUInt16BE(0);
          const ry = rect.readUInt16BE(2);
          const rw = rect.readUInt16BE(4);
          const rh = rect.readUInt16BE(6);
          const encoding = rect.readInt32BE(8);
          if (encoding === RFB_ENCODING_DESKTOP_SIZE) {
            assertValidFramebufferSize(rw, rh);
            this.width = rw;
            this.height = rh;
            this.framebuffer = Buffer.alloc(rw * rh * 4, 0);
            resized = true;
            paintedAfterResize = false;
          } else if (encoding === RFB_ENCODING_RAW) {
            const byteLen = rw * rh * 4;
            if (byteLen > MAX_FRAMEBUFFER_BYTES) {
              throw new Error(`VNC Raw rectangle (${rw}x${rh}) exceeds framebuffer safety limit`);
            }
            const payload = await this.reader.readExact(byteLen, deadline, totalTimeoutMs, signal);
            for (let row = 0; row < rh; row++) {
              const dstY = ry + row;
              if (dstY >= this.height) continue;
              const copyW = Math.min(rw, this.width - rx);
              if (copyW <= 0) continue;
              for (let col = 0; col < copyW; col++) {
                const srcOff = (row * rw + col) * 4;
                const dstOff = (dstY * this.width + (rx + col)) * 4;
                this.framebuffer[dstOff] = payload[srcOff]!;
                this.framebuffer[dstOff + 1] = payload[srcOff + 1]!;
                this.framebuffer[dstOff + 2] = payload[srcOff + 2]!;
                this.framebuffer[dstOff + 3] = 255;
              }
            }
            if (resized) paintedAfterResize = true;
          } else if (encoding === RFB_ENCODING_COPYRECT) {
            const src = await this.reader.readExact(4, deadline, totalTimeoutMs, signal);
            const sx = src.readUInt16BE(0);
            const sy = src.readUInt16BE(2);
            const copy = Buffer.alloc(rw * rh * 4);
            for (let row = 0; row < rh; row++) {
              const srcY = sy + row;
              if (srcY >= this.height) continue;
              const copyW = Math.min(rw, this.width - sx);
              if (copyW <= 0) continue;
              const srcOff = (srcY * this.width + sx) * 4;
              this.framebuffer.copy(copy, row * rw * 4, srcOff, srcOff + copyW * 4);
            }
            for (let row = 0; row < rh; row++) {
              const dstY = ry + row;
              if (dstY >= this.height) continue;
              const copyW = Math.min(rw, this.width - rx);
              if (copyW <= 0) continue;
              const dstOff = (dstY * this.width + rx) * 4;
              copy.copy(this.framebuffer, dstOff, row * rw * 4, row * rw * 4 + copyW * 4);
            }
            if (resized) paintedAfterResize = true;
          } else {
            throw new Error(`VNC server sent unsupported rectangle encoding ${encoding}`);
          }
        }
        return { resized, paintedAfterResize };
      } else if (type === 1) {
        const hdr = await this.reader.readExact(5, deadline, totalTimeoutMs, signal);
        const count = hdr.readUInt16BE(3);
        await this.reader.discardExact(count * 6, 65536 * 6, "colour map", deadline, totalTimeoutMs, signal);
      } else if (type === 2) {
        // Bell (no payload)
      } else if (type === 3) {
        const hdr = await this.reader.readExact(7, deadline, totalTimeoutMs, signal);
        const length = hdr.readUInt32BE(3);
        await this.reader.discardExact(length, MAX_CUT_TEXT_BYTES, "ServerCutText", deadline, totalTimeoutMs, signal);
      } else {
        throw new Error(`VNC server sent unknown message type ${type}`);
      }
    }
  }

  async capturePng(
    path: string,
    region: ComputerRegion | undefined,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<ComputerCaptureGeometry> {
    this.ensureOpen();
    const deadline = Date.now() + timeoutMs;
    for (let attempt = 0; attempt < 3; attempt++) {
      this.requestFramebufferUpdate(false, 0, 0, this.width, this.height);
      const outcome = await this.readFramebufferUpdate(deadline, timeoutMs, signal);
      if (!outcome.resized || outcome.paintedAfterResize) break;
      if (attempt === 2) {
        throw new Error("VNC server repeatedly resized the framebuffer without sending pixels");
      }
    }

    let bounds: ComputerRegion = { x: 0, y: 0, w: this.width, h: this.height };
    let pixels: Uint8Array = this.framebuffer;
    if (region !== undefined) {
      const rx = Math.round(region.x);
      const ry = Math.round(region.y);
      const rw = Math.round(region.w);
      const rh = Math.round(region.h);
      if (rw <= 0 || rh <= 0 || rx < 0 || ry < 0 || rx + rw > this.width || ry + rh > this.height) {
        throw new Error(`Requested region (${rx},${ry} ${rw}x${rh}) exceeds virtual display bounds (${this.width}x${this.height})`);
      }
      bounds = { x: rx, y: ry, w: rw, h: rh };
      const cropped = Buffer.allocUnsafe(rw * rh * 4);
      for (let row = 0; row < rh; row++) {
        const srcOff = ((ry + row) * this.width + rx) * 4;
        this.framebuffer.copy(cropped, row * rw * 4, srcOff, srcOff + rw * 4);
      }
      pixels = cropped;
    }

    const png = await encodeRgbaPngAsync(bounds.w, bounds.h, pixels);
    const flags = constants.O_WRONLY | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0);
    const handle = await open(path, flags, 0o600);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1) {
        throw new Error(`Capture destination "${path}" is not a private regular file`);
      }
      if (process.platform !== "win32") await handle.chmod(0o600);
      await handle.truncate(0);
      await handle.writeFile(png);
    } finally {
      await handle.close();
    }
    return { bounds, displays: this.displays() };
  }

  async click(x: number, y: number, button: "left" | "right" | "middle", clicks: 1 | 2, signal?: AbortSignal): Promise<void> {
    const mask = BUTTON_MASKS[button];
    this.writePointerEvent(0, x, y);
    for (let i = 0; i < clicks; i++) {
      this.writePointerEvent(mask, x, y);
      await sleep(25, signal);
      this.writePointerEvent(0, x, y);
      if (i + 1 < clicks) await sleep(40, signal);
    }
  }

  move(x: number, y: number): void {
    this.writePointerEvent(0, x, y);
  }

  async scroll(direction: "up" | "down" | "left" | "right", amount: number, x?: number, y?: number, signal?: AbortSignal): Promise<void> {
    const px = x ?? this.pointerX;
    const py = y ?? this.pointerY;
    const mask = SCROLL_MASKS[direction];
    for (let i = 0; i < amount; i++) {
      this.writePointerEvent(mask, px, py);
      await sleep(10, signal);
      this.writePointerEvent(0, px, py);
      if (i + 1 < amount) await sleep(15, signal);
    }
  }

  async drag(fromX: number, fromY: number, toX: number, toY: number, durationMs: number, signal?: AbortSignal): Promise<void> {
    const steps = Math.max(1, Math.min(100, Math.ceil(durationMs / 20)));
    const delayMs = Math.round(durationMs / steps);
    this.writePointerEvent(0, fromX, fromY);
    this.writePointerEvent(BUTTON_MASKS.left, fromX, fromY);
    let lastX = fromX;
    let lastY = fromY;
    try {
      for (let i = 1; i <= steps; i++) {
        await sleep(delayMs, signal);
        lastX = Math.round(fromX + ((toX - fromX) * i) / steps);
        lastY = Math.round(fromY + ((toY - fromY) * i) / steps);
        this.writePointerEvent(BUTTON_MASKS.left, lastX, lastY);
      }
    } finally {
      if (this.isOpen) this.writePointerEvent(0, lastX, lastY);
    }
  }

  async type(text: string, signal?: AbortSignal): Promise<void> {
    for (const ch of text) {
      const sym = charToKeysym(ch);
      if (sym === null) continue;
      this.writeKeyEvent(true, sym);
      this.writeKeyEvent(false, sym);
      await sleep(8, signal);
    }
  }

  async key(keys: readonly string[], signal?: AbortSignal): Promise<void> {
    const combo = resolveRfbKeyCombo(keys);
    if ("refusal" in combo) throw new Error(combo.refusal);
    for (const mod of combo.modifiers) this.writeKeyEvent(true, mod);
    try {
      this.writeKeyEvent(true, combo.key);
      await sleep(15, signal);
      this.writeKeyEvent(false, combo.key);
    } finally {
      for (let i = combo.modifiers.length - 1; i >= 0; i--) {
        if (this.isOpen) this.writeKeyEvent(false, combo.modifiers[i]!);
      }
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try { this.socket.end(); } catch { /* ignore */ }
    this.socket.destroy();
  }
}
