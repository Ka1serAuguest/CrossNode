import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import path from 'node:path';
import { parse, type TomlTable } from 'smol-toml';

const digest = (data: string | Buffer) =>
  'sha256:' + createHash('sha256').update(data).digest('hex');

// Keep TOML types and array order distinct. Sorting only table keys makes
// comments, whitespace and key ordering irrelevant to the binding.
function stable(value: unknown): unknown {
  if (value instanceof Date) return ['date', value.toISOString()];
  if (Array.isArray(value)) return ['array', value.map(stable)];
  if (value && typeof value === 'object')
    return [
      'table',
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => [key, stable(item)]),
    ];
  return [typeof value, Object.is(value, -0) ? '-0' : String(value)];
}

function table(value: unknown): value is TomlTable {
  return !!value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date);
}

// A Store update moves this exact helper. Keep the package, architecture,
// relative executable and every argument bound. Never generalize arbitrary
// commands containing a version number, or follow a redirected installation.
const storeVersion = /^\d{1,5}(?:\.\d{1,5}){3}$/;
function storeNotification(config: TomlTable) {
  const args = config.notify;
  const root = process.env.ProgramFiles;
  if (process.platform !== 'win32' || !root || !path.isAbsolute(root) ||
      !Array.isArray(args) || typeof args[0] !== 'string') return;
  const executable = args[0];
  const prefix = path.join(root, 'WindowsApps', 'OpenAI.Codex_');
  if (!executable.startsWith(prefix)) return;
  const parts = /^([\d.]+)_(x64|arm64)__2p2nqsd0c76g0\\app\\resources\\cua_node\\bin\\node_modules\\@oai\\sky\\bin\\windows\\codex-computer-use\.exe$/.exec(executable.slice(prefix.length));
  if (!parts || !storeVersion.test(parts[1])) return;
  try {
    if (fs.realpathSync.native(executable).toLowerCase() !== executable.toLowerCase() ||
        !fs.lstatSync(executable).isFile()) return;
  } catch {
    return;
  }
  const version = parts[1];
  const suffix = executable.slice(prefix.length + version.length);
  const withVersion = (v: string) =>
    digest(JSON.stringify(stable({ ...config, notify: [prefix + v + suffix, ...args.slice(1)] })));
  // Older v2 pins have no version metadata. A sibling package reference
  // supplies a candidate only; the entire v2 digest still has to match.
  const servers = config.mcp_servers;
  const repl = table(servers) ? servers.node_repl : undefined;
  const command = table(repl) ? repl.command : undefined;
  const sibling = typeof command === 'string' && command.startsWith(prefix)
    ? command.slice(prefix.length).split('_', 1)[0] : undefined;
  return { version, sibling, withVersion };
}

function layer(bytes: Buffer | null, named: boolean) {
  const config: TomlTable = bytes
    ? parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes), { integersAsBigInt: true })
    : {};
  // Codex owns project trust and applies it when resolving project layers.
  // Keep unknown settings, commands, provider definitions and permissions bound.
  if (table(config.projects)) {
    for (const [name, project] of Object.entries(config.projects)) {
      if (
        table(project) &&
        Object.keys(project).length === 1 &&
        (project.trust_level === 'trusted' || project.trust_level === 'untrusted')
      )
        delete config.projects[name];
    }
    if (!Object.keys(config.projects).length) delete config.projects;
  }
  for (const key of [
    'model_reasoning_effort',
    'model_reasoning_summary',
    'service_tier',
    'model_verbosity',
    'personality',
    'model_context_window',
    'model_auto_compact_token_limit',
  ])
    delete config[key];
  for (const [section, keys] of [
    ['tui', ['status_line', 'terminal_title', 'theme', 'show_tooltips', 'show_server_version_notice', 'raw_output_mode', 'vim_mode_default']],
    ['notice', ['hide_rate_limit_model_nudge', 'model_migrations', 'hide_gpt5_1_migration_prompt',
      'hide_gpt-5.1-codex-max_migration_prompt', 'hide_full_access_warning', 'hide_world_writable_warning']],
  ] as const) {
    const settings = config[section];
    if (!table(settings)) continue;
    for (const key of keys) delete settings[key];
    if (!Object.keys(settings).length) delete config[section];
  }
  // A named overlay can deliberately select a specific model.
  if (!named && typeof config.model === 'string') delete config.model;
  return config;
}

export function codexConfigBinding(
  base: Buffer | null,
  profile: string | undefined,
  overlay: Buffer | null,
  expected?: string,
) {
  const composite = (version: number, baseHash: string | null, overlayHash: string | null) =>
    digest(
      JSON.stringify({
        format: 'codex-native-config-v' + version,
        base: baseHash,
        profile: profile ?? null,
        overlay: overlayHash,
      }),
    );
  const oldOverlay = overlay && digest(overlay);
  const legacy = (bytes: Buffer | null) => composite(1, bytes && digest(bytes), oldOverlay);
  const original = legacy(base);
  const layerHash = (config: TomlTable) => digest(JSON.stringify(stable(config)));
  let baseHash: string;
  let contentHash: string;
  let overlayHash: string | null;
  let notification: ReturnType<typeof storeNotification>;
  try {
    const config = layer(base, false);
    baseHash = layerHash(config);
    overlayHash = overlay && layerHash(layer(overlay, true));
    notification = storeNotification(config);
    // Separate the domains so a literal placeholder in a custom command
    // can never match a normalized Store notification.
    contentHash = notification
      ? composite(3, notification.withVersion(''), overlayHash)
      : composite(2, baseHash, overlayHash);
  } catch {
    // If the CLI supports syntax we cannot parse, preserve the exact binding.
    // Never propagate a parser error containing the user's configuration.
    return { contentHash: original, matches: expected === original };
  }
  const matchesPriorBase = (previous: Buffer | null) => {
    const v1 = legacy(previous) === expected;
    if (!v1 && !notification) return false;
    try {
      const prior = layer(previous, false);
      const priorHash = layerHash(prior);
      if (v1 && priorHash === baseHash) return true;
      if (!notification || (!v1 && composite(2, priorHash, overlayHash) !== expected)) return false;
      const command = Array.isArray(prior.notify) ? prior.notify[0] : undefined;
      const version = typeof command === 'string' && /OpenAI\.Codex_([\d.]+)_/.exec(command)?.[1];
      return !!version && storeVersion.test(version) && notification.withVersion(version) === priorHash;
    } catch {
      return false;
    }
  };
  const matchesVersion = (version?: string) => {
    if (!notification || !version || !storeVersion.test(version)) return false;
    if (composite(2, notification.withVersion(version), overlayHash) === expected) return true;
    // A v1 pin needs the original bytes too. Recheck the semantic difference
    // even if a coincidental occurrence elsewhere could reproduce those bytes.
    if (!base) return false;
    const marker = 'OpenAI.Codex_' + notification.version + '_';
    const offset = base.indexOf(marker);
    return offset >= 0 && matchesPriorBase(Buffer.concat([
      base.subarray(0, offset), Buffer.from('OpenAI.Codex_' + version + '_'),
      base.subarray(offset + marker.length),
    ]));
  };
  let matches = expected === contentHash || expected === original;
  let previousVersion = expected === original ? notification?.version : undefined;
  if (!matches && expected && notification) {
    if (expected === composite(2, baseHash, overlayHash)) previousVersion = notification.version;
    else if (matchesVersion(notification.sibling)) previousVersion = notification.sibling;
    matches = previousVersion !== undefined;
  }
  if (expected && !matches && base) {
    // Multiple trust records can be appended between launches. Hash prefixes
    // incrementally and reparse only the one proven by the saved v1 digest.
    const marker = Buffer.from('[projects.');
    const prefix = createHash('sha256');
    let offset = 0;
    for (let start = base.indexOf(marker); start >= 0 && !matches; start = base.indexOf(marker, start + marker.length)) {
      if (start && base[start - 1] !== 10) continue;
      let end = start;
      while (end > offset && start - end < 4 && (base[end - 1] === 10 || base[end - 1] === 13)) end--;
      prefix.update(base.subarray(offset, end));
      offset = end;
      for (; offset <= start; offset++) {
        const candidate = 'sha256:' + prefix.copy().digest('hex');
        if (composite(1, candidate, oldOverlay) === expected) {
          matches = matchesPriorBase(base.subarray(0, offset));
          break;
        }
        prefix.update(base.subarray(offset, offset + 1));
      }
    }
    if (!matches) matches = matchesPriorBase(null);
  }
  return {
    contentHash, matches, matchesPriorBase,
    legacyStore: notification && expected && expected !== contentHash
      ? { previousVersion, matchesVersion } : undefined,
  };
}
