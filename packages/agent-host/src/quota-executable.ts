import * as fs from 'node:fs';
import path from 'node:path';
import { resolveAgentExecutableUpdate } from './agent-executable-update.ts';
import type { CatalogProfile } from './model-catalog.ts';

type ExecutableProfile = Pick<
  CatalogProfile,
  'provider' | 'node_id' | 'executable' | 'executable_args'
>;
export interface ExecutableResolutionOptions {
  platform?: NodeJS.Platform;
  localAppData?: string;
  searchPath?: string;
}

const managedSegment = /^(?:[a-f0-9]{8,64}|v?\d+\.\d+\.\d+(?:[-+][a-z0-9.-]+)?)$/i;

/** Compare a user's explicitly saved choice, never discover or select a replacement. */
export function savedCodexInstallationChange(previous: string, current: string): boolean {
  const data = process.env.LOCALAPPDATA;
  if (process.platform !== 'win32' || !data || !path.isAbsolute(data) || previous === current)
    return false;
  const managed = (file: string) => {
    if (!path.isAbsolute(file) || path.normalize(file) !== file || path.basename(file) !== 'codex.exe')
      return false;
    const dir = path.dirname(file);
    const root = path.dirname(dir);
    return (root === path.join(data, 'OpenAI', 'Codex', 'bin') && managedSegment.test(path.basename(dir))) ||
      (root === path.join(data, 'Crossnode', 'tools') && /^codex-cli-\d+\.\d+\.\d+(?:[-+][a-z0-9.-]+)?$/i.test(path.basename(dir)));
  };
  if (!managed(previous) || !managed(current)) return false;
  try {
    // The historical install may have been removed. Only the current one will run.
    return fs.realpathSync.native(current).toLowerCase() === current.toLowerCase() &&
      fs.lstatSync(current).isFile();
  } catch {
    return false;
  }
}

/** Recover a removed version only inside the current user's managed Codex installation. */
export function resolveAgentExecutable(
  profile: ExecutableProfile,
  options: ExecutableResolutionOptions = {},
): string | undefined {
  const executable = profile.executable;
  if (
    (options.platform ?? process.platform) !== 'win32' ||
    profile.node_id !== 'local' ||
    profile.provider !== 'codex' ||
    !executable ||
    profile.executable_args.length
  )
    return executable;
  // An existing path or a permission/I/O error must never select a different executable.
  try {
    fs.lstatSync(executable);
    return executable;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return executable;
  }
  const data = options.localAppData ?? process.env.LOCALAPPDATA;
  if (!data || !path.isAbsolute(data) || !path.isAbsolute(executable)) return executable;
  const root = path.resolve(data, 'OpenAI', 'Codex', 'bin');
  const relative = path.relative(root, path.resolve(executable)).replaceAll('\\', '/');
  const relativeParts = relative.split('/');
  if (relativeParts.length !== 2 || !managedSegment.test(relativeParts[0]) || relativeParts[1].toLowerCase() !== 'codex.exe')
    return executable;
  try {
    // Do not follow a redirected installation or a version directory junction.
    if (fs.realpathSync(root).toLowerCase() !== root.toLowerCase()) return executable;
    try {
      const previousDirectory = path.dirname(path.resolve(executable));
      const previousStat = fs.lstatSync(previousDirectory);
      if (!previousStat.isDirectory() || previousStat.isSymbolicLink()) return executable;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return executable;
    }
    const entries = fs
      .readdirSync(root, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() && !entry.isSymbolicLink() && managedSegment.test(entry.name),
      );
    // A bounded scan must not mistake a truncated candidate set for a unique match.
    if (entries.length > 64) return executable;
    const candidates: string[] = [];
    for (const entry of entries) {
      const filename = path.join(root, entry.name, 'codex.exe');
      try {
        const stat = fs.lstatSync(filename);
        if (stat.isFile() && !stat.isSymbolicLink() && stat.size >= 1024) candidates.push(filename);
      } catch (error) {
        // An unreadable candidate cannot be treated as absent to manufacture uniqueness.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return executable;
      }
    }
    // PATH may select only an exact candidate from this same installation.
    for (const directory of (options.searchPath ?? process.env.PATH ?? '').split(path.delimiter)) {
      if (!directory || !path.isAbsolute(directory)) continue;
      const candidate = path.resolve(directory, 'codex.exe');
      const match = candidates.find((file) => file.toLowerCase() === candidate.toLowerCase());
      if (match) return match;
    }
    return candidates.length === 1 ? candidates[0] : executable;
  } catch {
    return executable;
  }
}

/** Resolve metadata-reader executables on the actual Agent node. */
export async function quotaExecutable(
  profile: ExecutableProfile,
  options: ExecutableResolutionOptions = {},
): Promise<string | undefined> {
  const executable = resolveAgentExecutable(profile, options);
  if (!executable) return executable;
  // This async reader runs on the actual Agent node, including SSH quota readers.
  return (await resolveAgentExecutableUpdate({ ...profile, executable }, { platform: options.platform })).executable;
}
