import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { classifyAntigravityText } from './antigravity-diagnostics.ts';
import { resolveAntigravityProxy, type ProxyDependencies } from './antigravity-proxy.ts';
import { terminateOwned } from './owned-process.ts';

export type AntigravityLoginLaunch = {
  /** True when a visible terminal window was started on this machine. */
  launched: boolean;
  /** What the owner can run by hand; always the validated executable path. */
  command: string;
  reason: null | 'PLATFORM_UNSUPPORTED' | 'RECENTLY_OPENED' | 'LAUNCH_FAILED';
};

const error = (code: string, message: string) => Object.assign(new Error(message), { code });
// cmd.exe and Terminal.app re-parse the path, so metacharacters are refused
// instead of escaped. Ordinary install paths (spaces, CJK, parentheses) pass.
const UNSAFE_PATH = /["%^&|<>!`$;\r\n\x00]/;
const recent = new Map<string, number>();
const RELAUNCH_GUARD_MS = 4000;

/**
 * Accept only an absolute path to an existing Antigravity CLI binary. The
 * model reader already executes this file, so this adds no new authority; the
 * name check keeps the login button from becoming a generic program launcher.
 */
export async function validateAntigravityExecutable(executable: string | undefined) {
  if (!executable || !path.isAbsolute(executable) || UNSAFE_PATH.test(executable))
    throw error('EXECUTABLE_UNAVAILABLE', 'Choose the Antigravity CLI program first.');
  if (!/^agy(?:\.exe)?$/i.test(path.basename(executable)))
    throw error('NATIVE_CONFIG_INVALID', 'Sign-in is only offered for the Antigravity CLI (agy).');
  const stat = await fs.stat(executable).catch(() => null);
  if (!stat?.isFile()) throw error('EXECUTABLE_UNAVAILABLE', 'The Antigravity CLI program was not found.');
  return path.normalize(executable);
}

/**
 * Open the CLI's own interactive sign-in in a new terminal window. agy shows
 * its account choice, opens the browser and asks for the verification code; it
 * stores the credential in the OS keyring, which every later Crossnode read
 * reuses. Crossnode never sees the code or token. The window runs with the
 * owner's normal environment so the credential lands where agy expects it,
 * plus the owner's local system proxy, which agy would otherwise ignore (the
 * code-for-token exchange then fails without TUN).
 */
export async function openAntigravityLogin(
  executable: string | undefined,
  options: { platform?: NodeJS.Platform; spawner?: typeof spawn; now?: () => number; proxy?: ProxyDependencies | false } = {},
): Promise<AntigravityLoginLaunch> {
  const program = await validateAntigravityExecutable(executable);
  const platform = options.platform ?? process.platform, now = options.now ?? Date.now;
  if (platform !== 'win32' && platform !== 'darwin')
    return { launched: false, command: `'${program}'`, reason: 'PLATFORM_UNSUPPORTED' };
  const network = options.proxy === false ? {}
    : (await resolveAntigravityProxy(process.env, { platform, ...options.proxy })).env;
  // The copyable command reproduces the same proxy in the owner's own PowerShell.
  const command = platform === 'win32'
    ? (network.HTTPS_PROXY ? `$env:HTTPS_PROXY='${network.HTTPS_PROXY}'; ` : '') + `& "${program}"`
    : `'${program}'`;
  const last = recent.get(program);
  if (last !== undefined && now() - last < RELAUNCH_GUARD_MS) return { launched: false, command, reason: 'RECENTLY_OPENED' };
  const run = options.spawner ?? spawn;
  const home = os.homedir(), startIn = UNSAFE_PATH.test(home) ? '' : ` /d "${home}"`;
  const child = platform === 'win32'
    // `start` gives agy its own console. /s strips only the outer quotes, so
    // the title and program path keep theirs.
    ? run(process.env.ComSpec || 'cmd.exe',
      ['/d', '/s', '/c', `"start "Antigravity CLI"${startIn} "${program}""`],
      { detached: true, stdio: 'ignore', windowsHide: false, windowsVerbatimArguments: true, cwd: home,
        env: { ...process.env, ...network, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } })
    : run('open', ['-a', 'Terminal', program], {
        detached: true,
        stdio: 'ignore',
        cwd: home,
        env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
      });
  const started = await new Promise<boolean>(resolve => {
    child.once('error', () => resolve(false));
    child.once('spawn', () => resolve(true));
  });
  if (!started) return { launched: false, command, reason: 'LAUNCH_FAILED' };
  child.unref();
  recent.set(program, now());
  return { launched: true, command, reason: null };
}

export type AntigravityLoginState =
  | 'starting'
  | 'awaiting_code'
  | 'verifying'
  | 'succeeded'
  | 'failed'
  | 'cancelled';

export interface AntigravityLoginSessionView {
  id: string;
  state: AntigravityLoginState;
  auth_url: string | null;
  email: string | null;
  error: string | null;
  reason: string | null;
  command: string;
  started_at: string;
  updated_at: string;
}

export interface AntigravityLoginProcess {
  stdin: NodeJS.WritableStream | null;
  stdout: NodeJS.ReadableStream | null;
  stderr: NodeJS.ReadableStream | null;
  pid?: number;
  once(event: string, listener: (...args: any[]) => void): this;
  kill?(signal?: NodeJS.Signals | number): boolean;
  terminate?: () => void | Promise<void>;
}

export interface AntigravityCustomLoginLaunch {
  executable: string;
  scopeKey: string;
  nodeId: string;
  command: string;
  spawn: () => Promise<AntigravityLoginProcess> | AntigravityLoginProcess;
}

export interface AntigravityLoginSessionOptions {
  platform?: NodeJS.Platform;
  spawner?: typeof spawn;
  now?: () => number;
  proxy?: ProxyDependencies | false;
  timeoutMs?: number;
  awaitingFallbackMs?: number;
  onSucceeded?: (info: { executable: string; email: string | null; nodeId?: string; scopeKey?: string }) => void;
}

const ANSI_PATTERN = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const AUTH_URL_PATTERN = /https:\/\/accounts\.google\.com\/[^\s"'<>]+/i;
const GENERIC_AUTH_URL_PATTERN = /https:\/\/[^\s"'<>]*(?:oauth|auth|login)[^\s"'<>]*/i;
const CODE_PROMPT_PATTERN =
  /(?:paste the authorization code|enter the authorization code|paste the code|full url of the page you land on)/i;
const LOGGED_IN_PATTERN = /logged in as\s+([^\s<>,"'()]+@[^\s<>,"'()]+?)(?:\.(?:\s|$)|\s|$)/i;
const INVALID_CODE_PATTERN =
  /(?:invalid callback url|please enter the authorization code|invalid_grant|invalid authorization code|malformed.*code|missing.*code)/i;
const MAX_SESSION_BUFFER = 64 * 1024;
const DEFAULT_LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_AWAITING_FALLBACK_MS = 2500;
const FINISHED_SESSION_TTL_MS = 10 * 60 * 1000;

function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, '');
}

export function extractAntigravityLoginSignals(text: string): {
  authUrl: string | null;
  awaitingCode: boolean;
  email: string | null;
  invalidCode: boolean;
} {
  const clean = stripAnsi(text);
  const urlMatch = clean.match(AUTH_URL_PATTERN) ?? clean.match(GENERIC_AUTH_URL_PATTERN);
  const authUrl = urlMatch?.[0] && urlMatch[0].length <= 2048 ? urlMatch[0] : null;
  const emailMatch = clean.match(LOGGED_IN_PATTERN);
  const email =
    emailMatch?.[1] && emailMatch[1].length <= 320 && !/[\x00-\x1f\x7f]/.test(emailMatch[1])
      ? emailMatch[1]
      : null;
  return {
    authUrl,
    awaitingCode: CODE_PROMPT_PATTERN.test(clean),
    email,
    invalidCode: INVALID_CODE_PATTERN.test(clean),
  };
}

interface InternalLoginSession {
  id: string;
  executable: string;
  scopeKey: string;
  nodeId?: string;
  child: AntigravityLoginProcess;
  view: AntigravityLoginSessionView;
  output: string;
  timer?: ReturnType<typeof setTimeout>;
  awaitingTimer?: ReturnType<typeof setTimeout>;
  settled: boolean;
  finishedAt?: number;
}

const isTerminalState = (state: AntigravityLoginState) =>
  state === 'succeeded' || state === 'failed' || state === 'cancelled';

/**
 * Runs `agy acp --login` silently (no visible console window) so Crossnode can
 * trigger Google browser sign-in and accept the pasted one-time authorization
 * code inline. The code is piped straight to `agy` stdin and never logged or
 * persisted; tokens stay solely in the OS keyring managed by `agy`.
 */
export class AntigravityLoginSessionManager {
  private sessions = new Map<string, InternalLoginSession>();
  private options: AntigravityLoginSessionOptions;
  private closed = false;

  constructor(options: AntigravityLoginSessionOptions = {}) {
    this.options = options;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private iso(): string {
    return new Date(this.now()).toISOString();
  }

  private prune() {
    const cutoff = this.now() - FINISHED_SESSION_TTL_MS;
    for (const [id, session] of this.sessions) {
      if (session.settled && (session.finishedAt ?? 0) < cutoff) this.sessions.delete(id);
    }
  }

  hasActive(executable?: string, scopeKey?: string): boolean {
    const key = scopeKey ?? (executable ? path.normalize(executable) : null);
    for (const session of this.sessions.values()) {
      if (session.settled) continue;
      if (!key || session.scopeKey === key) return true;
    }
    return false;
  }

  get(id: string): AntigravityLoginSessionView | null {
    this.prune();
    const session = this.sessions.get(id);
    return session ? { ...session.view } : null;
  }

  /**
   * Return the active login session for this executable/scope (so a remounted or
   * refreshed UI immediately sees `starting` / `awaiting_code` / `verifying`),
   * or a very recent failure (< 60s) if nothing is currently running.
   */
  activeFor(executable: string | undefined, scopeKey?: string): AntigravityLoginSessionView | null {
    this.prune();
    const key = scopeKey ?? (executable ? path.normalize(executable) : '');
    if (!key) return null;
    let recentFailure: InternalLoginSession | null = null;
    const recentCutoff = this.now() - 60_000;
    for (const session of this.sessions.values()) {
      if (session.scopeKey !== key) continue;
      if (!session.settled) return { ...session.view };
      if (
        session.view.state === 'failed' &&
        (session.finishedAt ?? 0) >= recentCutoff &&
        (!recentFailure || (session.finishedAt ?? 0) > (recentFailure.finishedAt ?? 0))
      ) {
        recentFailure = session;
      }
    }
    return recentFailure ? { ...recentFailure.view } : null;
  }

  async start(executable: string | undefined): Promise<AntigravityLoginSessionView> {
    if (this.closed) throw error('DISCONNECTED', 'Antigravity login manager is closed.');
    this.prune();
    const program = await validateAntigravityExecutable(executable);
    for (const existing of this.sessions.values()) {
      if (!existing.settled && existing.scopeKey === program) return { ...existing.view };
    }
    const platform = this.options.platform ?? process.platform;
    const network =
      this.options.proxy === false
        ? {}
        : (await resolveAntigravityProxy(process.env, { platform, ...this.options.proxy })).env;
    const command =
      platform === 'win32'
        ? (network.HTTPS_PROXY ? `$env:HTTPS_PROXY='${network.HTTPS_PROXY}'; ` : '') +
          `& "${program}" acp --login`
        : `'${program}' acp --login`;

    const home = os.homedir();
    const run = this.options.spawner ?? spawn;
    const child = run(program, ['acp', '--login'], {
      cwd: home,
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...network, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
    });
    return this.attachSession({
      program,
      scopeKey: program,
      command,
      child,
    });
  }

  async startCustom(launch: AntigravityCustomLoginLaunch): Promise<AntigravityLoginSessionView> {
    if (this.closed) throw error('DISCONNECTED', 'Antigravity login manager is closed.');
    this.prune();
    for (const existing of this.sessions.values()) {
      if (!existing.settled && existing.scopeKey === launch.scopeKey) return { ...existing.view };
    }
    const child = await launch.spawn();
    return this.attachSession({
      program: launch.executable,
      scopeKey: launch.scopeKey,
      nodeId: launch.nodeId,
      command: launch.command,
      child,
      alreadySpawned: true,
    });
  }

  private async attachSession(input: {
    program: string;
    scopeKey: string;
    nodeId?: string;
    command: string;
    child: AntigravityLoginProcess;
    alreadySpawned?: boolean;
  }): Promise<AntigravityLoginSessionView> {
    const { program, scopeKey, nodeId, command, child } = input;
    const timestamp = this.iso();
    const id = `agy-login-${randomUUID()}`;
    const session: InternalLoginSession = {
      id,
      executable: program,
      scopeKey,
      ...(nodeId ? { nodeId } : {}),
      child,
      output: '',
      settled: false,
      view: {
        id,
        state: 'starting',
        auth_url: null,
        email: null,
        error: null,
        reason: null,
        command,
        started_at: timestamp,
        updated_at: timestamp,
      },
    };
    this.sessions.set(id, session);

    const touch = () => {
      session.view.updated_at = this.iso();
    };
    const clearTimers = () => {
      if (session.timer) clearTimeout(session.timer);
      if (session.awaitingTimer) clearTimeout(session.awaitingTimer);
      session.timer = undefined;
      session.awaitingTimer = undefined;
    };
    const finish = (
      state: 'succeeded' | 'failed' | 'cancelled',
      patch: { reason?: string | null; error?: string | null } = {},
    ) => {
      if (session.settled) return;
      session.settled = true;
      session.finishedAt = this.now();
      clearTimers();
      session.view.state = state;
      if (patch.reason !== undefined) session.view.reason = patch.reason;
      if (patch.error !== undefined) session.view.error = patch.error;
      touch();
      if (state === 'succeeded') {
        this.options.onSucceeded?.({
          executable: program,
          email: session.view.email,
          ...(session.nodeId ? { nodeId: session.nodeId, scopeKey: session.scopeKey } : {}),
        });
      }
    };

    const outDecoder = new StringDecoder('utf8');
    const errDecoder = new StringDecoder('utf8');
    const ingest = (chunk: string) => {
      if (session.settled || !chunk) return;
      session.output = (session.output + chunk).slice(-MAX_SESSION_BUFFER);
      const signals = extractAntigravityLoginSignals(session.output);
      if (signals.authUrl && !session.view.auth_url) {
        session.view.auth_url = signals.authUrl;
        touch();
      }
      if (signals.email) {
        session.view.email = signals.email;
        touch();
      }
      const chunkSignals = extractAntigravityLoginSignals(chunk);
      if (chunkSignals.invalidCode) {
        session.view.state = 'awaiting_code';
        session.view.reason = 'INVALID_CODE';
        session.view.error = '授权码无效或已过期，请重新复制网页中的授权码并提交。';
        touch();
        return;
      }
      if (
        (signals.awaitingCode || signals.authUrl) &&
        session.view.state === 'starting'
      ) {
        session.view.state = 'awaiting_code';
        touch();
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => ingest(outDecoder.write(chunk)));
    child.stderr?.on('data', (chunk: Buffer) => ingest(errDecoder.write(chunk)));
    child.stdin?.on('error', () => {});
    child.once('error', () => {
      finish('failed', {
        reason: 'LAUNCH_FAILED',
        error: '无法启动 Antigravity 登录进程，请检查 CLI 路径。',
      });
    });
    child.once('close', (code) => {
      ingest(outDecoder.end());
      ingest(errDecoder.end());
      if (session.settled) return;
      if (code === 0) {
        finish('succeeded', { reason: null, error: null });
        return;
      }
      const cleanOutput = stripAnsi(session.output);
      const classified = classifyAntigravityText(cleanOutput);
      if (classified === 'NETWORK_UNREACHABLE') {
        finish('failed', {
          reason: 'NETWORK_UNREACHABLE',
          error: '无法连接 Google 认证服务，请确认系统代理已开启并允许 Google 访问。',
        });
      } else if (INVALID_CODE_PATTERN.test(cleanOutput)) {
        finish('failed', {
          reason: 'INVALID_CODE',
          error: '授权码无效或已过期，请点击重新登录再试。',
        });
      } else {
        const lastLine = cleanOutput
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(
            (line) =>
              line.length > 0 &&
              !/^https?:\/\//i.test(line) &&
              !/open this link|paste the authorization code|press enter/i.test(line),
          )
          .pop();
        const detail = lastLine
          ? lastLine
              .replace(/https?:\/\/\S+/gi, '[url]')
              .replace(/\b4\/[A-Za-z0-9._-]{10,}\b/g, '[code]')
              .slice(0, 180)
          : '';
        finish('failed', {
          reason: 'LOGIN_FAILED',
          error: detail
            ? `Antigravity 登录失败（退出码 ${code ?? 'unknown'}）：${detail}`
            : `Antigravity 登录未完成（退出码 ${code ?? 'unknown'}），请重试。`,
        });
      }
    });

    const terminateProcess = async (proc: AntigravityLoginProcess) => {
      if (proc.terminate) {
        await proc.terminate();
      } else {
        await terminateOwned(proc as ChildProcessWithoutNullStreams);
      }
    };

    const timeoutMs = this.options.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS;
    session.timer = setTimeout(() => {
      void terminateProcess(child).catch(() => {});
      finish('failed', {
        reason: 'LOGIN_TIMEOUT',
        error: '登录等待超时，请重新发起登录。',
      });
    }, timeoutMs);
    session.timer.unref?.();

    const fallbackMs = this.options.awaitingFallbackMs ?? DEFAULT_AWAITING_FALLBACK_MS;
    session.awaitingTimer = setTimeout(() => {
      if (!session.settled && session.view.state === 'starting') {
        session.view.state = 'awaiting_code';
        touch();
      }
    }, fallbackMs);
    session.awaitingTimer.unref?.();

    const spawned = input.alreadySpawned
      ? !session.settled
      : await new Promise<boolean>((resolve) => {
          if (session.settled) return resolve(false);
          child.once('spawn', () => resolve(true));
          child.once('error', () => resolve(false));
        });
    if (!spawned && !session.settled) {
      finish('failed', {
        reason: 'LAUNCH_FAILED',
        error: '无法启动 Antigravity 登录进程。',
      });
    }
    return { ...session.view };
  }

  submit(id: string, rawCode: string): AntigravityLoginSessionView {
    const session = this.sessions.get(id);
    if (!session) throw error('NOT_FOUND', 'Antigravity login session was not found.');
    if (isTerminalState(session.view.state)) {
      throw error('INVALID_REQUEST', 'This login session has already finished.');
    }
    const clean = rawCode.trim();
    if (!clean || clean.length > 4096 || /[\r\n\x00-\x1f\x7f]/.test(clean)) {
      throw error('INVALID_REQUEST', '请输入有效的单行授权码或回调链接。');
    }
    const stdin = session.child.stdin as (NodeJS.WritableStream & { destroyed?: boolean }) | null;
    if (!stdin || stdin.destroyed) {
      throw error('LOGIN_FAILED', '登录进程输入通道已关闭，请重新发起登录。');
    }
    session.view.state = 'verifying';
    session.view.error = null;
    session.view.reason = null;
    session.view.updated_at = this.iso();
    stdin.write(clean + '\n');
    return { ...session.view };
  }

  async cancel(id: string): Promise<AntigravityLoginSessionView | null> {
    const session = this.sessions.get(id);
    if (!session) return null;
    if (!session.settled) {
      session.settled = true;
      session.finishedAt = this.now();
      if (session.timer) clearTimeout(session.timer);
      if (session.awaitingTimer) clearTimeout(session.awaitingTimer);
      session.timer = undefined;
      session.awaitingTimer = undefined;
      session.view.state = 'cancelled';
      session.view.error = null;
      session.view.reason = null;
      session.view.updated_at = this.iso();
      if (session.child.terminate) {
        await Promise.resolve(session.child.terminate()).catch(() => {});
      } else {
        await terminateOwned(session.child as ChildProcessWithoutNullStreams).catch(() => {});
      }
    }
    return { ...session.view };
  }

  async close(): Promise<void> {
    this.closed = true;
    const ids = [...this.sessions.keys()];
    await Promise.allSettled(ids.map((id) => this.cancel(id)));
    this.sessions.clear();
  }

  listActive(): AntigravityLoginSessionView[] {
    return [...this.sessions.values()]
      .filter((session) => !session.settled && !isTerminalState(session.view.state))
      .map((session) => ({ ...session.view }));
  }
}
