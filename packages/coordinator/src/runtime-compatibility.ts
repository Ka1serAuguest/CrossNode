import path from 'node:path';
import { z } from 'zod';
import { executionHome } from '../../agent-host/src/native-config.ts';
import { savedCodexInstallationChange } from '../../agent-host/src/quota-executable.ts';
import { agentProfileSchema, defaultAntigravityAppDataDir } from '../../agent-host/src/profile.ts';
import { catalogProfileRuntimeFields, runtimeSettings, runtimeSettingsSchema } from '../../agent-host/src/runtime-settings.ts';
import {
  dshResumeEvidenceSchema,
  dshResumeSnapshotHash,
} from '../../agent-host/src/dsh-resume-compatibility.ts';
import type { DshResumeEvidence } from '../../agent-host/src/dsh-resume-compatibility.ts';
import { canonical, hash } from '../../p0-host/src/hash.ts';
import type { AgentRuntimeSnapshot } from './agent-runtime.ts';
import { nodeRuntimeHash, nodeRuntimeMatches } from './nodes.ts';
import type { NodeConfig } from './nodes.ts';
import { managedAgentInstallation } from '../../agent-host/src/agent-executable-update.ts';

/** Version the semantic contract, separately from historical exact runtime hashes. */
export const resumeCompatibilitySchema = z
  .object({
    version: z.literal(1),
    binding_hash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    dsh: dshResumeEvidenceSchema.optional(),
  })
  .strict();
export type ResumeCompatibility = z.infer<typeof resumeCompatibilitySchema>;
export type RuntimeCompatibilitySnapshot = AgentRuntimeSnapshot & {
  resume_compatibility?: ResumeCompatibility;
};
export interface RuntimeCompatibilityResult {
  compatible: boolean;
  reason:
    | 'COMPATIBLE'
    | 'RUNTIME_CHANGED'
    | 'DSH_EVIDENCE_REQUIRED'
    | 'INVALID_RUNTIME_SNAPSHOT'
    | 'UNSUPPORTED_COMPATIBILITY_VERSION'
    | 'INVALID_DSH_EVIDENCE';
  changed_fields: string[];
}
export interface RuntimeCompatibilityOptions {
  allowInferenceChange?: boolean;
  /** An explicit Owner route selection, distinct from inherited inference defaults. */
  allowProviderChange?: boolean;
  dshEvidence?: { previous: DshResumeEvidence; current: DshResumeEvidence };
  nodes?: { previous: unknown; current: NodeConfig; allowHostKeyRotation?: boolean };
}

type ObjectValue = Record<string, unknown>;
const json = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const object = (value: unknown): value is ObjectValue =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const runtimeFieldsV1 = new Set([
  'web_search',
  'reasoning_effort',
  'subagent_policy',
  'max_turns',
  'environment_keys',
  'native_config',
  'model_provider',
  'dsh',
  'swarm',
  'auto_compact',
]);

/** Defaults are explicit migrations. New execution fields must be reviewed here, never stripped. */
function binding(snapshot: AgentRuntimeSnapshot) {
  if (!object(snapshot) || !object(snapshot.runtime)) throw new Error('INVALID_RUNTIME_SNAPSHOT');
  if (Object.keys(snapshot.runtime).some((field) => !runtimeFieldsV1.has(field)))
    throw new Error('UNSUPPORTED_COMPATIBILITY_VERSION');
  // Both schemas are strict, including nested native configuration and DSH settings.
  // This prevents a future runtime field being silently ignored by an older application.
  const runtime = runtimeSettingsSchema.parse(snapshot.runtime);
  const profile = agentProfileSchema.parse({
    ...catalogProfileRuntimeFields(runtime),
    id: snapshot.profile_id,
    name: 'Runtime compatibility',
    provider: snapshot.provider,
    node_id: snapshot.node_id,
    executable: snapshot.executable,
    executable_args: snapshot.executable_args,
    model: snapshot.model ?? undefined,
  });
  if (
    typeof snapshot.executable !== 'string' ||
    !snapshot.executable ||
    (snapshot.node_id !== 'local' &&
      !/^sha256:[a-f0-9]{64}$/.test(snapshot.node_runtime_hash ?? ''))
  )
    throw new Error('INVALID_RUNTIME_SNAPSHOT');
  if (snapshot.node_id === 'local' && snapshot.node_runtime_hash != null)
    throw new Error('INVALID_RUNTIME_SNAPSHOT');
  const normalizedRuntime = json(runtimeSettings(profile));
  // Reference order has no execution meaning. Names and values themselves stay exact.
  normalizedRuntime.environment_keys = [...normalizedRuntime.environment_keys].sort();
  if (normalizedRuntime.native_config?.kind === 'dsh' && normalizedRuntime.native_config.home)
    normalizedRuntime.native_config.profile ??= 'web';
  if (profile.provider === 'dsh')
    normalizedRuntime.model_provider ??=
      normalizedRuntime.native_config?.kind === 'dsh'
        ? normalizedRuntime.native_config.provider
        : normalizedRuntime.dsh?.provider;
  return json({
    profile_id: snapshot.profile_id,
    provider: snapshot.provider,
    node_id: snapshot.node_id,
    node_runtime_hash: snapshot.node_runtime_hash ?? null,
    executable: snapshot.executable,
    executable_args: profile.executable_args,
    model: snapshot.model ?? null,
    runtime: normalizedRuntime,
  });
}

function exactHashMatches(snapshot: AgentRuntimeSnapshot) {
  const exact = {
    provider: snapshot.provider,
    node_id: snapshot.node_id,
    node_runtime_hash: snapshot.node_runtime_hash,
    executable: snapshot.executable,
    executable_args: snapshot.executable_args,
    model: snapshot.model,
    runtime: snapshot.runtime,
  };
  if (hash(canonical(exact)) === snapshot.runtime_hash) return true;
  // JSON drops undefined optional keys. Recreate the exact keys emitted by the legacy
  // runtimeSettings() implementation before comparing its historical hash.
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
  const legacyRuntime = {
    web_search: profile.web_search,
    reasoning_effort: profile.reasoning_effort,
    max_turns: profile.max_turns,
    environment_keys: profile.environment_keys,
    dsh: profile.dsh,
    ...(profile.native_config === undefined ? {} : { native_config: profile.native_config }),
    ...(profile.model_provider === undefined ? {} : { model_provider: profile.model_provider }),
    ...(profile.subagent_policy === undefined ? {} : { subagent_policy: profile.subagent_policy }),
    ...(snapshot.runtime.auto_compact === undefined ? {} : { auto_compact: snapshot.runtime.auto_compact }),
    ...(snapshot.runtime.swarm === undefined ? {} : { swarm: snapshot.runtime.swarm }),
  };
  return hash(canonical({ ...exact, runtime: legacyRuntime })) === snapshot.runtime_hash;
}

function selectedRoute(snapshot: AgentRuntimeSnapshot) {
  return (
    snapshot.runtime.model_provider ??
    (snapshot.runtime.native_config?.kind === 'dsh'
      ? snapshot.runtime.native_config.provider
      : snapshot.runtime.dsh?.provider)
  );
}

/** Selecting another DSH model route preserves native history, not account identity. */
export function explicitDshProviderChange(
  previous: AgentRuntimeSnapshot | null | undefined,
  current: AgentRuntimeSnapshot | null | undefined,
  requestedRoute: unknown,
): boolean {
  return previous?.provider === 'dsh' && current?.provider === 'dsh' &&
    previous.runtime.native_config?.kind === 'dsh' && current.runtime.native_config?.kind === 'dsh' &&
    typeof requestedRoute === 'string' && requestedRoute.length > 0 &&
    requestedRoute === selectedRoute(current) && selectedRoute(previous) !== selectedRoute(current);
}

function evidenceFor(snapshot: AgentRuntimeSnapshot, evidence: unknown): DshResumeEvidence {
  const parsed = dshResumeEvidenceSchema.parse(evidence);
  if (snapshot.provider !== 'dsh' || parsed.snapshot_hash !== dshResumeSnapshotHash(snapshot))
    throw new Error('INVALID_DSH_EVIDENCE');
  const route = selectedRoute(snapshot);
  if (
    parsed.route !== route ||
    (snapshot.model && parsed.model !== snapshot.model) ||
    (snapshot.runtime.reasoning_effort !== undefined &&
      parsed.reasoning_effort !== snapshot.runtime.reasoning_effort)
  )
    throw new Error('INVALID_DSH_EVIDENCE');
  const allowedKeys = new Set(snapshot.runtime.environment_keys ?? []);
  if (parsed.effective_environment_keys.some((key) => !allowedKeys.has(key)))
    throw new Error('INVALID_DSH_EVIDENCE');
  return parsed;
}

function contractBinding(snapshot: AgentRuntimeSnapshot, evidence?: DshResumeEvidence) {
  const value = binding(snapshot);
  if (!evidence) return value;
  const checked = evidenceFor(snapshot, evidence);
  if (value.runtime.native_config?.kind !== 'dsh') throw new Error('INVALID_DSH_EVIDENCE');
  const {
    provider_sha256: _providerPin,
    catalog_sha256: _catalogPin,
    ...reference
  } = value.runtime.native_config;
  return {
    ...value,
    runtime: {
      ...value.runtime,
      native_config: reference,
      environment_keys: [...checked.effective_environment_keys].sort(),
    },
    dsh_execution: {
      route: checked.route,
      model: checked.model,
      reasoning_effort: checked.reasoning_effort,
      connection_hash: checked.connection_hash,
      model_hash: checked.model_hash,
    },
  };
}

function verifiedContract(snapshot: RuntimeCompatibilitySnapshot) {
  binding(snapshot);
  if (!exactHashMatches(snapshot)) throw new Error('INVALID_RUNTIME_SNAPSHOT');
  const recorded: unknown = snapshot.resume_compatibility;
  if (recorded === undefined) return undefined;
  if (!object(recorded) || recorded.version !== 1)
    throw new Error('UNSUPPORTED_COMPATIBILITY_VERSION');
  const parsed = resumeCompatibilitySchema.parse(recorded);
  if (hash(canonical(contractBinding(snapshot, parsed.dsh))) !== parsed.binding_hash)
    throw new Error('INVALID_RUNTIME_SNAPSHOT');
  return parsed;
}

/** Persist alongside a snapshot; never rewrite its runtime_hash or the original history. */
export function buildResumeCompatibility(
  snapshot: AgentRuntimeSnapshot,
  dshEvidence?: DshResumeEvidence,
): ResumeCompatibility {
  binding(snapshot);
  if (!exactHashMatches(snapshot)) throw new Error('INVALID_RUNTIME_SNAPSHOT');
  const evidence = dshEvidence ? evidenceFor(snapshot, dshEvidence) : undefined;
  return {
    version: 1,
    binding_hash: hash(canonical(contractBinding(snapshot, evidence))),
    ...(evidence ? { dsh: evidence } : {}),
  };
}

function changes(first: unknown, next: unknown, prefix = ''): string[] {
  if (canonical(first) === canonical(next)) return [];
  if (object(first) && object(next))
    return [...new Set([...Object.keys(first), ...Object.keys(next)])].flatMap((key) =>
      changes(first[key], next[key], prefix ? prefix + '.' + key : key),
    );
  return [prefix];
}
function withoutInference<T>(value: T): T {
  const copy = json(value) as any;
  delete copy.model;
  delete copy.runtime.reasoning_effort;
  delete copy.runtime.subagent_policy;
  // A requested route is an inference control, but DSH evidence below must prove the
  // same actual endpoint/protocol/account before a changed reference is accepted.
  delete copy.runtime.model_provider;
  return copy;
}
function dshStructural(value: ReturnType<typeof binding>) {
  const copy = json(value);
  if (copy.runtime.native_config?.kind === 'dsh') {
    delete copy.runtime.native_config.provider_sha256;
    delete copy.runtime.native_config.catalog_sha256;
  }
  copy.runtime.environment_keys = [];
  return copy;
}
function withoutDshRouteSelection(value: ReturnType<typeof binding>) {
  const copy = json(value);
  if (copy.runtime.native_config?.kind === 'dsh')
    delete (copy.runtime.native_config as Partial<NonNullable<typeof copy.runtime.native_config>>).provider;
  if (copy.runtime.dsh) delete (copy.runtime.dsh as Partial<NonNullable<typeof copy.runtime.dsh>>).provider;
  return copy;
}
const result = (
  compatible: boolean,
  reason: RuntimeCompatibilityResult['reason'],
  changed_fields: string[] = [],
): RuntimeCompatibilityResult => ({ compatible, reason, changed_fields });

/** The current saved pin is checked against disk before launch. A previous pin
 * identifies a config revision, not a different native thread store. Only
 * normalize freshly verified comparison copies, never persisted snapshots.
 * Return whether this is a direct local launch with a saved Codex binding. */
export function alignSavedCodexPin(
  previous: AgentRuntimeSnapshot,
  current: AgentRuntimeSnapshot,
  before: AgentRuntimeSnapshot['runtime'],
  after: AgentRuntimeSnapshot['runtime'],
) {
  const oldConfig = before.native_config;
  const newConfig = after.native_config;
  if (
    previous.provider !== 'codex' || current.provider !== 'codex' ||
    previous.profile_id !== current.profile_id ||
    !(current.profile_revision > previous.profile_revision) ||
    newConfig?.kind !== 'codex' || !newConfig.config_sha256
  ) return false;

  const local = previous.node_id === 'local' && current.node_id === 'local';
  const direct = !previous.executable_args.length && !current.executable_args.length;
  if (oldConfig === undefined && local && direct && !newConfig.profile) {
    // The legacy local launcher strips ambient CODEX_HOME. Only materialize
    // that exact default, never a different account or a named overlay.
    const home = path.join(executionHome().directory, '.codex');
    if (newConfig.home === home)
      before.native_config = { ...newConfig };
  } else if (oldConfig?.kind === 'codex' && oldConfig.config_sha256) {
    before.native_config = { ...oldConfig, config_sha256: newConfig.config_sha256 };
    if (local && !oldConfig.home && newConfig.home === path.join(executionHome().directory, '.codex'))
      before.native_config.home = newConfig.home;
  }
  return local && direct && before.native_config?.kind === 'codex' &&
    before.native_config.config_sha256 === newConfig.config_sha256;
}

/** Compare verified snapshot copies; collect/revalidate native evidence before allowing a DSH migration. */
export function compareRuntimeCompatibility(
  previous: RuntimeCompatibilitySnapshot | null | undefined,
  current: RuntimeCompatibilitySnapshot | null | undefined,
  options: RuntimeCompatibilityOptions = {},
): RuntimeCompatibilityResult {
  if (!previous || !current)
    return previous == null && current == null
      ? result(true, 'COMPATIBLE')
      : result(false, 'RUNTIME_CHANGED', ['profile']);
  try {
    const previousContract = verifiedContract(previous);
    const currentContract = verifiedContract(current);
    const before = binding(previous),
      after = binding(current);
    const directLocalCodex = alignSavedCodexPin(previous, current, before.runtime, after.runtime);
    // A saved upgrade can retain the same thread store even while both CLIs
    // exist. This only compares history, it never changes execution selection.
    if (directLocalCodex && savedCodexInstallationChange(before.executable, after.executable))
      before.executable = after.executable;
    // Only align comparison copies after validating each historical v1 binding.
    for (const entry of [before, after]) {
      if (entry.provider === 'antigravity' && entry.runtime.native_config?.kind === 'antigravity')
        entry.runtime.native_config.app_data_dir ??= defaultAntigravityAppDataDir;
    }
    // A vendor-managed version and its stable launcher name the same install.
    // The Agent node validates the live launch target before spawning; this
    // comparison does not relax account, argument, node or runtime bindings.
    if (previous.provider === 'claude' && current.provider === 'claude' &&
      before.executable_args.length === 0 && after.executable_args.length === 0) {
      const oldInstall = managedAgentInstallation('claude', before.executable);
      const newInstall = managedAgentInstallation('claude', after.executable);
      if (oldInstall && newInstall && oldInstall.installationRoot === newInstall.installationRoot)
        before.executable = after.executable;
    }
    if (options.nodes && previous.provider === current.provider &&
      nodeRuntimeHash(options.nodes.current) === current.node_runtime_hash &&
      nodeRuntimeMatches(previous, options.nodes.previous, options.nodes.current, previous.provider, {
        allowHostKeyRotation: options.nodes.allowHostKeyRotation,
      }))
      before.node_runtime_hash = after.node_runtime_hash;
    const normalize = options.allowInferenceChange ? withoutInference : <T>(value: T) => value;
    const beforeBinding = normalize(before),
      afterBinding = normalize(after);
    const difference = changes(beforeBinding, afterBinding);
    const dsh =
      previous.provider === 'dsh' &&
      current.provider === 'dsh' &&
      previous.runtime.native_config?.kind === 'dsh' &&
      current.runtime.native_config?.kind === 'dsh';
    const providerChange = dsh && options.allowInferenceChange === true && options.allowProviderChange === true &&
      selectedRoute(previous) !== selectedRoute(current);
    const supplied = options.dshEvidence;
    const priorEvidence = supplied?.previous ?? previousContract?.dsh;
    const nextEvidence = supplied?.current ?? currentContract?.dsh;
    if (!dsh)
      return result(
        difference.length === 0,
        difference.length ? 'RUNTIME_CHANGED' : 'COMPATIBLE',
        difference,
      );
    // Pin and unused-key differences are only candidates for semantic migration.
    // A deliberate route migration can change endpoint/protocol/credential selection,
    // but it cannot silently replace the harness, account home, controlled store, or
    // any environment reference admitted by the Owner's existing profile.
    if (providerChange && canonical(before.runtime.environment_keys) !== canonical(after.runtime.environment_keys))
      return result(false, 'RUNTIME_CHANGED', ['runtime.environment_keys']);
    const routeSelection = providerChange ? withoutDshRouteSelection : <T>(value: T) => value;
    const structural = changes(normalize(routeSelection(dshStructural(before))), normalize(routeSelection(dshStructural(after))));
    if (structural.length) return result(false, 'RUNTIME_CHANGED', structural);
    if (!priorEvidence || !nextEvidence)
      return difference.length === 0 && selectedRoute(previous) === selectedRoute(current)
        ? result(true, 'COMPATIBLE')
        : result(
            false,
            'DSH_EVIDENCE_REQUIRED',
            difference.length ? difference : ['runtime.model_provider'],
          );
    const a = evidenceFor(previous, priorEvidence),
      b = evidenceFor(current, nextEvidence);
    const evidenceDifferences: string[] = [];
    if (!providerChange && a.route !== b.route) evidenceDifferences.push('runtime.model_provider');
    if (!providerChange && a.connection_hash !== b.connection_hash)
      evidenceDifferences.push('runtime.native_config.connection');
    if (
      !providerChange && canonical([...a.effective_environment_keys].sort()) !==
      canonical([...b.effective_environment_keys].sort())
    )
      evidenceDifferences.push('runtime.environment_keys');
    if (
      !options.allowInferenceChange &&
      (a.model !== b.model || a.reasoning_effort !== b.reasoning_effort)
    )
      evidenceDifferences.push('inference');
    // An explicit model change may select another model's metadata. Changing the
    // configuration of the same selected model still requires review.
    if (!providerChange && a.model_hash !== b.model_hash && (!options.allowInferenceChange || a.model === b.model))
      evidenceDifferences.push('runtime.native_config.model');
    return result(
      !evidenceDifferences.length,
      evidenceDifferences.length ? 'RUNTIME_CHANGED' : 'COMPATIBLE',
      evidenceDifferences,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    const reason =
      message === 'UNSUPPORTED_COMPATIBILITY_VERSION' || message === 'INVALID_DSH_EVIDENCE'
        ? message
        : 'INVALID_RUNTIME_SNAPSHOT';
    return result(false, reason, ['compatibility']);
  }
}
