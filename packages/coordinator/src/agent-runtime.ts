import path from 'node:path';
import * as fs from 'node:fs/promises';
import { readRemoteBundleText } from '../../platform/src/protected-runtime.ts';
import type { ClientChannel } from 'ssh2';
import { agentProfileSchema } from '../../agent-host/src/profile.ts';
import type { AgentProfileRecord } from '../../agent-host/src/profile.ts';
import {
  diagnoseLocalAgent,
  checkNativeExecutable,
  nativeDiagnosticResultSchema,
  nativeDiagnosticReasonSchema,
  unavailableNativeDiagnostic,
} from '../../agent-host/src/native-diagnostics.ts';
import type { NativeDiagnosticResult } from '../../agent-host/src/native-diagnostics.ts';
import {
  agentEnvironment, catalogProfileRuntimeFields, runtimeSettings, runtimeSettingsSchema,
} from '../../agent-host/src/runtime-settings.ts';
import { nativeAgentEnvironment } from '../../agent-host/src/native-config.ts';
import { dshNativeResolutionOptions } from '../../agent-host/src/dsh-native.ts';
import { resolveAgentExecutable } from '../../agent-host/src/quota-executable.ts';
import type { ExecutableResolutionOptions } from '../../agent-host/src/quota-executable.ts';
import { inferenceIndependentBinding } from '../../agent-host/src/inference-options.ts';
import { fail, CrossnodeError } from '../../contracts/src/index.ts';
import { canonical, hash } from '../../p0-host/src/hash.ts';
import { Nodes, nodeRuntimeHash, sameRemoteExecutionUser, shellQuote, remoteCommand } from './nodes.ts';
import { alignSavedCodexPin, type ResumeCompatibility } from './runtime-compatibility.ts';
import { managedAgentInstallation } from '../../agent-host/src/agent-executable-update.ts';
import {
  providerCapabilities,
  providerSupportsPlatform,
  resolveRemoteProviderExecutable,
} from './provider-capabilities.ts';

/** Read-only launch preview. Does not inspect credentials, launch a model, or alter native settings. */
export function previewAgentProfile(
  profile: AgentProfileRecord,
  nodes: Nodes,
  options: { resolveExecutable?: boolean } = {},
) {
  if (profile.archived_at)
    fail('AGENT_PROFILE_ARCHIVED', 'Archived Agent profiles cannot start new sessions.');
  const node = profile.node_id === 'local' ? null : nodes.config(profile.node_id);
  const caps = providerCapabilities(profile.provider);
  const targetPlatform = node ? (node.remote_platform ?? 'linux') : process.platform;
  if (!providerSupportsPlatform(profile.provider, targetPlatform))
    fail('AGENT_PLATFORM_UNSUPPORTED', 'This Agent is not supported on the selected runtime node platform.');
  const executable =
    (options.resolveExecutable === false ? profile.executable : resolveAgentExecutable(profile)) ??
    resolveRemoteProviderExecutable(profile.provider, node);
  const absoluteOnNode = (value: string) => node
    ? node.remote_platform === 'windows' ? /^[A-Za-z]:[\\/]/.test(value) && path.win32.isAbsolute(value) : path.posix.isAbsolute(value)
    : path.isAbsolute(value);
  if (!executable || !absoluteOnNode(executable))
    fail('INVALID_CONFIG', 'Configure an absolute Agent executable on the selected runtime node.');
  if (node?.remote_platform === 'windows' && /\.(?:cmd|bat|ps1)$/i.test(executable))
    fail('INVALID_CONFIG', 'Windows command wrappers cannot be launched directly. Discover the Agent to resolve its Node executable and verified JavaScript entry.');
  if (
    profile.dsh &&
    !absoluteOnNode(profile.dsh.home)
  )
    fail('INVALID_CONFIG', 'DSH home must be an absolute directory on its runtime node.');
  const nativePath =
    profile.native_config?.kind === 'codex'
      ? profile.native_config.home
      : profile.native_config?.kind === 'claude'
        ? profile.native_config.config_dir
        : profile.native_config?.kind === 'dsh'
          ? (profile.native_config.provider_file ?? profile.native_config.home)
          : profile.native_config?.kind === 'antigravity'
            ? profile.native_config.gemini_dir
            : profile.native_config?.kind === 'minimax'
              ? profile.native_config.data_dir
              : profile.native_config?.kind === 'zcode'
                ? profile.native_config.data_dir
                : profile.native_config?.kind === 'grok'
                  ? profile.native_config.grok_home
                  : undefined;
  if (nativePath && !absoluteOnNode(nativePath))
    fail(
      'INVALID_CONFIG',
      'Native configuration references must be absolute on their runtime node.',
    );
  const runtime = runtimeSettings(profile);
  const binding = {
    provider: profile.provider,
    node_id: profile.node_id,
    node_runtime_hash: node ? nodeRuntimeHash(node) : null,
    executable,
    executable_args: profile.executable_args,
    model: profile.model ?? null,
    runtime,
  };
  return {
    profile_id: profile.id,
    profile_revision: profile.revision,
    ...binding,
    runtime_hash: hash(canonical(binding)),
    configuration_applies_to: 'new_session' as const,
    running_sessions_changed: false,
    project_execution: 'selected_project_host' as const,
    authentication: {
      mode: 'runtime_native_login_or_explicit_environment' as const,
      status: 'not_checked' as const,
    },
    tool_policy: {
      project_tools: 'crossnode_only' as const,
      native_project_shell: false,
      native_project_files: false,
      extra_mcp: false,
      native_skills: false,
      native_extra_mcp: false,
      managed_extensions: 'owner_bound_session' as const,
    },
    capabilities: caps,
    support: {
      tools: 'adapter_implemented' as const,
      image_tool_results: 'adapter_implemented_model_unverified' as const,
      native_web_search: caps.native_web_search,
      model_verified: false,
      os_sandbox: false,
      dsh_restrictions: [...caps.dsh_restrictions],
    },
  };
}
export type AgentRuntimeSnapshot = ReturnType<typeof previewAgentProfile> & {
  resume_compatibility?: ResumeCompatibility;
};

/** Reconstruct the exact launch binding, including keys omitted by JSON persistence. */
function verifiedRuntimeBinding(snapshot: AgentRuntimeSnapshot) {
  const { swarm, auto_compact } = runtimeSettingsSchema.parse(snapshot.runtime);
  const profile = agentProfileSchema.parse({
    ...catalogProfileRuntimeFields(snapshot.runtime),
    id: snapshot.profile_id,
    name: 'Recorded runtime',
    provider: snapshot.provider,
    node_id: snapshot.node_id,
    executable: snapshot.executable,
    executable_args: snapshot.executable_args,
    model: snapshot.model ?? undefined,
  });
  const runtime = runtimeSettings(profile);
  if (swarm) runtime.swarm = swarm;
  if (auto_compact) runtime.auto_compact = auto_compact;
  const binding = {
    provider: snapshot.provider,
    node_id: snapshot.node_id,
    node_runtime_hash: snapshot.node_runtime_hash,
    executable: snapshot.executable,
    executable_args: snapshot.executable_args,
    model: snapshot.model,
    runtime,
  };
  return hash(canonical(binding)) === snapshot.runtime_hash ? binding : null;
}

/** A resident worker may update only these two inference choices. Persisted
 * runtime hashes remain exact; this separate key never authorizes a resume. */
export function claudeLiveRuntimeHash(snapshot: AgentRuntimeSnapshot): string | undefined {
  if (snapshot.provider !== 'claude') return undefined;
  return liveInferenceRuntimeHash(snapshot);
}

export function codexLiveRuntimeHash(snapshot: AgentRuntimeSnapshot): string | undefined {
  if (snapshot.provider !== 'codex') return undefined;
  return liveInferenceRuntimeHash(snapshot);
}

export function antigravityLiveRuntimeHash(snapshot: AgentRuntimeSnapshot): string | undefined {
  if (snapshot.provider !== 'antigravity') return undefined;
  return liveInferenceRuntimeHash(snapshot);
}

export function minimaxLiveRuntimeHash(snapshot: AgentRuntimeSnapshot): string | undefined {
  if (snapshot.provider !== 'minimax') return undefined;
  return liveInferenceRuntimeHash(snapshot);
}

export function zcodeLiveRuntimeHash(snapshot: AgentRuntimeSnapshot): string | undefined {
  if (snapshot.provider !== 'zcode') return undefined;
  return liveInferenceRuntimeHash(snapshot);
}

export function grokLiveRuntimeHash(snapshot: AgentRuntimeSnapshot): string | undefined {
  if (snapshot.provider !== 'grok') return undefined;
  return liveInferenceRuntimeHash(snapshot);
}

function liveInferenceRuntimeHash(snapshot: AgentRuntimeSnapshot): string | undefined {
  try {
    const verified = verifiedRuntimeBinding(snapshot);
    if (!verified) return undefined;
    const { model: _model, ...binding } = verified;
    const { reasoning_effort: _effort, subagent_policy: _subagentPolicy, ...runtime } = binding.runtime;
    return hash(canonical({ ...binding, profile_id: snapshot.profile_id, runtime }));
  } catch { return undefined; }
}

/** A removed managed executable is the only extra resume exception; history stays unchanged. */
export function sameRuntimeAfterCodexUpdate(
  previous: AgentRuntimeSnapshot | null | undefined,
  current: AgentRuntimeSnapshot | null | undefined,
  allowInferenceChange = false,
  options: ExecutableResolutionOptions = {},
) {
  if (!previous || !current || previous.profile_id !== current.profile_id) return false;
  if (previous.executable === current.executable) return false;
  const recovered = resolveAgentExecutable(previous, options);
  if (recovered === previous.executable || recovered !== current.executable) return false;
  try {
    const before = verifiedRuntimeBinding(previous);
    const after = verifiedRuntimeBinding(current);
    if (!before || !after) return false;
    alignSavedCodexPin(previous, current, before.runtime, after.runtime);
    delete before.runtime.auto_compact;
    delete after.runtime.auto_compact;
    const normalized = { ...before, executable: recovered };
    return allowInferenceChange
      ? canonical(inferenceIndependentBinding(normalized)) ===
          canonical(inferenceIndependentBinding(after))
      : canonical(normalized) === canonical(after);
  } catch {
    return false;
  }
}

/** Read-only native diagnostic: no inference, credential refresh, native file changes or project tools. */
export async function diagnoseAgentProfile(profile: AgentProfileRecord, nodes: Nodes, signal?: AbortSignal) {
  const preview = previewAgentProfile(profile, nodes);
  const {
    revision: _revision,
    created_at: _createdAt,
    updated_at: _updatedAt,
    archived_at: _archivedAt,
    ...input
  } = profile;
  const resolved = agentProfileSchema.parse({ ...input, executable: preview.executable });
  const node = profile.node_id === 'local' ? null : nodes.config(profile.node_id);
  const wrap = (result: NativeDiagnosticResult) => ({
    ...result,
    profile_id: profile.id,
    profile_revision: profile.revision,
    runtime_hash: preview.runtime_hash,
    node_id: profile.node_id,
    requested_execution_user: node ? (node.execution_user ?? node.username) : null,
    execution_user_matches_request:
      node && result.execution.checked
        ? sameRemoteExecutionUser(result.execution.actual_user, node.execution_user ?? node.username, node.remote_platform)
        : null,
    remote_verified: node !== null && result.execution.checked,
  });
  if (signal?.aborted) return wrap(unavailableNativeDiagnostic(resolved, 'DIAGNOSTIC_RUNNER_UNAVAILABLE'));
  if (!node) return wrap(await diagnoseLocalAgent(resolved));
  try {
    await nodes.ensureConnected(profile.node_id, signal);
  } catch (error) {
    const reason = nativeDiagnosticReasonSchema.safeParse(
      error instanceof CrossnodeError ? error.code : undefined,
    );
    return wrap(
      unavailableNativeDiagnostic(resolved, reason.success ? reason.data : 'SSH_CONNECT_FAILED'),
    );
  }
  let bundle: string;
  try {
    bundle = await readRemoteBundleText(
      'crossnode-agent-diagnostics.mjs',
      new URL('../../../dist/remote/crossnode-agent-diagnostics.mjs', import.meta.url),
    );
    signal?.throwIfAborted();
    if (Buffer.byteLength(bundle) > 4 * 1024 * 1024) throw new Error('Bundle exceeds limit.');
  } catch {
    return wrap(unavailableNativeDiagnostic(resolved, 'DIAGNOSTIC_RUNNER_UNAVAILABLE'));
  }
  // Execute the reviewed bundle from stdin. No remote state/config file or secret is created.
  const command = remoteCommand(node, [
    '--input-type=module',
    '-',
    '--profile-base64',
    Buffer.from(JSON.stringify(resolved)).toString('base64'),
  ]);
  const report = await new Promise<NativeDiagnosticResult>((resolve) => {
    const chunks: Buffer[] = [];
    let channel: ClientChannel | undefined;
    let settled = false;
    let total = 0;
    const finish = (result: NativeDiagnosticResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const error = (reason: NativeDiagnosticResult['executable']['reason']) => {
      finish(unavailableNativeDiagnostic(resolved, reason));
      channel?.close();
    };
    const onAbort = () => error('DIAGNOSTIC_RUNNER_UNAVAILABLE');
    const timer = setTimeout(() => error('DIAGNOSTIC_TIMEOUT'), 25000);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
      return;
    }
    void nodes.exec(profile.node_id, command, { signal }).then(
      (stream) => {
        channel = stream;
        if (settled) {
          stream.close();
          return;
        }
        stream.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > 65536) error('DIAGNOSTIC_OUTPUT_INVALID');
          else chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        stream.stderr.resume();
        stream.once('error', () => error('DIAGNOSTIC_RUNNER_UNAVAILABLE'));
        stream.once('close', (code: number | null) => {
          if (settled) return;
          if (code !== 0) {
            error('DIAGNOSTIC_RUNNER_UNAVAILABLE');
            return;
          }
          try {
            finish(nativeDiagnosticResultSchema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
          } catch {
            error('DIAGNOSTIC_OUTPUT_INVALID');
          }
        });
        stream.end(bundle);
      },
      () => error('DIAGNOSTIC_RUNNER_UNAVAILABLE'),
    );
  });
  return wrap(report);
}
export type AgentDiagnosticReport = Awaited<ReturnType<typeof diagnoseAgentProfile>>;

function versionOf(output: string) {
  // Return a version token, not arbitrary CLI output which may contain account information.
  return output.match(/\b\d{1,4}\.\d{1,4}\.\d{1,4}(?:[-+][A-Za-z0-9.-]{1,60})?\b/)?.[0] ?? null;
}

/** Bounded --version check; account access and real model/tool calls remain explicitly unverified. */
export async function probeAgentProfile(
  profile: AgentProfileRecord,
  nodes: Nodes,
  timeoutMs = 10000,
  signal?: AbortSignal,
) {
  const preview = previewAgentProfile(profile, nodes);
  const base = {
    profile_id: profile.id,
    profile_revision: profile.revision,
    runtime_hash: preview.runtime_hash,
    checked_at: new Date().toISOString(),
    model_called: false,
    authentication: 'not_checked' as const,
    tool_roundtrip_verified: false,
    image_model_verified: false,
    environment_checked: profile.node_id === 'local',
  };
  if (profile.node_id === 'local') {
    let environment: NodeJS.ProcessEnv;
    let nativeResolved = false;
    try {
      environment =
        profile.native_config?.kind === 'dsh'
          ? await nativeAgentEnvironment(
              'dsh',
              runtimeSettings(profile),
              process.env,
              dshNativeResolutionOptions(preview),
            )
          : profile.provider === 'minimax'
            ? {
                ...agentEnvironment(profile.environment_keys),
                ...(profile.native_config?.kind === 'minimax' && profile.native_config.data_dir
                  ? { MINIMAX_DATA_DIR: profile.native_config.data_dir }
                  : {}),
                MCODE_DISABLE_TELEMETRY: '1',
                DO_NOT_TRACK: '1',
              }
            : profile.provider === 'zcode'
              ? {
                  ...agentEnvironment(profile.environment_keys),
                  ...(profile.native_config?.kind === 'zcode' && profile.native_config.data_dir
                    ? { ZCODE_DATA_BASE_DIR: profile.native_config.data_dir }
                    : {}),
                  DO_NOT_TRACK: '1',
                }
              : profile.provider === 'grok'
                ? {
                    ...agentEnvironment(profile.environment_keys),
                    ...(profile.native_config?.kind === 'grok' && profile.native_config.grok_home
                      ? { GROK_HOME: profile.native_config.grok_home }
                      : {}),
                  }
                : agentEnvironment(profile.environment_keys);
      nativeResolved = profile.native_config?.kind === 'dsh';
    } catch {
      environment = {};
    }
    const missing = nativeResolved
      ? []
      : profile.environment_keys.filter((key) => environment[key] === undefined);
    if (missing.length)
      return {
        ...base,
        available: false,
        version: null,
        reason: 'ENVIRONMENT_UNAVAILABLE',
        missing_environment_keys: missing,
      };
    const {
      revision: _revision,
      created_at: _created,
      updated_at: _updated,
      archived_at: _archived,
      ...definition
    } = profile;
    const result = await checkNativeExecutable(
      agentProfileSchema.parse({ ...definition, executable: preview.executable }),
      { environment, timeoutMs, signal },
    );
    return { ...base, ...result, missing_environment_keys: [] };
  }
  try {
    await nodes.ensureConnected(profile.node_id, signal);
  } catch (error) {
    return {
      ...base,
      available: false,
      version: null,
      reason: error instanceof CrossnodeError ? error.code : 'SSH_CONNECT_FAILED',
      missing_environment_keys: [],
    };
  }
  const node = nodes.config(profile.node_id);
  let command = node.remote_platform === 'windows'
    ? remoteCommand(node, ['-e', `const cp=require('node:child_process');const p=${JSON.stringify(preview.executable)};const a=${JSON.stringify([...preview.executable_args, '--version'])};const r=cp.spawnSync(p,a,{stdio:'inherit',windowsHide:true,shell:false});process.exit(r.status===null?1:r.status);`])
    : 'exec ' +
    (node.execution_user && node.execution_user !== node.username
      ? 'runuser -u ' + shellQuote(node.execution_user) + ' -- '
      : '') +
    (profile.provider === 'antigravity'
      ? 'env AGY_CLI_DISABLE_AUTO_UPDATE=true '
      : profile.provider === 'minimax'
        ? 'env MCODE_DISABLE_TELEMETRY=1 DO_NOT_TRACK=1 '
        : profile.provider === 'zcode'
          ? 'env DO_NOT_TRACK=1 '
          : '') +
    [preview.executable, ...preview.executable_args, '--version'].map(shellQuote).join(' ');
  let probeBundle: string | undefined;
  if (
    !preview.executable_args.length &&
    managedAgentInstallation(profile.provider, preview.executable)?.version
  ) {
    try {
      probeBundle = await readRemoteBundleText(
        'crossnode-agent-version.mjs',
        new URL('../../../dist/remote/crossnode-agent-version.mjs', import.meta.url),
      );
      if (Buffer.byteLength(probeBundle) > 64 * 1024)
        throw new Error('Probe bundle exceeds limit.');
      command = remoteCommand(node, [
        '--input-type=module',
        '-',
        '--executable-base64',
        Buffer.from(
          JSON.stringify({
            provider: profile.provider,
            executable: preview.executable,
            executable_args: preview.executable_args,
          }),
        ).toString('base64'),
      ]);
    } catch {
      return {
        ...base,
        available: false,
        version: null,
        reason: 'DIAGNOSTIC_RUNNER_UNAVAILABLE',
        missing_environment_keys: [],
      };
    }
  }
  let channel: ClientChannel | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  return await new Promise<
    typeof base & {
      available: boolean;
      version: string | null;
      reason: string | null;
      missing_environment_keys: string[];
    }
  >((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const finish = (ok: boolean, reason: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      const version = ok ? versionOf(Buffer.concat(chunks).toString('utf8')) : null;
      resolve({
        ...base,
        available: ok && !!version,
        version,
        reason: ok ? (version ? null : 'VERSION_UNRECOGNIZED') : reason,
        missing_environment_keys: [],
      });
    };
    const abort = () => {
      finish(false, 'EXECUTABLE_CHECK_CANCELLED');
      channel?.close();
    };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) {
      abort();
      return;
    }
    timer = setTimeout(() => {
      finish(false, 'EXECUTABLE_CHECK_TIMEOUT');
      channel?.close();
    }, timeoutMs);
    void nodes.exec(profile.node_id, command).then(
      (stream) => {
        channel = stream;
        if (settled) {
          stream.close();
          return;
        }
        stream.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > 16384) {
            finish(false, 'OUTPUT_LIMIT');
            stream.close();
          } else chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        stream.stderr.resume();
        stream.once('error', () => finish(false, 'EXECUTABLE_CHECK_FAILED'));
        stream.once('close', (code: number | null) =>
          finish(code === 0, 'EXECUTABLE_CHECK_FAILED'),
        );
        if (probeBundle !== undefined) stream.end(probeBundle);
      },
      () => finish(false, 'EXECUTABLE_CHECK_FAILED'),
    );
  });
}

/** Resolve existing ancestors too, so a not-yet-created state directory cannot hide behind a junction. */
export async function prospectiveDirectory(input: string): Promise<string> {
  const absolute = path.resolve(input);
  let candidate = absolute;
  const suffix: string[] = [];
  for (;;) {
    try {
      return path.join(await fs.realpath(candidate), ...suffix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = path.dirname(candidate);
      if (parent === candidate) throw error;
      suffix.unshift(path.basename(candidate));
      candidate = parent;
    }
  }
}
