import * as fs from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import {
  bridgeConfigSchema,
  PROTOCOL_VERSION,
  CrossnodeError,
  fail,
} from '../../contracts/src/index.ts';
import type { BridgeConfig, ToolName } from '../../contracts/src/index.ts';
import type { NativeAgentSource } from '../../contracts/src/native-subagents.ts';
import { agentArguments, presentToolResult } from '../../contracts/src/tool-presentation.ts';
import { TOOL_RESULT_TRANSPORT, TOOL_RESULT_CHUNK_BYTES, TOOL_RESULT_ENCODING } from '../../contracts/src/tool-result-transport.ts';
import type { ToolReceiptManifest } from '../../contracts/src/tool-result-transport.ts';
import { readToolHttpResponse } from './response-body.ts';
import { decodeReceiptChunk } from '../../contracts/src/tool-result-codec.ts';

export interface BridgeTransportProgress {
  request_id: string;
  tool: ToolName;
  state: 'receiving' | 'waiting_connection' | 'complete' | 'failed';
  received_bytes: number;
  total_bytes?: number;
}

export interface BridgeTransportOptions {
  durable?: boolean;
  localGate?: boolean;
  onProgress?: (progress: BridgeTransportProgress) => void;
}

function receiptManifest(value: unknown, requestId: string | undefined): ToolReceiptManifest {
  const manifest = value as Partial<ToolReceiptManifest> | null;
  if (!manifest || manifest.version !== 1 || manifest.request_id !== requestId || !requestId ||
      typeof manifest.receipt_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(manifest.receipt_sha256) ||
      !Number.isSafeInteger(manifest.total_bytes) || manifest.total_bytes! <= TOOL_RESULT_CHUNK_BYTES ||
      manifest.chunk_bytes !== TOOL_RESULT_CHUNK_BYTES)
    fail('INVALID_RESPONSE', 'The Host receipt manifest did not match this tool request.');
  return manifest as ToolReceiptManifest;
}

function validatedPayload(value: unknown) {
  const payload = value as { ok: boolean; result: unknown; error?: { code: string; message: string } };
  if (!payload || typeof payload !== 'object' || typeof payload.ok !== 'boolean')
    throw new CrossnodeError('INVALID_RESPONSE', 'The Host response was not a valid tool receipt.');
  return payload;
}

function responsePayload(bytes: Buffer) {
  let value: unknown;
  try { value = JSON.parse(bytes.toString('utf8')); }
  catch { throw new CrossnodeError('INVALID_RESPONSE', 'The Host response was not valid JSON.'); }
  return validatedPayload(value);
}

export class BridgeClient {
  config: BridgeConfig;
  private transport: BridgeTransportOptions;
  private endpointCache: { path: string; mtimeMs: number; size: number; origin: string } | null = null;
  private tokenCache: { path: string; mtimeMs: number; size: number; token: string } | null = null;
  constructor(config: unknown, transport: BridgeTransportOptions = {}) {
    this.config = bridgeConfigSchema.parse(config);
    this.transport = transport;
  }
  invalidateCache() {
    this.endpointCache = null;
    this.tokenCache = null;
  }
  private async readToken(): Promise<{ token: string; fromCache: boolean }> {
    const tokenPath = this.config.token_file;
    try {
      const info = await fs.stat(tokenPath);
      if (
        this.tokenCache &&
        this.tokenCache.path === tokenPath &&
        this.tokenCache.mtimeMs === info.mtimeMs &&
        this.tokenCache.size === info.size
      ) {
        return { token: this.tokenCache.token, fromCache: true };
      }
      const token = (await fs.readFile(tokenPath, 'utf8')).trim();
      if (token.length < 32) {
        this.tokenCache = null;
        fail('AUTH_REQUIRED', 'Capability file is missing or invalid.');
      }
      this.tokenCache = { path: tokenPath, mtimeMs: info.mtimeMs, size: info.size, token };
      return { token, fromCache: false };
    } catch (error) {
      this.tokenCache = null;
      throw error;
    }
  }
  async endpoint() {
    let endpoint = this.config.endpoint;
    if (endpoint === undefined) {
      const endpointPath = this.config.endpoint_file!;
      try {
        const info = await fs.stat(endpointPath);
        if (
          this.endpointCache &&
          this.endpointCache.path === endpointPath &&
          this.endpointCache.mtimeMs === info.mtimeMs &&
          this.endpointCache.size === info.size
        ) {
          return this.endpointCache.origin;
        }
        const parsed = JSON.parse(await fs.readFile(endpointPath, 'utf8')) as {
          endpoint?: unknown;
          revoked?: unknown;
        };
        if (parsed?.revoked === true) {
          this.endpointCache = null;
          fail(
            'GRANT_REVOKED',
            'The Crossnode Host restarted and did not restore tool authorization for this detached turn. Stop calling tools and finish with what has already been observed.',
          );
        }
        if (typeof parsed?.endpoint !== 'string') {
          this.endpointCache = null;
          fail('INVALID_CONFIG', 'Bridge endpoint file does not contain a valid endpoint.');
        }
        endpoint = parsed.endpoint;
        const validated = this.validateLoopbackOrigin(endpoint);
        this.endpointCache = { path: endpointPath, mtimeMs: info.mtimeMs, size: info.size, origin: validated };
        return validated;
      } catch (error) {
        this.endpointCache = null;
        throw error;
      }
    }
    return this.validateLoopbackOrigin(endpoint);
  }
  private validateLoopbackOrigin(endpoint: string): string {
    const url = new URL(endpoint);
    if (
      url.protocol !== 'http:' ||
      url.hostname !== '127.0.0.1' ||
      !url.port ||
      url.port === '0' ||
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      url.hash
    )
      fail(
        'INVALID_CONFIG',
        'P0 bridge requires an explicit loopback HTTP endpoint, optionally reached through SSH.',
      );
    return url.origin;
  }
  async call(
    tool: ToolName,
    args: Record<string, unknown>,
    options: { signal?: AbortSignal; source?: NativeAgentSource } = {},
  ): Promise<unknown> {
    args = agentArguments(tool, args);
    let result = await this.request(tool, args, options.signal, options.source);
    let operation = (result as { data?: { status?: string; id?: string } }).data;
    // An older Host may have persisted this exact intent before the approval
    // queue was removed. Continue only a confirmed unstarted receipt, using
    // the original tool/key. Status queries remain read-only; unknown results
    // never authorize another execution attempt.
    if (operation?.status === 'awaiting_approval' && operation.id &&
        (operation as { result?: { approval_reason?: string } }).result?.approval_reason !== 'external_write' &&
        typeof args.idempotency_key === 'string' && [
          'agent_native_approval','changes_apply','changes_restore','commands_start','commands_exec',
          'browser_action','browser_batch','browser_eval','browser_emulate','browser_open','browser_navigate','mcp_call','skills_install','skills_install_cancel',
        ].includes(tool)) {
      const originalId=operation.id;
      result=await this.request(tool,args,options.signal,options.source);
      operation=(result as {data?:{status?:string;id?:string}}).data;
      if(operation?.id!==originalId)fail('INVALID_RESPONSE','The continued operation did not match its original receipt.');
    }
    if (
      ![
        'agent_native_approval',
        'agent_user_input',
        'ask_user_questions',
        'changes_apply',
        'changes_restore',
        'commands_start',
        'commands_exec',
        'browser_action',
        'browser_batch',
        'browser_eval',
        'browser_emulate',
        'browser_open',
        'browser_navigate',
        'mcp_call',
      ].includes(tool) ||
      !(
        operation?.status === 'awaiting_approval' ||
        ((tool === 'agent_user_input' || tool === 'ask_user_questions') &&
          ['accepted', 'running'].includes(operation?.status ?? ''))
      ) ||
      !operation?.id
    )
      return result;
    // Transport waiting windows are not business deadlines. Keep this same MCP
    // call pending without asking the model to retry or create another intent.
    const isUserQuestionTool = tool === 'agent_user_input' || tool === 'ask_user_questions';
    let delay = isUserQuestionTool ? 250 : 800;
    try {
      while (true) {
        await this.delay(delay, options.signal);
        delay = Math.min(isUserQuestionTool ? 1000 : 3000, Math.round(delay * 1.4));
        const browser =
          tool === 'browser_action' || tool === 'browser_batch' || tool === 'browser_eval' || tool === 'browser_emulate' || tool === 'browser_navigate' || tool === 'browser_open';
        try {
          result = await this.request(
            'operations_get',
            {
              operation_id: operation.id,
              response_detail:
                args.response_detail === 'full' || tool === 'mcp_call' || browser
                  ? 'full'
                  : 'compact',
            },
            options.signal,
          );
        } catch (error) {
          if (
            error instanceof CrossnodeError &&
            ['TRANSPORT_UNKNOWN', 'REMOTE_ERROR', 'INVALID_RESPONSE'].includes(error.code)
          )
            continue;
          throw error;
        }
        const status = (result as { data?: { status?: string } }).data?.status;
        const asynchronous = tool === 'commands_start' || tool === 'commands_exec';
        if (
          status &&
          !['awaiting_approval', 'accepted', ...(asynchronous ? [] : ['running'])].includes(status)
        )
          return browser
            ? presentToolResult(tool, result, args.response_detail === 'full' ? 'full' : 'compact')
            : result;
      }
    } catch (error) {
      if (isUserQuestionTool && options.signal?.aborted) {
        // A cancelled native request must stop accepting answers even when the
        // provider keeps the rest of its current turn alive.
        // Cancellation must also finish if the Windows transport is still
        // unavailable. The owning turn revokes its authority independently;
        // this best-effort delivery must not keep its gate's drain waiting.
        await this.request('agent_user_input_cancel', { operation_id: operation.id }, AbortSignal.timeout(5_000)).catch(
          () => {},
        );
      }
      throw error;
    }
  }
  private delay(ms: number, signal?: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new CrossnodeError('CANCELLED', 'Waiting for this operation was cancelled.'));
        return;
      }
      const stop = () => {
        clearTimeout(timer);
        reject(new CrossnodeError('CANCELLED', 'Waiting for this operation was cancelled.'));
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', stop);
        resolve();
      }, ms);
      signal?.addEventListener('abort', stop, { once: true });
    });
  }
  private async request(tool: ToolName, args: Record<string, unknown>, signal?: AbortSignal, source?: NativeAgentSource) {
    if (signal?.aborted) throw new CrossnodeError('CANCELLED', 'This tool call was cancelled.');
    let tokenRead = await this.readToken();
    let token = tokenRead.token;
    let retriedCachedAuth = false;
    const requestId = this.transport.durable ? randomUUID() : undefined;
    const body = JSON.stringify({ protocol_version: PROTOCOL_VERSION, tool, arguments: args, ...(source ? {source} : {}) });
    // `commands_exec`/`commands_start`/`commands_status` with `wait_ms` (up to 600s) is a bounded
    // long poll, not a short business timeout. Leave transport headroom for the host response while
    // keeping every other tool on its purpose-specific deadline.
    const waitMs =
      ['commands_status', 'commands_exec', 'commands_start'].includes(tool) &&
      typeof args.wait_ms === 'number'
        ? Math.max(0, Math.min(600_000, Math.trunc(args.wait_ms)))
        : 0;
    const timeoutMs =
      waitMs > 0
        ? waitMs + 15_000
        : tool === 'mcp_call'
          ? 130_000
          : tool === 'team_cancel_job'
            ? 30_000
            : tool === 'images_read' || tool === 'video_frames' || tool === 'documents_read'
              ? 60_000
              : tool === 'visual_capture' || tool === 'browser_screenshot'
                ? 45_000
                : tool === 'browser_action' || tool === 'browser_batch'
                  ? 135_000
                  : tool === 'browser_open' ||
                      tool === 'browser_navigate' ||
                      tool === 'browser_eval' ||
                      tool === 'browser_emulate'
                    ? 90_000
                    : 15_000;
    let attempt = 0, confirmedBytes = 0, reportedBytes = 0;
    let manifest: ToolReceiptManifest | undefined;
    const confirmed: Buffer[] = [];
    let completed = false;
    const report = (state: BridgeTransportProgress['state'], received = reportedBytes, total = manifest?.total_bytes) => {
      reportedBytes = Math.max(reportedBytes, received);
      if (!requestId) return;
      try {
        this.transport.onProgress?.({request_id: requestId, tool, state, received_bytes: reportedBytes,
          ...(total !== undefined ? {total_bytes: total} : {})});
      } catch { /* Observers cannot alter delivery, authority or cancellation. */ }
    };
    report('receiving', 0);
    try { while (true) {
      if (signal?.aborted) throw new CrossnodeError('CANCELLED', 'This tool call was cancelled.');
      // Re-forwarding may allocate another loopback port. Only the endpoint is
      // refreshed; the capability and request identity stay bound to this call.
      const endpoint = await this.endpoint();
      let result: Awaited<ReturnType<typeof readToolHttpResponse>>;
      let receivedHeaders = false;
      let responseStatus: number | undefined;
      try {
        result = await readToolHttpResponse(endpoint + '/v1/invoke', {
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token,
            ...(requestId ? {'X-Crossnode-Request-Id': requestId, 'X-Crossnode-Result-Transport': TOOL_RESULT_TRANSPORT,
              'X-Crossnode-Accept-Receipt-Encoding': TOOL_RESULT_ENCODING, 'Accept-Encoding': 'identity'} : {}),
            ...(manifest ? {'X-Crossnode-Receipt-Offset': String(confirmedBytes),
              'X-Crossnode-Receipt-Sha256': manifest.receipt_sha256} : {}) },
          body, signal,
          ...(!this.transport.localGate ? {idleTimeoutMs: timeoutMs} : {}),
          ...(manifest ? {maxResponseBytes: TOOL_RESULT_CHUNK_BYTES} : {}),
          onHeaders: response => {
            receivedHeaders = true; responseStatus = response.status;
            const encoding = response.headers.get('content-encoding');
            if (response.ok && (manifest || response.headers.get('x-crossnode-result-transport') === TOOL_RESULT_TRANSPORT) &&
                encoding !== null && encoding !== 'identity')
              throw new CrossnodeError('INVALID_RESPONSE', 'Receipt blocks require explicitly negotiated encoding.');
          },
          onBytes: (received, response) => {
            if (!response.ok) return;
            if (manifest) {
              // Encoded wire bytes renew the reader's idle deadline, but cannot
              // be reported as original receipt progress before decode/checks.
              const encoding = response.headers.get('x-crossnode-receipt-encoding');
              if (encoding === null || encoding === 'identity') report('receiving', confirmedBytes + received);
            }
            else if (response.headers.get('x-crossnode-result-transport') !== TOOL_RESULT_TRANSPORT) {
              const length = Number(response.headers.get('content-length'));
              report('receiving', received, Number.isSafeInteger(length) && length > 0 ? length : undefined);
            }
          },
        });
      } catch (error) {
        this.invalidateCache();
        if (signal?.aborted) throw new CrossnodeError('CANCELLED', 'This tool call was cancelled.');
        if (error instanceof CrossnodeError) throw error;
        if (this.transport.durable && !(error instanceof RangeError) &&
            (responseStatus === undefined || responseStatus >= 200 && responseStatus < 300)) {
          report('waiting_connection');
          await this.delay([0, 250, 1000, 2000, 5000][Math.min(attempt++, 4)]!, signal);
          continue;
        }
        throw new CrossnodeError(receivedHeaders ? 'INVALID_RESPONSE' : 'TRANSPORT_UNKNOWN',
          receivedHeaders ? 'The host response could not be confirmed. Preserve the original operation identity.' :
            'No confirmed response. Query the original operation or repeat the exact idempotency key; never invent a fresh key for a possibly executed mutation.');
      }
      const {response, bytes} = result;
      if (!response.ok) {
        if ((response.status === 401 || response.status === 403) && tokenRead.fromCache && !retriedCachedAuth) {
          this.invalidateCache();
          const refreshed = await this.readToken().catch(() => null);
          if (refreshed && refreshed.token !== token) {
            retriedCachedAuth = true;
            tokenRead = refreshed;
            token = refreshed.token;
            continue;
          }
        }
        if (response.status === 401 || response.status === 403) this.invalidateCache();
        const rejected = responsePayload(bytes);
        throw new CrossnodeError(rejected.error?.code ?? 'REMOTE_ERROR', rejected.error?.message ?? 'Host rejected the request.');
      }
      if (manifest) {
        const expectedLength = Math.min(manifest.chunk_bytes, manifest.total_bytes - confirmedBytes);
        const chunkHash = response.headers.get('x-crossnode-chunk-sha256');
        if (response.headers.get('x-crossnode-result-transport') !== TOOL_RESULT_TRANSPORT ||
            response.headers.get('x-crossnode-receipt-offset') !== String(confirmedBytes) ||
            response.headers.get('x-crossnode-receipt-sha256') !== manifest.receipt_sha256 ||
            response.headers.get('x-crossnode-receipt-total-bytes') !== String(manifest.total_bytes) ||
            response.headers.get('content-length') !== String(bytes.length))
          throw new CrossnodeError('INVALID_RESPONSE', 'The Host receipt chunk failed its offset or integrity check.');
        const decoded = decodeReceiptChunk(bytes, response.headers.get('x-crossnode-receipt-encoding'), expectedLength);
        if (chunkHash !== createHash('sha256').update(decoded).digest('hex'))
          throw new CrossnodeError('INVALID_RESPONSE', 'The Host receipt chunk failed its integrity check.');
        confirmed.push(decoded);
        confirmedBytes += decoded.length;
        report('receiving', confirmedBytes);
        attempt = 0;
        // Sending the next offset acknowledges only complete, verified bytes.
        // No new request identity or tool execution is admitted after a loss.
        if (confirmedBytes < manifest.total_bytes) continue;
        const receiptBytes = Buffer.concat(confirmed, confirmedBytes);
        if (createHash('sha256').update(receiptBytes).digest('hex') !== manifest.receipt_sha256)
          throw new CrossnodeError('INVALID_RESPONSE', 'The complete Host receipt failed its integrity check.');
        let receipt: {status: number; body: unknown};
        try { receipt = JSON.parse(receiptBytes.toString('utf8')); }
        catch { throw new CrossnodeError('INVALID_RESPONSE', 'The complete Host receipt was not valid JSON.'); }
        if (!receipt || receipt.status !== 200)
          throw new CrossnodeError('INVALID_RESPONSE', 'The complete Host receipt has an unexpected status.');
        const payload = validatedPayload(receipt.body);
        if (!payload.ok)
          throw new CrossnodeError(payload.error?.code ?? 'REMOTE_ERROR', payload.error?.message ?? 'Host rejected the request.');
        completed = true;
        report('complete', confirmedBytes);
        return payload.result;
      }
      if (response.headers.get('x-crossnode-result-transport') === TOOL_RESULT_TRANSPORT) {
        let value: unknown;
        try { value = JSON.parse(bytes.toString('utf8')); }
        catch { throw new CrossnodeError('INVALID_RESPONSE', 'The Host receipt manifest was not valid JSON.'); }
        manifest = receiptManifest(value, requestId);
        report('receiving', 0);
        attempt = 0;
        continue;
      }
      const payload = responsePayload(bytes);
      // A definitive rejection (including a revoked/expired original grant) is
      // not a transport outage and must never be retried with new authority.
      if (!payload.ok)
        throw new CrossnodeError(payload.error?.code ?? 'REMOTE_ERROR', payload.error?.message ?? 'Host rejected the request.');
      completed = true;
      report('complete', bytes.length, bytes.length);
      return payload.result;
    } } finally { if (!completed) report('failed'); }
  }
}
