#!/usr/bin/env node
/**
 * Optional local installer for Anthropic Serif / Sans CJK community font packs.
 *
 * Licensing note (transparent):
 *   - CJK outlines (Noto Serif CJK SC / Source Han Serif; OPPO Sans 4.0 SC): SIL OFL 1.1.
 *   - Western outlines of "Anthropic Serif" / "Anthropic Sans" are proprietary Anthropic assets;
 *     upstream community packs redistribute these composites for personal, non-commercial use only.
 *   - Crossnode does NOT bundle these binaries in Git; this script installs them locally into
 *     your machine's Crossnode `state/fonts/` directory so the desktop UI loads them automatically.
 *
 * Usage:
 *   node scripts/install-anthropic-cjk-fonts.mjs
 *   node scripts/install-anthropic-cjk-fonts.mjs --dir "C:\path\to\state\fonts"
 *   node scripts/install-anthropic-cjk-fonts.mjs --from-dir "/path/to/local/fonts-src"
 */
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const REMOTE_SOURCES = {
  'AnthropicSerifWebText-CJK-Only.ttf':
    'https://github.com/Moirania/Anthropic-Serif-CJK-Extension/releases/download/v1.2.2-rare-cjk/AnthropicSerifWebText-CJK-Only.ttf',
  'AnthropicSerifWebText-CJK-Only-Bold.ttf':
    'https://github.com/Moirania/Anthropic-Serif-CJK-Extension/releases/download/v1.2.2-rare-cjk/AnthropicSerifWebText-CJK-Only-Bold.ttf',
  'AnthropicSans-Regular-CJK.ttf':
    'https://github.com/Euphrosina/AnthropicSans-CJK-Extension/releases/download/v1.0.0/AnthropicSans-Regular-CJK.ttf',
};

function defaultFontsDir() {
  if (process.env.CROSSNODE_LOCAL_FONTS_DIR) {
    return path.resolve(process.env.CROSSNODE_LOCAL_FONTS_DIR);
  }
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
    return path.join(base, 'CrossnodeWorkstation', 'installed', 'stable', 'state', 'fonts');
  }
  if (process.platform === 'darwin') {
    return path.join(
      os.homedir(),
      'Library',
      'Application Support',
      'CrossnodeWorkstation',
      'installed',
      'stable',
      'state',
      'fonts',
    );
  }
  const base = process.env.XDG_DATA_HOME ?? path.join(os.homedir(), '.local', 'share');
  return path.join(base, 'CrossnodeWorkstation', 'installed', 'stable', 'state', 'fonts');
}

function parseArgs(argv) {
  let targetDir = defaultFontsDir();
  let fromDir = null;
  let force = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dir' && argv[i + 1]) {
      targetDir = path.resolve(argv[++i]);
    } else if (arg === '--from-dir' && argv[i + 1]) {
      fromDir = path.resolve(argv[++i]);
    } else if (arg === '--force') {
      force = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/install-anthropic-cjk-fonts.mjs [--dir <state/fonts>] [--from-dir <local-ttf-dir>] [--force]',
      );
      process.exit(0);
    }
  }
  return { targetDir, fromDir, force };
}

async function atomicWrite(targetPath, data) {
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
  try {
    await fs.writeFile(tmpPath, data);
    await fs.rename(tmpPath, targetPath);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

async function main() {
  const { targetDir, fromDir, force } = parseArgs(process.argv.slice(2));
  await fs.mkdir(targetDir, { recursive: true });
  console.log(`[fonts] Target directory: ${targetDir}`);

  for (const [filename, url] of Object.entries(REMOTE_SOURCES)) {
    const dest = path.join(targetDir, filename);
    if (!force) {
      const existing = await fs.stat(dest).catch(() => null);
      if (existing && existing.isFile() && existing.size > 1024 * 1024) {
        console.log(`[fonts] Already installed: ${filename} (${(existing.size / 1024 / 1024).toFixed(1)} MB)`);
        continue;
      }
    }
    if (fromDir) {
      const src = path.join(fromDir, filename);
      const data = await fs.readFile(src);
      await atomicWrite(dest, data);
      console.log(`[fonts] Copied ${filename} (${(data.byteLength / 1024 / 1024).toFixed(1)} MB)`);
      continue;
    }
    console.log(`[fonts] Downloading ${filename} ...`);
    const res = await fetch(url, { redirect: 'follow' });
    if (!res.ok) {
      throw new Error(`Failed to download ${filename}: HTTP ${res.status} ${res.statusText}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength < 1024 * 1024) {
      throw new Error(`Downloaded ${filename} is unexpectedly small (${buf.byteLength} bytes).`);
    }
    await atomicWrite(dest, buf);
    console.log(`[fonts] Installed ${filename} (${(buf.byteLength / 1024 / 1024).toFixed(1)} MB)`);
  }

  console.log('[fonts] Done. Reload or restart Crossnode to apply Anthropic Serif / Sans CJK typography.');
}

main().catch((err) => {
  console.error('[fonts] Installation failed:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
