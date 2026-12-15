import * as fs from 'node:fs/promises';
import path from 'node:path';

export type LocalFontRole = 'serif-regular' | 'serif-bold' | 'sans-regular';

export interface LocalFontSpec {
  readonly file: string;
  readonly role: LocalFontRole;
  readonly format: 'truetype' | 'woff2';
  readonly mime: 'font/ttf' | 'font/woff2';
  readonly latinOnly?: boolean;
}

export interface ResolvedLocalFont {
  readonly spec: LocalFontSpec;
  readonly fullPath: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly etag: string;
}

/**
 * Strict allowlist of optional user-installed Claude/Anthropic font files.
 * No proprietary font binaries are bundled in this repository; users may install
 * personal/non-commercial font packs into Crossnode's local `state/fonts/` directory
 * (e.g. via `node scripts/install-anthropic-cjk-fonts.mjs`), and Crossnode loads them
 * automatically with graceful fallback to bundled SIL OFL fonts when absent.
 */
export const LOCAL_FONT_CATALOG: readonly LocalFontSpec[] = [
  {
    file: 'AnthropicSerifWebText-CJK-Only.ttf',
    role: 'serif-regular',
    format: 'truetype',
    mime: 'font/ttf',
  },
  {
    file: 'AnthropicSerifWebText-CJK-Only-Bold.ttf',
    role: 'serif-bold',
    format: 'truetype',
    mime: 'font/ttf',
  },
  {
    file: 'AnthropicSans-Regular-CJK.ttf',
    role: 'sans-regular',
    format: 'truetype',
    mime: 'font/ttf',
  },
  {
    file: 'anthropic-serif-cjk-400.woff2',
    role: 'serif-regular',
    format: 'woff2',
    mime: 'font/woff2',
  },
  {
    file: 'anthropic-serif-cjk-600.woff2',
    role: 'serif-bold',
    format: 'woff2',
    mime: 'font/woff2',
  },
  {
    file: 'anthropic-sans-latin-400.woff2',
    role: 'sans-regular',
    format: 'woff2',
    mime: 'font/woff2',
    latinOnly: true,
  },
];

const LOCAL_FONT_BY_NAME = new Map<string, LocalFontSpec>(
  LOCAL_FONT_CATALOG.map((spec) => [spec.file, spec]),
);

const MAX_LOCAL_FONT_BYTES = 64 * 1024 * 1024;
const LATIN_UNICODE_RANGE =
  'U+0000-024F, U+1E00-1EFF, U+2000-206F, U+20AC, U+2122, U+2190-2193, U+2212, U+2215, U+FEFF, U+FFFD';

export function candidateLocalFontDirs(
  stateDir: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const dirs: string[] = [];
  const explicit = env.CROSSNODE_LOCAL_FONTS_DIR?.trim();
  if (explicit && path.isAbsolute(explicit)) {
    dirs.push(path.resolve(explicit));
  }
  const resolvedState = path.resolve(stateDir);
  dirs.push(path.join(resolvedState, 'fonts'));
  const parentFonts = path.join(path.dirname(resolvedState), 'fonts');
  if (parentFonts !== path.join(resolvedState, 'fonts')) {
    dirs.push(parentFonts);
  }
  return [...new Set(dirs)];
}

export async function resolveLocalFontFile(
  stateDir: string,
  filename: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ResolvedLocalFont | null> {
  const spec = LOCAL_FONT_BY_NAME.get(filename);
  if (!spec) return null;
  for (const dir of candidateLocalFontDirs(stateDir, env)) {
    const fullPath = path.join(dir, spec.file);
    const stat = await fs.lstat(fullPath).catch(() => null);
    if (!stat || !stat.isFile() || stat.isSymbolicLink()) continue;
    if (stat.size <= 0 || stat.size > MAX_LOCAL_FONT_BYTES) continue;
    const mtimeMs = Math.trunc(stat.mtimeMs);
    return {
      spec,
      fullPath,
      size: stat.size,
      mtimeMs,
      etag: `"${stat.size.toString(16)}-${mtimeMs.toString(16)}"`,
    };
  }
  return null;
}

function fontUrl(resolved: ResolvedLocalFont): string {
  const version = `${resolved.size.toString(16)}-${resolved.mtimeMs.toString(16)}`;
  return `/api/v1/local-fonts/${encodeURIComponent(resolved.spec.file)}?v=${version}`;
}

function renderFontFace(options: {
  family: string;
  resolved: ResolvedLocalFont;
  weight: string;
  unicodeRange?: string;
}): string {
  const lines = [
    '@font-face {',
    `  font-family: '${options.family}';`,
    `  src: url('${fontUrl(options.resolved)}') format('${options.resolved.spec.format}');`,
    `  font-weight: ${options.weight};`,
    '  font-style: normal;',
    '  font-display: swap;',
  ];
  if (options.unicodeRange) {
    lines.push(`  unicode-range: ${options.unicodeRange};`);
  }
  lines.push('}');
  return lines.join('\n');
}

export async function buildLocalFontsCss(
  stateDir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const byRole = new Map<LocalFontRole, ResolvedLocalFont>();
  for (const spec of LOCAL_FONT_CATALOG) {
    if (byRole.has(spec.role)) continue;
    const resolved = await resolveLocalFontFile(stateDir, spec.file, env);
    if (resolved) byRole.set(spec.role, resolved);
  }
  if (byRole.size === 0) {
    return '/* No optional local fonts installed. */\n';
  }
  const rules: string[] = [];
  const serifRegular = byRole.get('serif-regular');
  const serifBold = byRole.get('serif-bold');
  const sansRegular = byRole.get('sans-regular');

  if (serifRegular && serifBold) {
    rules.push(
      renderFontFace({ family: 'Anthropic Serif CJK', resolved: serifRegular, weight: '100 499' }),
      renderFontFace({ family: 'Anthropic Serif CJK', resolved: serifBold, weight: '500 900' }),
      renderFontFace({
        family: 'Anthropic Serif CJK Upright',
        resolved: serifRegular,
        weight: '100 499',
      }),
      renderFontFace({
        family: 'Anthropic Serif CJK Upright',
        resolved: serifBold,
        weight: '500 900',
      }),
    );
  } else if (serifRegular) {
    rules.push(
      renderFontFace({ family: 'Anthropic Serif CJK', resolved: serifRegular, weight: '400' }),
      renderFontFace({
        family: 'Anthropic Serif CJK Upright',
        resolved: serifRegular,
        weight: '400',
      }),
    );
  } else if (serifBold) {
    rules.push(
      renderFontFace({ family: 'Anthropic Serif CJK', resolved: serifBold, weight: '500 900' }),
      renderFontFace({
        family: 'Anthropic Serif CJK Upright',
        resolved: serifBold,
        weight: '500 900',
      }),
    );
  }

  if (sansRegular) {
    rules.push(
      renderFontFace({
        family: 'Anthropic Sans CJK',
        resolved: sansRegular,
        weight: '400',
        // Restrict single-weight Anthropic Sans to Latin 400 so bold Latin uses Figtree Variable
        // (real 500-700 weights) and CJK UI uses native ClearType-hinted system fonts without faux-bold blur.
        unicodeRange: LATIN_UNICODE_RANGE,
      }),
    );
  }

  return rules.join('\n') + '\n';
}
