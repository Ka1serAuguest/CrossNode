import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { z } from 'zod';
import { CrossnodeError, fail, publicError } from '../contracts/src/index.ts';
import { markRequestRejected } from '../contracts/src/request-outcome.ts';
import { canonical, hash } from '../p0-host/src/hash.ts';
import { attachmentTransportLimits } from '../agent-host/src/image-input.ts';
import { maxAttachmentBytes, sanitizeAttachmentMime } from '../coordinator/src/artifacts.ts';
import { LocalControl } from '../p0-host/src/control.ts';
import { Files } from '../p0-host/src/files.ts';
import { projectRelativePath } from '../coordinator/src/file-preview-read.ts';
import type { Host } from '../p0-host/src/host.ts';
import { Backend, requestErrorOutcome } from '../coordinator/src/backend.ts';
import { apiSchema, rpcSchema } from '../coordinator/src/contracts.ts';
import { BrowserStreams } from './browser-stream.ts';
import { TerminalStreams } from './terminal-stream.ts';
import { WorkbenchWsTransport } from './ws-transport.ts';
import { ProjectImagePreviews, projectImagePreviewSchema } from './project-image-previews.ts';
import { buildLocalFontsCss, resolveLocalFontFile } from './local-fonts.ts';
import { chatDraftKeyPattern, chatSendKeyPattern, chatSendPrefix, chatStorageElementId, chatStorageEndpoint, durableChatSendMethods } from './chat-storage-contract.ts';
import { bootstrapElementId } from './bootstrap-contract.ts';
import type { ProtectedArchive } from '../platform/src/protected-pack.ts';
import { getProtectedBetaInfo } from '../platform/src/protected-runtime.ts';
import type { BetaActivationGate } from './beta-activation-gate.ts';

const maxJsonRequestBytes = Math.ceil(attachmentTransportLimits.rpcFileBytes / 3) * 4 + 4 * 1024 * 1024;
const uploadRequestParamsSchema = z.object({
  project_id: z.string().min(1).max(100),
  name: z.string().trim().min(1).max(255).regex(/^[^\\/\x00-\x1f\x7f]+$/),
  mime_type: z.string().min(1).max(255).default('application/octet-stream'),
});
const chatStorageWrite = z.object({
  key: z.string().refine(value => chatDraftKeyPattern.test(value) || chatSendKeyPattern.test(value)),
  value: z.string().max(1_000_000).nullable(),
}).strict();
const savedSend = z.object({ requestId: z.string(), method: z.string(), persisted: z.literal(true) });
const MAX_MUX_STREAMS = 64;
const MAX_MUX_CHANNELS_PER_STREAM = 32;
const muxChannelSpecSchema = z
  .object({
    id: z.string().regex(/^[a-zA-Z0-9_:-]{1,64}$/),
    source: z.enum(['system', 'project', 'session', 'connection', 'team']),
    target: z.string().min(1).max(100).optional(),
    after: z.coerce.number().int().min(0).default(0),
    epoch: z
      .string()
      .regex(/^[a-zA-Z0-9_-]{1,100}$/)
      .optional(),
  })
  .strict();
type MuxChannelSpec = z.infer<typeof muxChannelSpecSchema>;
const muxControlSchema = z.discriminatedUnion('op', [
  z
    .object({
      mux_id: z.string().regex(/^[a-f0-9]{16,64}$/),
      op: z.literal('subscribe'),
      channels: z.array(muxChannelSpecSchema).min(1).max(MAX_MUX_CHANNELS_PER_STREAM),
    })
    .strict(),
  z
    .object({
      mux_id: z.string().regex(/^[a-f0-9]{16,64}$/),
      op: z.literal('unsubscribe'),
      channel_ids: z
        .array(z.string().regex(/^[a-zA-Z0-9_:-]{1,64}$/))
        .min(1)
        .max(MAX_MUX_CHANNELS_PER_STREAM),
    })
    .strict(),
]);

function etagMatches(header: string | string[] | undefined, etag: string): boolean {
  const raw = Array.isArray(header) ? header.join(',') : header;
  if (!raw) return false;
  return raw.split(',').some((candidate) => {
    const trimmed = candidate.trim();
    return trimmed === '*' || trimmed === etag || trimmed === 'W/' + etag;
  });
}

function equal(a: string, b: string) {
  const x = Buffer.from(a),
    y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
// Limit both the database work and the inline payload. Only whole, contiguous
// turns can serve as a history cursor. A large single reply gets a read-only
// excerpt while the regular history request loads its complete representation.
const initialTurnLimit = 4;
function initialTurns(
  rows: ReturnType<Backend['conversations']['messages']>,
  total: number,
  open: boolean,
) {
  let remaining = 256 * 1024 - 2;
  let first = rows.length;
  while (first > 0) {
    const length = JSON.stringify(rows[first - 1]).length + (first < rows.length ? 1 : 0);
    if (length > remaining) break;
    remaining -= length;
    first--;
  }
  const tail = rows.slice(first);
  if (open && total === tail.length) return { messages: tail };
  const latest = rows.at(-1);
  const excerpt = !tail.length && latest && !latest.goal && !latest.swarm
    ? (latest.assistant_output?.messages.at(-1)?.text || latest.assistant_text).slice(0, 1600)
    : '';
  return {
    preview_messages: tail,
    ...(excerpt ? { preview_excerpt: excerpt } : {}),
    ...(open && tail.length && tail.every(turn => turn.status === 'succeeded' && !turn.assistant_output?.rebuilding)
      ? { preview_before: tail[0].id } : {}),
  };
}

export class WorkbenchServer {
  private readonly initialProjectId: string;
  get control(): LocalControl {
    return new LocalControl(this.backend.requireOpen(this.initialProjectId));
  }
  server?: Server;
  endpoint = '';
  backend: Backend;
  private launchCodes = new Set<string>();
  private cookieName = 'crossnode_owner';
  private session = randomBytes(32).toString('base64url');
  private assetsRoot: string;
  private protectedArchive?: ProtectedArchive;
  private activationGate?: BetaActivationGate;
  private resolvedAssetsRoot?: string;
  private immutableAssetCache = new Map<string, { etag: string; bytes: Buffer; type: string }>();
  private immutableAssetCacheBytes = 0;
  private mutableAssetCache = new Map<
    string,
    { filename: string; size: number; mtimeMs: number; etag: string; bytes: Buffer; type: string }
  >();
  private browserStreams = new BrowserStreams();
  private terminalStreams = new TerminalStreams();
  private wsTransport = new WorkbenchWsTransport();
  private projectImagePreviews = new ProjectImagePreviews();
  private muxStreams = new Map<
    string,
    {
      subscribe: (specs: MuxChannelSpec[]) => Promise<void>;
      unsubscribe: (ids: string[]) => void;
      close: () => void;
    }
  >();
  private rpcGuard?: (method: string, params: Record<string, unknown>) => void;
  private readonly allowWsTransport: boolean;
  constructor(
    host: Host,
    options: {
      assetsRoot?: string;
      protectedArchive?: ProtectedArchive;
      activationGate?: BetaActivationGate;
      connectionServiceDirectory?: string;
      rpcGuard?: (method: string, params: Record<string, unknown>) => void;
      allowQuotaReads?: boolean;
      allowWsTransport?: boolean;
    } = {},
  ) {
    this.initialProjectId = host.config.workspace.id;
    this.rpcGuard = options.rpcGuard;
    this.allowWsTransport = options.allowWsTransport ?? true;
    this.protectedArchive = options.protectedArchive;
    this.activationGate = options.activationGate;
    this.backend = new Backend(host, {
      connectionServiceDirectory: options.connectionServiceDirectory,
      // Guarded acceptance servers must not inspect real native accounts implicitly.
      allowQuotaReads: options.allowQuotaReads ?? !options.rpcGuard,
    });
    this.backend.db.exec('CREATE TABLE IF NOT EXISTS workbench_chat_storage (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    this.assetsRoot =
      options.assetsRoot ?? fileURLToPath(new URL('../../dist/workbench/', import.meta.url));
  }
  issueLaunchLink() {
    if (!this.endpoint) throw new Error('Workbench is not listening.');
    if (this.launchCodes.size >= 10) throw new Error('Too many unconsumed launch links.');
    const code = randomBytes(32).toString('base64url');
    this.launchCodes.add(code);
    return this.endpoint + '/launch/' + code;
  }
  private async initialBootstrap(preferences: ReturnType<Backend['preferences']['get']>) {
    // Capture stream cursors BEFORE querying state so any event committed during
    // or after snapshot assembly still arrives via SSE without replaying older history.
    const stream_cursors: Record<string, { epoch: string; last_sequence: number }> = {};
    try {
      stream_cursors.system = this.backend.eventState({ source: 'system' });
    } catch {
      // Optional cursor seed falls back to client localStorage/0.
    }
    // Cross-project counts are fetched after the first useful paint. The system
    // cursor above still covers changes committed while that first read runs.
    const projects = this.backend.projectsList();

    // A saved project can be closed at process start. Seed only its catalogue data.
    // The client sees the URL fragment and decides whether to reopen the project.
    let sessions:
      | {
          project_id: string;
          conversations: ReturnType<Backend['conversations']['list']>;
          active?: {
            conversation_id: string;
            conversation: ReturnType<Backend['conversations']['get']>;
            messages?: ReturnType<Backend['conversations']['messages']>;
            preview_messages?: ReturnType<Backend['conversations']['messages']>;
            preview_before?: string;
            preview_excerpt?: string;
            interjections?: ReturnType<Backend['conversations']['interjections']['list']>;
            calls?: ReturnType<Backend['conversationCalls']['list']>;
            feedback?: ReturnType<Backend['conversationFeedback']['list']>;
          };
        }
      | undefined;
    try {
      const remembered = preferences.last_route;
      const target = remembered
        ? projects.find((project) => project.id === remembered.project_id)
        : projects.find((project) => project.id === this.initialProjectId && project.open)
          ?? projects.find((project) => project.open);
      if (target && (!remembered || remembered.view === 'sessions')) {
        const targetProjectId = target.id;
        if (target.open) {
          try {
            stream_cursors['project:' + targetProjectId] = this.backend.eventState({
              source: 'project',
              project_id: targetProjectId,
            });
          } catch {
            // Optional project cursor seed.
          }
        }
        const conversations = this.backend.conversations.list({
          project_id: targetProjectId,
          limit: 40,
        });
        let active: NonNullable<typeof sessions>['active'];
        const requestedItem = remembered?.item;
        const activeId = requestedItem && !/^(teamchat|teamrun)-/.test(requestedItem)
          ? requestedItem
          : conversations[0]?.id;
        if (activeId) {
          try {
            // The saved chat can be outside the first page. Verify its scope before
            // loading any detail, including when a stale route points at a sidecar.
            const conversation = conversations.find((item) => item.id === activeId) ??
              (this.backend.db.prepare(
                'SELECT 1 FROM conversations WHERE project_id=? AND id=? AND deleted_at IS NULL AND archived_at IS NULL AND sidecar_of IS NULL',
              ).get(targetProjectId, activeId) ? this.backend.conversations.get(activeId) : undefined);
            if (conversation && !conversation.deleted && !conversation.archived && conversation.project_id === targetProjectId) {
              // Closed projects have no Host change scan or runtime prewarm.
              // Keep their preview provisional until the project opens.
              if (target.open) {
                const profile = conversation.agent_profile ?? this.backend.agentProfiles.get(conversation.agent_profile_id);
                this.backend.prewarmRuntime(profile.node_id);
              }
              const rows = this.backend.conversations.messages(
                { conversation_id: activeId, limit: target.open ? initialTurnLimit : 1 },
                { includeChanges: target.open },
              );
              active = {
                conversation_id: activeId,
                conversation,
                ...initialTurns(rows, conversation.turn_count, target.open),
                ...(target.open ? {
                  interjections: this.backend.conversations.interjections.list({ conversation_id: activeId }),
                  calls: this.backend.conversationCalls.list({ conversation_id: activeId }),
                  feedback: this.backend.conversationFeedback.list({ conversation_id: activeId }),
                } : {}),
              };
            }
          } catch {
            // Optional active conversation preload falls back cleanly to client RPC.
          }
        }
        sessions = {
          project_id: targetProjectId,
          conversations,
          ...(active ? { active } : {}),
        };
      }
    } catch {
      // Optional sessions bootstrap never blocks shell rendering.
    }

    const beta = getProtectedBetaInfo();
    return {
      projects,
      preferences,
      agent_profiles_all: this.backend.agentProfiles.list(true),
      character_animations: this.backend.characterAnimations.catalogue(),
      ...(sessions ? { sessions } : {}),
      ...(Object.keys(stream_cursors).length ? { stream_cursors } : {}),
      ...(beta ? { beta } : {}),
    };
  }
  async listen(options: { preferredPort?: number } = {}) {
    await this.backend.initialize();
    const server = createServer(async (req, res) => {
      const styleNonce = randomBytes(18).toString('base64');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader(
        'Content-Security-Policy',
        `default-src 'none'; script-src 'self'; style-src 'self' 'nonce-${styleNonce}'; font-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`,
      );
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(body));
      };
      try {
        if (
          !this.endpoint ||
          req.headers.host !== new URL(this.endpoint).host ||
          (req.headers.origin && req.headers.origin !== this.endpoint)
        )
          fail('SCOPE_DENIED', 'Local control requires its own origin.');
        const url = new URL(req.url ?? '/', this.endpoint);
        if (url.pathname.startsWith('/launch/') && req.method === 'GET') {
          const code = [...this.launchCodes].find((value) => equal(url.pathname.slice(8), value));
          if (!code)
            fail(
              'AUTH_REQUIRED',
              'Launch link expired. Restart the workbench to obtain a new local link.',
            );
          this.launchCodes.delete(code);
          res.writeHead(303, {
            Location: '/',
            'Set-Cookie': `${this.cookieName}=${this.session}; HttpOnly; SameSite=Strict; Path=/`,
          });
          res.end();
          return;
        }
        const cookie =
          (req.headers.cookie ?? '')
            .split(';')
            .map((s) => s.trim())
            .find((s) => s.startsWith(this.cookieName + '='))
            ?.slice(this.cookieName.length + 1) ?? '';
        if (!this.session || !equal(cookie, this.session))
          fail('AUTH_REQUIRED', 'Open this workbench using its private launch link.');
        if (this.activationGate) {
          if (url.pathname === '/api/v1/beta/activation-status' && req.method === 'GET') {
            json(200, this.activationGate.status());
            return;
          }
          if (!this.activationGate.isUnlocked()) {
            res.setHeader('X-Robots-Tag', 'noindex');
            if (url.pathname === '/' && req.method === 'GET') {
              const locale = this.backend.preferences.get().locale;
              const html = Buffer.from(
                await this.activationGate.renderActivationPageHtml(styleNonce, locale),
                'utf8',
              );
              res.writeHead(200, {
                'Content-Type': 'text/html; charset=utf-8',
                'Content-Length': html.length,
              });
              res.end(html);
              return;
            }
            if (url.pathname === '/__beta_gate.js' && req.method === 'GET') {
              const locale = this.backend.preferences.get().locale;
              const js = Buffer.from(await this.activationGate.activationPageScript(locale), 'utf8');
              res.writeHead(200, {
                'Content-Type': 'text/javascript; charset=utf-8',
                'Content-Length': js.length,
              });
              res.end(js);
              return;
            }
            if (
              (url.pathname === '/api/v1/beta/activate' ||
                url.pathname === '/api/v1/beta/import-license') &&
              req.method === 'POST'
            ) {
              if (
                req.headers['x-crossnode-control'] !== '1' ||
                req.headers.origin !== this.endpoint ||
                !String(req.headers['content-type'] ?? '').startsWith('application/json')
              ) {
                fail('SCOPE_DENIED', 'Activation requires local owner JSON control headers.');
              }
              const chunks: Buffer[] = [];
              let total = 0;
              for await (const chunk of req) {
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                total += buf.length;
                if (total > 64 * 1024) fail('INVALID_REQUEST', 'Activation request too large.');
                chunks.push(buf);
              }
              let parsed: Record<string, unknown>;
              try {
                parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
              } catch {
                fail('INVALID_REQUEST', 'Invalid JSON body.');
              }
              try {
                const beta =
                  url.pathname === '/api/v1/beta/activate'
                    ? await this.activationGate.activateWithCode(String(parsed.code ?? ''))
                    : await this.activationGate.importSignedLicense(
                        String(parsed.license_json ?? ''),
                      );
                this.activationGate.startBackgroundRevocationCheck();
                json(200, { ok: true, beta });
              } catch (err) {
                const code = (err as { code?: string })?.code ?? 'ACTIVATION_FAILED';
                const message = err instanceof Error ? err.message : '激活失败。';
                const status =
                  code === 'CODE_ALREADY_USED'
                    ? 409
                    : code === 'CODE_REVOKED' || code === 'BETA_MACHINE_MISMATCH'
                      ? 403
                      : code === 'CODE_INVALID'
                        ? 404
                        : 400;
                json(status, { ok: false, error: { code, message } });
              }
              return;
            }
            json(403, {
              error: {
                code: 'BETA_ACTIVATION_REQUIRED',
                message: '请先输入一次性内测激活码完成本机激活。',
              },
            });
            return;
          }
        }
        if (url.pathname === '/api/v1/project-image-preview' && req.method === 'GET') {
          let crop: unknown;
          if (url.searchParams.has('crop')) {
            try { crop = JSON.parse(url.searchParams.get('crop')!); }
            catch { fail('INVALID_REQUEST', 'Invalid image crop.'); }
          }
          const params = projectImagePreviewSchema.parse({ project_id: url.searchParams.get('project_id'),
            path: url.searchParams.get('path'), view: url.searchParams.get('view') ?? 'thumb', ...(crop === undefined ? {} : { crop }) });
          this.rpcGuard?.('project_images.preview', params);
          const host = this.backend.requireOpen(params.project_id);
          const preview = await this.projectImagePreviews.read(host, params.path, params.crop, params.view);
          res.writeHead(200, { 'Content-Type': preview.mime_type, 'Content-Length': preview.bytes.length,
            'X-Crossnode-Preview-Source': 'current-project-file',
            'X-Crossnode-Preview-View': params.view,
            'X-Crossnode-Preview-Width': preview.width, 'X-Crossnode-Preview-Height': preview.height });
          res.end(preview.bytes); return;
        }
        if (url.pathname === '/api/v1/project-media' && (req.method === 'GET' || req.method === 'HEAD')) {
          const mediaQuery = z.object({
            project_id: z.string().min(1).max(100),
            path: z.string().trim().min(1).max(4096),
            workspace_id: z.string().min(1).max(100).optional(),
          }).parse({
            project_id: url.searchParams.get('project_id'),
            path: url.searchParams.get('path'),
            ...(url.searchParams.get('workspace_id') ? { workspace_id: url.searchParams.get('workspace_id') } : {}),
          });
          this.rpcGuard?.('files.preview', mediaQuery);
          const host = this.backend.requireOpen(mediaQuery.project_id);
          const targetFiles = mediaQuery.workspace_id
            ? await (async () => {
                const ws = this.backend.workspaces.get(host, mediaQuery.workspace_id!);
                if (ws.status !== 'ready' && ws.status !== 'ready_degraded')
                  fail('STATE_UNKNOWN', 'Workspace creation did not finish.');
                return Files.open(ws.code_root);
              })()
            : host.files;
          const relative = projectRelativePath(targetFiles.root, mediaQuery.path);
          const mediaMimes: Record<string, string> = {
            '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
            '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif',
            '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.m4v': 'video/mp4',
            '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4', '.flac': 'audio/flac',
          };
          const mime = mediaMimes[path.extname(relative).toLowerCase()];
          if (!mime) fail('PATH_UNSUPPORTED', 'Unsupported project media file type.');
          const filename = await targetFiles.resolve(relative, false, false, { allowInWorkspaceSymlink: false });
          const before = await fs.lstat(filename);
          if (!before.isFile() || before.isSymbolicLink()) fail('PATH_UNSUPPORTED', 'Media preview requires a regular file.');
          const handle = await fs.open(filename, 'r');
          let handedToStream = false;
          try {
            const opened = await handle.stat();
            if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) {
              fail('VERSION_CONFLICT', 'File identity changed while opening media.');
            }
            const totalSize = opened.size;
            let start = 0;
            let end = Math.max(0, totalSize - 1);
            let status = 200;
            res.setHeader('Content-Type', mime);
            res.setHeader('Accept-Ranges', 'bytes');
            res.setHeader('Cache-Control', 'no-store');
            res.setHeader('X-Content-Type-Options', 'nosniff');
            if (req.headers.range && req.method !== 'HEAD') {
              const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
              if (!range || (!range[1] && !range[2]) || totalSize === 0) {
                res.writeHead(416, { 'Content-Range': 'bytes */' + totalSize });
                res.end();
                return;
              }
              start = range[1] ? Number(range[1]) : Math.max(0, totalSize - Number(range[2]));
              end = range[1] && range[2] ? Math.min(totalSize - 1, Number(range[2])) : totalSize - 1;
              if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || start >= totalSize) {
                res.writeHead(416, { 'Content-Range': 'bytes */' + totalSize });
                res.end();
                return;
              }
              status = 206;
              res.setHeader('Content-Range', `bytes ${start}-${end}/${totalSize}`);
            }
            res.setHeader('Content-Length', totalSize === 0 ? 0 : end - start + 1);
            res.writeHead(status);
            if (req.method === 'HEAD' || totalSize === 0 || res.destroyed || req.destroyed) {
              if (!res.destroyed) res.end();
              return;
            }
            handedToStream = true;
            const stream = handle.createReadStream({ start, end, autoClose: true });
            const destroyStream = () => {
              if (!stream.destroyed) stream.destroy();
            };
            req.once('aborted', destroyStream);
            res.once('close', destroyStream);
            res.once('error', destroyStream);
            stream.once('error', () => {
              if (!res.writableEnded && !res.destroyed) res.destroy();
            });
            stream.once('close', () => {
              req.off('aborted', destroyStream);
              res.off('close', destroyStream);
              res.off('error', destroyStream);
              void handle.close().catch(() => {});
            });
            stream.pipe(res);
          } finally {
            if (!handedToStream) await handle.close().catch(() => {});
          }
          return;
        }
        if (url.pathname.startsWith('/api/v1/attachments/') && req.method === 'GET') {
          const artifactId = z.string().regex(/^artifact_[a-zA-Z0-9_-]+$/).parse(url.pathname.slice('/api/v1/attachments/'.length));
          const projectId = z.string().min(1).max(100).parse(url.searchParams.get('project_id'));
          this.rpcGuard?.('artifacts.read', { project_id: projectId, artifact_id: artifactId });
          const host = this.backend.requireOpen(projectId);
          const { info, filename, header } = await this.backend.artifacts.openVerifiedFile(host, artifactId);
          const png = header.length >= 8 && header.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
          const jpeg = header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
          const gif = header.length >= 6 && /^GIF8[79]a$/.test(header.subarray(0, 6).toString('ascii'));
          const webp = header.length >= 12 && header.subarray(0,4).toString('ascii') === 'RIFF' && header.subarray(8,12).toString('ascii') === 'WEBP';
          const mp4 = header.length >= 8 && header.subarray(4,8).toString('ascii') === 'ftyp';
          const webm = header.length >= 4 && header.subarray(0,4).equals(Buffer.from([0x1a,0x45,0xdf,0xa3]));
          const mime = png ? 'image/png' : jpeg ? 'image/jpeg' : gif ? 'image/gif' : webp ? 'image/webp' : mp4 ? 'video/mp4' : webm ? 'video/webm' : 'application/octet-stream';
          const etag = '"' + info.hash + '"';
          res.setHeader('Content-Type', mime);
          res.setHeader('Content-Disposition', (mime === 'application/octet-stream' || url.searchParams.get('download') === '1' ? 'attachment' : 'inline') + "; filename*=UTF-8''" + encodeURIComponent(info.name));
          res.setHeader('Cache-Control', 'private, max-age=3600, immutable');
          res.setHeader('ETag', etag);
          res.setHeader('Accept-Ranges', 'bytes');
          if (etagMatches(req.headers['if-none-match'], etag) && !req.headers.range) {
            res.writeHead(304);
            res.end();
            return;
          }
          let start = 0, end = info.bytes - 1, status = 200;
          if (req.headers.range) {
            const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
            if (!range || (!range[1] && !range[2])) { res.writeHead(416, { 'Content-Range': 'bytes */' + info.bytes }); res.end(); return; }
            start = range[1] ? Number(range[1]) : Math.max(0, info.bytes - Number(range[2]));
            end = range[1] && range[2] ? Math.min(end, Number(range[2])) : end;
            if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= info.bytes) { res.writeHead(416, { 'Content-Range': 'bytes */' + info.bytes }); res.end(); return; }
            status = 206;
            res.setHeader('Content-Range', `bytes ${start}-${end}/${info.bytes}`);
          }
          res.setHeader('Content-Length', Math.max(0, end - start + 1));
          res.writeHead(status);
          if (info.bytes === 0) { res.end(); return; }
          const stream = createReadStream(filename, { start, end });
          stream.on('error', () => { if (!res.writableEnded) res.destroy(); });
          stream.pipe(res);
          return;
        }
        if (url.pathname.startsWith('/api/v1/character-media/') && (req.method === 'GET' || req.method === 'HEAD')) {
          const match = /^\/api\/v1\/character-media\/([a-zA-Z0-9_-]+)\/(content|poster|compact)$/.exec(url.pathname);
          if (!match) fail('NOT_FOUND', 'Unknown character media.');
          this.rpcGuard?.('character_animations.catalogue', {});
          const media = this.backend.characterAnimations.readMedia(match[1], match[2] as 'content' | 'poster' | 'compact');
          res.setHeader('Content-Type', media.mime_type);
          res.setHeader('X-Content-Type-Options', 'nosniff');
          res.setHeader('Cache-Control', 'private, max-age=3600');
          res.setHeader('ETag', '"' + media.hash + '"');
          res.setHeader('Accept-Ranges', 'bytes');
          if (req.headers['if-none-match'] === '"' + media.hash + '"' && !req.headers.range) {
            res.writeHead(304); res.end(); return;
          }
          let start = 0, end = media.bytes.length - 1, status = 200;
          if (req.headers.range) {
            const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
            if (!range || (!range[1] && !range[2])) { res.writeHead(416, { 'Content-Range': 'bytes */' + media.bytes.length }); res.end(); return; }
            start = range[1] ? Number(range[1]) : Math.max(0, media.bytes.length - Number(range[2]));
            end = range[1] && range[2] ? Math.min(end, Number(range[2])) : end;
            if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= media.bytes.length) {
              res.writeHead(416, { 'Content-Range': 'bytes */' + media.bytes.length }); res.end(); return;
            }
            status = 206; res.setHeader('Content-Range', `bytes ${start}-${end}/${media.bytes.length}`);
          }
          res.setHeader('Content-Length', Math.max(0, end - start + 1));
          res.writeHead(status);
          res.end(req.method === 'HEAD' ? undefined : media.bytes.subarray(start, end + 1));
          return;
        }
        if (url.pathname.startsWith('/api/v1/character-assets/') && req.method === 'GET') {
          const asset = this.backend.characters.read(
            url.pathname.slice('/api/v1/character-assets/'.length),
          );
          res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': asset.bytes.length });
          res.end(asset.bytes);
          return;
        }
        if (url.pathname === '/api/v1/local-fonts.css' && (req.method === 'GET' || req.method === 'HEAD')) {
          const stateDir = path.dirname(this.backend.root);
          const css = Buffer.from(await buildLocalFontsCss(stateDir), 'utf8');
          res.writeHead(200, {
            'Content-Type': 'text/css; charset=utf-8',
            'Content-Length': css.length,
            'Cache-Control': 'no-cache',
            'X-Content-Type-Options': 'nosniff',
          });
          res.end(req.method === 'HEAD' ? undefined : css);
          return;
        }
        if (url.pathname.startsWith('/api/v1/local-fonts/') && (req.method === 'GET' || req.method === 'HEAD')) {
          let filename = '';
          try {
            filename = decodeURIComponent(url.pathname.slice('/api/v1/local-fonts/'.length));
          } catch {
            fail('NOT_FOUND', 'Unknown local font.');
          }
          const stateDir = path.dirname(this.backend.root);
          const resolved = await resolveLocalFontFile(stateDir, filename);
          if (!resolved) fail('NOT_FOUND', 'Local font not found.');
          res.setHeader('Content-Type', resolved.spec.mime);
          res.setHeader('X-Content-Type-Options', 'nosniff');
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          res.setHeader('ETag', resolved.etag);
          if (etagMatches(req.headers['if-none-match'], resolved.etag)) {
            res.writeHead(304);
            res.end();
            return;
          }
          res.setHeader('Content-Length', resolved.size);
          res.writeHead(200);
          if (req.method === 'HEAD') {
            res.end();
            return;
          }
          const stream = createReadStream(resolved.fullPath);
          const destroyStream = () => {
            if (!stream.destroyed) stream.destroy();
          };
          req.once('aborted', destroyStream);
          res.once('close', destroyStream);
          res.once('error', destroyStream);
          stream.once('error', () => {
            if (!res.writableEnded && !res.destroyed) res.destroy();
          });
          stream.once('close', () => {
            req.off('aborted', destroyStream);
            res.off('close', destroyStream);
            res.off('error', destroyStream);
          });
          stream.pipe(res);
          return;
        }
        if (url.pathname.startsWith('/api/')) {
          if (this.rpcGuard && !url.pathname.startsWith('/api/v1/'))
            fail(
              'SCOPE_DENIED',
              'Legacy control endpoints are disabled in browser acceptance mode.',
            );
          if (req.headers['x-crossnode-control'] !== '1')
            fail('SCOPE_DENIED', 'Control requests require a same-origin client.');
          if(req.method==='GET' && url.pathname==='/api/v1/browser-stream') {
            await this.browserStreams.open(this.backend,url,res,this.rpcGuard);
            return;
          }
          if (req.method === 'GET' && url.pathname === '/api/v1/schema') {
            json(200, apiSchema());
            return;
          }
          if (req.method === 'GET' && url.pathname === '/api/v1/events/mux') {
            let initialChannels: MuxChannelSpec[] = [];
            const rawChannels = url.searchParams.get('channels');
            if (rawChannels) {
              if (rawChannels.length > 16 * 1024)
                fail('INVALID_REQUEST', 'Mux channels query too large.');
              let parsed: unknown;
              try {
                parsed = JSON.parse(rawChannels);
              } catch {
                fail('INVALID_REQUEST', 'Invalid mux channels JSON.');
              }
              initialChannels = z
                .array(muxChannelSpecSchema)
                .max(MAX_MUX_CHANNELS_PER_STREAM)
                .parse(parsed);
            }
            if (this.muxStreams.size >= MAX_MUX_STREAMS)
              fail('BUSY', 'Too many active multiplexed event streams.');
            const muxId = randomBytes(16).toString('hex');
            res.setHeader('X-Crossnode-Mux-Id', muxId);
            res.writeHead(200, {
              'Content-Type': 'text/event-stream; charset=utf-8',
              Connection: 'keep-alive',
            });
            res.flushHeaders();
            res.write(': connected\n\n');
            type LiveMuxChannel = {
              id: string;
              source: Exclude<MuxChannelSpec['source'], 'team'>;
              target: string;
              cursor: number;
              activeEpoch: string;
              host: Host | null;
              unsubscribe?: () => void;
            };
            const channels = new Map<string, LiveMuxChannel>();
            let pumping = false;
            let backpressured = false;
            let closed = false;
            let wakeup: ReturnType<typeof setImmediate> | undefined;
            const writeMux = (payload: Record<string, unknown>) => {
              if (closed || res.destroyed || res.writableEnded) return false;
              const ok = res.write('event: mux\ndata: ' + JSON.stringify(payload) + '\n\n');
              if (!ok) backpressured = true;
              return ok;
            };
            const wake = () => {
              if (closed || wakeup || res.destroyed || res.writableEnded) return;
              wakeup = setImmediate(() => {
                wakeup = undefined;
                void pump();
              });
            };
            const readConnectionPage = async (cursor: number, connectionId?: string) =>
              (
                (await this.backend.invoke({
                  api_version: '1',
                  request_id: randomBytes(16).toString('hex'),
                  method: 'connections.events',
                  params: { after: cursor, limit: 100, connection_id: connectionId },
                })) as {
                  data: {
                    events: Array<{ sequence: number }>;
                    first_available: number;
                    history_truncated: boolean;
                    epoch?: string;
                    last_sequence?: number;
                  };
                }
              ).data;
            const subscribeChannels = async (specs: MuxChannelSpec[]) => {
              for (const spec of specs) {
                if (closed || res.destroyed || res.writableEnded) return;
                const existing = channels.get(spec.id);
                if (existing) {
                  existing.unsubscribe?.();
                  channels.delete(spec.id);
                }
                if (channels.size >= MAX_MUX_CHANNELS_PER_STREAM) {
                  writeMux({
                    ch: spec.id,
                    type: 'error',
                    code: 'BUSY',
                    message: 'Too many channels on multiplexed event stream.',
                  });
                  continue;
                }
                try {
                   if (spec.source === 'team') fail('NOT_FOUND', 'Fixed team events are no longer available.');
                   const target = spec.target ?? '';
                  let host: Host | null = null;
                  if (spec.source === 'project') {
                    if (!target) fail('INVALID_REQUEST', 'Project ID is required.');
                    host = this.backend.requireOpen(target);
                  } else if (spec.source === 'session') {
                    if (!target) fail('INVALID_REQUEST', 'Session ID is required.');
                    this.backend.sessions.get(target);
                  }
                  const initialPage =
                    spec.source === 'connection'
                      ? await readConnectionPage(spec.after, target || undefined)
                      : null;
                  if (closed || res.destroyed || res.writableEnded) return;
                  if (
                    initialPage &&
                    (typeof initialPage.epoch !== 'string' ||
                      !Number.isSafeInteger(initialPage.last_sequence))
                  )
                    fail(
                      'SERVICE_UPGRADE_REQUIRED',
                      'Restart the connection service to enable event epochs.',
                    );
                  const initialState = initialPage
                    ? { epoch: initialPage.epoch!, last_sequence: initialPage.last_sequence! }
                    : this.backend.eventState({
                         source: spec.source as 'system' | 'project' | 'session',
                         ...(spec.source === 'session'
                           ? { session_id: target }
                           : spec.source === 'project'
                             ? { project_id: target }
                             : {}),
                      });
                  const unsubscribe =
                    spec.source === 'session'
                      ? this.backend.sessions.subscribe(target, wake)
                      : undefined;
                  channels.set(spec.id, {
                    id: spec.id,
                    source: spec.source,
                    target,
                    cursor: spec.after,
                    activeEpoch: spec.epoch ?? initialState.epoch,
                    host,
                    unsubscribe,
                  });
                  writeMux({
                    ch: spec.id,
                    type: 'open',
                    epoch: initialState.epoch,
                    last_sequence: initialState.last_sequence,
                  });
                } catch (error) {
                  const safe = publicError(error);
                  writeMux({
                    ch: spec.id,
                    type: 'error',
                    code: safe.code,
                    message: safe.message,
                  });
                }
              }
              if (channels.size > 0 && !backpressured) wake();
            };
            const unsubscribeChannels = (ids: string[]) => {
              for (const id of ids) {
                const existing = channels.get(id);
                if (!existing) continue;
                existing.unsubscribe?.();
                channels.delete(id);
              }
            };
            const pump = async () => {
              if (closed || pumping || backpressured || res.destroyed || res.writableEnded) return;
              pumping = true;
              try {
                let needsDrain = false;
                for (const ch of [...channels.values()]) {
                  if (closed || backpressured || res.destroyed || res.writableEnded) break;
                  if (!channels.has(ch.id)) continue;
                  try {
                    if (ch.host?.closed) {
                      ch.unsubscribe?.();
                      channels.delete(ch.id);
                      writeMux({
                        ch: ch.id,
                        type: 'error',
                        code: 'NOT_FOUND',
                        message: 'Project closed.',
                      });
                      continue;
                    }
                    const page =
                      ch.source === 'connection'
                        ? await readConnectionPage(ch.cursor, ch.target || undefined)
                        : null;
                    if (closed || res.destroyed || res.writableEnded || !channels.has(ch.id)) continue;
                    if (
                      page &&
                      (typeof page.epoch !== 'string' || !Number.isSafeInteger(page.last_sequence))
                    ) {
                      ch.unsubscribe?.();
                      channels.delete(ch.id);
                      writeMux({
                        ch: ch.id,
                        type: 'error',
                        code: 'SERVICE_UPGRADE_REQUIRED',
                        message: 'Restart the connection service to enable event epochs.',
                      });
                      continue;
                    }
                    const state = page
                      ? { epoch: page.epoch!, last_sequence: page.last_sequence! }
                      : this.backend.eventState({
                           source: ch.source as 'system' | 'project' | 'session',
                           ...(ch.source === 'session'
                             ? { session_id: ch.target }
                             : ch.source === 'project'
                               ? { project_id: ch.target }
                               : {}),
                        });
                    if (state.epoch !== ch.activeEpoch || ch.cursor > state.last_sequence) {
                      const previousCursor = ch.cursor;
                      const reason =
                        state.epoch !== ch.activeEpoch ? 'epoch_changed' : 'cursor_ahead';
                      ch.cursor = 0;
                      ch.activeEpoch = state.epoch;
                      if (
                        !writeMux({
                          ch: ch.id,
                          type: 'reset',
                          event: {
                            sequence: 0,
                            kind: 'stream.reset',
                            epoch: state.epoch,
                            payload: { reason, previous_cursor: previousCursor },
                            created_at: new Date().toISOString(),
                          },
                        })
                      ) {
                        break;
                      }
                      if (ch.source === 'connection') {
                        needsDrain = true;
                        continue;
                      }
                    }
                    if (page?.history_truncated) {
                      ch.cursor = page.first_available - 1;
                      if (
                        !writeMux({
                          ch: ch.id,
                          type: 'reset',
                          event: {
                            sequence: ch.cursor,
                            kind: 'history.truncated',
                            connection_id: null,
                            details: { first_available: page.first_available },
                            created_at: new Date().toISOString(),
                          },
                        })
                      ) {
                        break;
                      }
                    }
                    if (ch.source !== 'connection' && ch.cursor >= state.last_sequence) {
                      continue;
                    }
                    const events =
                      ch.source === 'connection'
                        ? page!.events
                        : ch.source === 'system'
                          ? this.backend.managementEvents(ch.cursor, 100)
                           : ch.source === 'session'
                             ? this.backend.sessions.events(ch.target, ch.cursor, 100)
                             : ch.host!.store.localEvents(ch.cursor, 100);
                    for (const event of events) {
                      ch.cursor = event.sequence;
                      if (!writeMux({ ch: ch.id, type: 'event', event })) break;
                    }
                    if (events.length === 100 && !backpressured) needsDrain = true;
                  } catch (error) {
                    ch.unsubscribe?.();
                    channels.delete(ch.id);
                    const safe = publicError(error);
                    writeMux({
                      ch: ch.id,
                      type: 'error',
                      code: safe.code,
                      message: safe.message,
                    });
                  }
                }
                if (needsDrain && !backpressured) wake();
              } catch {
                if (!res.writableEnded) res.end();
              } finally {
                pumping = false;
              }
            };
            res.on('drain', () => {
              backpressured = false;
              void pump();
            });
            const timer = setInterval(() => { void pump(); }, 250);
            const heartbeat = setInterval(() => {
              if (!closed && !backpressured && !res.destroyed && !res.writableEnded) {
                if (!res.write(': heartbeat\n\n')) backpressured = true;
              }
            }, 15000);
            const cleanup = () => {
              if (closed) return;
              closed = true;
              clearInterval(timer);
              clearInterval(heartbeat);
              if (wakeup) {
                clearImmediate(wakeup);
                wakeup = undefined;
              }
              for (const ch of channels.values()) ch.unsubscribe?.();
              channels.clear();
              this.muxStreams.delete(muxId);
            };
            this.muxStreams.set(muxId, {
              subscribe: subscribeChannels,
              unsubscribe: unsubscribeChannels,
              close: () => {
                cleanup();
                if (!res.writableEnded && !res.destroyed) res.end();
              },
            });
            res.on('close', cleanup);
            if (initialChannels.length > 0) {
              await subscribeChannels(initialChannels);
            }
            return;
          }
          if (
            req.method === 'GET' &&
            [
              '/api/v1/events',
              '/api/v1/session-events',
              '/api/v1/system-events',
              '/api/v1/connection-events',
            ].includes(url.pathname)
          ) {
            const sessionStream = url.pathname === '/api/v1/session-events';
            const managementStream = url.pathname === '/api/v1/system-events';
            const connectionStream = url.pathname === '/api/v1/connection-events';
            const target =
              managementStream || connectionStream
                ? ''
                : z
                    .string()
                    .min(1)
                    .parse(
                      url.searchParams.get(
                         sessionStream ? 'session_id' : 'project_id',
                      ),
                    );
            let cursor = z.coerce
              .number()
              .int()
              .min(0)
              .parse(url.searchParams.get('after') ?? 0);
            const host =
               sessionStream || managementStream || connectionStream
                ? null
                : this.backend.requireOpen(target);
            if (sessionStream) this.backend.sessions.get(target);
            const expectedEpoch = url.searchParams.get('epoch');
            if (expectedEpoch && !/^[a-zA-Z0-9_-]{1,100}$/.test(expectedEpoch))
              fail('INVALID_REQUEST', 'Invalid event epoch.');
            const streamState = () =>
              this.backend.eventState({
                 source: sessionStream ? 'session' : managementStream ? 'system' : 'project',
                 ...(sessionStream
                   ? { session_id: target }
                   : managementStream
                     ? {}
                     : { project_id: target }),
              });
            const connectionId = url.searchParams.has('connection_id')
              ? z.string().min(1).max(100).parse(url.searchParams.get('connection_id'))
              : undefined;
            const connectionPage = async () =>
              (
                (await this.backend.invoke({
                  api_version: '1',
                  request_id: randomBytes(16).toString('hex'),
                  method: 'connections.events',
                  params: { after: cursor, limit: 100, connection_id: connectionId },
                })) as {
                  data: {
                    events: Array<{ sequence: number }>;
                    first_available: number;
                    history_truncated: boolean;
                    epoch?: string;
                    last_sequence?: number;
                  };
                }
              ).data;
            const initialPage = connectionStream ? await connectionPage() : null;
            // A stale daemon must not silently promise reset-aware delivery.
            if (
              initialPage &&
              (typeof initialPage.epoch !== 'string' ||
                !Number.isSafeInteger(initialPage.last_sequence))
            )
              fail(
                'SERVICE_UPGRADE_REQUIRED',
                'Restart the connection service to enable event epochs.',
              );
            const initialState = initialPage
              ? { epoch: initialPage.epoch!, last_sequence: initialPage.last_sequence! }
              : streamState();
            res.setHeader('X-Crossnode-Event-Epoch', initialState.epoch);
            res.setHeader('X-Crossnode-Event-Last', initialState.last_sequence);
            let activeEpoch = expectedEpoch ?? initialState.epoch;
            res.writeHead(200, {
              'Content-Type': 'text/event-stream; charset=utf-8',
              Connection: 'keep-alive',
            });
            res.flushHeaders();
            res.write(': connected\n\n');
            let pumping = false;
            let backpressured = false;
            let wakeup: ReturnType<typeof setImmediate> | undefined;
            const wake = () => {
              if (wakeup || res.destroyed || res.writableEnded) return;
              wakeup = setImmediate(() => {
                wakeup = undefined;
                void pump();
              });
            };
            res.on('drain', () => {
              backpressured = false;
              pump();
            });
            const pump = async () => {
              if (pumping || backpressured || res.destroyed) return;
              pumping = true;
              try {
                if (host?.closed) {
                  res.end();
                  return;
                }
                let page = connectionStream ? await connectionPage() : null;
                if (
                  page &&
                  (typeof page.epoch !== 'string' || !Number.isSafeInteger(page.last_sequence))
                ) {
                  res.end();
                  return;
                }
                const state = page
                  ? { epoch: page.epoch!, last_sequence: page.last_sequence! }
                  : streamState();
                if (state.epoch !== activeEpoch || cursor > state.last_sequence) {
                  const previousCursor = cursor;
                  const reason = state.epoch !== activeEpoch ? 'epoch_changed' : 'cursor_ahead';
                  cursor = 0;
                  activeEpoch = state.epoch;
                  if (
                    !res.write(
                      'id: 0\nevent: reset\ndata: ' +
                        JSON.stringify({
                          sequence: 0,
                          kind: 'stream.reset',
                          epoch: state.epoch,
                          payload: { reason, previous_cursor: previousCursor },
                          created_at: new Date().toISOString(),
                        }) +
                        '\n\n',
                    )
                  ) {
                    backpressured = true;
                    return;
                  }
                  if (connectionStream) {
                    // Discard the page obtained with the old database cursor.
                    // The next poll re-reads against the new epoch from zero.
                    return;
                  }
                }
                if (page?.history_truncated) {
                  cursor = page.first_available - 1;
                  if (
                    !res.write(
                      'id: ' +
                        cursor +
                        '\nevent: reset\ndata: ' +
                        JSON.stringify({
                          sequence: cursor,
                          kind: 'history.truncated',
                          connection_id: null,
                          details: { first_available: page.first_available },
                          created_at: new Date().toISOString(),
                        }) +
                        '\n\n',
                    )
                  ) {
                    backpressured = true;
                    return;
                  }
                }
                if (!connectionStream && cursor >= state.last_sequence) {
                  return;
                }
                const events = connectionStream
                  ? page!.events
                  : managementStream
                    ? this.backend.managementEvents(cursor, 100)
                     : sessionStream
                       ? this.backend.sessions.events(target, cursor, 100)
                       : host!.store.localEvents(cursor, 100);
                for (const event of events) {
                  cursor = event.sequence;
                  if (
                    !res.write(
                      'id: ' +
                        cursor +
                        '\nevent: ' +
                        (connectionStream
                          ? 'connection'
                          : managementStream
                            ? 'management'
                             : sessionStream
                               ? 'session'
                               : 'operation') +
                        '\ndata: ' +
                        JSON.stringify(event) +
                        '\n\n',
                    )
                  ) {
                    backpressured = true;
                    break;
                  }
                }
                // Replays and fast producers may fill a page. Drain without an extra poll delay.
                if (events.length === 100 && !backpressured) wake();
              } catch {
                res.end();
              } finally {
                pumping = false;
              }
            };
            const unsubscribe = sessionStream
              ? this.backend.sessions.subscribe(target, wake)
              : undefined;
            pump();
            const timer = setInterval(pump, 250);
            const heartbeat = setInterval(() => {
              if (!backpressured && !res.write(': heartbeat\n\n')) backpressured = true;
            }, 15000);
            res.on('close', () => {
              clearInterval(timer);
              clearInterval(heartbeat);
              if (wakeup) clearImmediate(wakeup);
              unsubscribe?.();
            });
            return;
          }
          if (req.method === 'GET' && url.pathname === '/api/snapshot') {
            json(200, this.control.snapshot());
            return;
          }
          if (req.method === 'GET' && url.pathname === '/api/inspection') {
            json(
              200,
              await this.control.inspect(
                z.string().min(1).max(100).parse(url.searchParams.get('id')),
              ),
            );
            return;
          }
          if (url.pathname === '/api/v1/attachments/upload' && req.method === 'POST') {
            if (req.headers.origin !== this.endpoint)
              fail('SCOPE_DENIED', 'Attachment uploads require a same-origin request.');
            const rawRequestId =
              (typeof req.headers['x-crossnode-request-id'] === 'string'
                ? req.headers['x-crossnode-request-id']
                : url.searchParams.get('request_id')) ?? null;
            const requestId =
              rawRequestId && /^[a-zA-Z0-9_-]{1,100}$/.test(rawRequestId) ? rawRequestId : null;
            let dispatched = false;
            try {
              const params = uploadRequestParamsSchema.parse({
                project_id: url.searchParams.get('project_id'),
                name: url.searchParams.get('name'),
                mime_type:
                  url.searchParams.get('mime_type') ??
                  (typeof req.headers['content-type'] === 'string' && req.headers['content-type']
                    ? req.headers['content-type']
                    : 'application/octet-stream'),
              });
              const normalizedMime = sanitizeAttachmentMime(params.mime_type) ?? 'application/octet-stream';
              this.rpcGuard?.('artifacts.import_file', {
                project_id: params.project_id,
                name: params.name,
                mime_type: normalizedMime,
              });
              const declaredLength = Number(req.headers['content-length']);
              if (Number.isSafeInteger(declaredLength) && declaredLength > maxAttachmentBytes) {
                req.resume();
                fail('OUTPUT_LIMIT', `An attachment cannot exceed ${Math.round(maxAttachmentBytes / (1024 * 1024 * 1024))} GiB.`);
              }
              const host = this.backend.requireOpen(params.project_id);
              dispatched = true;
              const artifact = await this.backend.artifacts.importStream(
                host,
                params.name,
                normalizedMime,
                req,
                {
                  beforeCommit: ({ hash: fileHash, bytes: fileBytes }) => {
                    if (!requestId) return;
                    const requestHash = hash(
                      canonical({
                        method: 'artifacts.import_stream',
                        project_id: params.project_id,
                        name: params.name,
                        mime_type: normalizedMime,
                        bytes: fileBytes,
                        hash: fileHash,
                      }),
                    );
                    const previous = this.backend.db
                      .prepare('SELECT * FROM management_requests WHERE request_id=?')
                      .get(requestId);
                    if (previous) {
                      if (previous.request_hash !== requestHash)
                        fail('IDEMPOTENCY_CONFLICT', 'Management request ID is already used for a different intent.');
                      if (previous.status === 'rejected') {
                        const err = JSON.parse(String(previous.result_json));
                        const failure = new CrossnodeError(err.code, err.message);
                        if (err.outcome === 'rejected') markRequestRejected(failure);
                        throw failure;
                      }
                      if (previous.status !== 'completed')
                        fail('STATE_UNKNOWN', 'This management request did not record a final result. Inspect current state before another intent.');
                      return JSON.parse(String(previous.result_json));
                    }
                    this.backend.db
                      .prepare('INSERT INTO management_requests VALUES(?,?,?,NULL)')
                      .run(requestId, requestHash, 'accepted');
                  },
                },
              );
              if (requestId) {
                this.backend.db
                  .prepare("UPDATE management_requests SET status='completed',result_json=? WHERE request_id=? AND status='accepted'")
                  .run(JSON.stringify(artifact), requestId);
              }
              json(200, { api_version: '1', request_id: requestId ?? artifact.id, ok: true, data: artifact });
            } catch (error) {
              const info = publicError(error);
              const outcome = dispatched ? requestErrorOutcome(error) : 'rejected';
              if (requestId) {
                this.backend.db
                  .prepare("UPDATE management_requests SET status='rejected',result_json=? WHERE request_id=? AND status='accepted'")
                  .run(JSON.stringify({ ...info, outcome }), requestId);
              }
              json(400, {
                api_version: '1',
                request_id: requestId,
                ok: false,
                error: { ...info, outcome },
              });
            }
            return;
          }
          if (
            req.method !== 'POST' ||
            req.headers.origin !== this.endpoint ||
            req.headers['content-type'] !== 'application/json'
          )
            fail('SCOPE_DENIED', 'Control writes require same-origin JSON.');
          const declaredLength = Number(req.headers['content-length']);
          if (Number.isSafeInteger(declaredLength) && declaredLength > maxJsonRequestBytes) {
            req.resume();
            fail('OUTPUT_LIMIT', 'Request too large.');
          }
          let bytes = 0;
          const chunks: Buffer[] = [];
          for await (const chunk of req) {
            bytes += chunk.length;
            if (bytes > maxJsonRequestBytes) {
              req.resume();
              fail('OUTPUT_LIMIT', 'Request too large.');
            }
            chunks.push(chunk);
          }
          let body: unknown;
          try {
            body = JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'));
          } catch {
            fail('INVALID_REQUEST', 'Malformed JSON.');
          }
          if (bytes > 4 * 1024 * 1024 && !['artifacts.import_file', 'character_media.import'].includes((body as { method?: string })?.method ?? ''))
            fail('OUTPUT_LIMIT', 'Request too large.');
          if (url.pathname === '/api/v1/events/mux') {
            const command = muxControlSchema.parse(body);
            const mux = this.muxStreams.get(command.mux_id);
            if (!mux) fail('NOT_FOUND', 'Multiplexed event stream is no longer active.');
            if (command.op === 'subscribe') {
              await mux.subscribe(command.channels);
            } else {
              mux.unsubscribe(command.channel_ids);
            }
            res.writeHead(204).end();
            return;
          }
          if (url.pathname === chatStorageEndpoint) {
            const { key, value } = chatStorageWrite.parse(body);
            if (value !== null && chatSendKeyPattern.test(key)) {
              const parsed = savedSend.safeParse(JSON.parse(value));
              if (!parsed.success || key !== chatSendPrefix + parsed.data.requestId ||
                  !durableChatSendMethods.has(parsed.data.method))
                fail('INVALID_REQUEST', 'Invalid saved chat send.');
            }
            if (value === null) this.backend.db.prepare('DELETE FROM workbench_chat_storage WHERE key=?').run(key);
            else this.backend.db.prepare(`INSERT INTO workbench_chat_storage(key,value) VALUES(?,?)
              ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(key, value);
            res.writeHead(204).end();
            return;
          }
          if (url.pathname === '/api/v1/rpc') {
            let dispatched = false;
            try {
              const request = rpcSchema.parse(body);
              this.rpcGuard?.(request.method, request.params);
              dispatched = true;
              json(200, await this.backend.invoke(body));
            } catch (error) {
              json(400, {
                api_version: '1',
                request_id:
                  typeof body === 'object' &&
                  body !== null &&
                  typeof (body as { request_id?: unknown }).request_id === 'string' &&
                  /^[a-zA-Z0-9_-]{1,100}$/.test((body as { request_id: string }).request_id)
                    ? (body as { request_id: string }).request_id
                    : null,
                ok: false,
                error: {
                  ...publicError(error),
                  outcome: dispatched ? requestErrorOutcome(error) : 'rejected',
                },
              });
            }
            return;
          }
          if (url.pathname === '/api/invoke') {
            this.backend.updates.assertAvailable();
            json(200, await this.control.invoke(body));
            return;
          }
          if (url.pathname === '/api/reconcile') {
            this.backend.updates.assertAvailable();
            json(200, await this.control.reconcile(body));
            return;
          }
          if (url.pathname === '/api/revoke') {
            this.backend.updates.assertAvailable();
            json(
              200,
              this.control.revoke(z.object({ grant_id: z.string() }).strict().parse(body).grant_id),
            );
            return;
          }
          fail('NOT_FOUND', 'Unknown control endpoint.');
        }
        const mime: Record<string, string> = {
          '.html': 'text/html; charset=utf-8',
          '.js': 'text/javascript; charset=utf-8',
          '.css': 'text/css; charset=utf-8',
          '.svg': 'image/svg+xml',
          '.png': 'image/png',
          '.jpg': 'image/jpeg',
          '.jpeg': 'image/jpeg',
          '.webp': 'image/webp',
          '.gif': 'image/gif',
          '.mp4': 'video/mp4',
          '.ico': 'image/x-icon',
          '.woff': 'font/woff',
          '.woff2': 'font/woff2',
        };
        const name =
          url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1));
        if (
          req.method !== 'GET' ||
          !/^[a-zA-Z0-9_./-]+$/.test(name) ||
          name.split('/').some((part) => !part || part.startsWith('.'))
        )
          fail('NOT_FOUND', 'Unknown asset.');
        const type = mime[path.extname(name).toLowerCase()];
        if (!type) fail('NOT_FOUND', 'Unknown asset type.');
        const immutableAsset = /^(?:chunks|assets)\/.+-[A-Z0-9]{8}\.[a-z0-9]+$/.test(name);
        if (this.protectedArchive) {
          res.setHeader('X-Robots-Tag', 'noindex');
          const packKey = 'workbench/' + name;
          const entry = this.protectedArchive.stat(packKey);
          if (!entry) fail('NOT_FOUND', 'Asset not found.');
          if (type === 'video/mp4') {
            const size = entry.size;
            let start = 0,
              end = size - 1;
            const range = req.headers.range;
            if (range) {
              const match = /^bytes=(\d*)-(\d*)$/.exec(range);
              if (!match || (!match[1] && !match[2])) {
                res.writeHead(416, { 'Content-Range': `bytes */${size}` });
                res.end();
                return;
              }
              if (!match[1]) {
                start = Math.max(0, size - Number(match[2]));
              } else {
                start = Number(match[1]);
                end = match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
              }
              if (start > end || start >= size) {
                res.writeHead(416, { 'Content-Range': `bytes */${size}` });
                res.end();
                return;
              }
            }
            const headers: Record<string, string | number> = {
              'Content-Type': type,
              'Content-Length': size === 0 ? 0 : end - start + 1,
              'Accept-Ranges': 'bytes',
              'Content-Disposition': 'inline',
              'Cache-Control': immutableAsset
                ? 'private, max-age=31536000, immutable'
                : 'private, max-age=86400',
            };
            if (range) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
            res.writeHead(range ? 206 : 200, headers);
            if (size === 0) {
              res.end();
              return;
            }
            const step = Math.max(this.protectedArchive.chunkSize, 65_536);
            let aborted = false;
            res.on('close', () => {
              aborted = true;
            });
            for (let cursor = start; cursor <= end && !aborted; ) {
              const sliceEnd = Math.min(end, cursor + step - 1);
              const chunk = await this.protectedArchive.readRange(packKey, cursor, sliceEnd);
              if (aborted || res.destroyed) break;
              if (!res.write(chunk)) {
                await new Promise<void>((resolve) => res.once('drain', resolve));
              }
              cursor = sliceEnd + 1;
            }
            if (!res.writableEnded) res.end();
            return;
          }
          if (name === 'index.html') {
            const rawHtml = await this.protectedArchive.readText(packKey);
            const preferences = this.backend.preferences.get();
            const locale = preferences.locale;
            const chatState = this.backend.db
              .prepare('SELECT key,value FROM workbench_chat_storage')
              .all()
              .map(({ key, value }) => [key, value]);
            const chatStateJson = JSON.stringify(chatState).replaceAll('<', '\\u003c');
            let bootstrapTag = '';
            if (!this.rpcGuard) {
              try {
                const bootstrapJson = JSON.stringify(
                  await this.initialBootstrap(preferences),
                ).replaceAll('<', '\\u003c');
                bootstrapTag = `<script id="${bootstrapElementId}" type="application/json">${bootstrapJson}</script>`;
              } catch {
                // Fall back to regular client RPC loading if an optional startup snapshot cannot be serialized.
              }
            }
            const htmlBytes = Buffer.from(
              rawHtml
                .replace(/<html\b[^>]*>/i, `<html lang="${locale}" data-locale="${locale}">`)
                .replace(
                  /<head\b[^>]*>/i,
                  (match) =>
                    `${match}<meta name="crossnode-style-nonce" content="${styleNonce}"><meta name="crossnode-events-mux" content="1">${this.allowWsTransport ? '<meta name="crossnode-ws-transport" content="1">' : ''}` +
                    `<script id="${chatStorageElementId}" type="application/json">${chatStateJson}</script>` +
                    bootstrapTag,
                ),
            );
            res.writeHead(200, { 'Content-Type': type });
            res.end(htmlBytes);
            return;
          }
          const etag = entry.etag ?? `"${entry.sha256.slice(0, 16)}"`;
          res.setHeader(
            'Cache-Control',
            immutableAsset ? 'private, max-age=31536000, immutable' : 'private, no-cache',
          );
          res.setHeader('ETag', etag);
          if (req.headers['if-none-match'] === etag) {
            res.writeHead(304);
            res.end();
            return;
          }
          const cached = immutableAsset ? this.immutableAssetCache.get(name) : undefined;
          const bytes = cached ? cached.bytes : await this.protectedArchive.readEntry(packKey);
          if (
            immutableAsset &&
            !cached &&
            this.immutableAssetCache.size < 64 &&
            bytes.length <= 2 * 1024 * 1024 &&
            this.immutableAssetCacheBytes + bytes.length <= 16 * 1024 * 1024
          ) {
            this.immutableAssetCache.set(name, { etag, bytes, type });
            this.immutableAssetCacheBytes += bytes.length;
          }
          res.writeHead(200, { 'Content-Type': type, 'Content-Length': bytes.length });
          res.end(bytes);
          return;
        }
        if (immutableAsset && type !== 'video/mp4') {
          const cached = this.immutableAssetCache.get(name);
          if (cached) {
            res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
            res.setHeader('ETag', cached.etag);
            if (req.headers['if-none-match'] === cached.etag) {
              res.writeHead(304);
              res.end();
              return;
            }
            res.writeHead(200, {
              'Content-Type': cached.type,
              'Content-Length': cached.bytes.length,
            });
            res.end(cached.bytes);
            return;
          }
        }
        const root = (this.resolvedAssetsRoot ??= await fs.realpath(this.assetsRoot));
        if (!immutableAsset && type !== 'video/mp4') {
          const cached = this.mutableAssetCache.get(name);
          if (cached) {
            const stat = await fs.lstat(cached.filename).catch(() => null);
            if (
              stat &&
              stat.isFile() &&
              !stat.isSymbolicLink() &&
              stat.size === cached.size &&
              Math.trunc(stat.mtimeMs) === cached.mtimeMs
            ) {
              if (name === 'index.html') {
                let bytes = cached.bytes;
                const preferences = this.backend.preferences.get();
                const locale = preferences.locale;
                const chatState = this.backend.db
                  .prepare('SELECT key,value FROM workbench_chat_storage')
                  .all()
                  .map(({ key, value }) => [key, value]);
                const chatStateJson = JSON.stringify(chatState).replaceAll('<', '\\u003c');
                let bootstrapTag = '';
                if (!this.rpcGuard) {
                  try {
                    const bootstrapJson = JSON.stringify(
                      await this.initialBootstrap(preferences),
                    ).replaceAll('<', '\\u003c');
                    bootstrapTag = `<script id="${bootstrapElementId}" type="application/json">${bootstrapJson}</script>`;
                  } catch {
                    // Fall back to regular client RPC loading if an optional startup snapshot cannot be serialized.
                  }
                }
                bytes = Buffer.from(
                  bytes
                    .toString('utf8')
                    .replace(/<html\b[^>]*>/i, `<html lang="${locale}" data-locale="${locale}">`)
                    .replace(
                      /<head\b[^>]*>/i,
                      (match) =>
                        `${match}<meta name="crossnode-style-nonce" content="${styleNonce}"><meta name="crossnode-events-mux" content="1">${this.allowWsTransport ? '<meta name="crossnode-ws-transport" content="1">' : ''}` +
                        `<script id="${chatStorageElementId}" type="application/json">${chatStateJson}</script>` +
                        bootstrapTag,
                    ),
                );
                res.writeHead(200, { 'Content-Type': cached.type });
                res.end(bytes);
                return;
              }
              res.setHeader('Cache-Control', 'private, no-cache');
              res.setHeader('ETag', cached.etag);
              if (req.headers['if-none-match'] === cached.etag) {
                res.writeHead(304);
                res.end();
                return;
              }
              res.writeHead(200, {
                'Content-Type': cached.type,
                'Content-Length': cached.bytes.length,
              });
              res.end(cached.bytes);
              return;
            }
            this.mutableAssetCache.delete(name);
          }
        }
        const filename = await fs
          .realpath(path.join(root, name))
          .catch(() => fail('NOT_FOUND', 'Asset not found.'));
        const relative = path.relative(root, filename);
        if (relative.startsWith('..') || path.isAbsolute(relative))
          fail('SCOPE_DENIED', 'Asset is outside the build directory.');
        if (type === 'video/mp4') {
          const { size } = await fs.stat(filename);
          let start = 0, end = size - 1;
          const range = req.headers.range;
          if (range) {
            const match = /^bytes=(\d*)-(\d*)$/.exec(range);
            if (!match || (!match[1] && !match[2])) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); res.end(); return; }
            start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
            end = match[1] && match[2] ? Math.min(end, Number(match[2])) : end;
            if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); res.end(); return; }
          }
          const headers: Record<string, string | number> = {
            'Content-Type': type,
            'Accept-Ranges': 'bytes',
            'Content-Length': end - start + 1,
            'Cache-Control': immutableAsset ? 'private, max-age=31536000, immutable' : 'private, max-age=86400',
          };
          if (range) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
          res.writeHead(range ? 206 : 200, headers);
          const stream = createReadStream(filename, { start, end });
          stream.on('error', () => res.destroy());
          res.on('close', () => stream.destroy());
          stream.pipe(res);
          return;
        }
        if (name === 'index.html') {
          const stat = await fs.lstat(filename);
          let bytes = await fs.readFile(filename);
          if (stat.isFile() && !stat.isSymbolicLink() && bytes.length <= 2 * 1024 * 1024) {
            const mtimeMs = Math.trunc(stat.mtimeMs);
            this.mutableAssetCache.set(name, {
              filename,
              size: stat.size,
              mtimeMs,
              etag: `"${stat.size.toString(16)}-${mtimeMs.toString(16)}"`,
              bytes,
              type,
            });
          }
          const preferences = this.backend.preferences.get();
          const locale = preferences.locale;
          const chatState = this.backend.db.prepare('SELECT key,value FROM workbench_chat_storage').all()
            .map(({ key, value }) => [key, value]);
          // Escape markup even inside an inert script element because drafts contain arbitrary text.
          const chatStateJson = JSON.stringify(chatState).replaceAll('<', '\\u003c');
          let bootstrapTag = '';
          if (!this.rpcGuard) {
            try {
              const bootstrapJson = JSON.stringify(
                await this.initialBootstrap(preferences),
              ).replaceAll('<', '\\u003c');
              bootstrapTag = `<script id="${bootstrapElementId}" type="application/json">${bootstrapJson}</script>`;
            } catch {
              // Fall back to regular client RPC loading if an optional startup snapshot cannot be serialized.
            }
          }
          bytes = Buffer.from(bytes.toString('utf8').replace(/<html\b[^>]*>/i,
            `<html lang="${locale}" data-locale="${locale}">`).replace(/<head\b[^>]*>/i,
              match => `${match}<meta name="crossnode-style-nonce" content="${styleNonce}"><meta name="crossnode-events-mux" content="1">${this.allowWsTransport ? '<meta name="crossnode-ws-transport" content="1">' : ''}` +
                `<script id="${chatStorageElementId}" type="application/json">${chatStateJson}</script>` +
                bootstrapTag));
          res.writeHead(200, { 'Content-Type': type });
          res.end(bytes);
          return;
        }
        const stat = await fs.lstat(filename);
        const mtimeMs = Math.trunc(stat.mtimeMs);
        const etag = `"${stat.size.toString(16)}-${mtimeMs.toString(16)}"`;
        res.setHeader(
          'Cache-Control',
          immutableAsset ? 'private, max-age=31536000, immutable' : 'private, no-cache',
        );
        res.setHeader('ETag', etag);
        if (req.headers['if-none-match'] === etag) {
          res.writeHead(304);
          res.end();
          return;
        }
        const bytes = await fs.readFile(filename);
        if (
          immutableAsset &&
          this.immutableAssetCache.size < 64 &&
          bytes.length <= 2 * 1024 * 1024 &&
          this.immutableAssetCacheBytes + bytes.length <= 16 * 1024 * 1024
        ) {
          this.immutableAssetCache.set(name, { etag, bytes, type });
          this.immutableAssetCacheBytes += bytes.length;
        } else if (
          !immutableAsset &&
          stat.isFile() &&
          !stat.isSymbolicLink() &&
          bytes.length <= 2 * 1024 * 1024 &&
          this.mutableAssetCache.size < 16
        ) {
          this.mutableAssetCache.set(name, { filename, size: stat.size, mtimeMs, etag, bytes, type });
        }
        res.writeHead(200, { 'Content-Type': type, 'Content-Length': bytes.length });
        res.end(bytes);
      } catch (error) {
        const safe = publicError(error);
        json(
          safe.code === 'AUTH_REQUIRED'
            ? 401
            : safe.code === 'SCOPE_DENIED'
              ? 403
              : safe.code === 'NOT_FOUND'
                ? 404
                : 400,
          { error: safe },
        );
      }
    });
    server.on('upgrade',(req,socket,head)=>{
      // WebSocket upgrades do not pass through the HTTP request handler.
      // Require both our HttpOnly Owner cookie and the exact originating page.
      const cookie=(req.headers.cookie??'').split(';').map(value=>value.trim())
        .find(value=>value.startsWith(this.cookieName+'='))?.slice(this.cookieName.length+1)??'';
      if(!this.endpoint || req.method!=='GET' || req.headers.host!==new URL(this.endpoint).host || req.headers.origin!==this.endpoint || !this.session || !equal(cookie,this.session) || (this.activationGate && !this.activationGate.isUnlocked())){
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');return;
      }
      socket.on('error',()=>{});
      const upgradeUrl = new URL(req.url ?? '/', this.endpoint);
      const upgradePromise =
        upgradeUrl.pathname === '/api/v1/ws'
          ? this.wsTransport.upgrade(this.backend, req, socket, head, this.rpcGuard)
          : upgradeUrl.pathname === '/api/v1/browser-stream'
            ? this.browserStreams.upgrade(this.backend, upgradeUrl, req, socket, head, this.rpcGuard)
            : this.terminalStreams.upgrade(this.backend, upgradeUrl, req, socket, head, this.rpcGuard);
      void upgradePromise
        .catch(error=>{
          const code=publicError(error).code;
          const status=code==='NOT_FOUND'?404:code==='SCOPE_DENIED'?403:code==='BUSY'?503:400;
          if(!socket.destroyed)socket.end(`HTTP/1.1 ${status} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
        });
    });
    server.requestTimeout = 30000;
    server.headersTimeout = 10000;
    server.maxHeadersCount = 30;
    const bind = (port: number) =>
      new Promise<void>((resolve, reject) => {
        const onError = (error: NodeJS.ErrnoException) => {
          server.off('listening', onListening);
          reject(error);
        };
        const onListening = () => {
          server.off('error', onError);
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, '127.0.0.1');
      });
    const preferred =
      typeof options.preferredPort === 'number' &&
      Number.isInteger(options.preferredPort) &&
      options.preferredPort >= 1024 &&
      options.preferredPort <= 65535
        ? options.preferredPort
        : 0;
    if (preferred) {
      try {
        await bind(preferred);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EADDRINUSE' && code !== 'EACCES') throw error;
        await bind(0);
      }
    } else {
      await bind(0);
    }
    this.server = server;
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Invalid control address');
    this.endpoint = 'http://127.0.0.1:' + address.port;
    this.backend.taskBrowsers.protectedLoopbackPorts.add(address.port);
    const initialHost = this.backend.hosts.get(this.initialProjectId);
    if (initialHost) await this.backend.refreshBridges(initialHost);
    if (this.activationGate?.isUnlocked()) {
      this.activationGate.startBackgroundRevocationCheck();
    }
    return { endpoint: this.endpoint, launch_url: this.issueLaunchLink() };
  }
  async close() {
    this.activationGate?.stop();
    this.session = '';
    for (const stream of this.muxStreams.values()) stream.close();
    this.muxStreams.clear();
    this.wsTransport.close();
    this.browserStreams.close();
    this.terminalStreams.close();
    this.launchCodes.clear();
    this.server?.closeAllConnections();
    await new Promise<void>((resolve) =>
      this.server ? this.server.close(() => resolve()) : resolve(),
    );
    await this.projectImagePreviews.close();
    await this.backend.close();
  }
}
