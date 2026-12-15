import * as fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { BridgeClient } from '../../mcp-bridge/src/client.ts';
import { ImageTransferActivities, type ImageTransferActivity } from './image-transfer-activity.ts';
import {
  PROTOCOL_VERSION,
  fail,
  publicError,
  toolNames,
  toolSchemas,
} from '../../contracts/src/index.ts';
import type { ToolName } from '../../contracts/src/index.ts';
import { nativeAgentSourceSchema } from '../../contracts/src/native-subagents.ts';
import {readExtensionTools,type ExtensionToolAlias} from '../../mcp-bridge/src/extension-tool-catalog.ts';
import { filterAgentToolNames, parseToolScope } from '../../contracts/src/tool-scope.ts';

interface Epoch {
  generation:number;
  mode?: 'default'|'plan';
  disableTools?: boolean;
  catalogAllowed:boolean;
  catalogKey?: string;
  catalogUnchanged?: boolean;
  scope?: NonNullable<ReturnType<typeof parseToolScope>>;
  catalog?:Promise<ExtensionCatalog>;
  controller: AbortController;
  bridge: BridgeClient;
  tokenFile: string;
  calls: Set<Promise<unknown>>;
  detach: () => void;
}
interface ExtensionCatalog {
  tools:ExtensionToolAlias[];
  byName:Map<string,ExtensionToolAlias>;
  allowedBuiltinTools?: ToolName[];
}
const planningTools = new Set<string>([
  'workspace_info','files_list','files_read','files_stat','files_search','changes_preview','changes_get',
  'operations_get','operations_lookup','events_list','git_status','git_diff','rules_read',
  'commands_status','commands_output','browser_snapshot','browser_tabs','browser_screenshot',
  'artifacts_read','extensions_list','skills_read','skills_install_status','team_status','team_job_evidence',
  'images_read','video_frames','documents_read','media_read','history_search','history_read','memory_list','memory_read',
]);

/** A reusable MCP transport has authority only while one explicitly admitted turn owns it. */
export class RuntimeBridgeGate {
  readonly mcpConfig: string;
  readonly bridgeConfig: string;
  readonly tokenFile: string;
  readonly endpoint: string;
  readonly catalogSignalFile:string;
  private advertisedTools:ExtensionToolAlias[]=[];
  private advertisedBuiltinTools:ToolName[]|undefined;
  private advertisedActive = false;
  private advertisedKey?: string;
  private advertisedSignature: string | undefined;
  private catalogClientSeen = false;
  private catalogCache?: { key: string; catalog: ExtensionCatalog };
  private refreshSerial = 0;
  private catalogServedGeneration = 0;
  private catalogServedAt = 0;
  private catalogWaiters = new Set<() => void>();
  private readonly secret: string;
  private readonly server: ReturnType<typeof createServer>;
  private active: Epoch | null = null;
  private activating = false;
  private deactivating = 0;
  private closed = false;
  private generation = 0;
  private unsolicitedCall = false;

  get poisoned(): boolean {
    return this.unsolicitedCall;
  }

  get idleForRetirement(): boolean {
    return !this.active && !this.activating && !this.deactivating && !this.closed && !this.poisoned;
  }

  private constructor(
    server: ReturnType<typeof createServer>,
    directory: string,
    prefix: string,
    endpoint: string,
    secret: string,
  ) {
    this.server = server;
    this.endpoint = endpoint;
    this.secret = secret;
    this.tokenFile = path.join(directory, prefix + '.token');
    this.bridgeConfig = path.join(directory, prefix + '.bridge.json');
    this.mcpConfig = path.join(directory, prefix + '.mcp.json');
    this.catalogSignalFile = path.join(directory, prefix + '.catalog-signal');
  }

  static async open(directory: string, mcpConfig: string): Promise<RuntimeBridgeGate> {
    if (!path.isAbsolute(directory) || !path.isAbsolute(mcpConfig))
      fail('INVALID_CONFIG', 'Runtime bridge paths must be absolute.');
    const mcp = JSON.parse(await fs.readFile(mcpConfig, 'utf8'));
    return this.openTemplate(directory,mcp?.mcpServers?.crossnode);
  }

  static async openTemplate(directory:string,entry:{command:string;args:string[];env?:Record<string,string>}):Promise<RuntimeBridgeGate>{
    if (!path.isAbsolute(directory)) fail('INVALID_CONFIG','Runtime bridge path must be absolute.');
    if (!entry || typeof entry.command !== 'string' || !Array.isArray(entry.args))
      fail('INVALID_CONFIG', 'The runtime requires its scoped Crossnode MCP configuration.');
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const prefix = '.runtime-gate-' + randomBytes(12).toString('hex');
    const secret = randomBytes(32).toString('hex');
    let gate: RuntimeBridgeGate | undefined;
    const server = createServer((request, response) => {
      if (!gate) {
        response.writeHead(503).end();
        return;
      }
      void gate.receive(request, response).catch(() => {
        if (!response.headersSent) response.writeHead(500);
        response.end();
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Runtime bridge did not listen.');
    gate = new RuntimeBridgeGate(
      server,
      directory,
      prefix,
      'http://127.0.0.1:' + address.port,
      secret,
    );
    try {
      await fs.writeFile(gate.tokenFile, secret, { mode: 0o600, flag: 'wx' });
      await fs.writeFile(gate.catalogSignalFile,'0',{mode:0o600,flag:'wx'});
      await fs.writeFile(
        gate.bridgeConfig,
        JSON.stringify({ endpoint: gate.endpoint, token_file: gate.tokenFile }),
        { mode: 0o600, flag: 'wx' },
      );
      await fs.writeFile(
        gate.mcpConfig,
        JSON.stringify({
          mcpServers: {
            crossnode: {
              command: entry.command,
              args: entry.args,
              env: { ...entry.env, CROSSNODE_BRIDGE_CONFIG: gate.bridgeConfig, CROSSNODE_GATE_WAIT: '1',
                CROSSNODE_TOOL_CATALOG_SIGNAL:gate.catalogSignalFile },
            },
          },
        }),
        { mode: 0o600, flag: 'wx' },
      );
      return gate;
    } catch (error) {
      await gate.close();
      throw error;
    }
  }

  /** Freeze capability bytes before admitting this turn. A durable runtime may
   * rebind only the endpoint file while retaining that same original grant. */
  async activate(mcpConfig: string, signal: AbortSignal, policy: {mode?: 'default'|'plan'; disableTools?:boolean; notifyCatalog?: boolean;
    catalogVersionHash?: string; turnTokenFile?: string;
    catalogHint?: {scope?:unknown;key:string};
    onImageTransfer?: (activity: ImageTransferActivity) => void} = {}): Promise<BridgeClient> {
    if (this.closed || this.active || this.activating || this.unsolicitedCall)
      fail('BUSY', 'This runtime bridge already belongs to a turn or is closed.');
    signal.throwIfAborted();
    this.activating = true;
    const generation = ++this.generation;
    let tokenFile: string | undefined;
    try {
      const mcp = JSON.parse(await fs.readFile(mcpConfig, 'utf8'));
      const filename = mcp?.mcpServers?.crossnode?.env?.CROSSNODE_BRIDGE_CONFIG;
      if (typeof filename !== 'string' || !path.isAbsolute(filename))
        fail('INVALID_CONFIG', 'A scoped bridge configuration is required for this turn.');
      const source = new BridgeClient(JSON.parse(await fs.readFile(filename, 'utf8')));
      const endpoint = await source.endpoint();
      const token = (await fs.readFile(policy.turnTokenFile ?? source.config.token_file, 'utf8')).trim();
      if (token.length < 32) fail('AUTH_REQUIRED', 'Turn capability is missing or invalid.');
      tokenFile = this.tokenFile + '.epoch-' + generation;
      await fs.writeFile(tokenFile, token, { mode: 0o600, flag: 'wx' });
      signal.throwIfAborted();
      if (this.closed || generation !== this.generation)
        fail('CANCELLED', 'Runtime bridge activation was cancelled.');
      const controller = new AbortController();
      const abort = () => controller.abort();
      signal.addEventListener('abort', abort, { once: true });
      const durable = !!source.config.endpoint_file;
      const progress = new ImageTransferActivities(activity => {
        if (this.active === epoch && !controller.signal.aborted) policy.onImageTransfer?.(activity);
      });
      const bridge = new BridgeClient({ ...(durable ? {endpoint_file: source.config.endpoint_file} : {endpoint}),
        token_file: tokenFile }, {durable, onProgress: progress.update});
      const hint = policy.catalogHint;
      const scope = hint && /^sha256:[a-f0-9]{64}$/.test(hint.key) ? parseToolScope(hint.scope) : null;
      const catalogKey = scope && !policy.disableTools
        ? JSON.stringify([hint!.key, scope, policy.mode ?? 'default']) : undefined;
      const epoch: Epoch = {
        scope: scope ?? undefined,
        generation,
        mode: policy.mode,
        disableTools: policy.disableTools,
        catalogKey: catalogKey ?? (policy.catalogVersionHash
          ? JSON.stringify([policy.catalogVersionHash, policy.mode ?? 'default', !!policy.disableTools])
          : undefined),
        catalogAllowed:!policy.disableTools&&policy.mode!=='plan',
        controller,
        bridge,
        tokenFile,
        calls: new Set(),
        detach: () => { signal.removeEventListener('abort', abort); progress.close(); },
      };
      if (!epoch.catalogKey || epoch.catalogKey !== this.catalogCache?.key) this.catalogCache = undefined;
      else epoch.catalog = Promise.resolve(this.catalogCache.catalog);
      const call = bridge.call.bind(bridge);
      bridge.call = async (name, args, options = {}) => {
        if (this.active !== epoch || controller.signal.aborted)
          fail('GRANT_REVOKED', 'The owning runtime turn has ended.');
        if (policy.disableTools || (policy.mode === 'plan' && !planningTools.has(name)))
          fail('SCOPE_DENIED', policy.disableTools ? 'Tools are unavailable during context compaction.' : 'Planning mode allows inspection only. Switch to execution mode to make changes.');
        const pending = call(name, args, {
          ...(options.source ? {source: options.source} : {}),
          ...(options.mediaStage ? {mediaStage: options.mediaStage} : {}),
          ...(options.skipLocalMediaStage ? {skipLocalMediaStage: options.skipLocalMediaStage} : {}),
          ...(options.internalDiscovery ? {internalDiscovery: options.internalDiscovery} : {}),
          signal: AbortSignal.any([controller.signal, ...(options.signal ? [options.signal] : [])]),
        });
        epoch.calls.add(pending);
        try {
          const result = await pending;
          if (this.active === epoch && (name === 'browser_open' || name === 'browser_release' || name === 'swarm_spawn'))
            await this.refreshToolCatalog();
          return result;
        } finally {
          epoch.calls.delete(pending);
        }
      };
      this.active = epoch;
      if (policy.notifyCatalog !== false) {
        // Reuse definitions only after a client actually received this exact
        // catalog. Each invocation still resolves its alias in the new epoch.
        if (this.catalogClientSeen && this.advertisedActive && catalogKey && catalogKey === this.advertisedKey) {
          const tools = this.advertisedTools;
          epoch.catalog = Promise.resolve({tools,byName:new Map(tools.map(item=>[item.definition.name,item])),
            allowedBuiltinTools:this.advertisedBuiltinTools});
          epoch.catalogUnchanged = true;
        } else {
          this.advertisedKey = undefined;
          if (this.catalogClientSeen && !epoch.disableTools) void this.catalog(epoch).catch(() => {});
          await fs.writeFile(this.catalogSignalFile,String(generation),{mode:0o600}).catch(()=>{});
        }
      }
      return bridge;
    } catch (error) {
      if (tokenFile) await fs.unlink(tokenFile).catch(() => {});
      throw error;
    } finally {
      this.activating = false;
    }
  }

  async refreshToolCatalog(): Promise<void> {
    const epoch = this.active;
    if (!epoch || epoch.controller.signal.aborted || epoch.disableTools) return;
    epoch.scope = undefined;
    epoch.catalog = undefined;
    epoch.catalogKey = undefined;
    this.catalogCache = undefined;
    await fs.writeFile(this.catalogSignalFile, epoch.generation + '-' + ++this.refreshSerial, {mode:0o600})
      .catch(() => {});
  }

  async deactivate(): Promise<void> {
    ++this.generation;
    const epoch = this.active;
    this.active = null;
    this.notifyCatalogWaiters();
    // Idle does not remove names from the CLI's execution catalog. A delayed
    // empty list can otherwise overwrite the next turn's refreshed catalog.
    // Calls remain fenced by active epoch, not by discoverable definitions.
    if (!epoch) return;
    this.deactivating++;
    try {
      epoch.detach();
      epoch.controller.abort();
      await Promise.allSettled([...epoch.calls]);
      await fs.unlink(epoch.tokenFile).catch(() => {});
    } finally { this.deactivating--; }
  }

  async waitForInitialCatalog(options: {
    timeoutMs?: number;
    settleMs?: number;
    signal?: AbortSignal;
  } = {}): Promise<'ready' | 'timeout' | 'inactive'> {
    const status = await this.waitForCatalog(options, true);
    if (status === 'inactive' || status === 'timeout') return status;
    return 'ready';
  }

  /**
   * Wait for a previously connected mcp-bridge client to refresh `/v1/tool-catalog` for the
   * active turn epoch when the advertised tool catalog changed (or was previously served while
   * parked). Bounded by `timeoutMs` so a CLI that ignores `notifications/tools/list_changed`
   * degrades gracefully instead of stalling the turn.
   */
  async waitForCatalogRefresh(options: {
    timeoutMs?: number;
    settleMs?: number;
    signal?: AbortSignal;
  } = {}): Promise<'refreshed' | 'unchanged' | 'no_client' | 'timeout' | 'inactive'> {
    return this.waitForCatalog(options, false);
  }

  private async waitForCatalog(
    options: { timeoutMs?: number; settleMs?: number; signal?: AbortSignal },
    initial: boolean,
  ): Promise<'refreshed' | 'unchanged' | 'no_client' | 'timeout' | 'inactive'> {
    const epoch = this.active;
    if (!epoch || epoch.controller.signal.aborted || epoch.disableTools) return 'inactive';
    if (!initial && !this.catalogClientSeen) return 'no_client';
    options.signal?.throwIfAborted();
    if (!initial && epoch.catalogUnchanged) return 'unchanged';
    const settle = async () => {
      const ms = (options.settleMs ?? 20) - (performance.now() - this.catalogServedAt);
      if (ms <= 0 || options.signal?.aborted || epoch.controller.signal.aborted) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        timer.unref();
      });
    };
    if (this.catalogServedGeneration >= epoch.generation) {
      await settle();
      options.signal?.throwIfAborted();
      return this.active === epoch && !epoch.controller.signal.aborted ? 'refreshed' : 'inactive';
    }
    const timeoutMs = options.timeoutMs ?? (initial ? 1500 : 2500);
    let unchanged = false;
    let done = false;
    let wake!: () => void;
    const waitPromise = new Promise<void>((resolve) => {
      wake = () => {
        if (done) return;
        done = true;
        resolve();
      };
    });
    const onAbort = () => wake();
    options.signal?.addEventListener('abort', onAbort, { once: true });
    epoch.controller.signal.addEventListener('abort', onAbort, { once: true });
    const waiter = () => {
      if (
        this.active !== epoch ||
        epoch.controller.signal.aborted ||
        this.catalogServedGeneration >= epoch.generation
      ) {
        wake();
      }
    };
    this.catalogWaiters.add(waiter);
    const timer = setTimeout(wake, timeoutMs);
    timer.unref();
    if (!initial) void this.catalog(epoch)
      .then((next) => {
        if (
          this.active === epoch &&
          !epoch.controller.signal.aborted &&
          this.advertisedActive &&
          this.advertisedSignature === this.catalogSignature(next)
        ) {
          unchanged = true;
          wake();
        }
      })
      .catch(() => {
        /* Let `/v1/tool-catalog` or the timeout resolve naturally. */
      });
    try {
      if (this.catalogServedGeneration >= epoch.generation) wake();
      await waitPromise;
    } finally {
      clearTimeout(timer);
      this.catalogWaiters.delete(waiter);
      options.signal?.removeEventListener('abort', onAbort);
      epoch.controller.signal.removeEventListener('abort', onAbort);
    }
    if (options.signal?.aborted) options.signal.throwIfAborted();
    if (this.active !== epoch || epoch.controller.signal.aborted) return 'inactive';
    if (this.catalogServedGeneration >= epoch.generation) {
      await settle();
      options.signal?.throwIfAborted();
      return this.active === epoch && !epoch.controller.signal.aborted ? 'refreshed' : 'inactive';
    }
    if (unchanged) return 'unchanged';
    return 'timeout';
  }

  private catalogSignature(catalog: ExtensionCatalog): string {
    return JSON.stringify({
      tools: catalog.tools.map((item) => item.definition),
      allowedBuiltinTools: catalog.allowedBuiltinTools ?? null,
    });
  }

  private notifyCatalogWaiters(): void {
    for (const wake of [...this.catalogWaiters]) wake();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.deactivate();
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    for (const filename of [this.mcpConfig, this.bridgeConfig, this.tokenFile,this.catalogSignalFile])
      await fs.unlink(filename).catch(() => {});
  }

  private catalog(epoch:Epoch):Promise<ExtensionCatalog> {
    if(epoch.disableTools)return Promise.resolve({tools:[],byName:new Map(),allowedBuiltinTools:[]});
    if(!epoch.catalog){
      const extensionsPending=epoch.catalogAllowed && epoch.scope?.has_mcp_extensions !== false
        ? readExtensionTools(args=>epoch.bridge.call('extensions_list',args,{signal:epoch.controller.signal,internalDiscovery:true}))
        : Promise.resolve<ExtensionToolAlias[]>([]);
      const scopePending=epoch.scope
        ? Promise.resolve(filterAgentToolNames(epoch.scope,{mode:epoch.mode,disableTools:epoch.disableTools}))
        : epoch.bridge.call('workspace_info',{},{signal:epoch.controller.signal,internalDiscovery:true})
        .then(result=>{
          const data=(result as {data?:{tool_scope?:unknown}} | null)?.data;
          const scope=parseToolScope(data?.tool_scope);
          return scope?filterAgentToolNames(scope,{mode:epoch.mode,disableTools:epoch.disableTools}):undefined;
        })
        .catch(()=>undefined);
      const pending=Promise.all([extensionsPending,scopePending])
        .then(([tools,allowedBuiltinTools])=>({tools,byName:new Map(tools.map(item=>[item.definition.name,item])),allowedBuiltinTools}));
      epoch.catalog=pending;
      void pending.then(catalog => {
        if (this.active === epoch && !epoch.controller.signal.aborted && epoch.catalog === pending &&
            epoch.catalogKey && catalog.allowedBuiltinTools)
          this.catalogCache = { key: epoch.catalogKey, catalog };
      }, () => {});
      void pending.catch(()=>{if(epoch.catalog===pending)epoch.catalog=undefined;});
    }
    return epoch.catalog;
  }

  private async receive(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.setHeader('Content-Type', 'application/json');
    const reject = (status: number, code: string, message: string) => {
      response.writeHead(status).end(JSON.stringify({ ok: false, error: { code, message } }));
    };
    const supplied = request.headers.authorization?.replace(/^Bearer /, '') ?? '';
    const expected = Buffer.from(this.secret);
    const actual = Buffer.from(supplied);
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      reject(401, 'AUTH_REQUIRED', 'Runtime capability is required.');
      return;
    }
    if(request.method==='POST'&&request.url==='/v1/tool-catalog'){
      request.resume();
      this.catalogClientSeen = true;
      const epoch=this.active;
      // Discovery is harmless when parked; it cannot poison a future turn.
      if(!epoch||epoch.controller.signal.aborted){
        // Some clients intentionally display no tools while parked.
        this.advertisedActive=false;
        this.advertisedKey=undefined;
        response.end(JSON.stringify({ok:true,result:{generation:this.generation,active:false,tools:this.advertisedTools.map(item=>item.definition),
          ...(this.advertisedBuiltinTools!==undefined?{allowed_builtin_tools:this.advertisedBuiltinTools}:{})}}));
        return;
      }
      try{
        const pending = this.catalog(epoch);
        let resolved = await pending;
        if (!epoch.disableTools && epoch.catalog !== pending) resolved = await this.catalog(epoch);
        const {tools,allowedBuiltinTools}=resolved;
        if(this.active!==epoch||epoch.controller.signal.aborted)fail('GRANT_REVOKED','Tool discovery belongs to an ended turn.');
        response.end(JSON.stringify({ok:true,result:{generation:epoch.generation,active:true,tools:tools.map(item=>item.definition),
          ...(allowedBuiltinTools!==undefined?{allowed_builtin_tools:allowedBuiltinTools}:{})}}),()=>{
            if(this.active!==epoch || epoch.controller.signal.aborted || !response.writableFinished) return;
            this.advertisedTools=tools;
            this.advertisedBuiltinTools=allowedBuiltinTools;
            this.advertisedActive=true;
            this.advertisedSignature=this.catalogSignature(resolved);
            this.advertisedKey=epoch.catalogKey;
            if(this.catalogServedGeneration<epoch.generation){
              this.catalogServedGeneration=epoch.generation;
              this.catalogServedAt = performance.now();
              this.notifyCatalogWaiters();
            }
          });
      }catch(error){const safe=publicError(error);reject(403,safe.code,safe.message);}
      return;
    }
    if(request.method==='POST'&&request.url==='/v1/tool-scope'){
      request.resume();
      // Read-only active-epoch scope check for bridge diagnostics. Must NOT
      // mutate catalogClientSeen, advertised*, or catalogServedGeneration.
      const epoch=this.active;
      if(!epoch||epoch.controller.signal.aborted){
        response.end(JSON.stringify({ok:true,result:{generation:this.generation,active:false}}));
        return;
      }
      try{
        const resolved=await this.catalog(epoch);
        if(this.active!==epoch||epoch.controller.signal.aborted)fail('GRANT_REVOKED','Tool scope belongs to an ended turn.');
        response.end(JSON.stringify({ok:true,result:{
          generation:epoch.generation,
          active:true,
          tool_names:resolved.tools.map(item=>item.definition.name),
          ...(resolved.allowedBuiltinTools!==undefined?{allowed_builtin_tools:resolved.allowedBuiltinTools}:{}),
        }}));
      }catch(error){const safe=publicError(error);reject(403,safe.code,safe.message);}
      return;
    }
    const parsedReqUrl = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (request.method === 'GET' && parsedReqUrl.pathname === '/v1/media-stream') {
      const epoch = this.active;
      if (!epoch || epoch.controller.signal.aborted) {
        this.unsolicitedCall = true;
        reject(403, 'GRANT_REVOKED', 'No active turn owns this runtime bridge.');
        return;
      }
      const ticket = parsedReqUrl.searchParams.get('ticket') ?? '';
      if (!ticket) {
        reject(400, 'INVALID_REQUEST', 'Missing media stream ticket.');
        return;
      }
      const streamAbort = new AbortController();
      const onAborted = () => streamAbort.abort();
      const onClosed = () => { if (!response.writableFinished) streamAbort.abort(); };
      request.once('aborted', onAborted);
      response.once('close', onClosed);
      const streamSignal = AbortSignal.any([epoch.controller.signal, streamAbort.signal]);
      const streamWork = (async () => {
        try {
          const upstream = await epoch.bridge.openMediaStream(ticket, streamSignal);
          if (!upstream.body) fail('MEDIA_STAGE_FAILED', 'Upstream media stream had no body.');
          response.socket?.setTimeout(60_000);
          const headers: Record<string, string> = {
            'Content-Type': upstream.headers.get('content-type') ?? 'application/octet-stream',
            'Cache-Control': 'no-store',
          };
          const contentLen = upstream.headers.get('content-length');
          if (contentLen) headers['Content-Length'] = contentLen;
          const shaHeader = upstream.headers.get('x-crossnode-media-sha256');
          if (shaHeader) headers['X-Crossnode-Media-Sha256'] = shaHeader;
          response.writeHead(200, headers);
          for await (const rawChunk of upstream.body as AsyncIterable<Uint8Array>) {
            response.socket?.setTimeout(60_000);
            const buf = Buffer.from(rawChunk);
            if (!response.write(buf)) {
              await new Promise<void>((resolve) => response.once('drain', resolve));
            }
          }
          response.end();
        } catch (error) {
          if (!response.headersSent) {
            const safe = publicError(error);
            reject(403, safe.code, safe.message);
          } else if (!response.destroyed) {
            response.destroy();
          }
        } finally {
          request.off('aborted', onAborted);
          response.off('close', onClosed);
        }
      })();
      epoch.calls.add(streamWork);
      try {
        await streamWork;
      } finally {
        epoch.calls.delete(streamWork);
      }
      return;
    }
    const aliasCall=request.url==='/v1/extension-tool';
    const aliasCheck=request.url==='/v1/tool-alias';
    if (request.method !== 'POST' || (request.url !== '/v1/invoke'&&!aliasCall&&!aliasCheck)) {
      reject(404, 'NOT_FOUND', 'Unknown runtime bridge route.');
      return;
    }
    // Capture before reading the request body. A slow old request must never acquire a new turn.
    const epoch = this.active;
    if (!epoch || epoch.controller.signal.aborted) {
      // Like tools/list, this read-only check cannot poison a parked CLI.
      if(!aliasCheck)this.unsolicitedCall = true;
      reject(403, 'GRANT_REVOKED', 'No active turn owns this runtime bridge.');
      return;
    }
    // A native tool cancellation closes only this local HTTP response. Stop
    // downloading its cached result without ending the turn or other tools.
    const requestAbort = new AbortController();
    const abortRequest = () => requestAbort.abort();
    const responseClosed = () => { if (!response.writableFinished) abortRequest(); };
    request.once('aborted', abortRequest);
    response.once('close', responseClosed);
    const requestSignal = AbortSignal.any([epoch.controller.signal, requestAbort.signal]);
    const work = (async () => {
      const abort = () => request.destroy(new Error('The owning runtime turn ended.'));
      epoch.controller.signal.addEventListener('abort', abort, { once: true });
      try {
        let size = 0;
        const chunks: Buffer[] = [];
        for await (const chunk of request) {
          const bytes = Buffer.from(chunk);
          size += bytes.length;
          if (size > 4 * 1024 * 1024) {
            reject(413, 'INVALID_REQUEST', 'Runtime tool request exceeded its limit.');
            return;
          }
          chunks.push(bytes);
        }
        if (this.active !== epoch || epoch.controller.signal.aborted)
          fail('GRANT_REVOKED', 'The owning turn has ended.');
        requestSignal.throwIfAborted();
        let payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if(aliasCheck){
          if(!payload||typeof payload.name!=='string')fail('INVALID_INPUT','Expected an exact tool alias.');
          const item=(await this.catalog(epoch)).byName.get(payload.name);
          if(this.active!==epoch||epoch.controller.signal.aborted)fail('GRANT_REVOKED','Tool validation belongs to an ended turn.');
          if(!item)fail('SCOPE_DENIED','This exact tool definition is not authorized in the current turn.');
          // Alias includes the extension definition and schema digest. Return
          // only its current turn, never the complete schema catalog per call.
          response.end(JSON.stringify({ok:true,result:{generation:epoch.generation,active:true,name:item.definition.name}}));
          return;
        }
        if(aliasCall){
          if(payload.generation!==epoch.generation)fail('GRANT_REVOKED','The tool definition belongs to a previous turn; refresh the tool list.');
          const item=(await this.catalog(epoch)).byName.get(payload.name);
          if(!item)fail('SCOPE_DENIED','This extension tool is not available to the current turn.');
          const input=payload.arguments;
          if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(key=>!['arguments','idempotency_key'].includes(key)))
            fail('INVALID_INPUT','Expected arguments and idempotency_key.');
          payload={protocol_version:PROTOCOL_VERSION,...(payload.source===undefined?{}:{source:payload.source}),tool:'mcp_call',arguments:{extension_id:item.extension_id,tool:item.tool,
            arguments:input.arguments,idempotency_key:input.idempotency_key}};
        }
        if (payload.protocol_version !== PROTOCOL_VERSION || !toolNames.includes(payload.tool))
          fail('INVALID_REQUEST', 'Unknown runtime tool request.');
        const name = payload.tool as ToolName;
        const args = toolSchemas[name].parse(payload.arguments);
        const source = payload.source === undefined ? undefined : nativeAgentSourceSchema.parse(payload.source);
        // This is a stable, same-process loopback gate, unlike the replaceable
        // SSH tunnel behind it. Flush harmless JSON whitespace while waiting so
        // HTTP body/headers idle limits do not end a legitimate pending call.
        response.writeHead(200);
        response.write(' ');
        const heartbeat = setInterval(() => { if (!response.destroyed) response.write(' '); }, 10000);
        const mediaStage = request.headers['x-crossnode-media-stage'] === '1';
        const internalDiscovery = request.headers['x-crossnode-internal-discovery'] === '1';
        try {
          const result = await epoch.bridge.call(name, args, {
            signal: requestSignal,
            ...(source ? {source} : {}),
            ...(mediaStage ? {mediaStage: true, skipLocalMediaStage: true} : {}),
            ...(internalDiscovery ? {internalDiscovery: true} : {}),
          });
          if (this.active !== epoch || epoch.controller.signal.aborted)
            fail('GRANT_REVOKED', 'The owning turn has ended.');
          response.end(JSON.stringify({ ok: true, result }));
        } catch (error) {
          if (!response.destroyed) response.end(JSON.stringify({ ok: false, error: publicError(error) }));
        } finally { clearInterval(heartbeat); }
      } catch (error) {
        if (!response.destroyed) {
          const safe = publicError(error);
          reject(403, safe.code, safe.message);
        }
      } finally {
        epoch.controller.signal.removeEventListener('abort', abort);
        request.off('aborted', abortRequest);
        response.off('close', responseClosed);
      }
    })();
    epoch.calls.add(work);
    try {
      await work;
    } finally {
      epoch.calls.delete(work);
    }
  }
}
