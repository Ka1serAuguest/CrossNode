import * as fs from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CrossnodeError, fail, toolSchemas } from '../../contracts/src/index.ts';
import { MAX_IMAGE_BYTES, MAX_MEDIA_IMAGE_BYTES, MAX_MEDIA_TOTAL_BYTES, normalizeToolResult } from '../../mcp-bridge/src/content.ts';
import { Files, inside, relativePath } from './files.ts';
import { hash } from './hash.ts';

export const MAX_MEDIA_READ_BYTES = 100 * 1024 * 1024;
export type MediaReadKind = 'video' | 'audio' | 'document' | 'image';
export interface MediaStreamSummary {
  index: number;
  codec_type: string;
  codec_name: string;
  width?: number;
  height?: number;
  sample_rate?: number;
  channels?: number;
}
export interface MediaSidecarTranscript {
  path: string;
  excerpt: string;
  truncated: boolean;
}
export interface MediaAudioAnalysis {
  mean_volume_db: number | null;
  max_volume_db: number | null;
  active_segments_ms: Array<{ start_ms: number; end_ms: number }>;
  silence_count: number;
  analyzed_duration_ms?: number;
}
export interface MediaExternalAccess {
  allowExternal: boolean;
  protectedDirs: string[];
}
export interface MediaInspectMetadata {
  source_path: string;
  artifact_id?: string;
  media_kind: MediaReadKind;
  mime_type: string;
  bytes: number;
  sha256: string;
  duration_ms: number | null;
  width?: number;
  height?: number;
  video_codec: string | null;
  audio_codec: string | null;
  has_audio: boolean;
  has_video: boolean;
  streams: MediaStreamSummary[];
  ext: string;
  mode: 'staged' | 'fallback';
  frames?: MediaFrame[];
  subtitles_excerpt?: string;
  sidecar_transcript?: MediaSidecarTranscript;
  audio_analysis?: MediaAudioAnalysis;
  guidance?: string;
}
export interface MediaInspectStaging {
  filename: string;
  size: number;
  mtimeMs: number;
  sha256: string;
  mimeType: string;
  ext: string;
}

type Crop = { x: number; y: number; width: number; height: number };
type Transform = { max_width?: number; max_height?: number; crop?: Crop; detail?: 'auto' | 'original' };
type Format = 'png_pipe' | 'jpeg_pipe' | 'webp_pipe' | 'gif' | 'mov' | 'matroska' | 'mp3' | 'wav' | 'ogg' | 'flac';
type Source = { path: string; filename: string; handle: fs.FileHandle; stat: Stats; format: Format; files: Files; verifyPath?: () => Promise<boolean> };

const MEDIA_READ_SPECS: Record<string, { kind: MediaReadKind; mime_type: string; format: Format | null }> = {
  mp4: { kind: 'video', mime_type: 'video/mp4', format: 'mov' },
  mov: { kind: 'video', mime_type: 'video/quicktime', format: 'mov' },
  webm: { kind: 'video', mime_type: 'video/webm', format: 'matroska' },
  mp3: { kind: 'audio', mime_type: 'audio/mpeg', format: 'mp3' },
  wav: { kind: 'audio', mime_type: 'audio/wav', format: 'wav' },
  ogg: { kind: 'audio', mime_type: 'audio/ogg', format: 'ogg' },
  m4a: { kind: 'audio', mime_type: 'audio/mp4', format: 'mov' },
  flac: { kind: 'audio', mime_type: 'audio/flac', format: 'flac' },
  pdf: { kind: 'document', mime_type: 'application/pdf', format: null },
  png: { kind: 'image', mime_type: 'image/png', format: 'png_pipe' },
  jpg: { kind: 'image', mime_type: 'image/jpeg', format: 'jpeg_pipe' },
  jpeg: { kind: 'image', mime_type: 'image/jpeg', format: 'jpeg_pipe' },
  webp: { kind: 'image', mime_type: 'image/webp', format: 'webp_pipe' },
  gif: { kind: 'image', mime_type: 'image/gif', format: 'gif' },
};

function matchesMediaSignature(ext: string, bytes: Buffer): boolean {
  switch (ext) {
    case 'pdf':
      return bytes.length >= 5 && bytes.toString('ascii', 0, 5) === '%PDF-';
    case 'png':
      return bytes.length >= 8 && bytes.subarray(0, 8).equals(png);
    case 'jpg':
    case 'jpeg':
      return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    case 'webp':
      return bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
    case 'gif':
      return bytes.length >= 10 && (bytes.toString('ascii', 0, 6) === 'GIF87a' || bytes.toString('ascii', 0, 6) === 'GIF89a');
    case 'mp4':
    case 'mov':
    case 'm4a':
      return bytes.length >= 12 && /^(?:ftyp|moov|mdat|wide|free|skip|pnot)$/.test(bytes.toString('ascii', 4, 8));
    case 'webm':
      return bytes.length >= 4 && bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
    case 'flac':
      return bytes.length >= 4 && bytes.toString('ascii', 0, 4) === 'fLaC';
    case 'ogg':
      return bytes.length >= 4 && bytes.toString('ascii', 0, 4) === 'OggS';
    case 'wav':
      return bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WAVE';
    case 'mp3':
      return bytes.length >= 3 && (bytes.toString('ascii', 0, 3) === 'ID3' || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0));
    default:
      return false;
  }
}
export interface MediaFrame {
  source_path: string; source_width: number; source_height: number;
  mime_type: 'image/png' | 'image/jpeg'; image_base64: string; bytes: number; sha256: string; width: number; height: number;
  crop?: Crop; resized: boolean; max_width?: number;
  requested_timestamp_ms?: number; source_pts_ms?: number;
  detail?: 'auto' | 'original'; encoding?: 'original' | 'lossless' | 'jpeg'; jpeg_qscale?: number;
  original_preserved?: true; source_bytes?: number; scale_x?: number; scale_y?: number; guidance?: string;
}
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const same = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
  a.mtimeMs === b.mtimeMs && b.nlink === 1 && b.isFile() && !b.isSymbolicLink();
const MAX_SUBTITLE_EXCERPT_CHARS = 8_000;
const MAX_SIDECAR_BYTES = 256 * 1024;
const SIDECAR_EXTENSIONS = ['.srt', '.vtt', '.ass', '.lrc', '.txt'] as const;
const TEXT_SUBTITLE_CODECS = new Set([
  'subrip',
  'srt',
  'ass',
  'ssa',
  'webvtt',
  'mov_text',
  'text',
  'tx3g',
]);
const AUDIO_ANALYSIS_LONG_MEDIA_THRESHOLD_MS = 30 * 60 * 1000;
const AUDIO_ANALYSIS_CAP_SECONDS = 600;
const AUDIO_ANALYSIS_TIMEOUT_MS = 8_000;
const SUBTITLE_EXTRACT_TIMEOUT_MS = 5_000;
const MAX_ACTIVE_SEGMENTS = 200;

export function parseAudioAnalysis(
  stderr: string,
  analyzedDurationMs?: number,
): MediaAudioAnalysis | undefined {
  const meanMatch = /\bmean_volume:\s*([+-]?\d+(?:\.\d+)?)\s*dB/i.exec(stderr);
  const maxMatch = /\bmax_volume:\s*([+-]?\d+(?:\.\d+)?)\s*dB/i.exec(stderr);
  const meanVolumeDb =
    meanMatch && Number.isFinite(Number(meanMatch[1])) ? Number(meanMatch[1]) : null;
  const maxVolumeDb =
    maxMatch && Number.isFinite(Number(maxMatch[1])) ? Number(maxMatch[1]) : null;

  const silences: Array<{ start_ms: number; end_ms: number }> = [];
  let openSilenceStartMs: number | null = null;
  let maxSeenMs = 0;
  const silenceRe = /\bsilence_(start|end):\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+))/g;
  let match: RegExpExecArray | null;
  while ((match = silenceRe.exec(stderr)) !== null) {
    const kind = match[1];
    const sec = Number(match[2]);
    if (!Number.isFinite(sec)) continue;
    const ms = Math.max(0, Math.round(sec * 1000));
    if (ms > maxSeenMs) maxSeenMs = ms;
    if (kind === 'start') {
      if (openSilenceStartMs === null) openSilenceStartMs = ms;
    } else if (kind === 'end') {
      const startMs = openSilenceStartMs ?? 0;
      silences.push({ start_ms: startMs, end_ms: Math.max(startMs, ms) });
      openSilenceStartMs = null;
    }
  }

  const totalMs =
    analyzedDurationMs !== undefined && analyzedDurationMs > 0 ? analyzedDurationMs : maxSeenMs;
  if (openSilenceStartMs !== null) {
    silences.push({
      start_ms: openSilenceStartMs,
      end_ms: Math.max(openSilenceStartMs, totalMs),
    });
  }

  if (
    meanVolumeDb === null &&
    maxVolumeDb === null &&
    silences.length === 0 &&
    !/\bvolumedetect\b/i.test(stderr)
  ) {
    return undefined;
  }

  const activeSegments: Array<{ start_ms: number; end_ms: number }> = [];
  if (totalMs > 0) {
    if (silences.length === 0 && maxVolumeDb !== null && maxVolumeDb <= -35) {
      // Entire clip stayed below the -35 dB silence threshold (e.g. shorter than d=0.6s).
    } else {
      silences.sort((a, b) => a.start_ms - b.start_ms || a.end_ms - b.end_ms);
      let cursor = 0;
      for (const silence of silences) {
        const start = Math.min(totalMs, Math.max(0, silence.start_ms));
        const end = Math.min(totalMs, Math.max(start, silence.end_ms));
        if (start > cursor && activeSegments.length < MAX_ACTIVE_SEGMENTS) {
          activeSegments.push({ start_ms: cursor, end_ms: start });
        }
        if (end > cursor) cursor = end;
      }
      if (totalMs > cursor && activeSegments.length < MAX_ACTIVE_SEGMENTS) {
        activeSegments.push({ start_ms: cursor, end_ms: totalMs });
      }
    }
  }

  return {
    mean_volume_db: meanVolumeDb,
    max_volume_db: maxVolumeDb,
    active_segments_ms: activeSegments,
    silence_count: silences.length,
    ...(analyzedDurationMs !== undefined ? { analyzed_duration_ms: analyzedDurationMs } : {}),
  };
}

function buildFallbackMediaGuidance(
  kind: 'video' | 'audio',
  opts: {
    hasAudio: boolean;
    hasFrames: boolean;
    hasAudioAnalysis: boolean;
    hasEmbeddedSubtitles: boolean;
    hasSidecarTranscript: boolean;
  },
): string {
  const extracted: string[] = [];
  if (kind === 'video' && opts.hasFrames) extracted.push('evenly spaced overview keyframes');
  extracted.push(kind === 'audio' ? 'ffprobe audio stream metadata' : 'ffprobe stream metadata');
  if (opts.hasAudioAnalysis) extracted.push('audio loudness and activity segments (audio_analysis)');
  if (opts.hasEmbeddedSubtitles) extracted.push('embedded text subtitles (subtitles_excerpt)');
  if (opts.hasSidecarTranscript) extracted.push('companion transcript/subtitles (sidecar_transcript)');
  const summary = `Extracted ${extracted.join(', ')}.`;
  if (kind === 'video' && !opts.hasAudio) {
    return `${summary} Call video_frames with specific timestamps_ms and crop for fine visual inspection.`;
  }
  const visualHint =
    kind === 'video'
      ? ' Call video_frames with specific timestamps_ms and crop for fine visual inspection.'
      : '';
  const listeningNote =
    kind === 'audio'
      ? 'Direct raw audio listening is unavailable in this provider runtime.'
      : 'Direct audio listening is unavailable in this provider runtime.';
  const delegationHint =
    'If verbatim listening to spoken audio, music mood, or SFX is needed, delegate media_read to an Antigravity (gemini) member in Swarm (which has native multimodal audio+video listening via staged_local_path) or run a local transcription tool via commands_exec.';
  return `${summary} ${listeningNote}${visualHint} ${delegationHint}`;
}

// A bounded 64-Mpixel source can need up to 256 MiB for one RGBA plane.
const base = ['-hide_banner', '-nostdin', '-threads', '1', '-max_alloc', '268435456'];
const tooLarge = () => fail('OUTPUT_LIMIT', 'Requested image dimensions exceed 8192 pixels per side or 32 megapixels. Use detail:"auto" or a smaller crop in original source coordinates.');

/** Read-only media decoding on the execution node. No shell, input scripts, playlists or network protocols. */
export class Media {
  private files: Files;
  private tools: Partial<{ ffmpeg: string; ffprobe: string }>;
  private selected = new Map<string, string>();
  private closed = false;
  private busy = false;
  private deadline = Infinity;
  private waiting: Array<{ deadline: number; resolve: () => void; reject: (error: CrossnodeError) => void; timer: ReturnType<typeof setTimeout> }> = [];
  private children = new Map<ChildProcess, Promise<unknown>>();
  constructor(files: Files, tools: Partial<{ ffmpeg: string; ffprobe: string }> = {}) {
    this.files = files;
    this.tools = { ffmpeg: tools.ffmpeg ?? process.env.CROSSNODE_FFMPEG_PATH ?? process.env.FFMPEG_PATH,
      ffprobe: tools.ffprobe ?? process.env.CROSSNODE_FFPROBE_PATH ?? process.env.FFPROBE_PATH };
  }
  private check() {
    if (this.closed) fail('CANCELLED', 'Media decoder is closed.');
    if (performance.now() >= this.deadline) fail('MEDIA_TIMEOUT', 'Media reading exceeded the 45-second call budget. Use fewer timestamps or a smaller source.');
  }
  private async guarded<T>(work: () => Promise<T>): Promise<T> {
    if (this.closed) fail('CANCELLED', 'Media decoder is closed.');
    const deadline = performance.now() + 45000;
    if (this.busy) {
      if (this.waiting.length >= 64) fail('MEDIA_QUEUE_FULL', 'Too many media reads are waiting. Retry after the current reads finish.');
      await new Promise<void>((resolve, reject) => {
        const waiter = { deadline, resolve, reject, timer: undefined as unknown as ReturnType<typeof setTimeout> };
        waiter.timer = setTimeout(() => {
          const index = this.waiting.indexOf(waiter);
          if (index !== -1) this.waiting.splice(index, 1);
          reject(new CrossnodeError('MEDIA_TIMEOUT', 'Media reading exceeded its 45-second budget while waiting for another read.'));
        }, Math.max(1, deadline - performance.now()));
        waiter.timer.unref();
        this.waiting.push(waiter);
      });
    } else this.busy = true;
    this.deadline = deadline;
    try { this.check(); return await work(); } finally {
      this.deadline = Infinity;
      let next = this.waiting.shift();
      while (next && (this.closed || performance.now() >= next.deadline)) {
        clearTimeout(next.timer);
        next.reject(new CrossnodeError(this.closed ? 'CANCELLED' : 'MEDIA_TIMEOUT', this.closed ? 'Media decoder is closed.' : 'Media reading exceeded its 45-second budget while waiting for another read.'));
        next = this.waiting.shift();
      }
      if (next) { clearTimeout(next.timer); next.resolve(); }
      else this.busy = false;
    }
  }
  private async source(
    input: string,
    video: boolean,
    files: Files = this.files,
    externalAccess?: MediaExternalAccess,
  ): Promise<Source> {
    this.check();
    let filename: string;
    let displayPath: string;
    let verifyPath: (() => Promise<boolean>) | undefined;
    const insideRoot =
      path.isAbsolute(input) &&
      inside(
        process.platform === 'win32' ? files.root.toLowerCase() : files.root,
        process.platform === 'win32' ? path.resolve(input).toLowerCase() : path.resolve(input),
      );
    if (path.isAbsolute(input) && !insideRoot) {
      if (!externalAccess?.allowExternal) {
        fail('SCOPE_DENIED', 'Use an ordinary project-relative path.');
      }
      filename = await files.resolveExternalReadFile(input, {
        protectedDirs: externalAccess.protectedDirs,
      });
      displayPath = filename;
      verifyPath = async () =>
        (await files.resolveExternalReadFile(input, {
          protectedDirs: externalAccess.protectedDirs,
        })) === filename;
    } else {
      const rel = path.isAbsolute(input) ? path.relative(files.root, input) : input;
      filename = await files.resolve(rel);
      displayPath = relativePath(rel);
    }
    const stat = await fs.lstat(filename);
    if (!stat.isFile() || !stat.size) fail('UNSUPPORTED_MEDIA_TYPE', 'Media must be a nonempty regular file.');
    if (!video && stat.size > 128 * 1024 * 1024) fail('OUTPUT_LIMIT', `Image ${input} exceeds the 128 MiB source-file limit. Export a smaller source or use a cropped source.`);
    const handle = await fs.open(filename, 'r');
    try {
      if (!same(stat, await handle.stat())) fail('VERSION_CONFLICT', 'Media identity changed while opening.');
      const head = Buffer.alloc(32), { bytesRead } = await handle.read(head, 0, head.length, 0);
      const bytes = head.subarray(0, bytesRead);
      let format: Format | undefined;
      if (!video) {
        if (bytes.subarray(0, 8).equals(png)) format = 'png_pipe';
        else if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) format = 'jpeg_pipe';
        else if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') format = 'webp_pipe';
      } else {
        if (bytes.length >= 12 && bytes.toString('ascii', 4, 8) === 'ftyp') format = 'mov';
        else if (bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) format = 'matroska';
      }
      if (!format) fail('UNSUPPORTED_MEDIA_TYPE', video ? 'Use an MP4/MOV or WebM/Matroska video container; playlists are unsupported.' : 'Use a PNG, JPEG or WebP image.');
      return {
        path: displayPath,
        filename,
        handle,
        stat,
        format,
        files,
        ...(verifyPath ? { verifyPath } : {}),
      };
    } catch (error) { await handle.close(); throw error; }
  }
  private async verify(source: Source) {
    this.check();
    const pathMatches = source.verifyPath
      ? await source.verifyPath()
      : (await source.files.resolve(source.path)) === source.filename;
    if (!pathMatches || !same(source.stat, await source.handle.stat()) ||
        !same(source.stat, await fs.lstat(source.filename))) fail('VERSION_CONFLICT', 'Media changed during decoding; read the current file again.');
  }
  private async originalBytes(source: Source) {
    const bytes = Buffer.alloc(source.stat.size);
    let count = 0;
    while (count < bytes.length) {
      this.check();
      const read = await source.handle.read(bytes, count, bytes.length - count, count);
      if (!read.bytesRead) break;
      count += read.bytesRead;
    }
    if (count !== bytes.length) fail('VERSION_CONFLICT', 'Image size changed while reading.');
    await this.verify(source);
    return bytes;
  }
  private input(source: Source) {
    const formatFlags = source.format === 'webp_pipe'
      ? ['-format_whitelist', 'webp_pipe,webp_anim,image2']
      : ['-format_whitelist', source.format, '-f', source.format];
    return ['-protocol_whitelist', 'file,pipe', ...formatFlags,
      '-probesize', '5242880', '-analyzeduration', '5000000',
      ...(source.format === 'mov' ? ['-enable_drefs', '0', '-use_absolute_path', '0'] : []), '-i', source.filename];
  }
  private async executable(tool: 'ffmpeg' | 'ffprobe') {
    const saved = this.selected.get(tool);
    if (saved) return saved;
    const name = tool + (process.platform === 'win32' ? '.exe' : '');
    const explicit = this.tools[tool];
    const candidates = explicit ? [explicit] : [
      fileURLToPath(new URL('../../../dist/native/media-tools/' + name, import.meta.url)),
      fileURLToPath(new URL('./media-tools/' + name, import.meta.url)),
      ...(process.env.PATH ?? process.env.Path ?? '').split(path.delimiter).map(entry => entry.replace(/^"|"$/g, ''))
        .filter(entry => path.isAbsolute(entry)).map(entry => path.join(entry, name)),
    ];
    for (const candidate of candidates) {
      this.check();
      if (!path.isAbsolute(candidate)) continue;
      if ((await fs.stat(candidate).catch(() => null))?.isFile()) { this.selected.set(tool, candidate); return candidate; }
    }
    fail('MEDIA_PROCESSOR_UNAVAILABLE', `The execution node cannot find ${tool}. Install FFmpeg or set CROSSNODE_${tool.toUpperCase()}_PATH.`);
  }
  private async run(
    tool: 'ffmpeg' | 'ffprobe',
    args: string[],
    limit: number,
    options?: { timeoutMs?: number; maxStderrBytes?: number },
  ) {
    this.check();
    const executable = await this.executable(tool);
    this.check();
    const environment = Object.fromEntries(['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'PATH'].flatMap(key =>
      process.env[key] === undefined ? [] : [[key, process.env[key]!]]));
    const child = spawn(executable, args, { windowsHide: true, shell: false, cwd: path.dirname(executable), env: environment, stdio: ['ignore', 'pipe', 'pipe'] });
    const pending = new Promise<{ stdout: Buffer; stderr: string }>((resolve, reject) => {
      const stdout: Buffer[] = [], stderr: Buffer[] = [];
      let outputBytes = 0, errorBytes = 0, failure: { code: string; message: string } | undefined;
      const stop = (code: string, message: string) => { failure ??= { code, message }; child.kill(); };
      const timeoutCap = options?.timeoutMs ?? 30000;
      const stderrLimit = options?.maxStderrBytes ?? 128 * 1024;
      const timeout = Math.max(1, Math.min(timeoutCap, this.deadline - performance.now()));
      const timer = setTimeout(() => stop('MEDIA_TIMEOUT', 'Media decoding exceeded its process or 45-second call budget. Use fewer timestamps or a smaller source.'), timeout);
      timer.unref();
      child.stdout.on('data', (chunk: Buffer) => {
        outputBytes += chunk.length;
        if (outputBytes > limit) stop('OUTPUT_LIMIT', `Encoded image exceeds the ${limit}-byte transport budget.`);
        else stdout.push(chunk);
      });
      child.stderr.on('data', (chunk: Buffer) => {
        const room = Math.max(0, stderrLimit - errorBytes);
        if (room) stderr.push(chunk.subarray(0, room));
        errorBytes += chunk.length;
        if (errorBytes > stderrLimit) stop('OUTPUT_LIMIT', 'Media decoder diagnostics exceeded the output limit.');
      });
      child.once('error', (error: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        reject(new CrossnodeError(error.code === 'ENOENT' ? 'MEDIA_PROCESSOR_UNAVAILABLE' : 'MEDIA_DECODE_FAILED',
          error.code === 'ENOENT' ? `The execution node cannot find ${tool}. Install FFmpeg or set CROSSNODE_${tool.toUpperCase()}_PATH.` : 'The media decoder could not start.'));
      });
      child.once('close', code => {
        clearTimeout(timer);
        if (this.closed) reject(new CrossnodeError('CANCELLED', 'Media decoding was cancelled by Host shutdown.'));
        else if (failure) reject(new CrossnodeError(failure.code, failure.message));
        else if (code !== 0) reject(new CrossnodeError('MEDIA_DECODE_FAILED', 'FFmpeg could not decode this media file; no image was returned.'));
        else resolve({ stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr).toString('utf8') });
      });
    });
    this.children.set(child, pending);
    void pending.finally(() => this.children.delete(child)).catch(() => {});
    return pending;
  }
  private frame(bytes: Buffer, mime_type: 'image/png' | 'image/jpeg' = 'image/png') {
    const frame = { mime_type, image_base64: bytes.toString('base64'), bytes: bytes.length, sha256: hash(bytes) };
    const checked = normalizeToolResult('images_read', { data: { frames: [frame] } }).images[0];
    return { ...frame, width: checked.width, height: checked.height };
  }
  private async dimensions(source: Source) {
    const result = await this.run('ffprobe', ['-hide_banner', '-loglevel', 'error', '-threads', '1', '-max_alloc', '67108864',
      ...this.input(source), '-select_streams', 'v:0', '-show_entries', 'stream=width,height,pix_fmt:format=duration', '-of', 'json'], 65536);
    let value: { streams?: Array<{ width?: number; height?: number; pix_fmt?: string }>; format?: { duration?: string } };
    try { value = JSON.parse(result.stdout.toString('utf8')); } catch { fail('MEDIA_DECODE_FAILED', 'Media dimensions were unavailable.'); }
    const width = value.streams?.[0]?.width, height = value.streams?.[0]?.height;
    if (!Number.isInteger(width) || !Number.isInteger(height) || !width || !height || width < 0 || height < 0 ||
      width > 16384 || height > 16384 || width * height > 64_000_000) fail('OUTPUT_LIMIT', 'Source dimensions exceed the supported media decoder bound.');
    const seconds = Number(value.format?.duration);
    return { width, height, alpha: /^(?:rgba|bgra|argb|abgr|ya|yuva|gbrap|pal8)/.test(value.streams?.[0]?.pix_fmt ?? ''),
      duration_ms: Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined };
  }
  private transform(dimensions: { width: number; height: number }, options: Transform, reduction = 1) {
    const crop = options.crop;
    if (crop && (crop.x + crop.width > dimensions.width || crop.y + crop.height > dimensions.height))
      fail('INVALID_REQUEST', 'Crop lies outside the source image dimensions.');
    const width = crop?.width ?? dimensions.width, height = crop?.height ?? dimensions.height;
    const auto = (options.detail ?? (crop ? 'original' : 'auto')) === 'auto';
    const scale = Math.min(1, (options.max_width ?? width) / width, (options.max_height ?? height) / height,
      ...(auto ? [2560 / Math.max(width, height), Math.sqrt(4_000_000 / (width * height))] : [])) * reduction;
    const resized = scale < 1;
    const outputWidth = Math.max(1, Math.floor(width * scale));
    const outputHeight = Math.max(1, options.max_height !== undefined ? Math.floor(height * scale) : Math.round(height * scale));
    if (outputWidth > 8192 || outputHeight > 8192 || outputWidth * outputHeight > 32_000_000) tooLarge();
    return { resized, width: outputWidth, height: outputHeight, filters: [
      ...(crop ? [`crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}:exact=1`] : []),
      ...(resized ? [`scale=${outputWidth}:${outputHeight}:flags=lanczos`] : []),
    ] };
  }
  private metadata(source: Source, dimensions: { width: number; height: number }, options: Transform,
    frame: ReturnType<Media['frame']>, encoding: 'original' | 'lossless' | 'jpeg', timestamp?: number, pts?: number, quality?: number): MediaFrame {
    const width = options.crop?.width ?? dimensions.width, height = options.crop?.height ?? dimensions.height;
    const detail = options.detail ?? (options.crop ? 'original' : 'auto');
    return { ...frame, source_path: source.path, source_width: dimensions.width, source_height: dimensions.height,
      source_bytes: source.stat.size, original_preserved: true, detail, encoding,
      resized: frame.width !== width || frame.height !== height, scale_x: frame.width / width, scale_y: frame.height / height,
      ...(quality === undefined ? {} : { jpeg_qscale: quality }),
      ...(options.max_width === undefined ? {} : { max_width: options.max_width }), ...(options.crop ? { crop: options.crop } : {}),
      ...(timestamp === undefined ? {} : { requested_timestamp_ms: timestamp }), ...(pts === undefined ? {} : { source_pts_ms: pts }),
      guidance: `Image is ${frame.width}x${frame.height}; source is ${dimensions.width}x${dimensions.height}. Original file is unchanged on the execution node. ` +
        (encoding === 'jpeg' ? 'This is a high-quality JPEG viewing copy. ' : '') +
        (frame.width !== width || frame.height !== height ? 'This is a resized overview, not pixel-level evidence. ' : '') +
        'For a full-resolution image, read this path alone with detail:"original". For small text or details call the same tool with crop in ORIGINAL source pixel coordinates and detail:"original"; omit max_width to retain crop pixels.' };
  }
  private outputLimit(source: Source, budget: number): never {
    fail('OUTPUT_LIMIT', `Image ${source.path} cannot fit the ${budget}-byte remaining transport budget at the requested detail. ` +
      'Original file is unchanged. Use a smaller crop in original source coordinates, request fewer images/timestamps, or use detail:"auto" for an overview.');
  }
  private imageBudget(frames: MediaFrame[], count: number, options: Transform) {
    const remaining = MAX_MEDIA_TOTAL_BYTES - frames.reduce((sum, frame) => sum + frame.bytes, 0);
    const auto = (options.detail ?? (options.crop ? 'original' : 'auto')) === 'auto';
    return Math.max(0, Math.min(MAX_MEDIA_IMAGE_BYTES, auto ? Math.floor(remaining / (count - frames.length)) : remaining));
  }
  private async opaque(source: Source, dimensions: { width: number; height: number }, options: Transform, timestamp?: number) {
    const target = this.transform(dimensions, options);
    const result = await this.run('ffmpeg', [...base, '-loglevel', 'error',
      ...(timestamp === undefined ? [] : ['-ss', (timestamp / 1000).toFixed(3)]), ...this.input(source),
      '-map', '0:v:0', '-an', '-sn', '-dn', '-frames:v', '1', '-threads', '1',
      '-vf', [...target.filters, 'format=rgba', 'alphaextract'].join(','),
      '-pix_fmt', 'gray', '-c:v', 'rawvideo', '-f', 'rawvideo', 'pipe:1'], target.width * target.height);
    await this.verify(source);
    return result.stdout.length === target.width * target.height && result.stdout.every(value => value === 255);
  }
  private async decode(source: Source, dimensions: { width: number; height: number; alpha?: boolean }, options: Transform,
    timestamp?: number, budget = MAX_MEDIA_IMAGE_BYTES, pngOnly = false): Promise<MediaFrame> {
    if (budget < 128) this.outputLimit(source, budget);
    const auto = (options.detail ?? (options.crop ? 'original' : 'auto')) === 'auto';
    let opaque = dimensions.alpha ? undefined : true;
    // Try lossless first. Byte-heavy illustrations/photos can keep their pixel
    // dimensions with a high-quality JPEG; transparency stays in PNG throughout.
    const attempts: Array<{ reduction: number; jpeg?: number }> = [{ reduction: 1 }];
    if (auto) {
      if (!pngOnly) attempts.push({ reduction: 1, jpeg: 2 }, { reduction: 1, jpeg: 4 });
      for (const reduction of [0.8, 0.6, 0.4]) {
        attempts.push({ reduction, ...(!pngOnly ? { jpeg: 2 } : {}) });
        // Actual transparency must remain lossless, so retain a PNG fallback.
        if (!pngOnly && dimensions.alpha) attempts.push({ reduction });
      }
    }
    for (const attempt of attempts) {
      await this.verify(source);
      if (attempt.jpeg) {
        opaque ??= await this.opaque(source, dimensions, options, timestamp);
        if (!opaque) continue;
      }
      const { filters } = this.transform(dimensions, options, attempt.reduction);
      let result: { stdout: Buffer; stderr: string };
      try {
        result = await this.run('ffmpeg', [...base, '-loglevel', timestamp === undefined ? 'error' : 'info',
          ...(timestamp === undefined ? [] : ['-ss', (timestamp / 1000).toFixed(3), '-copyts']), ...this.input(source),
          '-map', '0:v:0', '-an', '-sn', '-dn', '-map_metadata', '-1', '-frames:v', '1', '-threads', '1',
          '-vf', [...filters, ...(timestamp === undefined ? [] : ['showinfo'])].join(',') || 'null',
          ...(attempt.jpeg ? ['-c:v', 'mjpeg', '-q:v', String(attempt.jpeg), '-pix_fmt', 'yuvj444p']
            : ['-c:v', 'png', '-compression_level', '9']), '-f', 'image2pipe', 'pipe:1'], budget);
      } catch (error) {
        if (error instanceof CrossnodeError && error.code === 'OUTPUT_LIMIT') continue;
        throw error;
      }
      if (!result.stdout.length) fail('MEDIA_FRAME_UNAVAILABLE', 'No image was available at the requested timestamp.');
      await this.verify(source);
      const pts = /\bpts_time:([+-]?(?:\d+(?:\.\d*)?|\.\d+))/.exec(result.stderr);
      return this.metadata(source, dimensions, options, this.frame(result.stdout, attempt.jpeg ? 'image/jpeg' : 'image/png'),
        attempt.jpeg ? 'jpeg' : 'lossless', timestamp, timestamp !== undefined && pts ? Math.round(Number(pts[1]) * 1000) : undefined, attempt.jpeg);
    }
    return this.outputLimit(source, budget);
  }
  images(
    input: unknown,
    beforeStart?: () => void,
    filesOverride?: Files,
    externalAccess?: MediaExternalAccess,
  ) {
    const args = toolSchemas.images_read.parse(input);
    return this.guarded(async () => {
      beforeStart?.();
      const frames: MediaFrame[] = [];
      for (const path of args.paths) {
        const source = await this.source(path, false, filesOverride, externalAccess);
        try {
          const budget = this.imageBudget(frames, args.paths.length, args);
          let dimensions: Awaited<ReturnType<Media['dimensions']>> | undefined;
          if (['png_pipe', 'jpeg_pipe'].includes(source.format) && !args.crop && source.stat.size <= budget) {
            if (source.format === 'png_pipe') {
              const head = Buffer.alloc(24); await source.handle.read(head, 0, head.length, 0);
              const width = head.readUInt32BE(16), height = head.readUInt32BE(20);
              if (!width || !height || width > 16384 || height > 16384 || width * height > 64_000_000)
                fail('OUTPUT_LIMIT', 'Source dimensions exceed the supported media decoder bound.');
              if (!this.transform({ width, height }, args).resized) {
                const frame = this.frame(await this.originalBytes(source), 'image/png');
                frames.push(this.metadata(source, frame, args, frame, 'original'));
                continue;
              }
            } else {
              dimensions = await this.dimensions(source);
              if (!this.transform(dimensions, args).resized) {
                const bytes = await this.originalBytes(source);
                frames.push(this.metadata(source, dimensions, args, this.frame(bytes, 'image/jpeg'), 'original'));
                continue;
              }
            }
          }
          frames.push(await this.decode(source, dimensions ?? await this.dimensions(source), args, undefined, budget));
        } catch (error) {
          if (error instanceof CrossnodeError && !error.message.includes(source.path))
            throw new CrossnodeError(error.code, `Image ${source.path}: ${error.message}`);
          throw error;
        } finally { await source.handle.close(); }
      }
      return { frames };
    });
  }
  /** Owner UI only: a bounded thumbnail of the current file, not historical model evidence. */
  thumbnail(input: string, crop?: Crop) {
    const args = toolSchemas.images_read.parse({ paths: [input], ...(crop ? { crop } : {}) });
    return this.guarded(async () => {
      const source = await this.source(args.paths[0], false);
      try {
        const dimensions = await this.dimensions(source);
        return await this.decode(source, dimensions, { detail: 'auto', max_width: 360, max_height: 240, ...(args.crop ? { crop: args.crop } : {}) }, undefined, MAX_IMAGE_BYTES, true);
      } catch (error) {
        if (error instanceof CrossnodeError && !error.message.includes(source.path))
          throw new CrossnodeError(error.code, `Image ${source.path}: ${error.message}`);
        throw error;
      } finally { await source.handle.close(); }
    });
  }
  /** Owner viewer bytes: keep original resolution, separately from model transport budgets. */
  fullImage(input: string, crop?: Crop) {
    const args = toolSchemas.images_read.parse({ paths: [input], ...(crop ? { crop } : {}) });
    return this.guarded(async () => {
      const source = await this.source(args.paths[0], false);
      try {
        const dimensions = await this.dimensions(source);
        await this.verify(source);
        if (!args.crop) {
          const bytes = Buffer.alloc(source.stat.size);
          let count = 0;
          while (count < bytes.length) {
            this.check();
            const read = await source.handle.read(bytes, count, bytes.length - count, count);
            if (!read.bytesRead) break;
            count += read.bytesRead;
          }
          if (count !== bytes.length) fail('VERSION_CONFLICT', 'Image size changed while reading.');
          await this.verify(source);
          const mime_type = source.format === 'png_pipe' ? 'image/png' : source.format === 'jpeg_pipe' ? 'image/jpeg' : 'image/webp';
          return { bytes, mime_type, width: dimensions.width, height: dimensions.height };
        }
        const selected = args.crop;
        if (selected.x + selected.width > dimensions.width || selected.y + selected.height > dimensions.height)
          fail('INVALID_REQUEST', 'Crop lies outside the source image dimensions.');
        const result = await this.run('ffmpeg', [...base, '-loglevel', 'error', ...this.input(source),
          '-map', '0:v:0', '-an', '-sn', '-dn', '-map_metadata', '-1', '-frames:v', '1', '-threads', '1',
          '-vf', `crop=${selected.width}:${selected.height}:${selected.x}:${selected.y}:exact=1`,
          '-c:v', 'png', '-f', 'image2pipe', 'pipe:1'], 16 * 1024 * 1024);
        await this.verify(source);
        const bytes = result.stdout;
        if (bytes.length < 24 || !bytes.subarray(0, 8).equals(png) ||
            bytes.readUInt32BE(16) !== selected.width || bytes.readUInt32BE(20) !== selected.height)
          fail('MEDIA_DECODE_FAILED', 'The full-resolution crop was not produced.');
        return { bytes, mime_type: 'image/png', width: selected.width, height: selected.height };
      } finally { await source.handle.close(); }
    });
  }
  video(
    input: unknown,
    beforeStart?: () => void,
    filesOverride?: Files,
    externalAccess?: MediaExternalAccess,
  ) {
    const args = toolSchemas.video_frames.parse(input);
    return this.guarded(async () => {
      beforeStart?.();
      const source = await this.source(args.path, true, filesOverride, externalAccess);
      try {
        const dimensions = await this.dimensions(source), frames: MediaFrame[] = [];
        for (const timestamp of args.timestamps_ms) {
          if (dimensions.duration_ms !== undefined && timestamp >= dimensions.duration_ms)
            fail('MEDIA_FRAME_UNAVAILABLE', 'Requested timestamp is outside the video duration.');
          const budget = this.imageBudget(frames, args.timestamps_ms.length, args);
          frames.push(await this.decode(source, dimensions, args, timestamp, budget));
        }
        return { frames };
      } catch (error) {
        if (error instanceof CrossnodeError && !error.message.includes(source.path))
          throw new CrossnodeError(error.code, `Video ${source.path}: ${error.message}`);
        throw error;
      } finally { await source.handle.close(); }
    });
  }
  private async extractEmbeddedSubtitles(
    filename: string,
    format: Format,
    streams: readonly MediaStreamSummary[],
  ): Promise<string | undefined> {
    const subtitleStream = streams.find(
      (stream) =>
        stream.codec_type === 'subtitle' &&
        TEXT_SUBTITLE_CODECS.has(stream.codec_name.toLowerCase()),
    );
    if (!subtitleStream) return undefined;
    if (this.deadline - performance.now() < 500) return undefined;
    try {
      const result = await this.run(
        'ffmpeg',
        [
          ...base,
          '-loglevel',
          'error',
          '-protocol_whitelist',
          'file,pipe',
          '-format_whitelist',
          format,
          '-f',
          format,
          '-probesize',
          '5242880',
          '-analyzeduration',
          '5000000',
          ...(format === 'mov' ? ['-enable_drefs', '0', '-use_absolute_path', '0'] : []),
          '-i',
          filename,
          '-map',
          `0:${subtitleStream.index}`,
          '-f',
          'srt',
          'pipe:1',
        ],
        1024 * 1024,
        { timeoutMs: SUBTITLE_EXTRACT_TIMEOUT_MS },
      );
      const text = result.stdout.toString('utf8').replace(/^\uFEFF/, '').trim();
      if (!text) return undefined;
      return text.length > MAX_SUBTITLE_EXCERPT_CHARS
        ? text.slice(0, MAX_SUBTITLE_EXCERPT_CHARS)
        : text;
    } catch (error) {
      if (this.closed) throw error;
      return undefined;
    }
  }
  private async readSidecarTranscript(inputSource: {
    filename: string;
    displayPath: string;
    artifactId?: string;
    files?: Files;
  }): Promise<MediaSidecarTranscript | undefined> {
    // Never probe internal artifact storage directories for companion files.
    if (inputSource.artifactId) return undefined;
    const files = inputSource.files ?? this.files;
    const dir = path.dirname(inputSource.filename);
    const stem = path.basename(inputSource.filename, path.extname(inputSource.filename));
    if (!stem) return undefined;
    for (const ext of SIDECAR_EXTENSIONS) {
      const candidate = path.join(dir, stem + ext);
      try {
        const insideRoot = inside(
          process.platform === 'win32' ? files.root.toLowerCase() : files.root,
          process.platform === 'win32' ? path.resolve(candidate).toLowerCase() : path.resolve(candidate),
        );
        const resolved = insideRoot
          ? await files.resolve(path.relative(files.root, candidate))
          : await files.resolveExternalReadFile(candidate);
        const stat = await fs.lstat(resolved);
        if (
          stat.isSymbolicLink() ||
          !stat.isFile() ||
          stat.nlink !== 1 ||
          stat.size <= 0 ||
          stat.size > MAX_SIDECAR_BYTES
        ) {
          continue;
        }
        const fh = await fs.open(resolved, 'r');
        let rawBytes: Buffer;
        try {
          if (!same(stat, await fh.stat())) continue;
          rawBytes = Buffer.alloc(stat.size);
          let readOffset = 0;
          while (readOffset < stat.size) {
            const { bytesRead } = await fh.read(
              rawBytes,
              readOffset,
              stat.size - readOffset,
              readOffset,
            );
            if (!bytesRead) break;
            readOffset += bytesRead;
          }
          if (readOffset !== stat.size) continue;
        } finally {
          await fh.close();
        }
        const text = rawBytes.toString('utf8').replace(/^\uFEFF/, '').trim();
        if (!text) continue;
        const truncated = text.length > MAX_SUBTITLE_EXCERPT_CHARS;
        const excerpt = truncated ? text.slice(0, MAX_SUBTITLE_EXCERPT_CHARS) : text;
        let displayPath: string;
        if (!path.isAbsolute(inputSource.displayPath)) {
          const displayDir = path.posix.dirname(inputSource.displayPath.replaceAll('\\', '/'));
          displayPath = displayDir === '.' ? stem + ext : `${displayDir}/${stem}${ext}`;
        } else {
          displayPath = resolved;
        }
        return { path: displayPath, excerpt, truncated };
      } catch {
        // Gracefully ignore missing, inaccessible, or sensitive sidecar candidates.
      }
    }
    return undefined;
  }
  private async analyzeAudio(
    filename: string,
    format: Format,
    durationMs: number | null,
  ): Promise<MediaAudioAnalysis | undefined> {
    if (this.deadline - performance.now() < 500) return undefined;
    const capped = durationMs !== null && durationMs > AUDIO_ANALYSIS_LONG_MEDIA_THRESHOLD_MS;
    const analyzedDurationMs = capped
      ? AUDIO_ANALYSIS_CAP_SECONDS * 1000
      : durationMs !== null && durationMs > 0
        ? durationMs
        : undefined;
    try {
      const result = await this.run(
        'ffmpeg',
        [
          ...base,
          '-loglevel',
          'info',
          '-nostats',
          '-protocol_whitelist',
          'file,pipe',
          '-format_whitelist',
          format,
          '-f',
          format,
          '-probesize',
          '5242880',
          '-analyzeduration',
          '5000000',
          ...(format === 'mov' ? ['-enable_drefs', '0', '-use_absolute_path', '0'] : []),
          '-i',
          filename,
          ...(capped ? ['-t', String(AUDIO_ANALYSIS_CAP_SECONDS)] : []),
          '-vn',
          '-sn',
          '-dn',
          '-af',
          'volumedetect,silencedetect=noise=-35dB:d=0.6',
          '-f',
          'null',
          '-',
        ],
        65536,
        {
          timeoutMs: AUDIO_ANALYSIS_TIMEOUT_MS,
          maxStderrBytes: 512 * 1024,
        },
      );
      return parseAudioAnalysis(result.stderr, analyzedDurationMs);
    } catch (error) {
      if (this.closed) throw error;
      return undefined;
    }
  }
  inspectMedia(
    inputSource: {
      filename: string;
      displayPath: string;
      sourceName: string;
      artifactId?: string;
      expectedSha256?: string;
      files?: Files;
    },
    rawInput: unknown,
    options: {
      nativeStage: boolean;
      beforeStart?: () => void;
      verifyPath?: () => Promise<boolean>;
    },
  ): Promise<{ metadata: MediaInspectMetadata; staging?: MediaInspectStaging }> {
    const args = toolSchemas.media_read.parse(rawInput);
    return this.guarded(async () => {
      options.beforeStart?.();
      const rawExt = path.extname(inputSource.sourceName).toLowerCase().replace(/^\./, '');
      const spec = MEDIA_READ_SPECS[rawExt];
      if (!spec) {
        fail(
          'UNSUPPORTED_MEDIA_TYPE',
          `Unsupported media extension "${rawExt || '(none)'}". Supported formats: mp4, mov, webm, mp3, wav, ogg, m4a, flac, pdf, png, jpg, jpeg, webp, gif.`,
        );
      }
      const stat = await fs.lstat(inputSource.filename);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1 || stat.size <= 0) {
        fail('UNSUPPORTED_MEDIA_TYPE', 'Media must be a nonempty regular non-symlink file.');
      }
      const byteLimit = Math.min(MAX_MEDIA_READ_BYTES, args.max_bytes);
      if (stat.size > byteLimit) {
        fail(
          'OUTPUT_LIMIT',
          `Media file (${stat.size} bytes) exceeds the ${byteLimit}-byte limit (hard ceiling 100 MiB).`,
        );
      }
      const handle = await fs.open(inputSource.filename, 'r');
      try {
        if (!same(stat, await handle.stat())) {
          fail('VERSION_CONFLICT', 'Media identity changed while opening.');
        }
        const head = Buffer.alloc(32);
        const { bytesRead: headLen } = await handle.read(head, 0, head.length, 0);
        const headBytes = head.subarray(0, headLen);
        if (!matchesMediaSignature(rawExt, headBytes)) {
          fail('UNSUPPORTED_MEDIA_TYPE', `File content does not match the "${rawExt}" container signature.`);
        }

        // Stream-compute SHA-256 in O(1) memory while verifying file identity stability.
        const digest = createHash('sha256');
        const chunk = Buffer.allocUnsafe(65536);
        let offset = 0;
        while (offset < stat.size) {
          this.check();
          const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, stat.size - offset), offset);
          if (!bytesRead) break;
          digest.update(chunk.subarray(0, bytesRead));
          offset += bytesRead;
        }
        if (offset !== stat.size) {
          fail('VERSION_CONFLICT', 'Media size changed while reading.');
        }
        const verifyPathFn = options.verifyPath ?? (async () => true);
        if (
          !(await verifyPathFn()) ||
          !same(stat, await handle.stat()) ||
          !same(stat, await fs.lstat(inputSource.filename))
        ) {
          fail('VERSION_CONFLICT', 'Media changed during reading; inspect the current file again.');
        }
        const sha256 = 'sha256:' + digest.digest('hex');
        if (inputSource.expectedSha256 && inputSource.expectedSha256 !== sha256) {
          fail('VERSION_CONFLICT', 'Media attachment content does not match its recorded digest.');
        }

        let durationMs: number | null = null;
        let width: number | undefined;
        let height: number | undefined;
        let alpha = false;
        let videoCodec: string | null = null;
        let audioCodec: string | null = null;
        let hasVideo = false;
        let hasAudio = false;
        const streams: MediaStreamSummary[] = [];

        if (spec.kind === 'video' || spec.kind === 'audio') {
          const format = spec.format!;
          const probe = await this.run(
            'ffprobe',
            [
              '-hide_banner',
              '-loglevel',
              'error',
              '-threads',
              '1',
              '-max_alloc',
              '67108864',
              '-protocol_whitelist',
              'file,pipe',
              '-format_whitelist',
              format,
              '-f',
              format,
              '-probesize',
              '5242880',
              '-analyzeduration',
              '5000000',
              ...(format === 'mov' ? ['-enable_drefs', '0', '-use_absolute_path', '0'] : []),
              '-i',
              inputSource.filename,
              '-show_entries',
              'stream=index,codec_type,codec_name,width,height,pix_fmt,sample_rate,channels:format=duration',
              '-of',
              'json',
            ],
            131072,
          );
          let parsed: {
            streams?: Array<{
              index?: number;
              codec_type?: string;
              codec_name?: string;
              width?: number;
              height?: number;
              pix_fmt?: string;
              sample_rate?: string | number;
              channels?: number;
            }>;
            format?: { duration?: string | number };
          };
          try {
            parsed = JSON.parse(probe.stdout.toString('utf8'));
          } catch {
            fail('MEDIA_DECODE_FAILED', 'FFprobe stream metadata was unavailable.');
          }
          for (const raw of parsed.streams ?? []) {
            if (typeof raw.codec_type !== 'string' || typeof raw.codec_name !== 'string') continue;
            const sampleRate = raw.sample_rate !== undefined ? Number(raw.sample_rate) : NaN;
            streams.push({
              index: typeof raw.index === 'number' ? raw.index : streams.length,
              codec_type: raw.codec_type,
              codec_name: raw.codec_name,
              ...(Number.isInteger(raw.width) && (raw.width ?? 0) > 0 ? { width: raw.width } : {}),
              ...(Number.isInteger(raw.height) && (raw.height ?? 0) > 0 ? { height: raw.height } : {}),
              ...(Number.isFinite(sampleRate) && sampleRate > 0 ? { sample_rate: Math.round(sampleRate) } : {}),
              ...(Number.isInteger(raw.channels) && (raw.channels ?? 0) > 0 ? { channels: raw.channels } : {}),
            });
          }
          const vStream = (parsed.streams ?? []).find((s) => s.codec_type === 'video');
          const aStream = (parsed.streams ?? []).find((s) => s.codec_type === 'audio');
          hasVideo = Boolean(vStream);
          hasAudio = Boolean(aStream);
          videoCodec = typeof vStream?.codec_name === 'string' ? vStream.codec_name : null;
          audioCodec = typeof aStream?.codec_name === 'string' ? aStream.codec_name : null;
          if (Number.isInteger(vStream?.width) && Number.isInteger(vStream?.height) && (vStream?.width ?? 0) > 0 && (vStream?.height ?? 0) > 0) {
            width = vStream!.width;
            height = vStream!.height;
            alpha = /^(?:rgba|bgra|argb|abgr|ya|yuva|gbrap|pal8)/.test(vStream?.pix_fmt ?? '');
          }
          const sec = Number(parsed.format?.duration);
          durationMs = Number.isFinite(sec) && sec >= 0 ? Math.round(sec * 1000) : null;
        } else if (spec.kind === 'image') {
          if (rawExt === 'png') {
            if (headBytes.length < 24) fail('UNSUPPORTED_MEDIA_TYPE', 'PNG header is truncated.');
            width = headBytes.readUInt32BE(16);
            height = headBytes.readUInt32BE(20);
            alpha = true;
          } else if (rawExt === 'gif') {
            width = headBytes.readUInt16LE(6);
            height = headBytes.readUInt16LE(8);
            alpha = true;
          } else {
            const tempSource: Source = {
              path: inputSource.displayPath,
              filename: inputSource.filename,
              handle,
              stat,
              format: spec.format!,
              files: inputSource.files ?? this.files,
              verifyPath: verifyPathFn,
            };
            const dims = await this.dimensions(tempSource);
            width = dims.width;
            height = dims.height;
            alpha = dims.alpha;
          }
          if (!width || !height || width > 16384 || height > 16384 || width * height > 64_000_000) {
            fail('OUTPUT_LIMIT', 'Source dimensions exceed the supported media decoder bound.');
          }
        }

        const baseMeta: Omit<MediaInspectMetadata, 'mode' | 'frames' | 'guidance'> = {
          source_path: inputSource.displayPath,
          ...(inputSource.artifactId ? { artifact_id: inputSource.artifactId } : {}),
          media_kind: spec.kind,
          mime_type: spec.mime_type,
          bytes: stat.size,
          sha256,
          duration_ms: durationMs,
          ...(width !== undefined ? { width } : {}),
          ...(height !== undefined ? { height } : {}),
          video_codec: videoCodec,
          audio_codec: audioCodec,
          has_audio: hasAudio,
          has_video: hasVideo,
          streams,
          ext: rawExt,
        };

        if (options.nativeStage) {
          return {
            metadata: { ...baseMeta, mode: 'staged' },
            staging: {
              filename: inputSource.filename,
              size: stat.size,
              mtimeMs: stat.mtimeMs,
              sha256,
              mimeType: spec.mime_type,
              ext: rawExt,
            },
          };
        }

        // Non-AGY provider fallback: honest stream diagnostics + bounded overview frames + audio/subtitle enrichment.
        if (spec.kind === 'video') {
          const frames: MediaFrame[] = [];
          if (
            hasVideo &&
            width &&
            height &&
            width <= 16384 &&
            height <= 16384 &&
            width * height <= 64_000_000 &&
            (spec.format === 'mov' || spec.format === 'matroska')
          ) {
            const tempSource: Source = {
              path: inputSource.displayPath,
              filename: inputSource.filename,
              handle,
              stat,
              format: spec.format,
              files: inputSource.files ?? this.files,
              verifyPath: verifyPathFn,
            };
            const count = Math.min(3, Math.max(1, args.preview_frames ?? 3));
            const timestamps =
              durationMs !== null && durationMs > 0
                ? [
                    ...new Set(
                      Array.from({ length: count }, (_, idx) =>
                        Math.min(
                          Math.max(0, durationMs - 1),
                          Math.floor((durationMs * (idx + 0.5)) / count),
                        ),
                      ),
                    ),
                  ]
                : [0];
            for (const ts of timestamps) {
              const budget = this.imageBudget(frames, timestamps.length, { detail: 'auto' });
              frames.push(await this.decode(tempSource, { width, height, alpha }, { detail: 'auto' }, ts, budget));
            }
          }
          let subtitlesExcerpt: string | undefined;
          let sidecarTranscript: MediaSidecarTranscript | undefined;
          let audioAnalysis: MediaAudioAnalysis | undefined;
          if (hasAudio && spec.format) {
            subtitlesExcerpt = await this.extractEmbeddedSubtitles(
              inputSource.filename,
              spec.format,
              streams,
            );
            sidecarTranscript = await this.readSidecarTranscript(inputSource);
            audioAnalysis = await this.analyzeAudio(inputSource.filename, spec.format, durationMs);
          }
          return {
            metadata: {
              ...baseMeta,
              mode: 'fallback',
              ...(frames.length > 0 ? { frames } : {}),
              ...(subtitlesExcerpt ? { subtitles_excerpt: subtitlesExcerpt } : {}),
              ...(sidecarTranscript ? { sidecar_transcript: sidecarTranscript } : {}),
              ...(audioAnalysis ? { audio_analysis: audioAnalysis } : {}),
              guidance: buildFallbackMediaGuidance('video', {
                hasAudio,
                hasFrames: frames.length > 0,
                hasAudioAnalysis: Boolean(audioAnalysis),
                hasEmbeddedSubtitles: Boolean(subtitlesExcerpt),
                hasSidecarTranscript: Boolean(sidecarTranscript),
              }),
            },
          };
        }

        if (spec.kind === 'audio') {
          let subtitlesExcerpt: string | undefined;
          let sidecarTranscript: MediaSidecarTranscript | undefined;
          let audioAnalysis: MediaAudioAnalysis | undefined;
          if (spec.format) {
            subtitlesExcerpt = await this.extractEmbeddedSubtitles(
              inputSource.filename,
              spec.format,
              streams,
            );
            sidecarTranscript = await this.readSidecarTranscript(inputSource);
            audioAnalysis = await this.analyzeAudio(inputSource.filename, spec.format, durationMs);
          }
          return {
            metadata: {
              ...baseMeta,
              mode: 'fallback',
              ...(subtitlesExcerpt ? { subtitles_excerpt: subtitlesExcerpt } : {}),
              ...(sidecarTranscript ? { sidecar_transcript: sidecarTranscript } : {}),
              ...(audioAnalysis ? { audio_analysis: audioAnalysis } : {}),
              guidance: buildFallbackMediaGuidance('audio', {
                hasAudio: true,
                hasFrames: false,
                hasAudioAnalysis: Boolean(audioAnalysis),
                hasEmbeddedSubtitles: Boolean(subtitlesExcerpt),
                hasSidecarTranscript: Boolean(sidecarTranscript),
              }),
            },
          };
        }

        if (spec.kind === 'document') {
          return {
            metadata: {
              ...baseMeta,
              mode: 'fallback',
              guidance:
                'Verified PDF metadata. Call documents_read (mode:"info", "text", or "pages") to read extracted text, tables, or rendered page images.',
            },
          };
        }

        // Image fallback: decode 1 bounded overview frame via existing Media decoder.
        const tempSource: Source = {
          path: inputSource.displayPath,
          filename: inputSource.filename,
          handle,
          stat,
          format: spec.format!,
          files: inputSource.files ?? this.files,
          verifyPath: verifyPathFn,
        };
        const frame = await this.decode(
          tempSource,
          { width: width!, height: height!, alpha },
          { detail: 'auto' },
          undefined,
          MAX_MEDIA_IMAGE_BYTES,
          rawExt === 'gif',
        );
        return {
          metadata: {
            ...baseMeta,
            mode: 'fallback',
            frames: [frame],
          },
        };
      } finally {
        await handle.close();
      }
    });
  }
  async close() {
    this.closed = true;
    for (const waiter of this.waiting.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(new CrossnodeError('CANCELLED', 'Media decoder is closed.'));
    }
    for (const child of this.children.keys()) child.kill();
    await Promise.allSettled([...this.children.values()]);
  }
}
