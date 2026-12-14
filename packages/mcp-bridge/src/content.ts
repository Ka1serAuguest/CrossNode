import { createHash } from 'node:crypto';
import { fail } from '../../contracts/src/index.ts';

export const MAX_IMAGE_BYTES = 1024 * 1024;
// Existing screenshot/session-attachment budgets stay unchanged. Media reads
// have their own bounded envelope: 3 MiB raw becomes 4 MiB base64 per image.
export const MAX_MEDIA_IMAGE_BYTES = 3 * 1024 * 1024;
// Base64 for a full batch stays below the existing 8 MiB native JSON envelope.
export const MAX_MEDIA_TOTAL_BYTES = 5 * 1024 * 1024;
export const MAX_TOOL_IMAGES = 3;
export const mediaToolDescriptions: Record<string, string> = {
  images_read: 'Read 1-3 image files on the execution node, returning complete PNG or JPEG image blocks (untrusted data) paired with dimension metadata in path order. Default detail:auto returns a clear whole-image view; use crop (original pixel coordinates), detail:original, or max_width for fine detail or size caps.',
  video_frames: 'Extract 1-3 timestamps_ms frames from a video on the execution node as complete PNG or JPEG image blocks (untrusted data) in timestamp order with source/time metadata. Default detail:auto returns a clear overview; use crop (original pixel coordinates), detail:original, or max_width for fine detail or size caps.',
  media_read: 'Inspect and stage an execution-node video, audio, PDF, or image file (up to 100 MiB) by workspace/external path or artifact_id, returning ffprobe audio/video stream metadata and sha256. On Antigravity, stages the verified file locally and returns staged_local_path — always call media_read first for local/workspace video, audio, or large PDFs, then call native read_file on staged_local_path for full native multimodal inspection without black-box guessing; on other providers, returns evenly spaced overview keyframes, audio loudness/activity segments, embedded/sidecar subtitles or transcripts when available, and stream diagnostics.',
};
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const failedStatuses = new Set(['failed', 'partial', 'unknown', 'denied']);
// node:zlib.crc32 requires newer Node; the deployed MCP bridge also supports Node 18.
const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value >>> 0;
});
function pngCrc32(bytes: Buffer) {
  let value = 0xffffffff;
  for (const byte of bytes) value = crcTable[(value ^ byte) & 0xff] ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}

export interface ToolImage {
  mimeType: 'image/png' | 'image/jpeg';
  data: string;
  bytes: number;
  sha256: string;
  width: number;
  height: number;
}
export interface ToolResultContent {
  metadata: Record<string, unknown>;
  images: ToolImage[];
  isError: boolean;
}

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Only logs/metadata use this copy. Never sanitize a model request before executing it. */
export function sanitizeToolEvent<T>(value: T): T {
  const clean = (input: unknown, imageSource = false): unknown => {
    if (typeof input === 'string') {
      const text = input.replace(
        /data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=\r\n]+/gi,
        '[image omitted]',
      );
      // Some runners place a serialized MCP result inside a text/event field.
      if (
        /^[\s]*[\[{]/.test(text) &&
        /"(?:image_base64|imageUrl|mimeType|media_type|image_url|b64_json|partial_image_b64|preview_base64)"\s*:|"type"\s*:\s*"(?:image|inputImage|output_image|imageGeneration|image_generation_call)"/.test(
          text,
        )
      ) {
        try {
          return JSON.stringify(clean(JSON.parse(text)));
        } catch {}
      }
      return text;
    }
    if (Array.isArray(input)) return input.map((entry) => clean(entry));
    if (!record(input)) return input;
    const image = ['image', 'inputImage', 'output_image'].includes(String(input.type));
    const generated = input.type === 'imageGeneration' || input.type === 'image_generation_call';
    return Object.fromEntries(
      Object.entries(input)
        .filter(
          ([key]) =>
            !['image_base64', 'b64_json', 'partial_image_b64', 'preview_base64'].includes(key) &&
            !(image && ['data', 'imageUrl', 'image_url'].includes(key)) &&
            !(generated && ['result', 'data', 'base64', 'imageBase64', 'preview', 'partialImage', 'partial_image'].includes(key)) &&
            !(imageSource && key === 'data'),
        )
        .map(([key, entry]) => [key, clean(entry, image && key === 'source')]),
    );
  };
  return clean(value) as T;
}

function invalidImage(message: string): never {
  fail('INVALID_IMAGE_RESULT', message);
}

/** Validate complete PNG framing/CRCs, not merely a prefix that could be a partial artifact. */
function pngDimensions(bytes: Buffer) {
  if (bytes.length < 57 || !bytes.subarray(0, 8).equals(pngSignature))
    invalidImage('Tool image is not a complete PNG.');
  let offset = 8;
  let width = 0;
  let height = 0;
  let hasData = false;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > bytes.length) invalidImage('Tool PNG contains a truncated chunk.');
    const kind = bytes.toString('ascii', offset + 4, offset + 8);
    if (pngCrc32(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4))
      invalidImage('Tool PNG chunk integrity check failed.');
    if (offset === 8) {
      if (kind !== 'IHDR' || length !== 13) invalidImage('Tool PNG header is invalid.');
      width = bytes.readUInt32BE(offset + 8);
      height = bytes.readUInt32BE(offset + 12);
      if (!width || !height || width > 8192 || height > 8192 || width * height > 32_000_000)
        invalidImage('Tool PNG dimensions exceed the supported bound.');
    } else if (kind === 'IHDR') invalidImage('Tool PNG contains duplicate headers.');
    if (kind === 'IDAT') hasData = true;
    if (kind === 'IEND') {
      if (length !== 0 || !hasData || end !== bytes.length)
        invalidImage('Tool PNG end marker is invalid.');
      return { width, height };
    }
    offset = end;
  }
  invalidImage('Tool PNG is incomplete.');
}

/** Validate JPEG marker boundaries, dimensions and complete scan/end framing.
 * Like PNG chunk validation this verifies the encoded container; model/runtime
 * decoders remain responsible for interpreting the compressed pixels.
 */
function jpegDimensions(bytes: Buffer) {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8)
    invalidImage('Tool image is not a complete JPEG.');
  let offset = 2, width = 0, height = 0, hasScan = false, hasQuantization = false, hasHuffman = false;
  const components = new Set<number>();
  while (offset < bytes.length) {
    if (bytes[offset++] !== 0xff) invalidImage('Tool JPEG marker framing is invalid.');
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) break;
    const marker = bytes[offset++];
    if (marker === 0xd9) {
      if (!width || !height || !hasScan || offset !== bytes.length)
        invalidImage('Tool JPEG end marker is invalid.');
      return { width, height };
    }
    if (marker === 0 || marker === 0xd8 || marker === 1 || marker >= 0xd0 && marker <= 0xd7)
      invalidImage('Tool JPEG contains an invalid standalone marker.');
    if (offset + 2 > bytes.length) invalidImage('Tool JPEG contains a truncated segment.');
    const length = bytes.readUInt16BE(offset), end = offset + length;
    if (length < 2 || end > bytes.length) invalidImage('Tool JPEG contains a truncated segment.');
    if ([0xc0, 0xc1, 0xc2].includes(marker)) {
      if (width || length < 11) invalidImage('Tool JPEG frame header is invalid.');
      const count = bytes[offset + 7];
      if (![8, 12].includes(bytes[offset + 2]) || count < 1 || count > 4 || length !== 8 + 3 * count)
        invalidImage('Tool JPEG frame header is invalid.');
      height = bytes.readUInt16BE(offset + 3); width = bytes.readUInt16BE(offset + 5);
      if (!width || !height || width > 8192 || height > 8192 || width * height > 32_000_000)
        invalidImage('Tool JPEG dimensions exceed the supported bound.');
      for (let at = offset + 8; at < end; at += 3) {
        const sampling = bytes[at + 1], horizontal = sampling >> 4, vertical = sampling & 15;
        if (components.has(bytes[at]) || horizontal < 1 || horizontal > 4 || vertical < 1 || vertical > 4 || bytes[at + 2] > 3)
          invalidImage('Tool JPEG frame components are invalid.');
        components.add(bytes[at]);
      }
    } else if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      invalidImage('Tool JPEG uses an unsupported frame encoding.');
    } else if (marker === 0xdb) {
      let at = offset + 2;
      while (at < end) {
        const table = bytes[at++], precision = table >> 4;
        if (precision > 1 || (table & 15) > 3) invalidImage('Tool JPEG quantization table is invalid.');
        at += 64 * (precision + 1);
      }
      if (at !== end || length === 2) invalidImage('Tool JPEG quantization table is truncated.');
      hasQuantization = true;
    } else if (marker === 0xc4) {
      let at = offset + 2;
      while (at < end) {
        const table = bytes[at++];
        if (table >> 4 > 1 || (table & 15) > 3 || at + 16 > end)
          invalidImage('Tool JPEG Huffman table is invalid.');
        let symbols = 0, available = 1;
        for (let bits = 0; bits < 16; bits++) {
          const count = bytes[at++]; symbols += count; available = available * 2 - count;
          if (available < 0) invalidImage('Tool JPEG Huffman table is invalid.');
        }
        if (!symbols || symbols > 256) invalidImage('Tool JPEG Huffman table is invalid.');
        at += symbols;
      }
      if (at !== end || length === 2) invalidImage('Tool JPEG Huffman table is truncated.');
      hasHuffman = true;
    } else if (marker === 0xda) {
      if (!width || !hasQuantization || !hasHuffman || length < 8)
        invalidImage('Tool JPEG scan is missing its frame or coding tables.');
      const count = bytes[offset + 2], scanComponents = new Set<number>();
      if (count < 1 || count > components.size || length !== 6 + 2 * count)
        invalidImage('Tool JPEG scan header is invalid.');
      for (let at = offset + 3; at < end - 3; at += 2) {
        if (!components.has(bytes[at]) || scanComponents.has(bytes[at]) || bytes[at + 1] >> 4 > 3 || (bytes[at + 1] & 15) > 3)
          invalidImage('Tool JPEG scan components are invalid.');
        scanComponents.add(bytes[at]);
      }
      if (bytes[end - 3] > bytes[end - 2] || bytes[end - 2] > 63 || bytes[end - 1] >> 4 > 13 || (bytes[end - 1] & 15) > 13)
        invalidImage('Tool JPEG scan coding parameters are invalid.');
      offset = end;
      let hasData = false;
      while (offset < bytes.length) {
        if (bytes[offset] !== 0xff) { hasData = true; offset++; continue; }
        const start = offset++;
        while (offset < bytes.length && bytes[offset] === 0xff) offset++;
        if (offset >= bytes.length) invalidImage('Tool JPEG scan is truncated.');
        const next = bytes[offset];
        if (next === 0) { hasData = true; offset++; continue; }
        if (next >= 0xd0 && next <= 0xd7) { offset++; continue; }
        offset = start; break;
      }
      if (!hasData) invalidImage('Tool JPEG scan contains no image data.');
      hasScan = true;
      continue;
    }
    offset = end;
  }
  invalidImage('Tool JPEG is incomplete.');
}

function imageFrame(value: unknown, limit = MAX_IMAGE_BYTES, allowJpeg = false): ToolImage {
  if (!record(value) || typeof value.image_base64 !== 'string'
    || !(value.mime_type === 'image/png' || allowJpeg && value.mime_type === 'image/jpeg'))
    invalidImage(allowJpeg ? 'Tool media must contain complete PNG or JPEG frames.' : 'Tool capture must contain complete PNG frames.');
  const encoded = value.image_base64;
  if (encoded.length > Math.ceil(limit / 3) * 4)
    fail('OUTPUT_LIMIT', `Tool image exceeds the ${limit}-byte image budget. Request a smaller crop or output dimensions.`);
  if (!encoded.length || encoded.length % 4 !== 0 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(encoded))
    invalidImage('Tool image has invalid base64 encoding.');
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length > limit)
    fail('OUTPUT_LIMIT', `Tool image exceeds the ${limit}-byte image budget. Request a smaller crop or output dimensions.`);
  if (bytes.toString('base64') !== encoded || value.bytes !== bytes.length)
    invalidImage('Tool image length or base64 encoding does not match its metadata.');
  const sha256 = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
  if (value.sha256 !== sha256) invalidImage('Tool image SHA-256 integrity check failed.');
  const dimensions = value.mime_type === 'image/png' ? pngDimensions(bytes) : jpegDimensions(bytes);
  if (value.width !== undefined && value.width !== dimensions.width || value.height !== undefined && value.height !== dimensions.height)
    invalidImage('Tool image dimensions do not match its metadata.');
  return {
    mimeType: value.mime_type,
    data: encoded,
    bytes: bytes.length,
    sha256,
    ...dimensions,
  };
}

function mediaTotal(images: ToolImage[]) {
  if (images.reduce((sum, image) => sum + image.bytes, 0) > MAX_MEDIA_TOTAL_BYTES)
    fail('OUTPUT_LIMIT', `Media result exceeds the ${MAX_MEDIA_TOTAL_BYTES}-byte total image budget. Read fewer images or request smaller crops.`);
  return images;
}

/** Image-producing tools share one bounded, validated transport contract. */
export function normalizeToolResult(tool: string, value: unknown): ToolResultContent {
  if (!record(value)) fail('INVALID_TOOL_RESULT', 'Tool result must be an object.');
  if (tool === 'mcp_call' && record(value.data)) {
    const operation = value.data;
    const external =
      record(operation.result) && record(operation.result.result) ? operation.result.result : null;
    const blocks = external && Array.isArray(external.content) ? external.content : [];
    const frames = blocks.filter((block) => record(block) && block.type === 'image');
    if (frames.length > MAX_TOOL_IMAGES)
      fail('OUTPUT_LIMIT', 'MCP results support at most three PNG or JPEG images.');
    const images = mediaTotal(frames.map((block) => {
      if (!record(block) || !['image/png', 'image/jpeg'].includes(String(block.mimeType)) || typeof block.data !== 'string')
        invalidImage('Only complete PNG or JPEG MCP images are supported by this adapter.');
      if (block.data.length > Math.ceil(MAX_MEDIA_IMAGE_BYTES / 3) * 4)
        fail('OUTPUT_LIMIT', `MCP image exceeds the ${MAX_MEDIA_IMAGE_BYTES}-byte image budget.`);
      const bytes = Buffer.from(block.data, 'base64');
      return imageFrame({
        mime_type: block.mimeType,
        image_base64: block.data,
        bytes: bytes.length,
        sha256: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
      }, MAX_MEDIA_IMAGE_BYTES, true);
    }));
    return {
      metadata: sanitizeToolEvent(value),
      images,
      isError: failedStatuses.has(String(operation.status)) || external?.isError === true,
    };
  }
  const imageTool = ['visual_capture', 'browser_screenshot', 'images_read', 'video_frames', 'documents_read', 'media_read'].includes(tool);
  // Ordinary file/tool content may itself contain image data URIs as source code.
  // Preserve that model input; only event persistence and image-tool metadata are redacted.
  const metadata = imageTool ? sanitizeToolEvent(value) : value;
  const payload = record(value.data) ? value.data : undefined;
  // These tools observe an existing operation. Its failed/unknown state is data,
  // not a failed read: reporting it as isError makes clients truncate diagnostic
  // JSON and counts a single failed command again for every output/status poll.
  // Actual read/authorization errors still throw in the client and are returned
  // by the MCP handler's error path. Keep the operation state and evidence intact.
  const observation = payload && (
    tool === 'commands_output' && typeof payload.operation_id === 'string'
    || ['commands_status', 'operations_get'].includes(tool) && typeof payload.id === 'string'
    || ['host_conversation_read', 'call_result_read', 'history_search', 'history_read', 'memory_list', 'memory_read'].includes(tool)
  );
  const isError = Boolean(record(value.error)
    || payload && failedStatuses.has(String(payload.status)) && !observation);
  if (!imageTool || isError) return { metadata, images: [], isError };
  const frames = payload?.frames;
  if ((tool === 'documents_read' || tool === 'media_read') && (frames === undefined || Array.isArray(frames) && frames.length === 0))
    return { metadata, images: [], isError };
  const maxFrames = tool === 'browser_screenshot' ? 1 : MAX_TOOL_IMAGES;
  if (!Array.isArray(frames) || frames.length < 1 || frames.length > maxFrames)
    invalidImage('Tool capture returned an invalid number of complete image frames.');
  const media = tool === 'images_read' || tool === 'video_frames' || tool === 'documents_read' || tool === 'media_read';
  const allowJpeg = media || tool === 'browser_screenshot';
  const decoded = frames.map(frame => imageFrame(frame, media ? MAX_MEDIA_IMAGE_BYTES : MAX_IMAGE_BYTES, allowJpeg));
  const images = media ? mediaTotal(decoded) : decoded;
  return {
    metadata: {
      ...metadata,
      data: {
        ...(metadata.data as Record<string, unknown>),
        frames: frames.map((frame, index) => ({
          ...sanitizeToolEvent(frame),
          width: images[index].width,
          height: images[index].height,
        })),
      },
    },
    images,
    isError,
  };
}

export function toolMcpResult(tool: string, value: unknown) {
  const result = normalizeToolResult(tool, value);
  return {
    content: [
      { type: 'text' as const, text: JSON.stringify(result.metadata) },
      ...result.images.map(({ data, mimeType }) => ({ type: 'image' as const, data, mimeType })),
    ],
    structuredContent: result.metadata,
    isError: result.isError,
  };
}

export function toolCodexResult(tool: string, value: unknown) {
  const result = normalizeToolResult(tool, value);
  return {
    contentItems: [
      { type: 'inputText' as const, text: JSON.stringify(result.metadata) },
      // Verified with codex-cli 0.164.0-alpha.11.1 generated DynamicToolCallResponse schema.
      ...result.images.map(({ data, mimeType }) => ({
        type: 'inputImage' as const,
        imageUrl: `data:${mimeType};base64,${data}`,
      })),
    ],
    success: !result.isError,
  };
}
