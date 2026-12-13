/** Locates a Chromium executable for the browser daemon, downloads the pinned
 * chrome-headless-shell build when none exists, and explains launch failures.
 * Extraction is implemented here because Linux hosts often lack `unzip` and GNU tar cannot read zip.
 */
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, open, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { crc32, createInflateRaw } from 'node:zlib';
import { fail } from '../../contracts/src/index.ts';

export type BrowserPlatformKey = 'win64' | 'mac-arm64' | 'mac-x64' | 'linux64' | 'linux-arm64';

export interface ManagedChromiumBuild {
  url: string;
  size: number;
  sha256: string;
  /** Path of the binary inside the archive. */
  executable: string;
}

const REVISION = '156.0.8078.4';
const build = (platform: BrowserPlatformKey, size: number, sha256: string): ManagedChromiumBuild => ({
  url:
    'https://storage.googleapis.com/chrome-for-testing-public/' +
    REVISION + '/' + platform + '/chrome-headless-shell-' + platform + '.zip',
  size,
  sha256,
  executable:
    'chrome-headless-shell-' + platform + '/chrome-headless-shell' + (platform === 'win64' ? '.exe' : ''),
});

/** The Chrome for Testing build matched to the installed playwright-core (revision 1248). */
export const MANAGED_CHROMIUM_REVISION: {
  revision: string;
  playwrightRevision: string;
  platforms: Record<BrowserPlatformKey, ManagedChromiumBuild>;
} = {
  revision: REVISION,
  playwrightRevision: '1248',
  platforms: {
    win64: build('win64', 123826519, '5af4c82cf4b351ec4bad4c71dcf938af14fccea8a0eb0d5c2a7b49ccc922698c'),
    'mac-arm64': build('mac-arm64', 103778487, '94e4337b70cbc5638f0935fbc46b9f242bc7416f657e3fbe924baf348404b53d'),
    'mac-x64': build('mac-x64', 109130614, '8a9e4a32ba5b1a796f8b16d01896e355cf6662544d9743296394fd999d782331'),
    linux64: build('linux64', 125797539, 'c3e50596aef52c58f8fda3c6b3411c33d34c88b177b3ed1c2243359fd3b8ba20'),
    'linux-arm64': build('linux-arm64', 125711061, '81ab9d4d3c301dc5fdfb6c541b9e6632b16fc819a6a854460f40a76fe2b2c476'),
  },
};

// Chrome Headless Shell cannot display an interactive window, even with headless: false.
const windowsDesktopBuild: ManagedChromiumBuild = {
  url: 'https://storage.googleapis.com/chrome-for-testing-public/' + REVISION + '/win64/chrome-win64.zip',
  executable: 'chrome-win64/chrome.exe',
  size: 207073013,
  sha256: '220021ecfdad08c116fc71a153e65e3861ba841c531afc4f7acc7bd5d44b41db',
};

export interface BrowserExecutableResolution {
  executablePath?: string;
  channel?: 'chrome' | 'msedge';
  source: 'env' | 'managed_cache' | 'bundled' | 'system' | 'playwright_channel';
  platformKey: string;
}

export interface BrowserHostDiagnosis {
  category:
    | 'missing_browser'
    | 'linux_apparmor_sandbox'
    | 'linux_root_sandbox'
    | 'linux_missing_libs'
    | 'linux_missing_fonts'
    | 'unknown';
  summary: string;
  remediation: string[];
  originalError: string;
}

export interface ResolveBrowserOptions {
  stateDir?: string;
  preferredChannel?: 'chrome' | 'msedge';
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  exists?: (p: string) => boolean;
  bundledMacosPath?: string;
  /** Skip OS-installed browsers (e.g. when enterprise proxy policy overrides --proxy-server). */
  skipSystemBrowsers?: boolean;
  visible?: boolean;
}

export function resolvePlatformKey(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): BrowserPlatformKey | null {
  if (platform === 'win32') return arch === 'x64' ? 'win64' : null;
  if (platform === 'darwin') return arch === 'arm64' ? 'mac-arm64' : arch === 'x64' ? 'mac-x64' : null;
  if (platform === 'linux') return arch === 'x64' ? 'linux64' : arch === 'arm64' ? 'linux-arm64' : null;
  return null;
}

const managedDirectory = (stateDir: string, key: BrowserPlatformKey, visible?: boolean) =>
  path.join(stateDir, 'runtime', 'chromium', MANAGED_CHROMIUM_REVISION.revision, visible ? key + '-desktop' : key);

function managedBuild(key: BrowserPlatformKey, visible?: boolean) {
  if (visible) return key === 'win64' ? windowsDesktopBuild : undefined;
  return MANAGED_CHROMIUM_REVISION.platforms[key];
}

function systemBrowsers(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  preferred: 'chrome' | 'msedge' | undefined,
): string[] {
  if (platform === 'win32') {
    const roots = [
      env.PROGRAMFILES ?? env.ProgramFiles,
      env['PROGRAMFILES(X86)'] ?? env['ProgramFiles(x86)'],
      env.LOCALAPPDATA ?? env.LocalAppData,
    ].filter((root): root is string => Boolean(root));
    const edge = 'Microsoft\\Edge\\Application\\msedge.exe';
    const chrome = 'Google\\Chrome\\Application\\chrome.exe';
    return (preferred === 'chrome' ? [chrome, edge] : [edge, chrome]).flatMap((relative) =>
      roots.map((root) => path.win32.join(root, relative)),
    );
  }
  if (platform === 'darwin') {
    const edge = 'Microsoft Edge.app/Contents/MacOS/Microsoft Edge';
    const chrome = 'Google Chrome.app/Contents/MacOS/Google Chrome';
    const relatives = [
      ...(preferred === 'chrome' ? [chrome, edge] : [edge, chrome]),
      'Arc.app/Contents/MacOS/Arc',
      'Brave Browser.app/Contents/MacOS/Brave Browser',
      'Chromium.app/Contents/MacOS/Chromium',
      'Vivaldi.app/Contents/MacOS/Vivaldi',
      'Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
    ];
    const directories = ['/Applications', path.posix.join(env.HOME ?? os.homedir(), 'Applications')];
    return relatives.flatMap((relative) => directories.map((dir) => path.posix.join(dir, relative)));
  }
  if (platform === 'linux') {
    const files = [
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/microsoft-edge',
      '/usr/bin/microsoft-edge-stable',
      '/snap/bin/chromium',
    ];
    if (!preferred) return files;
    const match = preferred === 'chrome' ? 'google-chrome' : 'microsoft-edge';
    return [...files.filter((file) => file.includes(match)), ...files.filter((file) => !file.includes(match))];
  }
  return [];
}

export function resolveBrowserExecutable(options: ResolveBrowserOptions = {}): BrowserExecutableResolution {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const env = options.env ?? process.env;
  const exists = options.exists ?? existsSync;
  const key = resolvePlatformKey(platform, arch);
  const platformKey = key ?? platform + '-' + arch;
  const found = (executablePath: string, source: BrowserExecutableResolution['source']) => ({
    executablePath,
    source,
    platformKey,
  });
  const configured = env.CROSSNODE_BROWSER_EXECUTABLE;
  if (configured && exists(configured) && !(options.visible && /headless[-_]shell/i.test(configured)))
    return found(configured, 'env');
  const build = key && managedBuild(key, options.visible);
  if (options.stateDir && key && build) {
    const cached = path.join(managedDirectory(options.stateDir, key, options.visible), build.executable);
    if (exists(cached)) return found(cached, 'managed_cache');
  }
  if (platform === 'darwin' && !options.visible) {
    const bundled =
      options.bundledMacosPath ??
      fileURLToPath(new URL('../../../dist/native/browser/chrome-headless-shell', import.meta.url));
    if (exists(bundled)) return found(bundled, 'bundled');
  }
  if (!options.skipSystemBrowsers) {
    for (const file of systemBrowsers(platform, env, options.preferredChannel))
      if (exists(file)) return found(file, 'system');
  }
  if (platform !== 'win32' && env.CROSSNODE_BROWSER_AUTO_DOWNLOAD === '0')
    fail(
      'BROWSER_NOT_INSTALLED',
      'No Chromium browser was found and automatic download is disabled. Install Chromium or Google Chrome, ' +
        'or set CROSSNODE_BROWSER_EXECUTABLE to a Chromium executable.',
    );
  return {
    channel: options.preferredChannel ?? (platform === 'win32' ? 'msedge' : 'chrome'),
    source: 'playwright_channel',
    platformKey,
  };
}

export interface EnsureChromiumOptions extends ResolveBrowserOptions {
  stateDir: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  /** Test-only replacement of the pinned archive identity; production always uses the pin. */
  integrity?: { size: number; sha256: string };
}

interface Download {
  done: Promise<string>;
  abort: AbortController;
  waiting: number;
}
const downloads = new Map<string, Download>();

export async function ensureManagedChromium(
  options: EnsureChromiumOptions,
): Promise<BrowserExecutableResolution> {
  const env = options.env ?? process.env;
  const resolved = resolveBrowserExecutable(options);
  if (resolved.executablePath || env.CROSSNODE_BROWSER_AUTO_DOWNLOAD === '0') return resolved;
  const key = resolvePlatformKey(options.platform ?? process.platform, options.arch ?? process.arch);
  // Without a published build the Playwright channel remains the only option.
  if (!key || !managedBuild(key, options.visible)) return resolved;
  options.signal?.throwIfAborted();
  const directory = managedDirectory(options.stateDir, key, options.visible);
  let download = downloads.get(directory);
  if (!download || download.abort.signal.aborted) {
    const abort = new AbortController();
    const created: Download = { abort, waiting: 0, done: Promise.resolve('') };
    created.done = install(key, directory, options, abort.signal).finally(() => {
      if (downloads.get(directory) === created) downloads.delete(directory);
    });
    created.done.catch(() => {});
    downloads.set(directory, (download = created));
  }
  // Concurrent callers share one download; it stops only after every one of them gave up.
  const shared = download;
  shared.waiting++;
  let onAbort: (() => void) | undefined;
  try {
    const executablePath = await Promise.race([
      shared.done,
      new Promise<never>((_, reject) => {
        onAbort = () => reject(options.signal!.reason);
        options.signal?.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
    return { executablePath, source: 'managed_cache', platformKey: key };
  } finally {
    if (onAbort) options.signal?.removeEventListener('abort', onAbort);
    if (--shared.waiting === 0 && options.signal?.aborted) shared.abort.abort();
  }
}

async function install(
  key: BrowserPlatformKey,
  directory: string,
  options: EnsureChromiumOptions,
  abort: AbortSignal,
): Promise<string> {
  const pinned = managedBuild(key, options.visible)!;
  const expected = options.integrity ?? pinned;
  const signal = AbortSignal.any([abort, AbortSignal.timeout(15 * 60_000)]);
  const parent = path.dirname(directory);
  await mkdir(parent, { recursive: true });
  const temporary = await mkdtemp(path.join(parent, '.download-'));
  try {
    const archive = path.join(temporary, 'archive.zip');
    const response = await (options.fetchImpl ?? fetch)(pinned.url, { signal });
    if (!response.ok || !response.body)
      fail('BROWSER_DOWNLOAD_FAILED', 'Chromium download failed with HTTP status ' + response.status + '.');
    const hash = createHash('sha256');
    let size = 0;
    const file = await open(archive, 'wx');
    try {
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        signal.throwIfAborted();
        size += chunk.length;
        if (size > expected.size) break;
        hash.update(chunk);
        await file.write(chunk);
      }
    } finally {
      await file.close();
    }
    if (!size || size !== expected.size || hash.digest('hex') !== expected.sha256)
      fail('BROWSER_DOWNLOAD_FAILED', 'The downloaded Chromium archive is empty, truncated or does not match its pinned checksum.');
    const extracted = path.join(temporary, 'extracted');
    await extractZip(archive, extracted, signal);
    const staged = path.join(extracted, pinned.executable);
    if (!existsSync(staged))
      fail('BROWSER_DOWNLOAD_FAILED', 'The Chromium archive does not contain the expected executable.');
    if (process.platform !== 'win32') await chmod(staged, 0o755);
    const executable = path.join(directory, pinned.executable);
    for (let attempt = 0; ; attempt++) {
      try {
        // Rename before removing anything, so a live install is never deleted to make room.
        await rename(extracted, directory);
        return executable;
      } catch (error) {
        // Another process may have completed the same install; keep its copy.
        if (existsSync(executable)) return executable;
        // Antivirus scanners briefly hold freshly written executables on Windows.
        if (attempt >= 5) throw error;
        // Without the executable, whatever occupies the target is an incomplete install.
        if (['EEXIST', 'ENOTEMPTY', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? ''))
          await rm(directory, { recursive: true, force: true }).catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
      }
    }
  } finally {
    await rm(temporary, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}

/** Minimal reader for the stored/deflated, non-ZIP64 archives Chrome for Testing publishes. */
async function extractZip(archive: string, destination: string, signal: AbortSignal) {
  const invalid = (): never =>
    fail('BROWSER_DOWNLOAD_FAILED', 'The Chromium archive is invalid or uses an unsupported ZIP feature.');
  const handle = await open(archive, 'r');
  try {
    const { size } = await handle.stat();
    const read = async (position: number, length: number) => {
      if (position < 0 || length < 0 || position + length > size) invalid();
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, position);
      if (bytesRead !== length) invalid();
      return buffer;
    };
    if (size < 22) invalid();
    const tail = await read(Math.max(0, size - 65557), Math.min(size, 65557));
    let end = tail.length - 22;
    while (end >= 0 && tail.readUInt32LE(end) !== 0x06054b50) end--;
    if (end < 0) invalid();
    const count = tail.readUInt16LE(end + 10);
    const centralSize = tail.readUInt32LE(end + 12);
    const centralOffset = tail.readUInt32LE(end + 16);
    if (!count || count === 0xffff || centralOffset === 0xffffffff) invalid();
    const central = await read(centralOffset, centralSize);
    await mkdir(destination, { recursive: true });
    let at = 0;
    for (let index = 0; index < count; index++) {
      signal.throwIfAborted();
      if (at + 46 > central.length || central.readUInt32LE(at) !== 0x02014b50) invalid();
      const unix = central.readUInt8(at + 5) === 3;
      const flags = central.readUInt16LE(at + 8);
      const method = central.readUInt16LE(at + 10);
      const crc = central.readUInt32LE(at + 16);
      const compressed = central.readUInt32LE(at + 20);
      const uncompressed = central.readUInt32LE(at + 24);
      const nameLength = central.readUInt16LE(at + 28);
      const mode = unix ? central.readUInt32LE(at + 38) >>> 16 : 0;
      const local = central.readUInt32LE(at + 42);
      const name = central.toString('utf8', at + 46, at + 46 + nameLength);
      at += 46 + nameLength + central.readUInt16LE(at + 30) + central.readUInt16LE(at + 32);
      const segments = name.replace(/\/$/, '').split('/');
      if (
        flags & 1 ||
        (method !== 0 && method !== 8) ||
        // Symbolic links could redirect later entries outside the destination.
        (mode & 0o170000) === 0o120000 ||
        /[\\:\0]/.test(name) ||
        segments.some((segment) => !segment || segment === '.' || segment === '..')
      )
        invalid();
      const target = path.join(destination, ...segments);
      if (name.endsWith('/')) {
        await mkdir(target, { recursive: true });
        continue;
      }
      await mkdir(path.dirname(target), { recursive: true });
      const header = await read(local, 30);
      if (header.readUInt32LE(0) !== 0x04034b50) invalid();
      const start = local + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
      if (start + compressed > size) invalid();
      if (!compressed) {
        if (uncompressed) invalid();
        await writeFile(target, '', { flag: 'wx' });
      } else {
        let written = 0;
        let actual = 0;
        const verify = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            written += chunk.length;
            actual = crc32(chunk, actual);
            callback(written > uncompressed ? new Error('ZIP entry exceeds its declared size.') : null, chunk);
          },
        });
        const source = createReadStream(archive, { start, end: start + compressed - 1 });
        const sink = createWriteStream(target, { flags: 'wx' });
        if (method === 8) await pipeline(source, createInflateRaw(), verify, sink, { signal });
        else await pipeline(source, verify, sink, { signal });
        if (written !== uncompressed || actual !== crc) invalid();
      }
      if (process.platform !== 'win32' && mode & 0o111) await chmod(target, 0o755);
    }
  } finally {
    await handle.close();
  }
}

const APT_PACKAGES: Array<[RegExp, string]> = [
  [/libnss3|libnssutil3|libsmime3/, 'libnss3'],
  [/libnspr4/, 'libnspr4'],
  [/libgbm/, 'libgbm1'],
  [/libasound/, 'libasound2t64'],
  [/libatk-bridge/, 'libatk-bridge2.0-0'],
  [/libatk-1/, 'libatk1.0-0'],
  [/libatspi/, 'libatspi2.0-0'],
  [/libcups/, 'libcups2'],
  [/libdbus/, 'libdbus-1-3'],
  [/libxkbcommon/, 'libxkbcommon0'],
  [/libXcomposite/, 'libxcomposite1'],
  [/libXdamage/, 'libxdamage1'],
  [/libXfixes/, 'libxfixes3'],
  [/libXrandr/, 'libxrandr2'],
  [/libpango/, 'libpango-1.0-0'],
  [/libcairo/, 'libcairo2'],
  [/libfontconfig/, 'libfontconfig1'],
];

export function diagnoseBrowserLaunchFailure(
  error: unknown,
  platform: NodeJS.Platform = process.platform,
): BrowserHostDiagnosis {
  const originalError = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: string } | null)?.code;
  const report = (
    category: BrowserHostDiagnosis['category'],
    summary: string,
    remediation: string[],
  ): BrowserHostDiagnosis => ({ category, summary, remediation, originalError });
  const linux = platform === 'linux';

  if (linux && /Running as root without --no-sandbox/i.test(originalError))
    return report('linux_root_sandbox', 'Chromium refuses to run its sandbox as the root user.', [
      'Run Crossnode as an unprivileged user: sudo useradd -m crossnode && sudo -u crossnode <crossnode command>',
    ]);
  if (linux && /No usable sandbox|apparmor_restrict_unprivileged_userns|Failed to move to new namespace/i.test(originalError)) {
    const executable = /<launching>\s+(\/\S+)/.exec(originalError)?.[1] ?? '/path/to/chrome-headless-shell';
    return report(
      'linux_apparmor_sandbox',
      'The host blocks unprivileged user namespaces (AppArmor), so the Chromium sandbox cannot start.',
      [
        'Create /etc/apparmor.d/crossnode-chromium with:\n' +
          'abi <abi/4.0>,\ninclude <tunables/global>\n' +
          'profile crossnode-chromium ' + executable + ' flags=(unconfined) {\n  userns,\n}',
        'sudo apparmor_parser -r /etc/apparmor.d/crossnode-chromium',
      ],
    );
  }
  if (linux && /error while loading shared libraries|Host system is missing (the )?dependencies/i.test(originalError)) {
    const libraries = [...new Set(originalError.match(/lib[A-Za-z0-9_+.-]*?\.so(\.\d+)*/g) ?? [])];
    const packages = [
      ...new Set(
        APT_PACKAGES.filter(([pattern]) => libraries.some((library) => pattern.test(library))).map(([, name]) => name),
      ),
    ];
    return report(
      'linux_missing_libs',
      'Chromium is missing shared system libraries' + (libraries.length ? ': ' + libraries.join(', ') : '') + '.',
      [
        'sudo apt-get update && sudo apt-get install -y ' +
          (packages.length ? packages : ['libnss3', 'libnspr4', 'libgbm1', 'libasound2t64', 'libatk1.0-0', 'libatk-bridge2.0-0']).join(' '),
        'On releases without libasound2t64 install libasound2 instead.',
        'Or install every dependency: sudo npx playwright-core install-deps chromium',
      ],
    );
  }
  if (
    code === 'BROWSER_NOT_INSTALLED' ||
    /Executable doesn't exist|BROWSER_NOT_INSTALLED|distribution '[^']+' is not found|spawn \S+ ENOENT/i.test(originalError)
  )
    return report('missing_browser', 'No usable Chromium executable was found.', [
      ...(linux
        ? ['sudo apt-get install -y chromium  (or install Google Chrome)']
        : ['Install Google Chrome or Microsoft Edge.']),
      'Set CROSSNODE_BROWSER_EXECUTABLE to an existing Chromium executable.',
      'Leave CROSSNODE_BROWSER_AUTO_DOWNLOAD unset so Crossnode can download its pinned headless shell.',
    ]);
  if (linux && /fontconfig|Cannot load default config file|no fonts|missing fonts/i.test(originalError))
    return report('linux_missing_fonts', 'Chromium found no usable fonts or fontconfig configuration.', [
      'sudo apt-get update && sudo apt-get install -y fontconfig fonts-liberation fonts-noto-cjk fonts-noto-color-emoji',
      'fc-cache -f',
    ]);
  return report('unknown', 'Chromium could not start for an unrecognised reason.', [
    'Inspect originalError and start the same executable manually with --headless to see its output.',
  ]);
}
