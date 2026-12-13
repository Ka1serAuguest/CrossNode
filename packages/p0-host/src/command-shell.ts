import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { fail } from '../../contracts/src/index.ts';

export type RequestedShellKind = 'default' | 'pwsh' | 'powershell' | 'cmd' | 'bash' | 'sh';

type HasFile = (filename: string) => Promise<boolean>;
const hasFile: HasFile = filename => fs.stat(filename).then(stat => stat.isFile(), () => false);
export function environmentValue(env: NodeJS.ProcessEnv, name: string) {
  return Object.entries(env).find(([key]) => key.toUpperCase() === name.toUpperCase())?.[1];
}

/** Prefer a standard installation, then absolute PATH entries. Never search cwd. */
export async function findPowerShell7(env: NodeJS.ProcessEnv = process.env, exists: HasFile = hasFile) {
  const candidates = [
    path.win32.join(environmentValue(env, 'PROGRAMFILES') ?? 'C:\\Program Files', 'PowerShell', '7', 'pwsh.exe'),
    ...(environmentValue(env, 'PATH') ?? '').split(';').map(directory => directory.trim().replace(/^"|"$/g, ''))
      .filter(directory => path.win32.isAbsolute(directory))
      .map(directory => path.win32.join(directory, 'pwsh.exe')),
  ];
  for (const filename of [...new Set(candidates)]) if (await exists(filename)) return filename;
  return null;
}

export async function commandShell(options: {
  platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; hasFile?: HasFile;
} = {}) {
  if ((options.platform ?? process.platform) !== 'win32')
    return { executable: '/bin/sh', args_prefix: ['-lc'], kind: 'sh' as const };
  const env = options.env ?? process.env;
  const pwsh = await findPowerShell7(env, options.hasFile);
  return {
    executable: pwsh ?? path.win32.join(environmentValue(env, 'SYSTEMROOT') ?? 'C:\\Windows',
      'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args_prefix: ['-NoProfile', '-NonInteractive', '-Command'],
    kind: pwsh ? 'pwsh' as const : 'powershell' as const,
  };
}

export async function resolveRequestedShell(
  requested: RequestedShellKind = 'default',
  options: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; hasFile?: HasFile } = {},
): Promise<{ executable: string; args_prefix: string[]; kind: string }> {
  if (!requested || requested === 'default') {
    return commandShell(options);
  }
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const exists = options.hasFile ?? hasFile;
  const win = platform === 'win32';
  const pathDirs = (environmentValue(env, 'PATH') ?? '')
    .split(win ? ';' : path.posix.delimiter)
    .map((entry) => entry.trim().replace(/^"|"$/g, ''))
    .filter((entry) => (win ? path.win32.isAbsolute(entry) : path.posix.isAbsolute(entry)));
  if (win) {
    const systemRoot = environmentValue(env, 'SYSTEMROOT') ?? 'C:\\Windows';
    const programFiles = environmentValue(env, 'PROGRAMFILES') ?? 'C:\\Program Files';
    if (requested === 'pwsh') {
      const pwsh = await findPowerShell7(env, exists);
      if (!pwsh) fail('NOT_FOUND', 'PowerShell 7 (pwsh) is not installed on this execution node.');
      return { executable: pwsh, args_prefix: ['-NoProfile', '-NonInteractive', '-Command'], kind: 'pwsh' };
    }
    if (requested === 'powershell') {
      const ps = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      if (!(await exists(ps))) fail('NOT_FOUND', 'Windows PowerShell is not available on this execution node.');
      return { executable: ps, args_prefix: ['-NoProfile', '-NonInteractive', '-Command'], kind: 'powershell' };
    }
    if (requested === 'cmd') {
      const cmd = path.win32.join(systemRoot, 'System32', 'cmd.exe');
      if (!(await exists(cmd))) fail('NOT_FOUND', 'cmd.exe is not available on this execution node.');
      return { executable: cmd, args_prefix: ['/d', '/c'], kind: 'cmd' };
    }
    const exeName = requested === 'bash' ? 'bash.exe' : 'sh.exe';
    const candidates = [
      path.win32.join(programFiles, 'Git', 'bin', exeName),
      path.win32.join(programFiles, 'Git', 'usr', 'bin', exeName),
      ...pathDirs.map((dir) => path.win32.join(dir, exeName)),
    ];
    for (const candidate of [...new Set(candidates)]) {
      if (await exists(candidate)) {
        return {
          executable: candidate,
          args_prefix: requested === 'bash' ? ['-lc'] : ['-c'],
          kind: requested,
        };
      }
    }
    fail('NOT_FOUND', `Shell "${requested}" is not installed on this execution node.`);
  }
  if (requested === 'powershell' || requested === 'cmd') {
    fail('NOT_FOUND', `Shell "${requested}" is not available on POSIX execution nodes.`);
  }
  if (requested === 'sh') {
    const candidates = ['/bin/sh', '/usr/bin/sh', ...pathDirs.map((dir) => path.posix.join(dir, 'sh'))];
    for (const candidate of [...new Set(candidates)]) {
      if (await exists(candidate)) return { executable: candidate, args_prefix: ['-lc'], kind: 'sh' };
    }
    fail('NOT_FOUND', 'Shell "sh" is not available on this execution node.');
  }
  if (requested === 'bash') {
    const candidates = ['/bin/bash', '/usr/bin/bash', '/usr/local/bin/bash', ...pathDirs.map((dir) => path.posix.join(dir, 'bash'))];
    for (const candidate of [...new Set(candidates)]) {
      if (await exists(candidate)) return { executable: candidate, args_prefix: ['-lc'], kind: 'bash' };
    }
    fail('NOT_FOUND', 'Shell "bash" is not installed on this execution node.');
  }
  const pwshCandidates = ['/usr/bin/pwsh', '/usr/local/bin/pwsh', ...pathDirs.map((dir) => path.posix.join(dir, 'pwsh'))];
  for (const candidate of [...new Set(pwshCandidates)]) {
    if (await exists(candidate)) {
      return { executable: candidate, args_prefix: ['-NoProfile', '-NonInteractive', '-Command'], kind: 'pwsh' };
    }
  }
  return fail('NOT_FOUND', 'PowerShell 7 (pwsh) is not installed on this execution node.');
}

type DetectedShell = { kind: string; executable: string; args_prefix: string[]; version?: string };
let cachedShells: { until: number; result: Promise<DetectedShell[]> } | undefined;

export function availableShells() {
  if (!cachedShells || cachedShells.until < Date.now())
    cachedShells = { until: Date.now() + 60_000, result: detectShells() };
  return cachedShells.result;
}

async function detectShells() {
  const shells: DetectedShell[] = [await commandShell()];
  const win = process.platform === 'win32';
  const system = path.join(process.env.SystemRoot ?? '', 'System32');
  const powershell = path.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const add = async (kind: string, executable: string, args_prefix: string[]) => {
    if (path.isAbsolute(executable) && !shells.some(s => s.kind === kind) && await hasFile(executable))
      shells.push({ kind, executable, args_prefix });
  };
  if (win) {
    await add('powershell', powershell, ['-NoProfile', '-NonInteractive', '-Command']);
    await add('cmd', path.join(system, 'cmd.exe'), ['/d', '/c']);
    await add('bash', path.join(process.env.ProgramFiles ?? '', 'Git', 'bin', 'bash.exe'), ['-lc']);
  }
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    for (const kind of win ? ['bash'] : ['bash', 'zsh', 'fish', 'pwsh'])
      await add(kind, path.join(dir, kind + (win ? '.exe' : '')), kind === 'pwsh' ? ['-NoProfile', '-Command'] : ['-lc']);
  }
  // Inspect version metadata via the OS shell. Never execute a PATH candidate for discovery.
  if (win && path.isAbsolute(powershell)) {
    try {
      const { stdout } = await promisify(execFile)(powershell, ['-NoProfile', '-NonInteractive', '-Command',
        '$PSVersionTable.PSVersion.ToString(); foreach ($p in ($env:CN_SHELLS | ConvertFrom-Json)) { [Diagnostics.FileVersionInfo]::GetVersionInfo($p).ProductVersion }'],
      { env: { ...process.env, CN_SHELLS: JSON.stringify(shells.map(s => s.executable)) }, windowsHide: true, timeout: 1800 });
      const [ps, ...versions] = stdout.trim().split(/\r?\n/);
      shells.forEach((shell, index) => {
        const version = shell.kind === 'powershell' ? ps : versions[index];
        if (version && /^\d[\w.+ -]{0,64}$/.test(version)) shell.version = version;
      });
    } catch { /* Paths are still usable when metadata is unavailable. */ }
  }
  return shells;
}
