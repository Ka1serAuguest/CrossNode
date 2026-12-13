import path from 'node:path';
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { fail, toolSchemas, type CommandProfile } from '../../contracts/src/index.ts';
import { resolveRequestedShell } from './command-shell.ts';
import { inside } from './files.ts';

export type NodeCommandProfile = Omit<CommandProfile, 'timeout_ms'> & { timeout_ms: number | null };

export interface ResolvedNodeShim {
  executable: string;
  prefixArgs: string[];
  shimName: string;
}

export interface ResolvedNodeCommand {
  profile: NodeCommandProfile;
  executable: string;
  cwd: string;
  prefixArgs: string[];
  shimName?: string;
}

const windows = process.platform === 'win32';
const MAX_CMD_SHIM_BYTES = 16 * 1024;
const UNSAFE_SHIM_PATH_RE = /[%&|^<>!`"';$*?[\]{}()\r\n]/;
const JS_ENTRY_EXT_RE = /\.(?:js|cjs|mjs)$/i;

function pathInside(root: string, target: string): boolean {
  const normalizedRoot = path.resolve(root);
  const normalizedTarget = path.resolve(target);
  return inside(
    windows ? normalizedRoot.toLowerCase() : normalizedRoot,
    windows ? normalizedTarget.toLowerCase() : normalizedTarget,
  );
}
function environmentValue(name: string, env: NodeJS.ProcessEnv = process.env) {
  const key = windows ? Object.keys(env).find(key => key.toLowerCase() === name.toLowerCase()) : name;
  return key ? env[key] : undefined;
}

function normalizeShimRelPath(raw: string): string | null {
  const cleaned = raw.replace(/^[\\/]+/, '');
  if (!cleaned || cleaned.includes('\0') || UNSAFE_SHIM_PATH_RE.test(cleaned)) return null;
  if (path.win32.isAbsolute(cleaned) || path.posix.isAbsolute(cleaned) || /^[a-zA-Z]:/.test(cleaned)) {
    return null;
  }
  if (!JS_ENTRY_EXT_RE.test(cleaned)) return null;
  return cleaned;
}

function allLinesMatch(lines: readonly string[], patterns: readonly RegExp[]): boolean {
  return lines.every(line => patterns.some(pattern => pattern.test(line)));
}

/** Recognize ONLY verified standard Node.js CLI `.cmd` wrapper templates (npm/npx/corepack/cmd-shim).
 * Arbitrary `.cmd` scripts or wrappers with extra batch logic return null and are rejected. */
function extractNodeShimRelPath(content: string): string | null {
  const lines = content
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0);
  if (lines.length === 0) return null;

  const last = lines[lines.length - 1];
  const body = lines.slice(0, -1);

  // 1. Official Node.js npm.cmd / npx.cmd wrapper
  const npmExecMatch = /^"%NODE_EXE%"\s+"%(NPM|NPX)_CLI_JS%"\s+%\*$/i.exec(last);
  if (npmExecMatch) {
    const kind = npmExecMatch[1].toUpperCase();
    const cliAssignRe = new RegExp(
      `^SET\\s+"?${kind}_CLI_JS=%~dp0[\\\\/]?(node_modules[\\\\/]npm[\\\\/]bin[\\\\/]${kind.toLowerCase()}-cli\\.js)"?$`,
      'i',
    );
    const cliLine = body.find(line => cliAssignRe.test(line));
    const cliMatch = cliLine ? cliAssignRe.exec(cliLine) : null;
    const allowedNpmLines: readonly RegExp[] = [
      /^(?:::|REM\b)/i,
      /^@?ECHO\s+OFF$/i,
      /^@?(?:SETLOCAL|ENDLOCAL)$/i,
      /^SET\s+"?NODE_EXE=(?:%~dp0[\\/]?node\.exe|node)"?$/i,
      /^IF\s+(?:NOT\s+)?EXIST\s+"%(?:NODE_EXE|NPM_PREFIX_(?:NPM|NPX)_CLI_JS)%"\s*\($/i,
      /^SET\s+"?NPM_PREFIX_JS=%~dp0[\\/]?node_modules[\\/]npm[\\/]bin[\\/]npm-prefix\.js"?$/i,
      /^FOR\s+\/F\s+"delims="\s+%%F\s+IN\s+\('(?:CALL\s+)?"%NODE_EXE%"\s+"%NPM_PREFIX_JS%"'\)\s+DO\s*\($/i,
      /^SET\s+"?NPM_PREFIX_(?:NPM|NPX)_CLI_JS=%%F[\\/]?node_modules[\\/]npm[\\/]bin[\\/](?:npm|npx)-cli\.js"?$/i,
      /^SET\s+"?(?:NPM|NPX)_CLI_JS=%NPM_PREFIX_(?:NPM|NPX)_CLI_JS%"?$/i,
      /^\)$/,
      cliAssignRe,
    ];
    if (cliMatch && allLinesMatch(body, allowedNpmLines)) {
      return normalizeShimRelPath(cliMatch[1]);
    }
    return null;
  }

  // 2. Standard modern cmd-shim (npm 7+, pnpm, yarn, node_modules/.bin/*.cmd)
  const modernShimMatch =
    /^(?:endLocal\s*&\s*goto\s+#_undefined_#\s+2>NUL\s*\|\|\s*title\s+%COMSPEC%\s*&\s*)?"%_prog%"\s+"%dp0%([^"]+)"\s+%\*$/i.exec(
      last,
    );
  if (modernShimMatch) {
    const allowedModernLines: readonly RegExp[] = [
      /^(?:::|REM\b)/i,
      /^@?ECHO\s+OFF$/i,
      /^GOTO\s+start$/i,
      /^:find_dp0$/i,
      /^SET\s+"?dp0=%~dp0"?$/i,
      /^EXIT\s+\/b$/i,
      /^:start$/i,
      /^@?SETLOCAL$/i,
      /^CALL\s+:find_dp0$/i,
      /^@?IF\s+EXIST\s+"%dp0%[\\/]?node\.exe"\s*\($/i,
      /^SET\s+"?_prog=%dp0%[\\/]?node\.exe"?$/i,
      /^\)\s*ELSE\s*\($/i,
      /^SET\s+"?_prog=node"?$/i,
      /^@?SET\s+"?PATHEXT=%PATHEXT:;\.JS;=;%"?$/i,
      /^\)$/,
    ];
    if (allLinesMatch(body, allowedModernLines)) {
      return normalizeShimRelPath(modernShimMatch[1]);
    }
    return null;
  }

  // 3. Direct single-command Node.js wrapper (corepack.cmd, "%NODE_EXE%" "%~dp0\...", "%~dp0\node.exe" "%~dp0\...")
  const directMatch =
    /^@?(?:"%NODE_EXE%"|"%~dp0[\\/]?node\.exe"|node)\s+"%~dp0([^"]+)"\s+%\*$/i.exec(last);
  if (directMatch) {
    const allowedDirectLines: readonly RegExp[] = [
      /^(?:::|REM\b)/i,
      /^@?ECHO\s+OFF$/i,
      /^@?(?:SETLOCAL|ENDLOCAL)$/i,
      /^SET\s+"?NODE_EXE=(?:%~dp0[\\/]?node\.exe|node)"?$/i,
      /^IF\s+NOT\s+EXIST\s+"%NODE_EXE%"\s*\($/i,
      /^\)$/,
    ];
    if (allLinesMatch(body, allowedDirectLines)) {
      return normalizeShimRelPath(directMatch[1]);
    }
    return null;
  }

  // 4. Legacy cmd-shim (npm 6, yarn v1, older corepack.cmd)
  const legacySiblingRe = /^"%~dp0[\\/]?node\.exe"\s+"%~dp0([^"]+)"\s+%\*$/i;
  const legacyPathRe = /^node\s+"%~dp0([^"]+)"\s+%\*$/i;
  const siblingExec = lines.find(line => legacySiblingRe.test(line));
  const pathExec = lines.find(line => legacyPathRe.test(line));
  if (siblingExec && pathExec) {
    const siblingRel = normalizeShimRelPath(legacySiblingRe.exec(siblingExec)![1]);
    const pathRel = normalizeShimRelPath(legacyPathRe.exec(pathExec)![1]);
    const allowedLegacyLines: readonly RegExp[] = [
      /^(?:::|REM\b)/i,
      /^@?ECHO\s+OFF$/i,
      /^@?IF\s+EXIST\s+"%~dp0[\\/]?node\.exe"\s*\($/i,
      /^\)\s*ELSE\s*\($/i,
      /^@?SETLOCAL$/i,
      /^@?SET\s+"?PATHEXT=%PATHEXT:;\.JS;=;%"?$/i,
      /^\)$/,
      legacySiblingRe,
      legacyPathRe,
    ];
    if (siblingRel && pathRel && siblingRel.toLowerCase() === pathRel.toLowerCase() && allLinesMatch(lines, allowedLegacyLines)) {
      return siblingRel;
    }
  }

  return null;
}

export async function resolveNodeCmdShim(
  resolvedCmd: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ResolvedNodeShim | null> {
  let info;
  try {
    info = await fs.stat(resolvedCmd);
  } catch {
    return null;
  }
  if (!info.isFile() || info.size > MAX_CMD_SHIM_BYTES) return null;
  let content: string;
  try {
    content = await fs.readFile(resolvedCmd, 'utf8');
  } catch {
    return null;
  }
  const relScript = extractNodeShimRelPath(content);
  if (!relScript) return null;

  const shimDir = path.dirname(resolvedCmd);
  const scriptCandidate = path.resolve(shimDir, relScript);
  let resolvedScript: string;
  try {
    if (!(await fs.stat(scriptCandidate)).isFile()) return null;
    resolvedScript = await fs.realpath(scriptCandidate);
  } catch {
    return null;
  }
  if (!JS_ENTRY_EXT_RE.test(resolvedScript)) return null;

  let nodeExe: string | null = null;
  const siblingNode = path.join(shimDir, 'node.exe');
  try {
    if ((await fs.stat(siblingNode)).isFile()) {
      nodeExe = await fs.realpath(siblingNode);
    }
  } catch {
    // Fall back to resolving `node` on PATH.
  }
  if (!nodeExe) {
    try {
      const resolvedNode = await executablePath('node', env, false);
      nodeExe = resolvedNode.executable;
    } catch {
      return null;
    }
  }
  return {
    executable: nodeExe,
    prefixArgs: [resolvedScript],
    shimName: path.basename(resolvedCmd, path.extname(resolvedCmd)).toLowerCase(),
  };
}

/** Resolve only on the execution Host. Never use a shell, the caller's PATH or
 * implicit current-directory lookup. Return the real absolute target so it can
 * be frozen in the approval envelope before execution. */
async function executablePath(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  allowCmdShim = true,
): Promise<{ executable: string; prefixArgs: string[]; shimName?: string }> {
  const absolute = path.isAbsolute(name);
  if (!absolute && (!name || /[\\/:]/.test(name)))
    fail('INVALID_REQUEST', 'Use a bare program name from the execution node PATH, or an absolute executable path; relative executable paths are not supported.');
  const extensions = windows && !path.extname(name)
    ? (environmentValue('PATHEXT', env) || '.COM;.EXE;.BAT;.CMD').split(';').filter(ext => /^\.[a-z0-9]+$/i.test(ext))
    : [''];
  const directories = absolute ? [] : (environmentValue('PATH', env) ?? '').split(path.delimiter)
    .map(entry => entry.startsWith('"') && entry.endsWith('"') ? entry.slice(1, -1) : entry)
    .filter(entry => path.isAbsolute(entry));
  const candidates = absolute ? [name] : directories.flatMap(directory => extensions.map(ext => path.join(directory, name + ext)));
  let denied = false;
  for (const candidate of candidates) {
    try {
      if (!(await fs.stat(candidate)).isFile()) continue;
      const resolved = await fs.realpath(candidate);
      if (windows && /\.(cmd|bat|ps1|vbs|vbe|js|jse|wsf|wsh)$/i.test(resolved)) {
        if (allowCmdShim && /\.cmd$/i.test(resolved)) {
          const shim = await resolveNodeCmdShim(resolved, env);
          if (shim) return shim;
        }
        fail(
          'INVALID_REQUEST',
          `The program resolves to a script (${path.basename(resolved)}), not a native executable. Use the execution node default_shell explicitly for .cmd/.bat scripts, or an explicit interpreter and argv.`,
        );
      }
      if (!windows) await fs.access(resolved, constants.X_OK);
      return { executable: resolved, prefixArgs: [] };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') continue;
      if (code === 'EACCES' || code === 'EPERM') { denied = true; continue; }
      throw error;
    }
  }
  if (denied) fail('SCOPE_DENIED', 'The execution node account cannot execute the requested program. Check its file permissions or provide another absolute executable path.');
  fail('NOT_FOUND', absolute
    ? 'The executable file does not exist on the execution node. Check its absolute path.'
    : 'The program was not found in the execution node PATH. Install it there, update that Host account PATH, or supply an absolute executable path. Current and relative directories are not searched implicitly.');
}

/** An explicit argv process on the Host node. Shell syntax is never implicitly interpreted. */
export async function resolveNodeCommand(
  input: Record<string, unknown>,
  projectRoot: string,
  workspaceJailed = false,
): Promise<ResolvedNodeCommand> {
  const args = toolSchemas.commands_exec.parse(input);
  let cwd = args.cwd ?? projectRoot;
  if (!path.isAbsolute(cwd)) fail('INVALID_REQUEST','The working directory must be an absolute path on the execution node.');
  if (
    (args.executable?.includes('\0') ?? false) ||
    (args.script?.includes('\0') ?? false) ||
    cwd.includes('\0') ||
    args.args.some(value => value.includes('\0'))
  )
    fail('INVALID_REQUEST','Executable, script, directory and arguments cannot contain NUL.');
  let realProjectRoot: string | undefined;
  if (workspaceJailed) {
    realProjectRoot = await fs.realpath(projectRoot);
    if (args.cwd !== undefined && !pathInside(projectRoot, cwd) && !pathInside(realProjectRoot, cwd)) {
      fail('SCOPE_DENIED', 'Command working directory must stay within the assigned workspace.');
    }
  }
  let cwdInfo;
  try { cwdInfo = await fs.stat(cwd); }
  catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(String((error as NodeJS.ErrnoException).code)))
      fail('NOT_FOUND', 'The working directory does not exist on the execution node. Create it first or choose an existing directory.');
    throw error;
  }
  if (!cwdInfo.isDirectory()) fail('INVALID_REQUEST','The working directory must be an existing directory on the execution node.');
  if (workspaceJailed) {
    const realCwd = await fs.realpath(cwd);
    if (!pathInside(realProjectRoot!, realCwd)) {
      fail('SCOPE_DENIED', 'Command working directory must stay within the assigned workspace.');
    }
    cwd = realCwd;
  }
  if (typeof args.script === 'string') {
    const shellInfo = await resolveRequestedShell(args.shell ?? 'default');
    const resolvedShell = await executablePath(shellInfo.executable);
    const prefixArgs = [...resolvedShell.prefixArgs, ...shellInfo.args_prefix, args.script];
    return {
      cwd,
      executable: resolvedShell.executable,
      prefixArgs,
      ...(resolvedShell.shimName ? { shimName: resolvedShell.shimName } : {}),
      profile: {
        id: 'node-command',
        executable: resolvedShell.executable,
        args: [...prefixArgs, ...args.args],
        timeout_ms: args.timeout_ms,
        max_output_bytes: args.max_output_bytes,
      },
    };
  }
  if (typeof args.executable !== 'string' || !args.executable) {
    fail('INVALID_REQUEST', 'Provide either executable or script.');
  }
  const resolved = await executablePath(args.executable);
  return {
    cwd,
    executable: resolved.executable,
    prefixArgs: resolved.prefixArgs,
    ...(resolved.shimName ? { shimName: resolved.shimName } : {}),
    profile: {
      id: 'node-command',
      executable: resolved.executable,
      args: [...resolved.prefixArgs, ...args.args],
      timeout_ms: args.timeout_ms,
      max_output_bytes: args.max_output_bytes,
    },
  };
}
