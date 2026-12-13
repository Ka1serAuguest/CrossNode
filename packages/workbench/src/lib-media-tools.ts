export type StepInlineImage = {
  mime_type: string;
  base64: string;
};

export type StepImage = {
  path: string;
  crop?: { x: number; y: number; width: number; height: number };
  artifact?: { id: string; sha256: string; mime_type: string; bytes: number };
  inline?: StepInlineImage;
};

export type StepMediaKind = 'video' | 'audio' | 'document' | 'image';
export type StepMedia = {
  source_path: string;
  media_kind: StepMediaKind;
  duration_ms: number | null;
  has_audio: boolean;
  has_video: boolean;
  width?: number;
  height?: number;
  artifact: { id: string; sha256: string; mime_type: string; bytes: number };
};

const STEP_MEDIA_KINDS = new Set<StepMediaKind>(['video', 'audio', 'document', 'image']);
const MAX_STEP_MEDIA_BYTES = 100 * 1024 * 1024;

const INLINE_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MAX_INLINE_IMAGE_BASE64 = 6 * 1024 * 1024;

export const stepImageIdentity = (image: StepImage) => image.artifact
  ? JSON.stringify([image.artifact.id, image.artifact.sha256])
  : image.inline
    ? JSON.stringify([
        'inline',
        image.path,
        image.inline.mime_type,
        image.inline.base64.length,
        image.inline.base64.slice(0, 32),
        image.inline.base64.slice(-32),
      ])
    : JSON.stringify([image.path, image.crop ?? null]);

function normalizeInlineImage(mime: unknown, rawBase64: unknown): StepInlineImage | undefined {
  if (typeof mime !== 'string' || typeof rawBase64 !== 'string') return;
  const normalizedMime = mime.trim().toLowerCase();
  if (!INLINE_IMAGE_MIMES.has(normalizedMime)) return;
  const base64 = rawBase64.replace(/\s+/g, '');
  if (!base64 || base64.length > MAX_INLINE_IMAGE_BASE64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) return;
  return { mime_type: normalizedMime, base64 };
}

/** Extract safe raster image bytes returned directly by Claude native Read/tool_result envelopes. */
export function claudeInlineToolImage(
  toolResultContent: unknown,
  toolUseResult?: unknown,
  crossnodeInlineImage?: unknown,
): StepInlineImage | undefined {
  if (crossnodeInlineImage && typeof crossnodeInlineImage === 'object') {
    const inline = crossnodeInlineImage as Record<string, unknown>;
    const preserved = normalizeInlineImage(inline.mime_type, inline.content_base64);
    if (preserved) return preserved;
  }
  const blocks = Array.isArray(toolResultContent) ? toolResultContent : [];
  let blockMime: string | undefined;
  let blockInline: StepInlineImage | undefined;
  for (const entry of blocks) {
    if (!entry || typeof entry !== 'object') continue;
    const block = entry as Record<string, unknown>;
    if (block.type !== 'image' || !block.source || typeof block.source !== 'object') continue;
    const source = block.source as Record<string, unknown>;
    if (source.type !== 'base64') continue;
    if (!blockMime && typeof source.media_type === 'string') blockMime = source.media_type;
    if (!blockInline) blockInline = normalizeInlineImage(source.media_type, source.data);
  }
  if (toolUseResult && typeof toolUseResult === 'object') {
    const result = toolUseResult as Record<string, unknown>;
    if (result.type === 'image' && result.file && typeof result.file === 'object') {
      const file = result.file as Record<string, unknown>;
      const fromFile = normalizeInlineImage(file.type ?? blockMime, file.base64);
      if (fromFile) return fromFile;
    }
  }
  return blockInline;
}

/** Only the Host's versioned receipt can introduce immutable tool-image references. */
export function toolReceiptImages(value: unknown): { receiptId: string; images: StepImage[] } | undefined {
  if (!value || typeof value !== 'object') return;
  const projection = value as Record<string, unknown>;
  if (projection.source !== 'host_tool_receipt' || projection.version !== 1 ||
      typeof projection.request_id !== 'string' || !/^[a-f0-9-]{36}$/i.test(projection.request_id) ||
      typeof projection.receipt_id !== 'string' || !projection.receipt_id.endsWith('/' + projection.request_id) ||
      !Array.isArray(projection.images) || !projection.images.length || projection.images.length > 3) return;
  const images: StepImage[] = [];
  for (const entry of projection.images) {
    if (!entry || typeof entry !== 'object' || typeof entry.path !== 'string' || !entry.path ||
        entry.path.length > 4096 || !entry.artifact || typeof entry.artifact !== 'object') return;
    const artifact = entry.artifact;
    if (typeof artifact.id !== 'string' || !/^artifact_[a-zA-Z0-9_-]+$/.test(artifact.id) ||
        typeof artifact.sha256 !== 'string' || !/^(?:sha256:)?[a-f0-9]{64}$/.test(artifact.sha256) ||
        !['image/png', 'image/jpeg'].includes(artifact.mime_type) ||
        !Number.isSafeInteger(artifact.bytes) || artifact.bytes <= 0 || artifact.bytes > 3 * 1024 * 1024) return;
    images.push({ path: entry.path, artifact: {
      id: artifact.id, sha256: artifact.sha256, mime_type: artifact.mime_type, bytes: artifact.bytes,
    } });
  }
  return { receiptId: projection.receipt_id, images };
}

/** Validate a deduplicated Host `media_read` receipt (zero base64; references `/api/v1/attachments/<id>`). */
export function toolReceiptMedia(value: unknown): { receiptId: string; media: StepMedia } | undefined {
  if (!value || typeof value !== 'object') return;
  const projection = value as Record<string, unknown>;
  if (
    projection.source !== 'host_media_receipt' ||
    projection.version !== 1 ||
    typeof projection.request_id !== 'string' ||
    !/^[a-f0-9-]{36}$/i.test(projection.request_id) ||
    typeof projection.receipt_id !== 'string' ||
    !projection.receipt_id.endsWith('/' + projection.request_id) ||
    !projection.media ||
    typeof projection.media !== 'object'
  ) {
    return;
  }
  const rawMedia = projection.media as Record<string, unknown>;
  if (
    typeof rawMedia.source_path !== 'string' ||
    !rawMedia.source_path ||
    rawMedia.source_path.length > 4096 ||
    typeof rawMedia.media_kind !== 'string' ||
    !STEP_MEDIA_KINDS.has(rawMedia.media_kind as StepMediaKind) ||
    !(rawMedia.duration_ms === null || (typeof rawMedia.duration_ms === 'number' && Number.isFinite(rawMedia.duration_ms) && rawMedia.duration_ms >= 0)) ||
    !rawMedia.artifact ||
    typeof rawMedia.artifact !== 'object'
  ) {
    return;
  }
  const artifact = rawMedia.artifact as Record<string, unknown>;
  if (
    typeof artifact.id !== 'string' ||
    !/^artifact_[a-zA-Z0-9_-]+$/.test(artifact.id) ||
    typeof artifact.sha256 !== 'string' ||
    !/^(?:sha256:)?[a-f0-9]{64}$/.test(artifact.sha256) ||
    typeof artifact.mime_type !== 'string' ||
    !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(artifact.mime_type) ||
    !Number.isSafeInteger(artifact.bytes) ||
    Number(artifact.bytes) <= 0 ||
    Number(artifact.bytes) > MAX_STEP_MEDIA_BYTES
  ) {
    return;
  }
  return {
    receiptId: projection.receipt_id,
    media: {
      source_path: rawMedia.source_path,
      media_kind: rawMedia.media_kind as StepMediaKind,
      duration_ms: rawMedia.duration_ms === null ? null : Math.round(rawMedia.duration_ms),
      has_audio: Boolean(rawMedia.has_audio),
      has_video: Boolean(rawMedia.has_video),
      ...(typeof rawMedia.width === 'number' && Number.isInteger(rawMedia.width) && rawMedia.width > 0
        ? { width: rawMedia.width }
        : {}),
      ...(typeof rawMedia.height === 'number' && Number.isInteger(rawMedia.height) && rawMedia.height > 0
        ? { height: rawMedia.height }
        : {}),
      artifact: {
        id: artifact.id,
        sha256: artifact.sha256,
        mime_type: artifact.mime_type.toLowerCase(),
        bytes: Number(artifact.bytes),
      },
    },
  };
}

/** Owner previews come from explicit image reads, never paths mentioned in model prose. */
export function imageToolPreviews(name: string | undefined, input: unknown): StepImage[] {
  const tool = name?.replace(/^mcp__crossnode__/, '').replace(/^crossnode_/, '');
  if (tool !== 'images_read' && tool !== 'Read' && tool !== 'view_image' && tool !== 'imageView') return [];
  if (typeof input === 'string') {
    try { input = JSON.parse(input); } catch { return []; }
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return [];
  const value = input as Record<string, unknown>;
  const candidates = tool === 'images_read' ? value.paths : [value.file_path ?? value.path];
  if (!Array.isArray(candidates)) return [];
  let crop: StepImage['crop'];
  if (tool === 'images_read' && value.crop !== undefined) {
    if (!value.crop || typeof value.crop !== 'object') return [];
    const c = value.crop as Record<string, unknown>;
    if (!['x', 'y', 'width', 'height'].every(key => Number.isSafeInteger(c[key])) ||
        Number(c.x) < 0 || Number(c.y) < 0 || Number(c.width) <= 0 || Number(c.height) <= 0) return [];
    crop = { x: Number(c.x), y: Number(c.y), width: Number(c.width), height: Number(c.height) };
  }
  const paths = candidates.filter((entry): entry is string => typeof entry === 'string' &&
    entry.length > 0 && entry.length <= 4096 && !entry.includes('\0') &&
    !/^(?:https?:|data:|file:|blob:)/i.test(entry) &&
    (tool === 'images_read' || /\.(png|jpe?g|webp)$/i.test(entry)));
  return [...new Set(paths)].map(path => ({ path, ...(crop ? { crop } : {}) }));
}

/** Display-only metadata. Image bytes stay in the model transport, never a JSON detail panel. */
export function mediaToolMetadata(name: string | undefined, value: unknown): unknown {
  const tool = name?.replace(/^mcp__crossnode__/, '').replace(/^crossnode_/, '');
  if (tool !== 'images_read' && tool !== 'video_frames' && tool !== 'documents_read' && tool !== 'media_read') return value;
  const clean = (input: unknown): unknown => {
    if (typeof input === 'string') {
      if (/^\s*[\[{]/.test(input)) {
        try {
          return clean(JSON.parse(input));
        } catch {
          /* Preserve non-JSON error text. */
        }
      }
      return input.replace(/data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=\r\n]+/gi, '[image omitted]');
    }
    if (Array.isArray(input)) return input.map(clean);
    if (!input || typeof input !== 'object') return input;
    const record = input as Record<string, unknown>;
    const image = ['image', 'inputImage', 'output_image'].includes(String(record.type));
    return Object.fromEntries(
      Object.entries(record)
        .filter(
          ([key]) =>
            !['image_base64', 'base64', 'b64_json', 'imageUrl', 'image_url'].includes(key) &&
            !(image && key === 'data'),
        )
        .map(([key, item]) => [key, clean(item)]),
    );
  };
  return clean(value);
}

/** Millisecond precision, including minute/hour boundaries; no locale rounding of the requested frame. */
export function mediaTimestamp(value: number): string {
  const milliseconds = Math.trunc(value);
  const seconds = Math.floor(milliseconds / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}.${String(milliseconds % 1000).padStart(3, '0')}`;
}
