import http from 'node:http';
import type { Duplex } from 'node:stream';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type net from 'node:net';
import { CrossnodeError } from '../../contracts/src/index.ts';
import { markRequestRejected } from '../../contracts/src/request-outcome.ts';
import type {
  BrowserAttention,
  BrowserUploadProgress,
  WebAiHubSiteKey,
  WebAiRecipe,
} from '../../contracts/src/browser-target.ts';
import { isAuthOrChallengeUrl } from './browser-web-ai-hub.ts';
import { publicBrowserTarget, type BrowserNavigationMode } from './browser-network.ts';
import {
  sanitizeBrowserDisplayUrl,
  type BrowserPopupNotice,
} from './browser-diagnostics.ts';
import type {
  BrowserAxElement,
  BrowserAxSnapshotOptions,
  BrowserAxSnapshotResult,
  BrowserRefEntry,
} from './browser-ax.ts';
import type {
  BrowserActionStepInput,
  BrowserEvalInput,
  BrowserEvalResult,
  BrowserScreenshotOptions,
  SendSubmissionInspection,
} from './browser-actions.ts';
import type {
  BrowserActor,
  BrowserLiveFrame,
  BrowserLiveState,
  BrowserOwnerInput,
  BrowserViewport,
  StageFiles,
  StageViewport,
} from './browser-live.ts';
import type { BrowserDiagnosticsSummary } from './browser-observer.ts';
import { buildEdgeBridgeExtensionFiles } from './browser-edge-extension-assets.ts';

function fail(code: string, message: string): never {
  const error = new CrossnodeError(code, message);
  if (code !== 'BROWSER_EFFECT_UNKNOWN') markRequestRejected(error);
  throw error;
}

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const EXTENSION_ORIGIN_RE = /^chrome-extension:\/\/[a-p]{32}$/;
const PROFILE_ID_RE = /^[a-zA-Z0-9_-]{1,100}$/;
const TOKEN_HEX_RE = /^[0-9a-f]{64}$/i;
const MAX_WS_PAYLOAD_BYTES = 32 * 1024 * 1024;
const PREVIEW_FRAME_INTERVAL_MS = 2500;
const OWNER_LEASE_MS = 30000;
const AGENT_LEASE_MS = 10000;

/**
 * Chromium `kRestrictedPorts` above 1023 (`net/base/port_util.cc`).
 * Binding a loopback WebSocket server on any of these ports causes Chromium/Edge
 * to reject `ws://127.0.0.1:<port>` with `ERR_UNSAFE_PORT`.
 */
const CHROMIUM_RESTRICTED_HIGH_PORTS = new Set<number>([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061,
  6566, 6665, 6666, 6667, 6668, 6669, 6697, 10080,
]);

/**
 * Returns true if `port` is rejected by Chromium's `net/base/port_util.cc`
 * `kRestrictedPorts` list (all ports `< 1024`, X11 `6000..=6063`, IRC `6665..=6669`, etc.).
 */
export function isChromiumRestrictedPort(port: number): boolean {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return true;
  if (port >= 6000 && port <= 6063) return true;
  return CHROMIUM_RESTRICTED_HIGH_PORTS.has(port);
}

export const WS_OPCODE_CONTINUATION = 0x0;
export const WS_OPCODE_TEXT = 0x1;
export const WS_OPCODE_BINARY = 0x2;
export const WS_OPCODE_CLOSE = 0x8;
export const WS_OPCODE_PING = 0x9;
export const WS_OPCODE_PONG = 0xa;

export interface DecodedWsFrame {
  fin: boolean;
  opcode: number;
  payload: Buffer;
}

/**
 * Encodes an RFC 6455 WebSocket frame (7-bit, 16-bit, or 64-bit payload length).
 * Server-to-client frames are unmasked; optional `maskKey` supports unit testing client frames.
 */
export function encodeWsFrame(
  opcode: number,
  payload: Buffer | string,
  options?: { fin?: boolean; maskKey?: Buffer },
): Buffer {
  const data = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
  const finBit = options?.fin === false ? 0x00 : 0x80;
  const maskKey = options?.maskKey;
  const maskBit = maskKey ? 0x80 : 0x00;
  const len = data.byteLength;

  let headerLen = 2;
  if (len >= 126 && len <= 0xffff) headerLen = 4;
  else if (len > 0xffff) headerLen = 10;
  if (maskKey) headerLen += 4;

  const out = Buffer.allocUnsafe(headerLen + len);
  out[0] = finBit | (opcode & 0x0f);

  let offset = 2;
  if (len < 126) {
    out[1] = maskBit | len;
  } else if (len <= 0xffff) {
    out[1] = maskBit | 126;
    out.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    out[1] = maskBit | 127;
    out.writeBigUInt64BE(BigInt(len), 2);
    offset = 10;
  }

  if (maskKey) {
    if (maskKey.byteLength !== 4) throw new Error('WebSocket mask key must be 4 bytes.');
    maskKey.copy(out, offset, 0, 4);
    offset += 4;
    for (let i = 0; i < len; i++) {
      out[offset + i] = data[i]! ^ maskKey[i & 3]!;
    }
  } else {
    data.copy(out, offset);
  }
  return out;
}

export interface WsMessageEvent {
  opcode: typeof WS_OPCODE_TEXT | typeof WS_OPCODE_BINARY;
  payload: Buffer;
}

/**
 * Stateful RFC 6455 streaming frame decoder supporting 7/16/64-bit payload lengths,
 * masking, interleaved control frames, and multi-frame fragmentation.
 */
export class WsFrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);
  private fragOpcode: typeof WS_OPCODE_TEXT | typeof WS_OPCODE_BINARY | null = null;
  private fragments: Buffer[] = [];
  private fragmentBytes = 0;
  private readonly requireMasked: boolean;
  private readonly maxPayloadBytes: number;

  constructor(options?: { requireMasked?: boolean; maxPayloadBytes?: number }) {
    this.requireMasked = options?.requireMasked ?? true;
    this.maxPayloadBytes = options?.maxPayloadBytes ?? MAX_WS_PAYLOAD_BYTES;
  }

  push(
    chunk: Buffer,
    handlers: {
      onMessage: (msg: WsMessageEvent) => void;
      onPing?: (payload: Buffer) => void;
      onPong?: (payload: Buffer) => void;
      onClose?: (code: number, reason: string) => void;
    },
  ): void {
    if (chunk.byteLength > 0) {
      this.buffer = this.buffer.byteLength === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    }

    while (this.buffer.byteLength >= 2) {
      const b0 = this.buffer[0]!;
      const b1 = this.buffer[1]!;
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      if (rsv !== 0) {
        throw new Error('RSV bits are not supported.');
      }
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      if (this.requireMasked && !masked) {
        throw new Error('Client WebSocket frames must be masked.');
      }

      let payloadLen = b1 & 0x7f;
      let offset = 2;
      if (payloadLen === 126) {
        if (this.buffer.byteLength < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.byteLength < 10) return;
        const bigLen = this.buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(this.maxPayloadBytes)) {
          throw new Error('WebSocket frame exceeds maximum payload size.');
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > this.maxPayloadBytes) {
        throw new Error('WebSocket frame exceeds maximum payload size.');
      }

      const maskBytes = masked ? 4 : 0;
      const totalFrameLen = offset + maskBytes + payloadLen;
      if (this.buffer.byteLength < totalFrameLen) return;

      const payload = Buffer.allocUnsafe(payloadLen);
      if (masked) {
        const m0 = this.buffer[offset]!;
        const m1 = this.buffer[offset + 1]!;
        const m2 = this.buffer[offset + 2]!;
        const m3 = this.buffer[offset + 3]!;
        const mask = [m0, m1, m2, m3];
        const dataStart = offset + 4;
        for (let i = 0; i < payloadLen; i++) {
          payload[i] = this.buffer[dataStart + i]! ^ mask[i & 3]!;
        }
      } else {
        this.buffer.copy(payload, 0, offset, offset + payloadLen);
      }

      this.buffer =
        this.buffer.byteLength === totalFrameLen
          ? Buffer.alloc(0)
          : this.buffer.subarray(totalFrameLen);

      if (opcode >= 0x08) {
        if (!fin || payloadLen > 125) {
          throw new Error('Invalid control frame.');
        }
        if (opcode === WS_OPCODE_PING) {
          handlers.onPing?.(payload);
        } else if (opcode === WS_OPCODE_PONG) {
          handlers.onPong?.(payload);
        } else if (opcode === WS_OPCODE_CLOSE) {
          const code = payload.byteLength >= 2 ? payload.readUInt16BE(0) : 1000;
          const reason = payload.byteLength > 2 ? payload.subarray(2).toString('utf8') : '';
          handlers.onClose?.(code, reason);
        } else {
          throw new Error(`Unsupported control opcode: ${opcode}`);
        }
        continue;
      }

      if (opcode === WS_OPCODE_CONTINUATION) {
        if (this.fragOpcode === null) {
          throw new Error('Unexpected continuation frame.');
        }
        this.fragmentBytes += payload.byteLength;
        if (this.fragmentBytes > this.maxPayloadBytes) {
          throw new Error('Fragmented WebSocket message exceeds maximum payload size.');
        }
        this.fragments.push(payload);
        if (fin) {
          const full = Buffer.concat(this.fragments, this.fragmentBytes);
          const doneOpcode = this.fragOpcode;
          this.fragOpcode = null;
          this.fragments = [];
          this.fragmentBytes = 0;
          handlers.onMessage({ opcode: doneOpcode, payload: full });
        }
      } else if (opcode === WS_OPCODE_TEXT || opcode === WS_OPCODE_BINARY) {
        if (this.fragOpcode !== null) {
          throw new Error('New data frame started before previous fragmented message finished.');
        }
        if (fin) {
          handlers.onMessage({ opcode, payload });
        } else {
          this.fragOpcode = opcode;
          this.fragments = [payload];
          this.fragmentBytes = payload.byteLength;
        }
      } else {
        throw new Error(`Unsupported data opcode: ${opcode}`);
      }
    }
  }
}

export function validateEdgeProfileId(profileId: string): string {
  if (typeof profileId !== 'string' || !PROFILE_ID_RE.test(profileId)) {
    fail('INVALID_REQUEST', 'Invalid Edge Bridge profile identifier.');
  }
  return profileId;
}

/**
 * Enforces strict public HTTP/HTTPS URL safety for Edge Bridge tabs.
 * Blocks `file:`, `edge:`, `chrome:`, `javascript:`, credentials, and loopback/private IPs
 * unless `allowLoopbackForTests` is explicitly enabled on a local test instance.
 */
export function validateEdgeBridgeUrl(
  value: string,
  base?: string,
  options?: { allowLoopbackForTests?: boolean },
): URL {
  let target: URL;
  try {
    target = new URL(value, base);
  } catch {
    fail('INVALID_REQUEST', 'Enter a valid public HTTP or HTTPS address.');
  }
  if ((target.protocol !== 'http:' && target.protocol !== 'https:') || target.username || target.password || !target.hostname) {
    fail('SCOPE_DENIED', 'Web browsing requires an HTTP or HTTPS URL without embedded credentials.');
  }
  const hostname = target.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (
    options?.allowLoopbackForTests &&
    (hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1')
  ) {
    return target;
  }
  return publicBrowserTarget(target.href);
}

export interface EdgeTabInfo {
  tabId: number;
  windowId: number;
  url: string;
  title: string;
  status: string;
  active: boolean;
}

export interface EdgeWindowBounds {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface EdgeTabEvent {
  profileId: string;
  event: 'tab.created' | 'tab.updated' | 'tab.activated' | 'tab.removed' | 'window.removed';
  data: {
    tabId?: number;
    windowId?: number;
    openerTabId?: number | null;
    url?: string;
    title?: string;
    status?: string;
    active?: boolean;
    isWindowClosing?: boolean;
  };
}

interface WsConnection {
  socket: Duplex;
  profileId: string;
  instanceId: string;
  closed: boolean;
  lastSeenAt: number;
  sendJson: (payload: unknown) => void;
  close: () => void;
}

interface PendingRpc {
  resolve: (value: any) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ProfileSession {
  profileId: string;
  instanceId: string;
  profileDir: string;
  userDataDir: string;
  extDir: string;
  child: ChildProcess | null;
  browserPid: number | null;
  spawnedOffscreen: boolean;
  pidRefresh?: Promise<number | null>;
  connection: WsConnection | null;
  pendingConnect?: {
    resolve: (conn: WsConnection) => void;
    reject: (err: Error) => void;
  };
  starting?: Promise<ProfileSession>;
  pendingRpcs: Map<number, PendingRpc>;
  managedTabIds: Set<number>;
  nextRpcId: number;
}

export interface EdgeBridgeManagerOptions {
  stateDir: string;
  executablePath?: string | null;
  /** Test-only flag to allow local test HTTP server loopback URLs. Default: false. */
  allowLoopbackForTests?: boolean;
  handshakeTimeoutMs?: number;
  rpcTimeoutMs?: number;
}

export class EdgeBridgeManager {
  readonly stateDir: string;
  allowLoopbackForTests: boolean;
  private readonly explicitExecutable?: string | null;
  private readonly handshakeTimeoutMs: number;
  private readonly rpcTimeoutMs: number;
  private readonly tokenHex: string;
  private readonly tokenBytes: Buffer;
  private server: http.Server | null = null;
  private serverPort = 0;
  private serverListeningPromise?: Promise<number>;
  private readonly sessions = new Map<string, ProfileSession>();
  private readonly eventListeners = new Set<(ev: EdgeTabEvent) => void>();
  private closing = false;

  constructor(options: EdgeBridgeManagerOptions) {
    this.stateDir = options.stateDir;
    this.explicitExecutable = options.executablePath;
    this.allowLoopbackForTests = Boolean(options.allowLoopbackForTests);
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? 15000;
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? 30000;
    this.tokenBytes = randomBytes(32);
    this.tokenHex = this.tokenBytes.toString('hex');
  }

  resolveEdgeExecutable(): string | null {
    if (this.explicitExecutable !== undefined) {
      return this.explicitExecutable && existsSync(this.explicitExecutable) ? this.explicitExecutable : null;
    }
    const envOverride = process.env.CROSSNODE_EDGE_EXECUTABLE;
    if (envOverride !== undefined) {
      const trimmed = envOverride.trim();
      if (!trimmed || trimmed === '0' || trimmed.toLowerCase() === 'none') return null;
      return existsSync(trimmed) ? trimmed : null;
    }
    if (process.platform === 'win32') {
      const roots = [
        process.env['PROGRAMFILES(X86)'],
        process.env.PROGRAMFILES,
        process.env.LOCALAPPDATA,
      ].filter((v): v is string => Boolean(v && v.trim()));
      for (const root of roots) {
        const candidate = path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe');
        if (existsSync(candidate)) return candidate;
      }
      return null;
    }
    if (process.platform === 'darwin') {
      const candidates = [
        '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        path.join(os.homedir(), 'Applications', 'Microsoft Edge.app/Contents/MacOS/Microsoft Edge'),
      ];
      for (const candidate of candidates) {
        if (existsSync(candidate)) return candidate;
      }
      return null;
    }
    const linuxCandidates = [
      '/usr/bin/microsoft-edge',
      '/usr/bin/microsoft-edge-stable',
      '/opt/microsoft/msedge/msedge',
    ];
    for (const candidate of linuxCandidates) {
      if (existsSync(candidate)) return candidate;
    }
    return null;
  }

  isAvailable(): boolean {
    if (this.closing) return false;
    return this.resolveEdgeExecutable() !== null;
  }

  onEvent(listener: (ev: EdgeTabEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  private isPidAlive(pid: number | null | undefined): pid is number {
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  private shouldSpawnOffscreen(): boolean {
    return process.platform === 'win32' && process.env.CROSSNODE_EDGE_VISIBLE_SPAWN !== '1';
  }

  private resolveWindowsProfilePid(userDataDir: string): Promise<number | null> {
    if (process.platform !== 'win32' || !userDataDir) return Promise.resolve(null);
    return new Promise<number | null>((resolve) => {
      const script = [
        '$target = $env:CROSSNODE_EDGE_PID_UDA',
        'if (-not $target) { exit 0 }',
        "$proc = Get-CimInstance Win32_Process -Filter \"Name = 'msedge.exe'\" | Where-Object {",
        "  $_.CommandLine -and $_.CommandLine.IndexOf($target, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -and $_.CommandLine -notmatch '--type='",
        '} | Select-Object -First 1 -ExpandProperty ProcessId',
        'if ($proc) { Write-Output $proc }',
      ].join('; ');
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        {
          timeout: 5000,
          windowsHide: true,
          env: { ...process.env, CROSSNODE_EDGE_PID_UDA: userDataDir },
        },
        (err, stdout) => {
          if (err) {
            resolve(null);
            return;
          }
          const parsed = Number.parseInt(String(stdout ?? '').trim().split(/\r?\n/)[0] ?? '', 10);
          resolve(Number.isInteger(parsed) && parsed > 0 ? parsed : null);
        },
      );
    });
  }

  private refreshProfilePid(session: ProfileSession): Promise<number | null> {
    if (session.pidRefresh) return session.pidRefresh;
    session.pidRefresh = (async () => {
      if (this.isPidAlive(session.browserPid)) {
        return session.browserPid;
      }
      if (
        session.child &&
        session.child.exitCode === null &&
        session.child.signalCode === null &&
        this.isPidAlive(session.child.pid)
      ) {
        session.browserPid = session.child.pid;
        return session.child.pid;
      }
      const resolved = await this.resolveWindowsProfilePid(session.userDataDir);
      if (this.sessions.get(session.profileId) === session && this.isPidAlive(resolved)) {
        session.browserPid = resolved;
        return resolved;
      }
      return null;
    })().finally(() => {
      session.pidRefresh = undefined;
    });
    return session.pidRefresh;
  }

  getProfilePid(profileId: string): number | null {
    const session = this.sessions.get(profileId);
    if (!session) return null;
    if (this.isPidAlive(session.browserPid)) {
      return session.browserPid;
    }
    if (
      session.child &&
      session.child.exitCode === null &&
      session.child.signalCode === null &&
      this.isPidAlive(session.child.pid)
    ) {
      session.browserPid = session.child.pid;
      return session.child.pid;
    }
    session.browserPid = null;
    if (session.connection && !session.connection.closed && process.platform === 'win32') {
      void this.refreshProfilePid(session);
    }
    return null;
  }

  /**
   * Starts the loopback RFC 6455 WS server on a Chromium-safe ephemeral port on `127.0.0.1`.
   * Rejects any port in Chromium's `kRestrictedPorts` (e.g. `6000..=6063`, `10080`), keeping
   * rejected probe servers open until a safe port is acquired so the OS does not hand back
   * the exact same restricted port.
   */
  async ensureServer(): Promise<{ port: number; token: string }> {
    if (this.closing) fail('CANCELLED', 'Edge Bridge manager is closing.');
    if (this.server && this.serverPort > 0) {
      return { port: this.serverPort, token: this.tokenHex };
    }
    if (this.serverListeningPromise) {
      const port = await this.serverListeningPromise;
      return { port, token: this.tokenHex };
    }
    this.serverListeningPromise = (async (): Promise<number> => {
      const rejectedServers: http.Server[] = [];
      const closeRejected = async () => {
        await Promise.allSettled(
          rejectedServers.map(
            (s) =>
              new Promise<void>((res) => {
                s.closeAllConnections?.();
                s.close(() => res());
              }),
          ),
        );
      };
      try {
        for (let attempt = 0; attempt < 32; attempt++) {
          const bound = await new Promise<{ srv: http.Server; port: number }>((resolve, reject) => {
            const srv = http.createServer((_req, res) => {
              res.writeHead(403, { 'Content-Type': 'text/plain', Connection: 'close' });
              res.end('Forbidden');
            });

            const onError = (err: Error) => {
              reject(err);
            };
            srv.once('error', onError);

            srv.listen(0, '127.0.0.1', () => {
              srv.off('error', onError);
              const addr = srv.address() as net.AddressInfo;
              resolve({ srv, port: addr.port });
            });
            srv.unref();
          });

          if (!isChromiumRestrictedPort(bound.port)) {
            bound.srv.on('upgrade', (req, socket, head) => {
              this.handleUpgrade(req, socket, head);
            });
            this.server = bound.srv;
            this.serverPort = bound.port;
            return bound.port;
          }
          rejectedServers.push(bound.srv);
        }
        fail('EDGE_BRIDGE_UNAVAILABLE', 'Failed to acquire a Chromium-safe loopback port for Edge Bridge.');
      } catch (err) {
        this.serverListeningPromise = undefined;
        throw err;
      } finally {
        await closeRejected();
      }
    })();

    const port = await this.serverListeningPromise;
    return { port, token: this.tokenHex };
  }

  private rejectUpgrade(socket: Duplex, statusLine = 'HTTP/1.1 403 Forbidden'): void {
    socket.on('error', () => {});
    try {
      socket.write(`${statusLine}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    } catch {
      // Ignore socket write failures.
    }
    socket.destroy();
  }

  private verifyToken(candidate: string | null): boolean {
    if (!candidate || !TOKEN_HEX_RE.test(candidate)) return false;
    const actual = Buffer.from(candidate, 'hex');
    if (actual.byteLength !== this.tokenBytes.byteLength) return false;
    return timingSafeEqual(actual, this.tokenBytes);
  }

  private handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    socket.on('error', () => {});
    if ('setNoDelay' in socket && typeof socket.setNoDelay === 'function') {
      socket.setNoDelay(true);
    }

    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
    if (!EXTENSION_ORIGIN_RE.test(origin)) {
      this.rejectUpgrade(socket);
      return;
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      this.rejectUpgrade(socket);
      return;
    }

    if (parsedUrl.pathname !== '/ws') {
      this.rejectUpgrade(socket);
      return;
    }

    const tokenParam = parsedUrl.searchParams.get('token');
    if (!this.verifyToken(tokenParam)) {
      this.rejectUpgrade(socket);
      return;
    }

    const profileId = parsedUrl.searchParams.get('profile') ?? 'default';
    if (!PROFILE_ID_RE.test(profileId)) {
      this.rejectUpgrade(socket);
      return;
    }
    const instanceId = parsedUrl.searchParams.get('instance') ?? '';

    const secKey = typeof req.headers['sec-websocket-key'] === 'string' ? req.headers['sec-websocket-key'].trim() : '';
    const upgradeHeader = typeof req.headers.upgrade === 'string' ? req.headers.upgrade.toLowerCase() : '';
    if (!secKey || upgradeHeader !== 'websocket') {
      this.rejectUpgrade(socket, 'HTTP/1.1 400 Bad Request');
      return;
    }

    const accept = createHash('sha1')
      .update(secKey + WS_MAGIC_GUID)
      .digest('base64');

    try {
      socket.write(
        [
          'HTTP/1.1 101 Switching Protocols',
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Accept: ${accept}`,
          '\r\n',
        ].join('\r\n'),
      );
    } catch {
      socket.destroy();
      return;
    }

    const conn: WsConnection = {
      socket,
      profileId,
      instanceId,
      closed: false,
      lastSeenAt: Date.now(),
      sendJson: (payload: unknown) => {
        if (conn.closed) return;
        try {
          const frame = encodeWsFrame(WS_OPCODE_TEXT, JSON.stringify(payload));
          socket.write(frame);
        } catch {
          conn.close();
        }
      },
      close: () => {
        if (conn.closed) return;
        conn.closed = true;
        try {
          socket.write(encodeWsFrame(WS_OPCODE_CLOSE, Buffer.alloc(0)));
          socket.end();
        } catch {
          socket.destroy();
        }
      },
    };

    this.attachConnection(profileId, conn);

    const decoder = new WsFrameDecoder({ requireMasked: true, maxPayloadBytes: MAX_WS_PAYLOAD_BYTES });
    const feed = (chunk: Buffer) => {
      conn.lastSeenAt = Date.now();
      try {
        decoder.push(chunk, {
          onMessage: ({ opcode, payload }) => {
            if (opcode !== WS_OPCODE_TEXT) return;
            this.handleSocketMessage(profileId, conn, payload.toString('utf8'));
          },
          onPing: (payload) => {
            if (!conn.closed) {
              try {
                socket.write(encodeWsFrame(WS_OPCODE_PONG, payload));
              } catch {
                conn.close();
              }
            }
          },
          onPong: () => {
            conn.lastSeenAt = Date.now();
          },
          onClose: () => {
            conn.close();
          },
        });
      } catch {
        conn.close();
      }
    };

    if (head && head.byteLength > 0) {
      feed(head);
    }

    socket.on('data', (chunk: Buffer) => feed(chunk));
    socket.on('close', () => {
      conn.closed = true;
      this.detachConnection(profileId, conn);
    });
    socket.on('end', () => {
      conn.close();
    });
  }

  private attachConnection(profileId: string, conn: WsConnection): void {
    let session = this.sessions.get(profileId);
    if (!session) {
      const profileDir = path.join(this.stateDir, 'edge-bridge-profiles', profileId);
      session = {
        profileId,
        instanceId: conn.instanceId,
        profileDir,
        userDataDir: path.join(profileDir, 'user-data'),
        extDir: path.join(profileDir, '.cns-edge-ext'),
        child: null,
        browserPid: null,
        spawnedOffscreen: false,
        connection: conn,
        pendingRpcs: new Map(),
        managedTabIds: new Set(),
        nextRpcId: 0,
      };
      this.sessions.set(profileId, session);
      if (process.platform === 'win32') {
        void this.refreshProfilePid(session);
      }
      return;
    }

    if (session.connection && session.connection !== conn) {
      session.connection.close();
    }
    session.connection = conn;
    if (session.pendingConnect) {
      const waiter = session.pendingConnect;
      session.pendingConnect = undefined;
      waiter.resolve(conn);
    }
  }

  private detachConnection(profileId: string, conn: WsConnection): void {
    const session = this.sessions.get(profileId);
    if (!session || session.connection !== conn) return;
    session.connection = null;
    const disconnectError = new CrossnodeError(
      'EDGE_BRIDGE_UNAVAILABLE',
      'Microsoft Edge extension bridge connection closed.',
    );
    for (const [rpcId, pending] of session.pendingRpcs) {
      clearTimeout(pending.timer);
      session.pendingRpcs.delete(rpcId);
      pending.reject(disconnectError);
    }
  }

  private handleSocketMessage(profileId: string, conn: WsConnection, text: string): void {
    let msg: any;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'ping') {
      conn.sendJson({ type: 'pong', ts: Date.now() });
      return;
    }
    if (msg.type === 'pong' || msg.type === 'hello') {
      return;
    }
    if (msg.type === 'event' && typeof msg.event === 'string') {
      if (msg.event === 'tab.removed' && typeof msg.data?.tabId === 'number') {
        this.sessions.get(profileId)?.managedTabIds.delete(msg.data.tabId);
      }
      const ev: EdgeTabEvent = {
        profileId,
        event: msg.event,
        data: msg.data ?? {},
      };
      for (const listener of this.eventListeners) {
        try {
          listener(ev);
        } catch {
          // Isolate observer callbacks.
        }
      }
      return;
    }
    if (typeof msg.id === 'number') {
      const session = this.sessions.get(profileId);
      const pending = session?.pendingRpcs.get(msg.id);
      if (!pending) return;
      session!.pendingRpcs.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.ok) {
        pending.resolve(msg.result);
      } else {
        const code = typeof msg.error?.code === 'string' ? msg.error.code : 'EDGE_BRIDGE_RPC_ERROR';
        const message = typeof msg.error?.message === 'string' ? msg.error.message : 'Edge Bridge RPC failed.';
        const err = new CrossnodeError(code, message);
        if (
          code === 'INVALID_REQUEST' ||
          code === 'ELEMENT_NOT_ACTIONABLE' ||
          code === 'BROWSER_PAGE_CHANGED' ||
          code === 'BROWSER_SNAPSHOT_REQUIRED' ||
          code === 'EDGE_WINDOW_MINIMIZED' ||
          code === 'SCOPE_DENIED'
        ) {
          markRequestRejected(err);
        }
        pending.reject(err);
      }
    }
  }

  private async stageExtensionFiles(
    extDir: string,
    config: { port: number; token: string; profileId: string; instanceId: string },
  ): Promise<void> {
    await mkdir(extDir, { recursive: true });
    const files = buildEdgeBridgeExtensionFiles(config);
    await Promise.all([
      writeFile(path.join(extDir, 'manifest.json'), files['manifest.json'], 'utf8'),
      writeFile(path.join(extDir, 'bridge-config.json'), files['bridge-config.json'], 'utf8'),
      writeFile(path.join(extDir, 'background.js'), files['background.js'], 'utf8'),
    ]);
  }

  async ensureProfileSession(profileId: string): Promise<ProfileSession> {
    validateEdgeProfileId(profileId);
    if (this.closing) fail('CANCELLED', 'Edge Bridge manager is closing.');

    const existing = this.sessions.get(profileId);
    if (existing?.connection && !existing.connection.closed) {
      return existing;
    }
    if (existing?.starting) {
      return existing.starting;
    }

    const executable = this.resolveEdgeExecutable();
    if (!executable) {
      fail('EDGE_BRIDGE_UNAVAILABLE', 'Microsoft Edge (msedge.exe) is not installed or could not be located.');
    }

    const { port } = await this.ensureServer();
    const profileDir = path.join(this.stateDir, 'edge-bridge-profiles', profileId);
    const userDataDir = path.join(profileDir, 'user-data');
    const extDir = path.join(profileDir, '.cns-edge-ext');
    const instanceId = existing?.instanceId || randomUUID().replaceAll('-', '').slice(0, 16);

    const session: ProfileSession = existing ?? {
      profileId,
      instanceId,
      profileDir,
      userDataDir,
      extDir,
      child: null,
      browserPid: null,
      spawnedOffscreen: false,
      connection: null,
      pendingRpcs: new Map(),
      managedTabIds: new Set(),
      nextRpcId: 0,
    };
    this.sessions.set(profileId, session);

    const startPromise = (async (): Promise<ProfileSession> => {
      await mkdir(userDataDir, { recursive: true });
      await this.stageExtensionFiles(extDir, {
        port,
        token: this.tokenHex,
        profileId,
        instanceId,
      });

      if (session.connection && !session.connection.closed) {
        if (!this.isPidAlive(session.browserPid) && process.platform === 'win32') {
          await this.refreshProfilePid(session);
        }
        return session;
      }

      const offscreen = this.shouldSpawnOffscreen();
      const args = [
        `--user-data-dir=${userDataDir}`,
        `--load-extension=${extDir}`,
        '--no-first-run',
        '--no-default-browser-check',
        ...(offscreen ? ['--window-position=-32000,-32000'] : []),
        'about:blank',
      ];

      const handshakePromise = new Promise<WsConnection>((resolve, reject) => {
        session.pendingConnect = { resolve, reject };
      });

      const child = spawn(executable, args, {
        stdio: 'ignore',
        windowsHide: false,
      });
      session.child = child;
      session.browserPid = child.pid ?? null;
      session.spawnedOffscreen = offscreen;

      let timer: ReturnType<typeof setTimeout> | undefined;
      let onChildExit: ((code: number | null) => void) | undefined;
      try {
        await Promise.race([
          handshakePromise,
          new Promise<never>((_, reject) => {
            onChildExit = (code) => {
              // If Edge delegated to an already running instance of this exact user-data-dir,
              // give the extension WS a brief window to connect before failing.
              const grace = setTimeout(() => {
                if (!session.connection || session.connection.closed) {
                  reject(
                    new CrossnodeError(
                      'EDGE_BRIDGE_UNAVAILABLE',
                      `Microsoft Edge exited (code ${code ?? 'unknown'}) before extension handshake completed.`,
                    ),
                  );
                }
              }, 1200);
              grace.unref();
            };
            child.once('exit', onChildExit);
            child.once('error', (err) => {
              reject(
                new CrossnodeError(
                  'EDGE_BRIDGE_UNAVAILABLE',
                  `Failed to launch Microsoft Edge: ${err.message}`,
                ),
              );
            });
            timer = setTimeout(() => {
              reject(
                new CrossnodeError(
                  'EDGE_BRIDGE_UNAVAILABLE',
                  `Timed out waiting ${this.handshakeTimeoutMs}ms for CrossNode Edge Bridge extension handshake.`,
                ),
              );
            }, this.handshakeTimeoutMs);
            timer.unref();
          }),
        ]);
        // If Edge handed off to an already-running process for this userDataDir, the spawned
        // child exited (code 0) while the WS connected from the live host browser process.
        if (child.exitCode !== null || child.signalCode !== null || !this.isPidAlive(session.browserPid)) {
          session.browserPid = null;
          await this.refreshProfilePid(session);
        } else {
          child.once('exit', () => {
            if (session.browserPid === child.pid) {
              session.browserPid = null;
              if (session.connection && !session.connection.closed) {
                void this.refreshProfilePid(session);
              }
            }
          });
        }
        return session;
      } catch (err) {
        session.pendingConnect = undefined;
        await this.terminateChild(session.child);
        session.child = null;
        session.browserPid = null;
        throw err;
      } finally {
        if (timer) clearTimeout(timer);
        if (onChildExit) child.off('exit', onChildExit);
      }
    })();

    session.starting = startPromise;
    try {
      return await startPromise;
    } finally {
      if (session.starting === startPromise) {
        session.starting = undefined;
      }
    }
  }

  private async rpc<T = any>(
    profileId: string,
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = this.rpcTimeoutMs,
  ): Promise<T> {
    const session = await this.ensureProfileSession(profileId);
    const conn = session.connection;
    if (!conn || conn.closed) {
      fail('EDGE_BRIDGE_UNAVAILABLE', 'Edge Bridge WebSocket session is not connected.');
    }
    const id = ++session.nextRpcId;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        session.pendingRpcs.delete(id);
        reject(new CrossnodeError('TIMEOUT', `Edge Bridge RPC "${method}" timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      timer.unref();
      session.pendingRpcs.set(id, { resolve, reject, timer });
      conn.sendJson({ id, method, params });
    });
  }

  async openTab(
    profileId: string,
    options: { url: string; active?: boolean; reuseBlank?: boolean; width?: number; height?: number; timeoutMs?: number },
  ): Promise<EdgeTabInfo> {
    const validated = validateEdgeBridgeUrl(options.url, undefined, {
      allowLoopbackForTests: this.allowLoopbackForTests,
    });
    const session = await this.ensureProfileSession(profileId);
    const tab = await this.rpc<EdgeTabInfo>(
      profileId,
      'tab.open',
      {
        url: validated.href,
        active: options.active !== false,
        reuseBlank: options.reuseBlank !== false,
        offscreen: session.spawnedOffscreen,
        ...(options.width ? { width: options.width } : {}),
        ...(options.height ? { height: options.height } : {}),
        ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
      },
      (options.timeoutMs ?? 30000) + 5000,
    );
    this.sessions.get(profileId)?.managedTabIds.add(tab.tabId);
    return tab;
  }

  async navigate(profileId: string, tabId: number, url: string, baseUrl?: string, timeoutMs = 30000): Promise<EdgeTabInfo> {
    const validated = validateEdgeBridgeUrl(url, baseUrl, {
      allowLoopbackForTests: this.allowLoopbackForTests,
    });
    return this.rpc<EdgeTabInfo>(
      profileId,
      'tab.navigate',
      { tabId, url: validated.href, timeoutMs },
      timeoutMs + 5000,
    );
  }

  async goBack(profileId: string, tabId: number, timeoutMs = 15000): Promise<EdgeTabInfo> {
    return this.rpc<EdgeTabInfo>(profileId, 'tab.back', { tabId, timeoutMs }, timeoutMs + 5000);
  }

  async goForward(profileId: string, tabId: number, timeoutMs = 15000): Promise<EdgeTabInfo> {
    return this.rpc<EdgeTabInfo>(profileId, 'tab.forward', { tabId, timeoutMs }, timeoutMs + 5000);
  }

  async reload(profileId: string, tabId: number, timeoutMs = 30000): Promise<EdgeTabInfo> {
    return this.rpc<EdgeTabInfo>(profileId, 'tab.reload', { tabId, timeoutMs }, timeoutMs + 5000);
  }

  async snapshot(
    profileId: string,
    tabId: number,
    options: BrowserAxSnapshotOptions = {},
  ): Promise<
    BrowserAxSnapshotResult & {
      page_revision: number;
      viewport: { width: number; height: number; scrollX: number; scrollY: number; devicePixelRatio: number };
    }
  > {
    return this.rpc(profileId, 'tab.snapshot', {
      tabId,
      detail: options.detail ?? 'compact',
      ...(options.selector ? { selector: options.selector } : {}),
      ...(options.max_text_chars !== undefined ? { maxTextChars: options.max_text_chars } : {}),
      ...(options.max_elements !== undefined ? { maxElements: options.max_elements } : {}),
      ...(options.include_hidden !== undefined ? { includeHidden: options.include_hidden } : {}),
    });
  }

  async action(
    profileId: string,
    tabId: number,
    step: BrowserActionStepInput | { action: 'focus' | 'blur' | 'clear' | 'wait' | 'back' | 'forward' | 'reload'; [k: string]: unknown },
  ): Promise<{ page_revision?: number; final_text?: string; final_text_truncated?: boolean }> {
    const stepTimeout = typeof step.timeout_ms === 'number' ? step.timeout_ms : (step.wait_state === 'stable' ? 60000 : 15000);
    return this.rpc(
      profileId,
      'tab.action',
      { tabId, step },
      Math.max(this.rpcTimeoutMs, stepTimeout + 5000),
    );
  }

  async inspectSend(
    profileId: string,
    tabId: number,
    step: BrowserActionStepInput,
    recipe: Pick<WebAiRecipe, 'site' | 'editor' | 'send'>,
  ): Promise<SendSubmissionInspection> {
    if (step.action !== 'press' && step.action !== 'click' && step.action !== 'dblclick') {
      return { isSend: false, summary: '', promptPreview: '' };
    }
    if (step.action === 'press') {
      const key = (step.value ?? 'Enter').trim() || 'Enter';
      const normalized = key.toLowerCase();
      const mods = new Set(step.modifiers ?? []);
      const isEnter =
        normalized === 'enter' ||
        normalized === 'numpadenter' ||
        normalized.endsWith('+enter') ||
        normalized.endsWith('+numpadenter');
      const isShiftEnter = mods.has('Shift') || normalized.includes('shift+');
      if (!isEnter || isShiftEnter) {
        return { isSend: false, summary: '', promptPreview: '' };
      }
      const chord = mods.size ? [...mods, key].join('+') : key || 'Enter';
      const probe = await this.rpc<{ matched: boolean; label: string; promptPreview: string }>(
        profileId,
        'tab.inspectSend',
        { tabId, step: { action: 'click', selector: recipe.send }, recipe },
      ).catch(() => ({ matched: true, label: '', promptPreview: '' }));
      return {
        isSend: true,
        summary: `Press ${chord} to submit on ${recipe.site}`,
        promptPreview: probe.promptPreview || '',
      };
    }

    const probe = await this.rpc<{ matched: boolean; label: string; promptPreview: string }>(
      profileId,
      'tab.inspectSend',
      { tabId, step, recipe },
    ).catch(() => ({ matched: false, label: '', promptPreview: '' }));
    if (!probe.matched) {
      return { isSend: false, summary: '', promptPreview: '' };
    }
    return {
      isSend: true,
      summary: `Click ${probe.label ? `"${probe.label}"` : 'send control'} on ${recipe.site}`,
      promptPreview: probe.promptPreview || '',
    };
  }

  async screenshot(
    profileId: string,
    tabId: number,
    options: { format?: 'png' | 'jpeg'; quality?: number; marks?: Array<{ ref: string; x: number; y: number }> } = {},
  ): Promise<{ bytes: Buffer; mime_type: 'image/png' | 'image/jpeg'; width: number; height: number }> {
    const format = options.format === 'jpeg' ? 'jpeg' : 'png';
    const raw = await this.rpc<{ dataUrl: string; width: number; height: number }>(
      profileId,
      'tab.screenshot',
      {
        tabId,
        format,
        ...(options.quality !== undefined ? { quality: options.quality } : {}),
        ...(options.marks ? { marks: options.marks } : {}),
      },
    );
    const match = /^data:(image\/(?:png|jpeg));base64,(.+)$/.exec(raw.dataUrl);
    if (!match) {
      fail('EDGE_BRIDGE_UNAVAILABLE', 'Edge Bridge returned an invalid screenshot data URL.');
    }
    return {
      bytes: Buffer.from(match[2]!, 'base64'),
      mime_type: match[1] as 'image/png' | 'image/jpeg',
      width: raw.width || 1280,
      height: raw.height || 800,
    };
  }

  async evaluate(
    profileId: string,
    tabId: number,
    input: BrowserEvalInput,
  ): Promise<BrowserEvalResult> {
    const timeoutMs = input.timeout_ms ?? 10000;
    const raw = await this.rpc<{ type: string; json: string; truncated: boolean }>(
      profileId,
      'tab.evaluate',
      {
        tabId,
        expression: input.expression,
        awaitPromise: input.await_promise !== false,
        timeoutMs,
      },
      timeoutMs + 3000,
    );
    if (raw.truncated) {
      return {
        value: raw.json,
        type: raw.type,
        truncated: true,
      };
    }
    return {
      value: JSON.parse(raw.json),
      type: raw.type,
      truncated: false,
    };
  }

  async diagnostics(
    profileId: string,
    tabId: number,
    diagAfter = 0,
  ): Promise<BrowserDiagnosticsSummary> {
    const raw = await this.rpc<{
      console: Array<{ seq: number; level: 'error' | 'warning'; text: string; at: string }>;
      pageErrors: Array<{ seq: number; message: string; stack?: string; at: string }>;
      network: Array<{
        seq: number;
        kind: 'completed' | 'error';
        method: string;
        url: string;
        resourceType: string;
        statusCode?: number;
        error?: string;
        at: string;
      }>;
    }>(profileId, 'tab.diagnostics', { tabId }).catch(() => ({
      console: [],
      pageErrors: [],
      network: [],
    }));

    const consoleErrors = raw.console
      .filter((c) => c.seq > diagAfter)
      .slice(-20)
      .map((c) => ({
        seq: c.seq,
        level: c.level,
        text: c.text,
        at: c.at,
      }));
    const pageErrors = raw.pageErrors
      .filter((e) => e.seq > diagAfter)
      .slice(-20)
      .map((e) => ({
        seq: e.seq,
        message: e.message,
        ...(e.stack ? { stack: e.stack } : {}),
        at: e.at,
      }));
    const failedRequests = raw.network
      .filter((n) => n.seq > diagAfter && (n.kind === 'error' || (typeof n.statusCode === 'number' && n.statusCode >= 400)))
      .slice(-20)
      .map((n) => ({
        seq: n.seq,
        method: n.method,
        url: n.url,
        resource_type: n.resourceType,
        ...(typeof n.statusCode === 'number' ? { status: n.statusCode } : {}),
        ...(n.error ? { failure: n.error } : {}),
        at: n.at,
      }));

    const maxConsoleSeq = raw.console.at(-1)?.seq ?? 0;
    const maxErrSeq = raw.pageErrors.at(-1)?.seq ?? 0;
    const maxNetSeq = raw.network.at(-1)?.seq ?? 0;
    const nextSeq = Math.max(diagAfter, maxConsoleSeq, maxErrSeq, maxNetSeq);

    return {
      console_errors: consoleErrors,
      page_errors: pageErrors,
      failed_requests: failedRequests,
      pending_dialog: null,
      next_diag_seq: nextSeq,
      dropped: false,
    };
  }

  async focusTab(profileId: string, tabId: number): Promise<EdgeTabInfo & { focused: boolean }> {
    return this.rpc(profileId, 'window.focus', { tabId });
  }

  async setWindowBounds(
    profileId: string,
    tabId: number,
    bounds: Partial<EdgeWindowBounds> & { focused?: boolean },
  ): Promise<{ windowId: number; tabId: number; left: number; top: number; width: number; height: number; state: string; focused: boolean }> {
    return this.rpc(profileId, 'window.setBounds', { tabId, ...bounds });
  }

  async closeTab(profileId: string, tabId: number): Promise<{ closed: boolean }> {
    const session = this.sessions.get(profileId);
    if (!session) return { closed: true };
    session.managedTabIds.delete(tabId);
    if (!session.connection || session.connection.closed) {
      if (session.managedTabIds.size === 0) {
        await this.shutdownProfileSession(session);
      }
      return { closed: true };
    }
    const res = await this.rpc<{ closed: boolean }>(profileId, 'tab.close', { tabId }, 5000).catch(() => ({
      closed: true,
    }));
    if (session.managedTabIds.size === 0) {
      await this.shutdownProfileSession(session);
    }
    return res;
  }

  async closeSessionIfNoTabs(profileId: string): Promise<void> {
    const session = this.sessions.get(profileId);
    if (!session?.connection || session.connection.closed) return;
    try {
      const listed = await this.rpc<{ tabs: EdgeTabInfo[] }>(profileId, 'tab.list', {}, 3000);
      if (listed.tabs.length === 0) {
        await this.shutdownProfileSession(session);
      }
    } catch {
      // Best-effort check.
    }
  }

  private async terminateChild(child: ChildProcess | null): Promise<void> {
    if (!child) return;
    if (child.exitCode !== null || child.signalCode !== null) return;
    const pid = child.pid;
    const exited = new Promise<void>((resolve) => {
      child.once('exit', () => resolve());
      child.once('error', () => resolve());
    });
    try {
      child.kill();
    } catch {
      // Ignore kill errors.
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settled = await Promise.race([
      exited.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), 1200);
        timer.unref();
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (!settled && process.platform === 'win32' && pid) {
      await new Promise<void>((resolve) => {
        const killer = spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        });
        killer.once('exit', () => resolve());
        killer.once('error', () => resolve());
      });
    }
  }

  private async shutdownProfileSession(session: ProfileSession): Promise<void> {
    this.sessions.delete(session.profileId);
    if (session.connection && !session.connection.closed) {
      await new Promise<void>((resolve) => {
        const id = ++session.nextRpcId;
        const timer = setTimeout(() => {
          session.pendingRpcs.delete(id);
          resolve();
        }, 1000);
        timer.unref();
        session.pendingRpcs.set(id, {
          resolve: () => resolve(),
          reject: () => resolve(),
          timer,
        });
        session.connection!.sendJson({ id, method: 'browser.shutdown', params: {} });
      });
    }
    session.connection?.close();
    session.connection = null;
    for (const [id, pending] of session.pendingRpcs) {
      clearTimeout(pending.timer);
      session.pendingRpcs.delete(id);
      pending.reject(new CrossnodeError('CANCELLED', 'Edge Bridge profile session closed.'));
    }
    await this.terminateChild(session.child);
    session.child = null;
    session.browserPid = null;
  }

  async forgetProfile(profileId: string): Promise<void> {
    validateEdgeProfileId(profileId);
    const session = this.sessions.get(profileId);
    if (session) {
      await this.shutdownProfileSession(session);
    }
    const profileDir = path.join(this.stateDir, 'edge-bridge-profiles', profileId);
    await rm(profileDir, { recursive: true, force: true }).catch(() => {});
  }

  async closeAll(): Promise<void> {
    this.closing = true;
    const allSessions = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.allSettled(allSessions.map((s) => this.shutdownProfileSession(s)));

    const srv = this.server;
    this.server = null;
    this.serverPort = 0;
    this.serverListeningPromise = undefined;
    if (srv) {
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    this.closing = false;
  }
}

/**
 * Per-tab controller implementing `BrowserLiveState` / `subscribeState` / `subscribeFrames`
 * and Web AI Hub send-confirmation / control-lease semantics for a real Edge Bridge tab.
 */
export class EdgeBridgeSurface {
  readonly embedded = false;
  readonly browserId: string;
  readonly profileId: string;
  readonly manager: EdgeBridgeManager;
  tabId: number;
  windowId: number;

  private currentUrl: string;
  private currentTitle: string;
  private loading = false;
  private closed = false;
  private nativeFocused = true;
  private width: number;
  private height: number;
  private deviceScaleFactor = 1;
  private viewportEpoch = 1;
  private pageRevision = 1;
  private docEpoch = 1;
  private navigationId = 1;

  private mode: 'agent' | 'taking_over' | 'owner' = 'agent';
  private controlEpoch = 1;
  private ownerId: string | null = null;
  private ownerControlMode: 'automatic' | 'explicit' | null = null;
  private controllerSessionId: string | null = null;
  private ownerLeaseExpiresAt: number | null = null;
  private agentLeaseExpiresAt: number | null = null;

  private attention?: BrowserAttention;
  private upload?: BrowserUploadProgress;
  private popupNotice: BrowserPopupNotice | null = null;
  private forwardDisconnected = false;
  private pendingSendConfirmation?: {
    id: string;
    site: WebAiHubSiteKey;
    docEpoch: number;
    promptPreview: string;
  };
  private approvedSend?: {
    site: WebAiHubSiteKey;
    docEpoch: number;
    promptPreview: string;
  };
  private lastRefs: BrowserRefEntry[] = [];

  private readonly navigationMode: BrowserNavigationMode;
  private readonly displayOrigin?: string;
  private readonly onEventRecord: (kind: string, data: unknown) => void;
  private readonly onUrlChanged: () => void;
  private readonly onUnexpectedClose: () => void;
  private unsubscribeManagerEvents?: () => void;

  private readonly stateListeners = new Set<(state: BrowserLiveState) => void>();
  private readonly frameListeners = new Set<(frame: BrowserLiveFrame) => void | Promise<void>>();
  private frameTimer?: ReturnType<typeof setInterval>;
  private frameSequence = 0;
  private frameCaptureInFlight = false;
  private frameRefreshPending = false;

  constructor(options: {
    browserId: string;
    profileId: string;
    tabInfo: EdgeTabInfo;
    width: number;
    height: number;
    navigationMode: BrowserNavigationMode;
    displayOrigin?: string;
    manager: EdgeBridgeManager;
    onEvent: (kind: string, data: unknown) => void;
    onUrlChanged: () => void;
    onUnexpectedClose: () => void;
  }) {
    this.browserId = options.browserId;
    this.profileId = options.profileId;
    this.manager = options.manager;
    this.tabId = options.tabInfo.tabId;
    this.windowId = options.tabInfo.windowId;
    this.currentUrl = options.tabInfo.url;
    this.currentTitle = options.tabInfo.title;
    this.loading = options.tabInfo.status === 'loading';
    this.nativeFocused = options.tabInfo.active;
    this.width = options.width;
    this.height = options.height;
    this.navigationMode = options.navigationMode;
    this.displayOrigin = options.displayOrigin;
    this.onEventRecord = options.onEvent;
    this.onUrlChanged = options.onUrlChanged;
    this.onUnexpectedClose = options.onUnexpectedClose;

    this.refreshAuthAttention(this.currentUrl);
    this.unsubscribeManagerEvents = this.manager.onEvent((ev) => this.handleManagerEvent(ev));
  }

  url(): string {
    return this.currentUrl;
  }

  getDocEpoch(): number {
    return this.docEpoch;
  }

  getLastRefs(): BrowserRefEntry[] {
    return this.lastRefs;
  }

  recordSnapshotMeta(snap: {
    url: string;
    title: string;
    page_revision?: number;
    doc_epoch?: number;
    refs?: BrowserRefEntry[];
    viewport?: { width: number; height: number; devicePixelRatio?: number };
  }): void {
    const urlChanged = Boolean(snap.url && snap.url !== this.currentUrl);
    if (snap.url) this.currentUrl = snap.url;
    if (snap.title !== undefined) this.currentTitle = snap.title;
    if (snap.refs) this.lastRefs = snap.refs;
    if (snap.viewport) {
      if (snap.viewport.width > 0) this.width = snap.viewport.width;
      if (snap.viewport.height > 0) this.height = snap.viewport.height;
      if (snap.viewport.devicePixelRatio && snap.viewport.devicePixelRatio > 0) {
        this.deviceScaleFactor = snap.viewport.devicePixelRatio;
      }
    }
    if (typeof snap.page_revision === 'number' && snap.page_revision > this.pageRevision) {
      this.pageRevision = snap.page_revision;
    }
    if (urlChanged) {
      this.docEpoch++;
      this.refreshAuthAttention(this.currentUrl);
      this.onUrlChanged();
    }
    this.emitState();
  }

  bumpRevision(newRevision?: number): void {
    if (typeof newRevision === 'number' && newRevision > this.pageRevision) {
      this.pageRevision = newRevision;
    } else {
      this.pageRevision++;
    }
    this.emitState();
  }

  private refreshAuthAttention(url: string): void {
    if (this.pendingSendConfirmation) return;
    if (isAuthOrChallengeUrl(url)) {
      this.attention = { reason: 'human_attention_required' };
    } else if (this.attention && this.attention.reason !== 'send_confirmation_required') {
      this.attention = undefined;
    }
  }

  private handleManagerEvent(ev: EdgeTabEvent): void {
    if (this.closed || ev.profileId !== this.profileId) return;
    if (ev.event === 'tab.removed' && ev.data.tabId === this.tabId) {
      this.closed = true;
      this.stopFrameLoop();
      this.unsubscribeManagerEvents?.();
      this.unsubscribeManagerEvents = undefined;
      this.emitState();
      this.onUnexpectedClose();
      return;
    }
    if (ev.event === 'window.removed' && ev.data.windowId === this.windowId) {
      this.closed = true;
      this.stopFrameLoop();
      this.unsubscribeManagerEvents?.();
      this.unsubscribeManagerEvents = undefined;
      this.emitState();
      this.onUnexpectedClose();
      return;
    }
    if (ev.event === 'tab.activated') {
      if (ev.data.tabId === this.tabId) {
        const nextUrl = typeof ev.data.url === 'string' && ev.data.url ? ev.data.url : this.currentUrl;
        if (nextUrl && nextUrl !== 'about:blank' && this.navigationMode === 'public_web') {
          try {
            validateEdgeBridgeUrl(nextUrl, undefined, {
              allowLoopbackForTests: this.manager.allowLoopbackForTests,
            });
          } catch {
            this.onEventRecord('request.blocked', { url: sanitizeBrowserDisplayUrl(nextUrl) });
            void this.manager.navigate(this.profileId, this.tabId, this.currentUrl).catch(() => {});
            return;
          }
        }
        const urlChanged = nextUrl !== this.currentUrl;
        this.currentUrl = nextUrl;
        if (typeof ev.data.title === 'string') this.currentTitle = ev.data.title;
        if (typeof ev.data.status === 'string') this.loading = ev.data.status === 'loading';
        if (typeof ev.data.windowId === 'number') this.windowId = ev.data.windowId;
        this.nativeFocused = true;
        if (urlChanged) {
          this.docEpoch++;
          this.navigationId++;
          this.pageRevision++;
          this.refreshAuthAttention(this.currentUrl);
          this.onUrlChanged();
        }
        this.emitState();
        if (!this.loading) {
          this.triggerFrameRefresh();
        }
      } else if (typeof ev.data.windowId === 'number' && ev.data.windowId === this.windowId && this.nativeFocused) {
        this.nativeFocused = false;
        this.emitState();
      }
      return;
    }
    if (ev.event === 'tab.updated' && ev.data.tabId === this.tabId) {
      const nextUrl = typeof ev.data.url === 'string' && ev.data.url ? ev.data.url : this.currentUrl;
      if (nextUrl && nextUrl !== 'about:blank' && this.navigationMode === 'public_web') {
        try {
          validateEdgeBridgeUrl(nextUrl, undefined, {
            allowLoopbackForTests: this.manager.allowLoopbackForTests,
          });
        } catch {
          this.onEventRecord('request.blocked', { url: sanitizeBrowserDisplayUrl(nextUrl) });
          void this.manager.navigate(this.profileId, this.tabId, this.currentUrl).catch(() => {});
          return;
        }
      }
      const urlChanged = nextUrl !== this.currentUrl;
      this.currentUrl = nextUrl;
      if (typeof ev.data.title === 'string') this.currentTitle = ev.data.title;
      if (typeof ev.data.status === 'string') this.loading = ev.data.status === 'loading';
      if (typeof ev.data.active === 'boolean') this.nativeFocused = ev.data.active;
      if (typeof ev.data.windowId === 'number') this.windowId = ev.data.windowId;
      if (urlChanged) {
        this.docEpoch++;
        this.navigationId++;
        this.pageRevision++;
        this.refreshAuthAttention(this.currentUrl);
        this.onUrlChanged();
      }
      this.emitState();
      if (!this.loading) {
        this.triggerFrameRefresh();
      }
    }
  }

  private expireLeases(): void {
    const now = Date.now();
    if (this.mode === 'owner' && this.ownerControlMode === 'automatic' && this.ownerLeaseExpiresAt && now >= this.ownerLeaseExpiresAt) {
      this.mode = 'agent';
      this.ownerId = null;
      this.ownerControlMode = null;
      this.ownerLeaseExpiresAt = null;
      this.controlEpoch++;
    }
    if (this.agentLeaseExpiresAt && now >= this.agentLeaseExpiresAt) {
      this.controllerSessionId = null;
      this.agentLeaseExpiresAt = null;
    }
  }

  state(): BrowserLiveState {
    this.expireLeases();
    const edgePid = this.manager.getProfilePid(this.profileId);
    return {
      ...(this.attention ? { attention: this.attention } : {}),
      ...(this.upload ? { upload: this.upload } : {}),
      browser_id: this.browserId,
      mode: this.mode,
      control_epoch: this.controlEpoch,
      owner_id: this.ownerId,
      owner_control_mode: this.ownerControlMode,
      controller_session_id: this.controllerSessionId,
      page_revision: this.pageRevision,
      doc_epoch: this.docEpoch,
      viewport_epoch: this.viewportEpoch,
      width: this.width,
      height: this.height,
      device_scale_factor: this.deviceScaleFactor,
      title: this.currentTitle,
      url: this.currentUrl,
      display_url: sanitizeBrowserDisplayUrl(this.currentUrl) ?? this.currentUrl,
      ...(this.forwardDisconnected ? { forward_disconnected: true } : {}),
      streaming: this.frameListeners.size > 0 && !this.closed,
      watchers: this.frameListeners.size,
      closed: this.closed,
      navigation_mode: this.navigationMode,
      presentation: 'edge_bridge',
      ...(edgePid ? { edge_pid: edgePid } : {}),
      native_focused: this.nativeFocused,
      can_go_back: true,
      can_go_forward: true,
      loading: this.loading,
      load_phase: this.loading ? 'loading' : 'idle',
      navigation_id: this.navigationId,
      last_error: null,
      popup_notice: this.popupNotice,
      capabilities: {
        stop: false,
        navigation_state: true,
        element_picker: false,
      },
      owner_lease_expires_at: this.ownerLeaseExpiresAt ? new Date(this.ownerLeaseExpiresAt).toISOString() : null,
      agent_lease_expires_at: this.agentLeaseExpiresAt ? new Date(this.agentLeaseExpiresAt).toISOString() : null,
    };
  }

  private emitState(): void {
    const snap = this.state();
    for (const listener of this.stateListeners) {
      try {
        listener(snap);
      } catch {
        // Isolate subscribers.
      }
    }
  }

  subscribeState(listener: (state: BrowserLiveState) => void): () => void {
    this.stateListeners.add(listener);
    try {
      listener(this.state());
    } catch {
      // Ignore initial listener error.
    }
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  async subscribe(listener: (frame: BrowserLiveFrame) => void | Promise<void>): Promise<() => Promise<void>> {
    this.frameListeners.add(listener);
    this.ensureFrameLoop();
    this.emitState();
    this.triggerFrameRefresh();
    return async () => {
      this.frameListeners.delete(listener);
      if (this.frameListeners.size === 0) {
        this.stopFrameLoop();
      }
      this.emitState();
    };
  }

  private ensureFrameLoop(): void {
    if (this.frameTimer || this.closed || this.frameListeners.size === 0) return;
    this.frameTimer = setInterval(() => {
      this.triggerFrameRefresh();
    }, PREVIEW_FRAME_INTERVAL_MS);
    this.frameTimer.unref();
  }

  private stopFrameLoop(): void {
    if (this.frameTimer) {
      clearInterval(this.frameTimer);
      this.frameTimer = undefined;
    }
  }

  triggerFrameRefresh(): void {
    if (this.closed || this.frameListeners.size === 0) return;
    if (this.frameCaptureInFlight) {
      this.frameRefreshPending = true;
      return;
    }
    this.frameCaptureInFlight = true;
    void (async () => {
      try {
        const shot = await this.manager.screenshot(this.profileId, this.tabId, {
          format: 'jpeg',
          quality: 68,
        });
        if (this.closed || this.frameListeners.size === 0) return;
        if (shot.width > 0) this.width = shot.width;
        if (shot.height > 0) this.height = shot.height;
        const frame: BrowserLiveFrame = {
          type: 'frame',
          browser_id: this.browserId,
          sequence: ++this.frameSequence,
          data: shot.bytes,
          mime_type: 'image/jpeg',
          quality: 'compressed',
          width: shot.width,
          height: shot.height,
          viewport_width: this.width,
          viewport_height: this.height,
          viewport_epoch: this.viewportEpoch,
          page_revision: this.pageRevision,
          at: new Date().toISOString(),
          state: this.state(),
        };
        for (const listener of this.frameListeners) {
          void Promise.resolve(listener(frame)).catch(() => {});
        }
      } catch {
        // Window minimized or navigating during background preview refresh; ignore cleanly.
      } finally {
        this.frameCaptureInFlight = false;
        if (this.frameRefreshPending && !this.closed && this.frameListeners.size > 0) {
          this.frameRefreshPending = false;
          this.triggerFrameRefresh();
        }
      }
    })();
  }

  requestSyncFrame(): BrowserLiveState {
    this.triggerFrameRefresh();
    return this.state();
  }

  stopNavigation(_ownerId?: string, _navigationId?: number): BrowserLiveState {
    this.loading = false;
    this.emitState();
    return this.state();
  }

  observe(actor?: BrowserActor): void {
    this.expireLeases();
    if (!actor) return;
    if (this.mode !== 'agent') {
      fail('BROWSER_OWNER_CONTROLLED', 'The owner is currently controlling this Microsoft Edge tab.');
    }
    if (this.controllerSessionId && this.controllerSessionId !== actor.session_id) {
      fail('BROWSER_BUSY', 'Another agent session currently holds control of this browser tab.');
    }
    this.controllerSessionId = actor.session_id;
    this.agentLeaseExpiresAt = Date.now() + AGENT_LEASE_MS;
  }

  assertAgentControl(actor: BrowserActor | undefined, expectedControlEpoch: number): void {
    this.expireLeases();
    if (this.controlEpoch !== expectedControlEpoch) {
      fail('BROWSER_CONTROL_CHANGED', 'Browser control changed while the action was running.');
    }
    if (!actor) return;
    if (this.mode !== 'agent') {
      fail('BROWSER_OWNER_CONTROLLED', 'The owner took control of this Microsoft Edge tab.');
    }
    if (this.controllerSessionId && this.controllerSessionId !== actor.session_id) {
      fail('BROWSER_BUSY', 'Another agent session currently holds control of this browser tab.');
    }
    if (actor.expected_revision !== undefined && actor.expected_revision !== this.pageRevision) {
      fail(
        'BROWSER_PAGE_CHANGED',
        `Page revision changed (expected ${actor.expected_revision}, current ${this.pageRevision}). Read a fresh snapshot before acting.`,
      );
    }
  }

  assertAutomation(expectedControlEpoch: number): void {
    this.expireLeases();
    if (this.controlEpoch !== expectedControlEpoch || this.mode !== 'agent') {
      fail('BROWSER_CONTROL_CHANGED', 'Browser control changed during automation.');
    }
  }

  async runAction<T>(actor: BrowserActor | undefined, work: (controlEpoch: number) => Promise<T>): Promise<T> {
    this.expireLeases();
    const epoch = this.controlEpoch;
    this.assertAgentControl(actor, epoch);
    if (actor) {
      this.controllerSessionId = actor.session_id;
      this.agentLeaseExpiresAt = Date.now() + AGENT_LEASE_MS;
    }
    const result = await work(epoch);
    this.pageRevision++;
    this.emitState();
    this.triggerFrameRefresh();
    return result;
  }

  async runUrgentAction<T>(actor: BrowserActor | undefined, work: (controlEpoch: number) => Promise<T>): Promise<T> {
    return this.runAction(actor, work);
  }

  clearApprovedSend(): void {
    this.approvedSend = undefined;
  }

  consumeApprovedSend(site: WebAiHubSiteKey, docEpoch: number, promptPreview: string): boolean {
    if (!this.approvedSend) return false;
    if (this.approvedSend.site !== site || this.approvedSend.docEpoch !== docEpoch) return false;
    if (this.approvedSend.promptPreview && promptPreview && this.approvedSend.promptPreview !== promptPreview) {
      return false;
    }
    this.approvedSend = undefined;
    return true;
  }

  requestSendConfirmation(input: {
    site: WebAiHubSiteKey;
    url: string;
    action: string;
    summary: string;
    prompt_preview: string;
    doc_epoch: number;
    target_selector?: string;
    target_ref?: string;
  }): Extract<BrowserAttention, { reason: 'send_confirmation_required' }> {
    const confirmationId = 'send-confirm-' + randomUUID().replaceAll('-', '').slice(0, 16);
    this.pendingSendConfirmation = {
      id: confirmationId,
      site: input.site,
      docEpoch: input.doc_epoch,
      promptPreview: input.prompt_preview,
    };
    const attention: Extract<BrowserAttention, { reason: 'send_confirmation_required' }> = {
      reason: 'send_confirmation_required',
      confirmation_id: confirmationId,
      site: input.site,
      action: input.action,
      summary: input.summary,
      prompt_preview: input.prompt_preview,
      requested_at: new Date().toISOString(),
    };
    this.attention = attention;
    this.emitState();
    return attention;
  }

  resolveSendConfirmation(confirmationId: string, decision: 'approve' | 'reject'): BrowserLiveState {
    if (!this.pendingSendConfirmation || this.pendingSendConfirmation.id !== confirmationId) {
      fail('NOT_FOUND', 'Send confirmation request is no longer active.');
    }
    const pending = this.pendingSendConfirmation;
    this.pendingSendConfirmation = undefined;
    this.attention = undefined;
    if (decision === 'approve') {
      this.approvedSend = {
        site: pending.site,
        docEpoch: pending.docEpoch,
        promptPreview: pending.promptPreview,
      };
    } else {
      this.approvedSend = undefined;
    }
    this.refreshAuthAttention(this.currentUrl);
    this.emitState();
    return this.state();
  }

  setUpload(progress: BrowserUploadProgress | undefined): void {
    this.upload = progress;
    this.emitState();
  }

  setPopupNotice(notice: BrowserPopupNotice | null): void {
    this.popupNotice = notice;
    this.emitState();
  }

  markForwardDisconnected(): void {
    this.forwardDisconnected = true;
    this.emitState();
  }

  takeControl(ownerId: string, automatic = false): BrowserLiveState {
    this.mode = 'owner';
    this.ownerId = ownerId;
    this.ownerControlMode = automatic ? 'automatic' : 'explicit';
    this.ownerLeaseExpiresAt = Date.now() + OWNER_LEASE_MS;
    this.controllerSessionId = null;
    this.agentLeaseExpiresAt = null;
    this.controlEpoch++;
    this.emitState();
    return this.state();
  }

  returnControl(ownerId: string, controlEpoch?: number): BrowserLiveState {
    if (this.ownerId && this.ownerId !== ownerId) {
      fail('BROWSER_OWNER_CONTROLLED', 'Another owner session currently holds control.');
    }
    if (controlEpoch !== undefined && controlEpoch !== this.controlEpoch) {
      fail('VERSION_CONFLICT', 'Browser control epoch changed.');
    }
    this.mode = 'agent';
    this.ownerId = null;
    this.ownerControlMode = null;
    this.ownerLeaseExpiresAt = null;
    this.controlEpoch++;
    this.emitState();
    return this.state();
  }

  releaseAgent(sessionId: string): BrowserLiveState {
    if (this.controllerSessionId === sessionId) {
      this.controllerSessionId = null;
      this.agentLeaseExpiresAt = null;
      this.emitState();
    }
    return this.state();
  }

  async disconnectOwner(ownerId: string): Promise<void> {
    if (this.ownerId === ownerId) {
      this.mode = 'agent';
      this.ownerId = null;
      this.ownerControlMode = null;
      this.ownerLeaseExpiresAt = null;
      this.controlEpoch++;
      this.emitState();
    }
  }

  async syncViewport(input: StageViewport, _appMode: boolean): Promise<BrowserLiveState> {
    this.width = Math.max(320, Math.min(2560, Math.round(input.width)));
    this.height = Math.max(240, Math.min(1600, Math.round(input.height)));
    this.deviceScaleFactor = Math.max(1, Math.min(3, input.device_scale_factor));
    this.viewportEpoch++;
    this.emitState();
    return this.state();
  }

  async configureViewport(value: BrowserViewport): Promise<BrowserLiveState> {
    this.width = value.width;
    this.height = value.height;
    this.deviceScaleFactor = value.device_scale_factor;
    this.viewportEpoch++;
    await this.manager
      .setWindowBounds(this.profileId, this.tabId, {
        width: value.width,
        height: value.height,
        focused: false,
      })
      .catch(() => {});
    this.emitState();
    return this.state();
  }

  async emulate(input: {
    width?: number;
    height?: number;
    device_scale_factor?: number;
    is_mobile?: boolean;
    color_scheme?: 'light' | 'dark' | 'system';
  }): Promise<BrowserLiveState> {
    if (input.width !== undefined) this.width = input.width;
    if (input.height !== undefined) this.height = input.height;
    if (input.device_scale_factor !== undefined) this.deviceScaleFactor = input.device_scale_factor;
    this.viewportEpoch++;
    if (input.width !== undefined || input.height !== undefined) {
      await this.manager
        .setWindowBounds(this.profileId, this.tabId, {
          ...(input.width !== undefined ? { width: input.width } : {}),
          ...(input.height !== undefined ? { height: input.height } : {}),
          focused: false,
        })
        .catch(() => {});
    }
    this.emitState();
    return this.state();
  }

  async input(ownerInput: BrowserOwnerInput): Promise<BrowserLiveState> {
    const act = ownerInput.input;
    if (act.type === 'navigate') {
      const info = await this.manager.navigate(this.profileId, this.tabId, act.url, this.currentUrl);
      this.currentUrl = info.url;
      this.currentTitle = info.title;
      this.docEpoch++;
      this.pageRevision++;
      this.refreshAuthAttention(this.currentUrl);
      this.onUrlChanged();
    } else if (act.type === 'history') {
      const info =
        act.direction === 'back'
          ? await this.manager.goBack(this.profileId, this.tabId)
          : act.direction === 'forward'
            ? await this.manager.goForward(this.profileId, this.tabId)
            : await this.manager.reload(this.profileId, this.tabId);
      this.currentUrl = info.url;
      this.currentTitle = info.title;
      this.docEpoch++;
      this.pageRevision++;
      this.refreshAuthAttention(this.currentUrl);
      this.onUrlChanged();
    } else if (act.type === 'resize') {
      this.width = act.width;
      this.height = act.height;
      this.viewportEpoch++;
      await this.manager
        .setWindowBounds(this.profileId, this.tabId, {
          width: act.width,
          height: act.height,
          focused: false,
        })
        .catch(() => {});
    } else if (act.type === 'up') {
      await this.manager.action(this.profileId, this.tabId, {
        action: 'click',
        point: { x: act.x, y: act.y },
        button: act.button ?? 'left',
      });
      this.pageRevision++;
    } else if (act.type === 'wheel') {
      await this.manager.action(this.profileId, this.tabId, {
        action: 'scroll',
        point: { x: act.x, y: act.y },
        delta_x: act.delta_x,
        delta_y: act.delta_y,
      });
      this.pageRevision++;
    } else if (act.type === 'text' && act.text) {
      await this.manager.action(this.profileId, this.tabId, {
        action: 'type',
        value: act.text,
      });
      this.pageRevision++;
    } else if (act.type === 'key_down') {
      await this.manager.action(this.profileId, this.tabId, {
        action: 'press',
        value: act.key,
      });
      this.pageRevision++;
    }
    this.emitState();
    this.triggerFrameRefresh();
    return this.state();
  }

  async attachFiles(_input: StageFiles): Promise<BrowserLiveState> {
    fail(
      'INVALID_REQUEST',
      'Drag files directly into the Microsoft Edge window when using the real Edge Bridge engine.',
    );
  }

  async captureScreenshotWithPolicy(
    options: BrowserScreenshotOptions,
    maxBytes: number,
  ): Promise<{ bytes: Buffer; mime_type: 'image/png' | 'image/jpeg'; compressed: boolean }> {
    const format = options.format ?? 'auto';
    const AUTO_PNG_SOFT_LIMIT = 384 * 1024;

    let marks: Array<{ ref: string; x: number; y: number }> | undefined;
    if (options.annotate_refs) {
      let refs = this.lastRefs;
      if (!refs.length) {
        const snap = await this.manager.snapshot(this.profileId, this.tabId, {
          detail: 'compact',
          max_elements: 120,
        });
        refs = snap.refs ?? [];
        this.recordSnapshotMeta(snap);
      }
      marks = refs.flatMap(({ ref, bbox }) =>
        bbox && bbox.width > 0 && bbox.height > 0 ? [{ ref, x: bbox.x, y: bbox.y }] : [],
      );
    }

    const take = async (type: 'png' | 'jpeg', quality?: number) => {
      const res = await this.manager.screenshot(this.profileId, this.tabId, {
        format: type,
        ...(quality !== undefined ? { quality } : {}),
        ...(marks ? { marks } : {}),
      });
      if (res.width > 0) this.width = res.width;
      if (res.height > 0) this.height = res.height;
      return res.bytes;
    };

    if (format === 'jpeg') {
      const q = options.quality ?? 85;
      const bytes = await take('jpeg', q);
      if (bytes.byteLength <= maxBytes) {
        return { bytes, mime_type: 'image/jpeg', compressed: true };
      }
      for (const fallbackQ of [70, 50, 35]) {
        if (fallbackQ >= q) continue;
        const smaller = await take('jpeg', fallbackQ);
        if (smaller.byteLength <= maxBytes) {
          return { bytes: smaller, mime_type: 'image/jpeg', compressed: true };
        }
      }
      fail('OUTPUT_LIMIT', 'Browser screenshot exceeds 1 MiB even after JPEG compression.');
    }

    const png = await take('png');
    if (format === 'png') {
      if (png.byteLength > maxBytes) {
        fail('OUTPUT_LIMIT', 'PNG screenshot exceeds 1 MiB. Use format:"auto" or "jpeg".');
      }
      return { bytes: png, mime_type: 'image/png', compressed: false };
    }

    if (png.byteLength <= AUTO_PNG_SOFT_LIMIT) {
      return { bytes: png, mime_type: 'image/png', compressed: false };
    }
    if (png.byteLength <= maxBytes) {
      const softJpeg = await take('jpeg', options.quality ?? 85);
      if (softJpeg.byteLength < png.byteLength && softJpeg.byteLength <= maxBytes) {
        return { bytes: softJpeg, mime_type: 'image/jpeg', compressed: true };
      }
      return { bytes: png, mime_type: 'image/png', compressed: false };
    }

    const startQ = options.quality ?? 85;
    const qualityLadder = [startQ, ...[72, 55, 38, 25].filter((q) => q < startQ)];
    for (const q of qualityLadder) {
      const jpeg = await take('jpeg', q);
      if (jpeg.byteLength <= maxBytes) {
        return { bytes: jpeg, mime_type: 'image/jpeg', compressed: true };
      }
    }
    return fail('OUTPUT_LIMIT', 'Browser screenshot exceeds 1 MiB even after progressive JPEG compression.');
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.stopFrameLoop();
    this.unsubscribeManagerEvents?.();
    this.unsubscribeManagerEvents = undefined;
    await this.manager.closeTab(this.profileId, this.tabId);
    this.emitState();
    this.stateListeners.clear();
    this.frameListeners.clear();
  }
}

export type { BrowserAxElement };
