import { createReadStream } from 'node:fs';
import path from 'node:path';
import {
  INTERNAL_MEDIA_SOURCE,
  type Host,
  type InternalMediaSourceMeta,
} from '../../p0-host/src/host.ts';
import { fail } from '../../contracts/src/index.ts';
import { normalizeToolResult } from '../../mcp-bridge/src/content.ts';
import type { Artifacts } from './artifacts.ts';

export interface ToolImageReceipt {
  version: 1;
  source: 'host_tool_receipt';
  receipt_id: string;
  request_id: string;
  images: Array<{
    path: string;
    artifact: { id: string; sha256: string; mime_type: string; bytes: number };
  }>;
}

export interface ToolMediaReceipt {
  version: 1;
  source: 'host_media_receipt';
  receipt_id: string;
  request_id: string;
  media: {
    source_path: string;
    media_kind: 'video' | 'audio' | 'document' | 'image';
    duration_ms: number | null;
    has_audio: boolean;
    has_video: boolean;
    width?: number;
    height?: number;
    artifact: { id: string; sha256: string; mime_type: string; bytes: number };
  };
}

/**
 * Deduplicate and register an already-authorized `media_read` file in project Artifacts via O(1)
 * streaming (zero base64 in SQLite/event logs, zero redundant copies for repeated reads).
 */
export async function captureToolMediaReceipt(
  artifacts: Artifacts,
  host: Host,
  input: { tool: string; result: unknown; request_id?: string; grant_id: string },
): Promise<ToolMediaReceipt | undefined> {
  if (
    input.tool !== 'media_read' ||
    !input.request_id ||
    !/^[a-f0-9-]{36}$/i.test(input.request_id) ||
    !input.result ||
    typeof input.result !== 'object'
  ) {
    return;
  }
  const source = (input.result as Record<symbol, unknown>)[INTERNAL_MEDIA_SOURCE] as
    | InternalMediaSourceMeta
    | undefined;
  if (!source) return;

  const projectId = host.config.workspace.id;
  let artifact: ReturnType<Artifacts['get']> | undefined;

  if (source.artifact_id) {
    await artifacts.openVerifiedFile(host, source.artifact_id);
    artifact = artifacts.get(source.artifact_id, projectId);
  } else {
    const existingRow = artifacts.db
      .prepare(
        'SELECT id FROM artifacts WHERE project_id=? AND hash=? AND bytes=? ORDER BY created_at DESC LIMIT 1',
      )
      .get(projectId, source.sha256, source.bytes) as { id?: unknown } | undefined;
    if (typeof existingRow?.id === 'string' && existingRow.id) {
      try {
        await artifacts.openVerifiedFile(host, existingRow.id);
        artifact = artifacts.get(existingRow.id, projectId);
      } catch {
        artifact = undefined;
      }
    }
    if (!artifact) {
      const baseName =
        path.posix.basename(source.source_path.replaceAll('\\', '/').replace(/\/+$/, '')) ||
        'media';
      const stream = createReadStream(source.filename, { highWaterMark: 65536 });
      artifact = await artifacts.importStream(host, baseName, source.mime_type, stream, {
        beforeCommit: ({ hash: streamHash, bytes: streamBytes }) => {
          const dup = artifacts.db
            .prepare(
              'SELECT id FROM artifacts WHERE project_id=? AND hash=? AND bytes=? ORDER BY created_at DESC LIMIT 1',
            )
            .get(projectId, streamHash, streamBytes) as { id?: unknown } | undefined;
          return typeof dup?.id === 'string' && dup.id
            ? artifacts.get(dup.id, projectId)
            : undefined;
        },
      });
    }
  }

  if (
    artifact.hash.replace(/^sha256:/, '') !== source.sha256.replace(/^sha256:/, '') ||
    artifact.bytes !== source.bytes
  ) {
    fail('VERSION_CONFLICT', 'Stored media artifact differs from the inspected media file.');
  }

  return {
    version: 1,
    source: 'host_media_receipt',
    receipt_id: input.grant_id + '/' + input.request_id,
    request_id: input.request_id,
    media: {
      source_path: source.source_path,
      media_kind: source.media_kind,
      duration_ms: source.duration_ms,
      has_audio: source.has_audio,
      has_video: source.has_video,
      ...(source.width !== undefined ? { width: source.width } : {}),
      ...(source.height !== undefined ? { height: source.height } : {}),
      artifact: {
        id: artifact.id,
        sha256: artifact.hash,
        mime_type: source.mime_type,
        bytes: artifact.bytes,
      },
    },
  };
}

/** Persist exactly the image bytes returned by an already-authorized Host tool.
 * No source path is reread, and this reference grants no additional tool scope. */
export async function captureToolImageReceipt(
  artifacts: Artifacts,
  host: Host,
  input: { tool: string; input: Record<string, unknown>; result: unknown; request_id?: string; grant_id: string },
): Promise<ToolImageReceipt | undefined> {
  if (input.tool !== 'images_read' || !input.request_id ||
      !/^[a-f0-9-]{36}$/i.test(input.request_id)) return;
  const normalized = normalizeToolResult(input.tool, input.result);
  if (normalized.isError || !normalized.images.length) return;
  const data = normalized.metadata.data as { frames: Array<{ source_path?: string }> };
  const paths = input.input.paths;
  if (!Array.isArray(paths) || paths.length !== normalized.images.length ||
      paths.some(value => typeof value !== 'string'))
    fail('INVALID_IMAGE_RESULT', 'Host image paths do not match the returned image batch.');
  const images = normalized.images.map((image, index) => ({
    image,
    path: data.frames[index]?.source_path || String(paths[index]),
  }));
  const receiptId = input.grant_id + '/' + input.request_id;
  const projection: ToolImageReceipt = {
    version: 1, source: 'host_tool_receipt', receipt_id: receiptId,
    request_id: input.request_id, images: [],
  };
  for (const { image, path } of images) {
    const artifact = await artifacts.importFile(host, path.replaceAll('\\', '/').split('/').at(-1) || 'tool-image',
      image.mimeType, image.data);
    // Both routes independently verify their bytes. Never substitute a new file preview.
    if (artifact.hash.replace(/^sha256:/, '') !== image.sha256.replace(/^sha256:/, '') || artifact.bytes !== image.bytes)
      fail('INVALID_IMAGE_RESULT', 'Stored tool image differs from the model image.');
    projection.images.push({ path, artifact: {
      id: artifact.id, sha256: artifact.hash, mime_type: image.mimeType, bytes: image.bytes,
    } });
  }
  return projection;
}
