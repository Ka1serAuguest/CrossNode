import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  MAX_IMAGE_BYTES,
  MAX_TOOL_IMAGES,
  normalizeToolResult,
} from '../../mcp-bridge/src/content.ts';

/** First-version session attachments are complete PNGs, never partial artifact slices. */
export const imageInputSchema = z
  .object({
    mime_type: z.literal('image/png'),
    image_base64: z
      .string()
      .min(1)
      .max(Math.ceil(MAX_IMAGE_BYTES / 3) * 4),
    bytes: z.number().int().min(1).max(MAX_IMAGE_BYTES),
    sha256: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  })
  .strict()
  .superRefine((frame, context) => {
    try {
      normalizeToolResult('visual_capture', { data: { frames: [frame] } });
    } catch {
      context.addIssue({
        code: 'custom',
        message:
          'Input must be a complete PNG matching its byte count and SHA-256 within the image limits.',
      });
    }
  });

export const imageInputsSchema = z.array(imageInputSchema).max(MAX_TOOL_IMAGES);

/** Limits supplied by the selected Agent route. `maxImages: null` means the
 * provider has no fixed image-count limit; byte limits still protect the
 * Crossnode process and the provider request envelope. */
export interface AgentImageLimits {
  maxImages: number | null;
  maxImageBytes: number;
  maxMessageImageBytes: number;
  mediaTypes: readonly string[];
}
export const rasterMediaTypes = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;
/** Crossnode's current transport envelope limits. Files stay on disk as scoped
 * artifacts (streamed up to 2 GiB each), while native vision images are carried
 * inside the turn command payload (bounded safely below V8's string limit). */
export const attachmentTransportLimits = {
  count: 1500,
  fileBytes: 2 * 1024 * 1024 * 1024,
  rpcFileBytes: 128 * 1024 * 1024,
  imageTotalBytes: 256 * 1024 * 1024,
  totalBytes: 4 * 1024 * 1024 * 1024,
} as const;
export const inlineMediaSchema = z.object({
  id: z.string(), mime_type: z.string(), data: z.string(), bytes: z.number().int(),
});
export type InlineMedia = z.infer<typeof inlineMediaSchema>;
export function canInlineMedia(mime: string, bytes: number, used: number) {
  return (mime.startsWith('audio/') || mime.startsWith('video/') || mime === 'application/pdf') &&
    bytes > 0 && bytes <= 20 * 1024 * 1024 && used + bytes <= 50 * 1024 * 1024;
}

const defaultProviderImageLimits: AgentImageLimits = {
  maxImages: null,
  maxImageBytes: 128 * 1024 * 1024,
  maxMessageImageBytes: attachmentTransportLimits.imageTotalBytes,
  mediaTypes: rasterMediaTypes,
};
export const agentImageLimits: Record<'dsh' | 'codex' | 'claude' | 'antigravity' | 'minimax' | 'zcode' | 'grok', AgentImageLimits> = {
  antigravity: defaultProviderImageLimits,
  minimax: {
    maxImages: 20,
    maxImageBytes: 20 * 1024 * 1024,
    maxMessageImageBytes: 100 * 1024 * 1024,
    mediaTypes: rasterMediaTypes,
  },
  zcode: {
    maxImages: 20,
    maxImageBytes: 20 * 1024 * 1024,
    maxMessageImageBytes: 100 * 1024 * 1024,
    mediaTypes: rasterMediaTypes,
  },
  grok: {
    maxImages: 20,
    maxImageBytes: 20 * 1024 * 1024,
    maxMessageImageBytes: 100 * 1024 * 1024,
    mediaTypes: rasterMediaTypes,
  },
  dsh: defaultProviderImageLimits,
  codex: defaultProviderImageLimits,
  claude: defaultProviderImageLimits,
};
const nativeImageInputSchema = z.object({
  mime_type: z.enum(rasterMediaTypes),
  image_base64: z.string().min(1),
  bytes: z.number().int().min(1),
  sha256: z.string().regex(/^sha256:[a-f0-9]{64}$/),
}).strict();
export const nativeImageInputsSchema = z.array(nativeImageInputSchema);
export type AgentImageInput = z.infer<typeof nativeImageInputSchema>;

const base64Value = (value: string) => {
  const code = value.charCodeAt(0);
  if (code >= 65 && code <= 90) return code - 65;
  if (code >= 97 && code <= 122) return code - 71;
  if (code >= 48 && code <= 57) return code + 4;
  return value === '+' ? 62 : value === '/' ? 63 : -1;
};
const BASE64_CHUNK_CHARS = 256 * 1024;
const BASE64_BODY_RE = /^[A-Za-z0-9+/]+$/;
const BASE64_TAIL_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

/** Validate canonical base64 in bounded chunks without allocating a second encoded copy. */
export function isCanonicalBase64(value: string) {
  // Repeating capture groups can overflow V8's regexp stack on valid multi-MiB uploads.
  // Chunked alphabet checks plus trailing padding-bit validation enforce the same canonical encoding.
  if (!value || value.length % 4 !== 0) return false;
  for (let offset = 0; offset < value.length; offset += BASE64_CHUNK_CHARS) {
    const end = Math.min(value.length, offset + BASE64_CHUNK_CHARS);
    const slice = value.slice(offset, end);
    if (end < value.length) {
      if (!BASE64_BODY_RE.test(slice)) return false;
    } else if (!BASE64_TAIL_RE.test(slice)) {
      return false;
    }
  }
  const tail = value.slice(-4);
  if (tail.endsWith('==')) return (base64Value(tail[1]) & 15) === 0;
  if (tail.endsWith('=')) return (base64Value(tail[2]) & 3) === 0;
  return true;
}

/** Stream-decode and hash a base64 image in 256 KiB character quanta (192 KiB
 * decoded peak memory) instead of allocating one full multi-MiB decoded Buffer. */
function verifyCanonicalBase64Image(
  base64: string,
  expectedBytes: number,
  expectedSha256: string,
  mimeType: AgentImageInput['mime_type'],
): number {
  if (!base64 || base64.length % 4 !== 0 || base64.length !== Math.ceil(expectedBytes / 3) * 4) {
    throw new Error('Image bytes or hash do not match the attachment metadata.');
  }
  const tail = base64.slice(-4);
  if (tail.endsWith('==') && (base64Value(tail[1]) & 15) !== 0) {
    throw new Error('Image bytes or hash do not match the attachment metadata.');
  }
  if (tail.endsWith('=') && !tail.endsWith('==') && (base64Value(tail[2]) & 3) !== 0) {
    throw new Error('Image bytes or hash do not match the attachment metadata.');
  }
  const hasher = createHash('sha256');
  let decodedBytes = 0;
  let headerChecked = false;
  for (let offset = 0; offset < base64.length; offset += BASE64_CHUNK_CHARS) {
    const end = Math.min(base64.length, offset + BASE64_CHUNK_CHARS);
    const chunk = base64.slice(offset, end);
    const validChars = end < base64.length ? BASE64_BODY_RE.test(chunk) : BASE64_TAIL_RE.test(chunk);
    if (!validChars) {
      throw new Error('Image bytes or hash do not match the attachment metadata.');
    }
    const decoded = Buffer.from(chunk, 'base64');
    if (!headerChecked) {
      headerChecked = true;
      const validFormat = mimeType === 'image/png'
        ? decoded.length >= 8 && decoded.subarray(0, 8).equals(PNG_MAGIC)
        : mimeType === 'image/jpeg'
          ? decoded.length >= 3 && decoded[0] === 0xff && decoded[1] === 0xd8 && decoded[2] === 0xff
          : mimeType === 'image/webp'
            ? decoded.length >= 12 && decoded.toString('ascii', 0, 4) === 'RIFF' && decoded.toString('ascii', 8, 12) === 'WEBP'
            : mimeType === 'image/gif' && decoded.length >= 6 && ['GIF87a', 'GIF89a'].includes(decoded.toString('ascii', 0, 6));
      if (!validFormat) throw new Error('Image bytes do not match the declared image format.');
    }
    hasher.update(decoded);
    decodedBytes += decoded.length;
  }
  if (decodedBytes !== expectedBytes || 'sha256:' + hasher.digest('hex') !== expectedSha256) {
    throw new Error('Image bytes or hash do not match the attachment metadata.');
  }
  return decodedBytes;
}

export function imageLimitsForProvider(provider: 'dsh' | 'codex' | 'claude' | 'antigravity' | 'minimax' | 'zcode' | 'grok'): AgentImageLimits {
  return agentImageLimits[provider];
}

export function attachmentLimitSources(provider: 'dsh' | 'codex' | 'claude' | 'antigravity' | 'minimax' | 'zcode' | 'grok') {
  const limits = imageLimitsForProvider(provider);
  const agent = limits;
  return { agent, transport: attachmentTransportLimits };
}
export function effectiveAttachmentLimits(provider: 'dsh' | 'codex' | 'claude' | 'antigravity' | 'minimax' | 'zcode' | 'grok') {
  const native = imageLimitsForProvider(provider);
  return {
    count: attachmentTransportLimits.count,
    imageCount: native.maxImages === null ? null : Math.min(native.maxImages, attachmentTransportLimits.count),
    fileBytes: attachmentTransportLimits.fileBytes,
    totalBytes: attachmentTransportLimits.totalBytes,
    imageBytes: Math.min(native.maxImageBytes, attachmentTransportLimits.fileBytes),
    imageTotalBytes: Math.min(native.maxMessageImageBytes, attachmentTransportLimits.imageTotalBytes),
    mediaTypes: [...native.mediaTypes],
  };
}

export function validateNativeImageInputs(value: unknown, limits: AgentImageLimits): AgentImageInput[] {
  const inputs = nativeImageInputsSchema.parse(value ?? []);
  if (limits.maxImages !== null && inputs.length > limits.maxImages)
    throw new Error(`The selected Agent accepts at most ${limits.maxImages} images per message.`);
  const declaredTotal = inputs.reduce((sum, input) => sum + input.bytes, 0);
  if (declaredTotal > limits.maxMessageImageBytes)
    throw new Error('Images exceed the selected Agent message limit.');
  let total = 0;
  for (const input of inputs) {
    if (!limits.mediaTypes.includes(input.mime_type)) throw new Error('The selected Agent does not accept this image format.');
    if (input.bytes > limits.maxImageBytes) throw new Error('An image exceeds the selected Agent image limit.');
    total += verifyCanonicalBase64Image(input.image_base64, input.bytes, input.sha256, input.mime_type);
  }
  if (total > limits.maxMessageImageBytes) throw new Error('Images exceed the selected Agent message limit.');
  return inputs as AgentImageInput[];
}

export function validateImageInputs(value: unknown): AgentImageInput[] {
  return imageInputsSchema.parse(value ?? []);
}

/** One native Claude streaming-input user JSON line, without its trailing newline. Never log it. */
export function claudeImageMessage(prompt: string, images: AgentImageInput[], limits = agentImageLimits.claude) {
  return JSON.stringify({
    type: 'user' as const,
    parent_tool_use_id: null,
    message: {
      role: 'user' as const,
      content: [
        { type: 'text' as const, text: prompt },
        ...validateNativeImageInputs(images, limits).map((image) => ({
          type: 'image' as const,
          source: {
            type: 'base64' as const,
            media_type: image.mime_type,
            data: image.image_base64,
          },
        })),
      ],
    },
  });
}
