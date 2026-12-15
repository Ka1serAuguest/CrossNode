import path from 'node:path';
import { lstat } from 'node:fs/promises';
import { attachmentTransportLimits } from '../../agent-host/src/image-input.ts';
import { fail } from '../../contracts/src/index.ts';
import { inside, type Files } from './files.ts';
import type { BrowserUploadPreviewFile } from './store.ts';

export const SECRET_UPLOAD_BASENAME_RE = /^(?:\.env.*|\.npmrc|\.netrc|id_(?:rsa|ed25519|ecdsa|dsa))$|\.(?:pem|key|p12|pfx)$/i;

export const uploadMimeTypes: Readonly<Record<string, string>> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
  avif: 'image/avif', svg: 'image/svg+xml', heic: 'image/heic', pdf: 'application/pdf',
  md: 'text/markdown', txt: 'text/plain', csv: 'text/csv', json: 'application/json',
  // Common source/config extensions mapped to text/* so OS registries (notably Windows .ts -> video/mp2t)
  // never misclassify uploaded code files as media streams.
  ts: 'text/plain', tsx: 'text/plain', mts: 'text/plain', cts: 'text/plain',
  js: 'text/plain', jsx: 'text/plain', mjs: 'text/plain', cjs: 'text/plain',
  py: 'text/plain', rs: 'text/plain', go: 'text/plain', java: 'text/plain',
  kt: 'text/plain', swift: 'text/plain', c: 'text/plain', cc: 'text/plain',
  cpp: 'text/plain', h: 'text/plain', hpp: 'text/plain', cs: 'text/plain',
  rb: 'text/plain', php: 'text/plain', sh: 'text/plain', bash: 'text/plain',
  zsh: 'text/plain', ps1: 'text/plain', bat: 'text/plain', cmd: 'text/plain',
  yaml: 'text/plain', yml: 'text/plain', toml: 'text/plain', ini: 'text/plain',
  conf: 'text/plain', sql: 'text/plain', graphql: 'text/plain', proto: 'text/plain',
  vue: 'text/plain', svelte: 'text/plain', log: 'text/plain',
  css: 'text/css', scss: 'text/plain', less: 'text/plain',
  html: 'text/html', htm: 'text/html', xml: 'application/xml',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mp3: 'audio/mpeg',
  wav: 'audio/wav', zip: 'application/zip',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

export function inferUploadMimeType(filePath: string): string {
  const ext = path.extname(filePath).slice(1).toLowerCase();
  return Object.hasOwn(uploadMimeTypes, ext) ? uploadMimeTypes[ext] : 'application/octet-stream';
}

export async function inspectUploadFile(files: Files, raw: string, protectedDirs: string[] = [],
  externalAccess?: 'preview' | ReadonlySet<string>): Promise<BrowserUploadPreviewFile> {
  const absolute = path.resolve(files.root, raw);
  const external = !inside(files.root, absolute);
  const check = (file: string) => {
    if (SECRET_UPLOAD_BASENAME_RE.test(path.basename(file.replaceAll('\\', '/')).replace(/[ .]+$/, '')) ||
        protectedDirs.some(dir => inside(dir, file)))
      fail('SCOPE_DENIED', 'Credential files and protected state cannot be uploaded.');
  };
  check(absolute);
  if (external && !externalAccess) fail('SCOPE_DENIED', 'External upload requires explicit approval.');
  const filename = await (external
    ? files.resolveExternalReadFile(raw, { protectedDirs })
    : files.resolve(path.isAbsolute(raw) ? path.relative(files.root, raw) : raw)
  );
  check(filename);
  if (external && externalAccess !== 'preview' && !externalAccess?.has(filename))
    fail('SCOPE_DENIED', 'The external file does not match the approved upload.');
  const stats = await lstat(filename);
  if (!stats.isFile() || stats.nlink !== 1) fail('INVALID_REQUEST', 'Uploads require regular files.');
  if (stats.size > attachmentTransportLimits.fileBytes) fail('OUTPUT_LIMIT', 'File exceeds the attachment size limit.');
  return { path: filename, name: path.basename(filename), bytes: stats.size, mime_type: inferUploadMimeType(filename), external };
}
