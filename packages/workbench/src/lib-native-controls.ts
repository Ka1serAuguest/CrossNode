/** Presentation contracts are intentionally provider-neutral: adapters own the choices. */
export type NativeControls = {
  provider?: 'claude' | 'codex' | 'dsh' | 'antigravity' | 'minimax' | 'zcode' | 'grok';
  permission_mode?: string;
  approval_policy?: string;
  sandbox_mode?: string;
  codex_permissions?: {mode:'profile';id:string}|{mode:'default'};
  fast_mode?: boolean;
  ultracode?: boolean;
  output_style?: string;
  advisor_model?: string;
};
export type NativeSlashCommandCapability = {
  name: string;
  aliases?: string[];
  description: string;
  argument_hint?: string;
  accepts_argument?: boolean;
  requires_argument?: boolean;
};
export type ClaudeModeCapabilities = {
  fast_mode: { supported: boolean };
  ultracode?: { supported: boolean };
  output_styles: string[];
  advisor_models: string[];
};
/** Codex session modes; the runtime resolves Fast to the selected CLI's native service tier. */
export type CodexModeCapabilities = {
  fast_mode: { supported: boolean };
};
export type NativePermissionOption = {
  id: string;
  label: string;
  description: string;
  controls: NativeControls;
  legacy_mode: 'read_only' | 'ask' | 'auto' | 'full_access';
  requires_confirmation?: boolean;
  available: boolean;
  reason?: string;
  implementation?: 'native' | 'crossnode';
};
export type NativeControlCapabilities = {
  provider: string;
  default_controls?: NativeControls;
  /** Profile preset applied to new conversations; null means the built-in default. */
  default_permission_id?: string | null;
  permissions: NativePermissionOption[];
  claude_modes?: ClaudeModeCapabilities;
  codex_modes?: CodexModeCapabilities;
  slash_commands?: NativeSlashCommandCapability[];
  functions: {
    plan: { supported: boolean; implementation: 'native' | 'crossnode' };
    goal: { supported: boolean; implementation: 'native' | 'crossnode'; max_input_chars?: number };
    compact: { supported: boolean; implementation: 'native' | 'crossnode'; accepts_instructions?: boolean };
  };
};

function claudeModeFields(controls: NativeControls | undefined): Pick<NativeControls, 'fast_mode' | 'ultracode' | 'output_style' | 'advisor_model'> {
  if (!controls || (controls.provider && controls.provider !== 'claude')) return {};
  return {
    ...(controls.fast_mode !== undefined ? { fast_mode: controls.fast_mode } : {}),
    ...(controls.ultracode !== undefined ? { ultracode: controls.ultracode } : {}),
    ...(controls.output_style !== undefined ? { output_style: controls.output_style } : {}),
    ...(controls.advisor_model !== undefined ? { advisor_model: controls.advisor_model } : {}),
  };
}

function codexModeFields(controls: NativeControls | undefined): Pick<NativeControls, 'fast_mode'> {
  if (!controls || (controls.provider && controls.provider !== 'codex')) return {};
  return controls.fast_mode !== undefined ? { fast_mode: controls.fast_mode } : {};
}

/** Session modes that survive a permission change, scoped to the option's own provider. */
function preservedModeFields(provider: NativeControls['provider'], previous: NativeControls | undefined): Partial<NativeControls> {
  if (provider === 'claude') return claudeModeFields(previous);
  if (provider === 'codex') return codexModeFields(previous);
  return {};
}

/** An unsupported or removed mode remains unselected; never silently display a substitute. */
export function selectedNativePermission(
  capabilities: NativeControlCapabilities | undefined,
  controls: NativeControls | undefined,
  workMode?: string,
): NativePermissionOption | undefined {
  if (!capabilities || !controls || (controls.provider && controls.provider !== capabilities.provider)) return undefined;
  const selected=capabilities.permissions.find(option => {
    if (workMode === 'plan' && (capabilities.provider === 'claude' || capabilities.provider === 'antigravity' || capabilities.provider === 'minimax' || capabilities.provider === 'zcode' || capabilities.provider === 'grok')) return option.controls.permission_mode === 'plan';
    return sameNativeControls(option.controls,controls);
  });
  if(selected)return selected;
  if(capabilities.provider==='codex'&&controls.codex_permissions)return codexPermissionOption(controls.codex_permissions,
    'ask',undefined,controls.approval_policy);
  return undefined;
}

export function sameNativeControls(left:NativeControls,right:NativeControls):boolean {
  return (!left.provider||!right.provider||left.provider===right.provider)&&['permission_mode','approval_policy','sandbox_mode'].every(key=>left[key as keyof NativeControls]===right[key as keyof NativeControls])&&
    left.codex_permissions?.mode===right.codex_permissions?.mode&&
    (left.codex_permissions?.mode!=='profile'||right.codex_permissions?.mode==='profile'&&left.codex_permissions.id===right.codex_permissions.id);
}
export function codexPermissionOption(selection:NonNullable<NativeControls['codex_permissions']>,
  retainedMode:NativePermissionOption['legacy_mode']='ask',metadata?:{description?:string;allowed:boolean},approvalPolicy?:string):NativePermissionOption {
  return {id:selection.mode==='default'?'codex-native-default':'codex-profile:'+selection.id,
    label:selection.mode==='default'?'Follow native configuration':selection.id,
    description:metadata?.description??'',controls:{provider:'codex',codex_permissions:selection,...(approvalPolicy?{approval_policy:approvalPolicy}:{})},
    legacy_mode:retainedMode,available:metadata?.allowed!==false,requires_confirmation:false,
    ...(metadata?.allowed===false?{reason:'The native policy does not allow this profile.'}:{})};
}

/** Selecting Plan changes the work state, preserving the permission to restore on exit. */
export function nativePermissionPatch(option:NativePermissionOption, previous:{
  native_controls?:NativeControls;
  work_mode?:'default'|'plan';
  authorization?:{permission_mode?:NativePermissionOption['legacy_mode'];full_access_confirmed?:boolean};
}={}) {
  if(option.controls.provider==='codex'&&option.controls.codex_permissions)return {
    native_controls:{...option.controls,...codexModeFields(previous.native_controls)} as NativeControls,work_mode:previous.work_mode??'default' as const,
    authorization:{} as {permission_mode?:NativePermissionOption['legacy_mode'];full_access_confirmed?:boolean},
  };
  const planning=option.controls.permission_mode==='plan';
  const baseModes = option.controls.provider === 'antigravity'
    ? ['read_only', 'default', 'full_access']
    : option.controls.provider === 'minimax' || option.controls.provider === 'zcode' || option.controls.provider === 'grok'
      ? ['read_only', 'default', 'auto', 'full_access']
      : ['default', 'acceptEdits', 'auto', 'dontAsk', 'bypassPermissions'];
  const restore=planning && previous.native_controls && baseModes.includes(previous.native_controls.permission_mode ?? '')
    && previous.native_controls.provider===option.controls.provider;
  const preservedModes = preservedModeFields(option.controls.provider, previous.native_controls);
  return {
    native_controls:restore?previous.native_controls!:{...option.controls,...preservedModes},
    work_mode:planning?'plan' as const:'default' as const,
    authorization:restore?{...previous.authorization}:{permission_mode:option.legacy_mode,full_access_confirmed:option.legacy_mode==='full_access'},
  };
}

/** Updates Claude session-level modes while preserving permission and work mode state. */
export function claudeModesPatch(
  previous: NativeControls | undefined,
  patch: { fast_mode?: boolean | null; ultracode?: boolean | null; output_style?: string | null; advisor_model?: string | null },
): NativeControls {
  const next: NativeControls = {
    provider: 'claude',
    permission_mode: previous?.permission_mode ?? 'default',
    ...claudeModeFields(previous),
  };
  if (patch.fast_mode !== undefined) {
    if (patch.fast_mode === null) delete next.fast_mode;
    else next.fast_mode = patch.fast_mode;
  }
  if (patch.ultracode !== undefined) {
    if (patch.ultracode === null) delete next.ultracode;
    else next.ultracode = patch.ultracode;
  }
  if (patch.output_style !== undefined) {
    if (patch.output_style === null) delete next.output_style;
    else next.output_style = patch.output_style;
  }
  if (patch.advisor_model !== undefined) {
    if (patch.advisor_model === null) delete next.advisor_model;
    else next.advisor_model = patch.advisor_model;
  }
  return next;
}

/**
 * Toggles Codex Fast mode (`null` clears it) while keeping the conversation's Codex permission
 * controls exactly as they are: a native permission profile stays a profile, and legacy
 * sandbox/approval settings stay legacy. Without saved controls, the legacy Crossnode mode
 * supplies the same sandbox/approval defaults the Host would derive.
 */
export function codexFastModePatch(
  previous: NativeControls | undefined,
  fastMode: boolean | null,
  legacyMode: NativePermissionOption['legacy_mode'] = 'ask',
): NativeControls {
  const own = previous && (!previous.provider || previous.provider === 'codex') ? previous : undefined;
  let next: NativeControls;
  if (own?.codex_permissions) {
    next = {
      provider: 'codex',
      codex_permissions: own.codex_permissions,
      ...(own.approval_policy !== undefined ? { approval_policy: own.approval_policy } : {}),
    };
  } else if (own && (own.sandbox_mode !== undefined || own.permission_mode !== undefined)) {
    next = {
      provider: 'codex',
      ...(own.permission_mode !== undefined ? { permission_mode: own.permission_mode } : {}),
      ...(own.sandbox_mode !== undefined ? { sandbox_mode: own.sandbox_mode } : {}),
      ...(own.approval_policy !== undefined ? { approval_policy: own.approval_policy } : {}),
    };
  } else {
    const sandbox = legacyMode === 'full_access' ? 'danger-full-access' : legacyMode === 'read_only' ? 'read-only' : 'workspace-write';
    next = {
      provider: 'codex',
      permission_mode: sandbox,
      sandbox_mode: sandbox,
      approval_policy: legacyMode === 'full_access' || legacyMode === 'read_only' ? 'never' : legacyMode === 'ask' ? 'untrusted' : 'on-request',
    };
  }
  if (fastMode !== null) next.fast_mode = fastMode;
  return next;
}

export type AntigravityCatalogChoice = {
  id: string;
  name: string;
  is_default?: boolean;
  reasoning_efforts: ReadonlyArray<{ id: string; name: string }>;
  default_reasoning_effort?: string | null;
};

export type AntigravityCatalogSnapshot = {
  models: readonly AntigravityCatalogChoice[];
  current_model?: string | null;
  current_reasoning_effort?: string | null;
};

const ANTIGRAVITY_MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const ANTIGRAVITY_EFFORT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
const ANTIGRAVITY_EFFORT_ALIASES: Record<string, string> = {
  关闭: 'none',
  關閉: 'none',
  最低: 'minimal',
  低: 'low',
  中: 'medium',
  高: 'high',
  更高: 'xhigh',
  最高: 'max',
  持续: 'persistent',
  持久: 'persistent',
  persistent: 'persistent',
  极高: 'ultra',
  極高: 'ultra',
};

export function resolveAntigravityModelSelection(
  argument: string,
  catalog: AntigravityCatalogSnapshot | null | undefined,
  currentEffort: string | null | undefined,
):
  | { ok: true; model: string | null; effort: string | null; display: string | null }
  | { ok: false; reason: 'empty' | 'invalid' | 'not_found' | 'ambiguous'; candidates?: string[] } {
  const raw = argument.trim();
  if (!raw) return { ok: false, reason: 'empty' };
  const lower = raw.toLowerCase();
  if (lower === 'default' || lower === 'clear' || raw === '默认' || raw === '預設') {
    return { ok: true, model: null, effort: null, display: null };
  }
  const models = catalog?.models ?? [];
  if (models.length > 0) {
    const exact =
      models.find((m) => m.id.toLowerCase() === lower) ??
      models.find((m) => m.name.toLowerCase() === lower);
    const chosen = exact ?? (() => {
      const partial = models.filter(
        (m) => m.id.toLowerCase().includes(lower) || m.name.toLowerCase().includes(lower),
      );
      return partial.length === 1 ? partial[0] : partial.length > 1 ? partial : null;
    })();
    if (Array.isArray(chosen)) {
      return { ok: false, reason: 'ambiguous', candidates: chosen.slice(0, 6).map((m) => m.id) };
    }
    if (!chosen) {
      return { ok: false, reason: 'not_found', candidates: models.slice(0, 8).map((m) => m.id) };
    }
    const keptEffort =
      currentEffort && chosen.reasoning_efforts.some((e) => e.id === currentEffort)
        ? currentEffort
        : null;
    return { ok: true, model: chosen.id, effort: keptEffort, display: chosen.name };
  }
  if (!ANTIGRAVITY_MODEL_ID_PATTERN.test(raw)) return { ok: false, reason: 'invalid' };
  return { ok: true, model: raw, effort: null, display: raw };
}

export function resolveAntigravityEffortSelection(
  argument: string,
  catalog: AntigravityCatalogSnapshot | null | undefined,
  currentModelId: string | null | undefined,
):
  | { ok: true; effort: string | null; display: string | null }
  | { ok: false; reason: 'empty' | 'invalid' | 'unsupported_model' | 'not_found'; supported?: string[] } {
  const raw = argument.trim();
  if (!raw) return { ok: false, reason: 'empty' };
  const lower = raw.toLowerCase();
  if (lower === 'default' || lower === 'clear' || raw === '默认' || raw === '預設') {
    return { ok: true, effort: null, display: null };
  }
  const normalized = ANTIGRAVITY_EFFORT_ALIASES[raw] ?? lower;
  const models = catalog?.models ?? [];
  const activeModel =
    (currentModelId ? models.find((m) => m.id === currentModelId) : undefined) ??
    (catalog?.current_model ? models.find((m) => m.id === catalog.current_model) : undefined) ??
    models.find((m) => m.is_default);
  if (activeModel) {
    if (!activeModel.reasoning_efforts.length) {
      return { ok: false, reason: 'unsupported_model' };
    }
    const matched =
      activeModel.reasoning_efforts.find((e) => e.id.toLowerCase() === normalized) ??
      activeModel.reasoning_efforts.find((e) => e.name.toLowerCase() === lower);
    if (!matched) {
      return {
        ok: false,
        reason: 'not_found',
        supported: activeModel.reasoning_efforts.map((e) => e.id),
      };
    }
    return { ok: true, effort: matched.id, display: matched.name };
  }
  if (!ANTIGRAVITY_EFFORT_ID_PATTERN.test(normalized)) return { ok: false, reason: 'invalid' };
  return { ok: true, effort: normalized, display: normalized };
}
