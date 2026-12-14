import { MinimaxPlanHelp } from './ui-minimax-plan.tsx';
import { t as agentT, useLocale } from './lib-i18n.ts';
import { useState } from "react";
import { AgentLoaderEditor } from "./form-agent-load.tsx";
import { AgentAnimationSelect, type AgentAnimationDraft } from './ui-agent-animation-select.tsx';
import { ModelOptions } from "./ui-model-options.tsx";
import { ID_PATTERN, mutate, read, type Params } from "./lib-api.ts";
import { useResource } from "./lib-hooks.ts";
import { providerLabel } from "./lib-labels.ts";
import type { Profile } from "./lib-types.ts";
import { isAbsolutePath, lines } from "./ui-forms.tsx";
import { ProviderSelect } from "./ui-agent-provider-select.tsx";
import "./styles-agent-form.css";
import { Button, Dialog, ErrorNote, Field, Notice } from "./ui-kit.tsx";
import { useAction } from "./ui-kit.tsx";
import {
  DraftTestPanel,
  InheritedExecutable,
  LocalDiscovery,
  type Candidate,
  type DraftProfile,
} from "./form-profile-tests.tsx";
import { Select } from './ui-select.tsx';

type Provider = Profile["provider"];
type WebSearch = "disabled" | "cached" | "live";

interface Draft {
  id: string;
  name: string;
  node_id: string;
  provider: Provider;
  executable: string;
  executable_arg: string;
  model: string;
  model_provider: string;
  reasoning_effort: string;
  subagent_policy: "" | "off" | "balanced" | "aggressive";
  web_search: WebSearch;
  max_turns: string;
  environment_keys: string;
  native: boolean;
  codex_home: string;
  codex_profile: string;
  codex_sha: string;
  claude_dir: string;
  agy_gemini_dir: string;
  agy_app_data_dir: string;
  minimax_data_dir: string;
  minimax_profile: string;
  zcode_data_dir: string;
  grok_home: string;
  dsh_source: "home" | "file";
  dsh_provider_file: string;
  dsh_native_home: string;
  dsh_native_profile: string;
  dsh_provider: string;
  dsh_sha: string;
  dsh_catalog_sha: string;
  dsh_home: string;
}

const BLOCKED_ENV = new Set([
  "NODE_OPTIONS",
  "NODE_PATH",
  "PYTHONPATH",
  "PYTHONSTARTUP",
  "DSH_HOME",
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "PATH",
  "PATHEXT",
  "COMSPEC",
  "SHELL",
  "BASH_ENV",
  "ENV",
]);
const CLEAN = /^[^\x00-\x1f\x7f]+$/;
const CONFIG_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const SHA = /^sha256:[a-f0-9]{64}$/;

type InitialProfile = Params<"agent_profiles.load">["profile"];

function fromProfile(p: Profile | InitialProfile | null): Draft {
  const native = p?.native_config;
  return {
    id: p?.id ?? "",
    name: p?.name ?? "",
    node_id: p?.node_id ?? "local",
    provider: (p?.provider as Provider) ?? "claude",
    executable: p?.executable ?? "",
    executable_arg: p?.executable_args?.[0] ?? "",
    model: p?.model ?? "",
    model_provider: p?.model_provider ?? "",
    reasoning_effort: p?.reasoning_effort ?? "",
    subagent_policy: p?.subagent_policy ?? "",
    web_search: (p?.web_search as WebSearch) ?? "disabled",
    max_turns: p?.max_turns ? String(p.max_turns) : "",
    environment_keys: (p?.environment_keys ?? []).join("\n"),
    native: !!native,
    codex_home: native?.kind === "codex" ? (native.home ?? "") : "",
    codex_profile: native?.kind === "codex" ? (native.profile ?? "") : "",
    codex_sha: native?.kind === "codex" ? (native.config_sha256 ?? "") : "",
    claude_dir: native?.kind === "claude" ? native.config_dir : "",
    agy_gemini_dir: native?.kind === "antigravity" ? (native.gemini_dir ?? "") : "",
    agy_app_data_dir: native?.kind === "antigravity" ? (native.app_data_dir ?? "crossnode") : "crossnode",
    minimax_data_dir: native?.kind === "minimax" ? (native.data_dir ?? "") : "",
    minimax_profile: native?.kind === "minimax" ? (native.profile ?? "") : "",
    zcode_data_dir: native?.kind === "zcode" ? (native.data_dir ?? "") : "",
    grok_home: native?.kind === "grok" ? (native.grok_home ?? "") : "",
    dsh_source: native?.kind === "dsh" && native.provider_file ? "file" : "home",
    dsh_provider_file:
      native?.kind === "dsh" ? (native.provider_file ?? "") : "",
    dsh_native_home: native?.kind === "dsh" ? (native.home ?? "") : "",
    dsh_native_profile:
      native?.kind === "dsh" ? (native.profile ?? "web") : "web",
    dsh_provider:
      native?.kind === "dsh"
        ? native.provider
        : (p?.dsh?.provider ?? "deepseek-official"),
    dsh_sha: native?.kind === "dsh" ? (native.provider_sha256 ?? "") : "",
    dsh_catalog_sha:
      native?.kind === "dsh" ? (native.catalog_sha256 ?? "") : "",
    dsh_home: p?.dsh?.home ?? "",
  };
}

/** Field problems shared by saving and testing. Identity (ID/name) is checked separately. */
function configProblems(d: Draft): string[] {
  const out: string[] = [];
  if (
    d.executable &&
    !(
      isAbsolutePath(d.executable) ||
      /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(d.executable)
    )
  )
    out.push(agentT("可执行文件填绝对路径或裸命令名，不要带参数", "Enter an absolute executable path or command name without arguments"));
  if (
    d.executable_arg &&
    !(
      isAbsolutePath(d.executable_arg) &&
      /\.(?:js|mjs|cjs)$/i.test(d.executable_arg)
    )
  )
    out.push(agentT("入口脚本只接受 .js / .mjs / .cjs 的绝对路径", "Entry scripts require an absolute .js, .mjs or .cjs path"));
  if (d.model && !/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/.test(d.model))
    out.push(agentT("模型名格式不对", "Invalid model name"));
  if (
    d.reasoning_effort &&
    !/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/.test(d.reasoning_effort)
  )
    out.push(agentT("推理强度格式不对", "Invalid reasoning effort"));
  if (d.provider === "claude" && d.web_search === "cached")
    out.push(agentT("Claude Code 只支持关闭或实时联网", "Claude Code supports only off or live web search"));
  if (d.provider === "antigravity" && d.web_search === "cached")
    out.push(agentT("Antigravity 只支持关闭或实时联网", "Antigravity supports only off or live web search"));
  if (d.provider === "grok" && d.web_search === "cached")
    out.push(agentT("Grok 只支持关闭或实时联网", "Grok supports only off or live web search"));
  if (
    d.max_turns &&
    (d.provider !== "claude" ||
      !/^\d+$/.test(d.max_turns) ||
      +d.max_turns < 1 ||
      +d.max_turns > 1000)
  )
    out.push(agentT("最大轮数只用于 Claude Code，范围 1–1000", "Maximum turns applies only to Claude Code (1–1000)"));
  const keys = lines(d.environment_keys);
  if (keys.length > 64) out.push(agentT("环境变量引用最多 64 个", "At most 64 environment variable references"));
  for (const key of keys) {
    const upper = key.toUpperCase();
    const envName = upper.split('=', 1)[0].trim();
    if (envName === 'CROSSNODE_MINIMAX_CN_QUOTA_KEY' || envName === 'CROSSNODE_MINIMAX_QUOTA_KEY') {
      out.push(agentT('M Plan 余量密钥不是档案环境变量引用。请在此移除该项，在下方“配置 M Plan 余量”中保存密钥，或设置系统环境变量。',
        'This M Plan key is not a profile environment reference. Remove it here and save the key under “Set up M Plan quota” below or set it as an OS environment variable.'));
      break;
    }
    if (key.includes('=')) {
      out.push(agentT('环境变量引用只填变量名，请移除 =值。', 'Environment references take variable names only. Remove =value.'));
      break;
    }
    if (
      !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key) ||
      /^(LD_|DYLD_|CROSSNODE_)/.test(upper) ||
      BLOCKED_ENV.has(upper)
    ) {
      out.push(agentT("不允许的环境变量引用：", "Disallowed environment variable: ") + key);
      break;
    }
  }
  if (new Set(keys.map((k) => k.toUpperCase())).size !== keys.length)
    out.push(agentT("环境变量引用不能重复（不区分大小写）", "Environment references must be unique (case insensitive)"));
  if (d.native) {
    if (d.provider === 'antigravity') {
      if (d.agy_gemini_dir && !isAbsolutePath(d.agy_gemini_dir)) out.push(agentT('Antigravity 配置目录须为绝对路径', 'Antigravity configuration directory must be absolute'));
      if (d.agy_app_data_dir && !CONFIG_NAME.test(d.agy_app_data_dir)) out.push(agentT('Antigravity 应用目录请填写单个名称', 'Antigravity app directory must be a single directory name'));
    }
    if (d.provider === 'minimax') {
      if (d.minimax_data_dir && !isAbsolutePath(d.minimax_data_dir))
        out.push(agentT('MiniMax 数据目录须为绝对路径', 'MiniMax data directory must be an absolute path'));
      if (d.minimax_profile && !CONFIG_NAME.test(d.minimax_profile))
        out.push(agentT('MiniMax 配置名格式不对', 'Invalid MiniMax profile name'));
    }
    if (d.provider === 'zcode') {
      if (d.zcode_data_dir && !isAbsolutePath(d.zcode_data_dir))
        out.push(agentT('ZCode 数据目录须为绝对路径', 'ZCode data directory must be an absolute path'));
    }
    if (d.provider === 'grok') {
      if (d.grok_home && !isAbsolutePath(d.grok_home))
        out.push(agentT('GROK_HOME 目录须为绝对路径', 'GROK_HOME directory must be an absolute path'));
    }
    if (d.provider === "codex") {
      if (!d.codex_home && !d.codex_profile)
        out.push(agentT("Codex 原生配置至少指定目录或配置名", "Specify a Codex configuration directory or profile name"));
      if (d.codex_home && !isAbsolutePath(d.codex_home))
        out.push(agentT("Codex 目录须为绝对路径", "Codex directory must be an absolute path"));
      if (d.codex_profile && !CONFIG_NAME.test(d.codex_profile))
        out.push(agentT("Codex 配置名格式不对", "Invalid Codex profile name"));
      if (d.codex_sha && !SHA.test(d.codex_sha))
        out.push(agentT("配置摘要应为 sha256: 加 64 位十六进制", "Configuration digest must be sha256: followed by 64 hexadecimal digits"));
    }
    if (d.provider === "claude" && !isAbsolutePath(d.claude_dir))
      out.push(agentT("Claude 配置目录须为绝对路径", "Claude configuration directory must be an absolute path"));
    // Antigravity supports local and remote Windows/Linux nodes.
    if (d.provider === "dsh") {
      if (
        d.dsh_source === "home"
          ? !isAbsolutePath(d.dsh_native_home)
          : !isAbsolutePath(d.dsh_provider_file) ||
            !/\.json$/i.test(d.dsh_provider_file)
      )
        out.push(agentT("选择有效的 DSH 原生目录或 provider JSON", "Choose a valid DSH directory or provider JSON"));
      if (d.dsh_source === "home" && d.node_id === "local" && !d.executable.trim())
        out.push(agentT("请选择 DSH 可执行文件", "Choose a DSH executable"));
      if (d.dsh_source === "home" && !CONFIG_NAME.test(d.dsh_native_profile.trim()))
        out.push(agentT("DSH 原生配置名格式不对", "Invalid DSH native profile name"));
      if (d.dsh_sha && !SHA.test(d.dsh_sha)) out.push(agentT("provider 摘要格式不对", "Invalid provider digest"));
    }
  }
  if (d.provider === "dsh") {
    if (d.web_search !== "disabled") out.push(agentT("DeepseekHarness 不支持联网搜索", "DeepSeek Harness does not support web search"));
    if (!isAbsolutePath(d.dsh_home))
      out.push(agentT("DeepseekHarness 需要一个独立的 DSH 目录（绝对路径）", "DeepSeek Harness requires a dedicated DSH directory (absolute path)"));
    if (!CONFIG_NAME.test(d.dsh_provider))
      out.push(agentT("DSH provider 名称格式不对", "Invalid DSH provider name"));
  }
  if (d.provider === "minimax" && d.web_search !== "disabled")
    out.push(agentT("MiniMax 不支持联网搜索", "MiniMax does not support web search"));
  if (d.provider === "zcode" && d.web_search !== "disabled")
    out.push(agentT("ZCode 不支持联网搜索", "ZCode does not support web search"));
  return out;
}

function problemsOf(d: Draft, creating: boolean): string[] {
  const out: string[] = [];
  if (creating && !ID_PATTERN.test(d.id))
    out.push(agentT("档案 ID 只能包含字母、数字、_ 和 -", "Profile ID may contain letters, numbers, _ and - only"));
  if (!d.name.trim() || d.name.trim().length > 100 || !CLEAN.test(d.name))
    out.push(agentT("名称 1–100 字，不含控制字符", "Name must contain 1–100 characters without control characters"));
  return [...out, ...configProblems(d)];
}

function toProfile(d: Draft): Params<"agent_profiles.create"> {
  const keys = lines(d.environment_keys);
  const dshProvider =
    d.provider === "dsh"
      ? d.native
        ? d.dsh_provider
        : "deepseek-official"
      : "";
  const native = !d.native
    ? undefined
    : d.provider === "codex"
      ? {
          kind: "codex" as const,
          ...(d.codex_home ? { home: d.codex_home } : {}),
          ...(d.codex_profile ? { profile: d.codex_profile } : {}),
          ...(d.codex_sha ? { config_sha256: d.codex_sha } : {}),
        }
      : d.provider === "claude"
        ? { kind: "claude" as const, config_dir: d.claude_dir }
        : d.provider === 'antigravity' ? {
            kind:'antigravity' as const,
            ...(d.agy_gemini_dir ? {gemini_dir:d.agy_gemini_dir} : {}),
            app_data_dir:d.agy_app_data_dir || 'crossnode',
          } : d.provider === 'minimax' ? {
            kind: 'minimax' as const,
            ...(d.minimax_data_dir.trim() ? { data_dir: d.minimax_data_dir.trim() } : {}),
            ...(d.minimax_profile.trim() ? { profile: d.minimax_profile.trim() } : {}),
          } : d.provider === 'zcode' ? {
            kind: 'zcode' as const,
            ...(d.zcode_data_dir.trim() ? { data_dir: d.zcode_data_dir.trim() } : {}),
          } : d.provider === 'grok' ? {
            kind: 'grok' as const,
            ...(d.grok_home.trim() ? { grok_home: d.grok_home.trim() } : {}),
          } : {
            kind: "dsh" as const,
            ...(d.dsh_source === "home"
              ? { home: d.dsh_native_home, profile: d.dsh_native_profile.trim() }
              : { provider_file: d.dsh_provider_file }),
            provider: d.dsh_provider,
            ...(d.dsh_sha ? { provider_sha256: d.dsh_sha } : {}),
            ...(d.dsh_catalog_sha ? { catalog_sha256: d.dsh_catalog_sha } : {}),
          };
  return {
    id: d.id.trim(),
    name: d.name.trim(),
    node_id: d.node_id,
    provider: d.provider,
    ...(d.executable.trim() ? { executable: d.executable.trim() } : {}),
    executable_args: d.executable_arg.trim() ? [d.executable_arg.trim()] : [],
    ...(d.model.trim() ? { model: d.model.trim() } : {}),
    ...(d.provider === "dsh" && d.model_provider
      ? { model_provider: d.model_provider }
      : {}),
    ...(d.reasoning_effort.trim()
      ? { reasoning_effort: d.reasoning_effort.trim() }
      : {}),
    ...(d.subagent_policy
      ? { subagent_policy: d.subagent_policy }
      : {}),
    web_search: d.web_search,
    ...(d.provider === "claude" && d.max_turns
      ? { max_turns: Number(d.max_turns) }
      : {}),
    environment_keys: keys,
    ...(native ? { native_config: native } : {}),
    ...(d.provider === "dsh"
      ? {
          dsh: {
            home: d.dsh_home.trim(),
            profile: "crossnode" as const,
            provider: dshProvider,
            patches: [],
          },
        }
      : {}),
  };
}

/** The draft as sent to a test: ID omitted, name only when valid — never empty strings. */
function toDraftProfile(d: Draft): DraftProfile {
  const { id: _id, name, ...rest } = toProfile(d);
  return {
    ...rest,
    ...(name && name.length <= 100 && CLEAN.test(name) ? { name } : {}),
  };
}

// A hand-entered native directory needs the same route and catalog pins as auto-discovery.
// Key the read by its exact source so a late reply cannot bind another profile.
function useDshDirectory(d: Draft) {
  const request =
    d.provider === "dsh" && d.native && d.dsh_source === "home" && !d.dsh_sha &&
    isAbsolutePath(d.dsh_native_home) && CONFIG_NAME.test(d.dsh_native_profile.trim()) &&
    CONFIG_NAME.test(d.dsh_provider) && (d.executable.trim() || d.node_id !== "local")
    ? {
        provider: "dsh" as const,
        node_id: d.node_id,
        executable: d.executable.trim() || undefined,
        executable_args: d.executable_arg.trim() ? [d.executable_arg.trim()] : [],
        native_config: toProfile(d).native_config,
        environment_keys: [],
        web_search: "disabled" as const,
      }
    : null;
  const binding = useResource(request && JSON.stringify(request), async (signal) => {
    await new Promise((resolve) => setTimeout(resolve, 400));
    signal.throwIfAborted();
    const result = await read("agent_profiles.load", { profile: request!, include_catalog: false }, signal);
    const native = result.profile.native_config;
    if (native?.kind !== "dsh" || !native.provider_sha256 || !native.catalog_sha256)
      throw new Error(agentT("无法读取 DSH 原生配置", "Cannot read the DSH native configuration"));
    return {
      dsh_sha: native.provider_sha256,
      dsh_catalog_sha: native.catalog_sha256,
      home: result.profile.dsh?.home,
      keys: result.profile.environment_keys,
    };
  });
  const data = binding.data;
  const resolved = data ? {
    ...d,
    dsh_sha: data.dsh_sha,
    dsh_catalog_sha: data.dsh_catalog_sha,
    dsh_home: d.dsh_home || data.home || "",
    environment_keys: [...new Set([...lines(d.environment_keys), ...data.keys])].join("\n"),
  } : d;
  return { ...binding, resolved };
}

export function ProfileEditor(props: {
  profile: Profile | null;
  knownProfiles?: readonly Profile[];
  onClose: () => void;
  /** `created` is set only when a brand-new profile was registered (not on edits). */
  onDone: (id: string, created?: Profile) => void;
}) {
  useLocale();
  return (
    <AgentLoaderEditor
      {...props}
      renderAdvanced={(animation, initial) => (
        <AdvancedProfileEditor {...props} animation={animation} initial={initial} />
      )}
    />
  );
}

function AdvancedProfileEditor({
  animation,
  initial,
  profile,
  knownProfiles = [],
  onClose,
  onDone,
}: {
  animation: AgentAnimationDraft;
  initial: InitialProfile | null;
  profile: Profile | null;
  knownProfiles?: readonly Profile[];
  onClose: () => void;
  /** `created` is set only when a brand-new profile was registered (not on edits). */
  onDone: (id: string, created?: Profile) => void;
}) {
  useLocale();
  const nodes = useResource("nodes", (signal) =>
    read("nodes.list", {}, signal),
  );
  const [draft, setDraft] = useState<Draft>(() => fromProfile(profile ?? initial));
  const action = useAction();
  const remote = draft.node_id !== "local";
  const node = remote ? nodes.data?.find((n) => n.id === draft.node_id) : null;
  const binding = useDshDirectory(draft);
  const resolved = binding.resolved;
  const bindingProblem = binding.loading
    ? agentT("正在读取 DSH 原生配置…", "Reading the DSH native configuration…")
    : binding.error?.message;
  const problems = problemsOf(resolved, !profile);
  if (bindingProblem) problems.unshift(bindingProblem);
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => {
    const rebind = [
      "dsh_source", "dsh_native_home", "dsh_native_profile", "dsh_provider_file", "dsh_provider",
    ].includes(key);
    setDraft({ ...draft, [key]: value, ...(rebind ? { dsh_sha: "", dsh_catalog_sha: "" } : {}) });
  };
  const text = (key: keyof Draft) => ({
    value: draft[key] as string,
    onChange: (e: { target: { value: string } }) =>
      set(key, e.target.value as never),
  });

  const switchProvider = (provider: Provider, base: Draft = draft): Draft => ({
    ...base,
    provider,
    web_search:
      provider === "dsh" || provider === 'minimax' || provider === 'zcode'
        ? "disabled"
        : (provider === "claude" || provider === 'antigravity' || provider === 'grok') && base.web_search === "cached"
          ? "disabled"
          : base.web_search,
    max_turns: provider === "claude" ? base.max_turns : "",
    ...(provider !== base.provider
      ? {
          executable: "",
          executable_arg: "",
          model: "",
          reasoning_effort: "",
          native: false,
        }
      : {}),
  });
  const adopt = (candidate: Candidate) => {
    const d = candidate.profile_draft;
    if (!d) return;
    setDraft({
      ...switchProvider(d.provider, draft),
      node_id: d.node_id,
      executable: d.executable,
      executable_arg: d.executable_args[0] ?? "",
      name: draft.name || d.name,
      id: profile || draft.id ? draft.id : candidate.candidate_id,
    });
  };
  const adopted = (candidate: Candidate) =>
    !!candidate.profile_draft &&
    candidate.provider === draft.provider &&
    candidate.node_id === draft.node_id &&
    candidate.profile_draft.executable === draft.executable.trim() &&
    (candidate.profile_draft.executable_args[0] ?? "") ===
      draft.executable_arg.trim();
  const submit = () => {
    if (problems.length || (!profile && animation.problem)) return;
    const next = { ...toProfile(resolved), ...(!profile && animation.selection ? { animation: animation.selection } : {}) };
    void action
      .run(
        "save",
        () =>
          profile
            ? mutate(
                "agent_profiles.update",
                {
                  id: profile.id,
                  expected_revision: profile.revision,
                  profile: next,
                },
                agentT("更新档案 ", "Update profile") + profile.name,
              )
            : mutate("agent_profiles.create", next, agentT("登记档案 ", "Register profile") + next.name),
        profile ? agentT("档案已更新", "Profile updated") : agentT("档案已登记", "Profile registered"),
      )
      .then((r) => { if (r) { window.dispatchEvent(new Event('crossnode:animations-changed')); onDone(r.id, profile ? undefined : r); } });
  };
  const pickFile = async (script = false) => {
    const selected = await action.run("browse", () =>
      read("system.select_file", { kind: script ? "script" : "agent" }),
    );
    if (!selected || selected.cancelled || !selected.path) return;
    const file = selected.path;
    setDraft((d) =>
      script || /\.(?:js|mjs|cjs)$/i.test(file)
        ? { ...d, executable: selected.node_executable, executable_arg: file }
        : {
            ...d,
            executable: selected.executable ?? file,
            executable_arg: selected.executable_args[0] ?? "",
          },
    );
  };
  const testProblem = bindingProblem ?? configProblems(resolved)[0] ?? null;
  const testProfile = toDraftProfile(resolved);
  const catalogReady = draft.provider !== "dsh" ||
    (!bindingProblem && configProblems({ ...resolved, model: "", reasoning_effort: "" }).length === 0);
  return (
    <Dialog
      open
      wide
      layout="fixed"
      height="lg"
      onClose={onClose}
      title={profile ? agentT("编辑档案 ", "Edit profile") + profile.name : agentT("登记 Agent 档案", "Register Agent profile")}
      description={
        profile
          ? agentT("基于修订 r", "Based on revision r") +
            profile.revision +
            agentT("。修改对之后新建的会话生效。", ". Changes apply to new sessions.")
          : agentT("选择 Agent 和运行位置。模型可在会话中切换。", "Choose an Agent and where it runs. Models can be switched in a conversation.")
      }
      onSubmit={submit}
      footer={
        <>
          <span
            className="grow"
            style={{ fontSize: 12.5, color: "var(--saffron-ink)" }}
          >
            {problems[0]}
          </span>
          <Button variant="quiet" onClick={onClose}>{agentT("取消", "Cancel")}</Button>
          <Button
            type="submit"
            variant="primary"
            disabled={problems.length > 0 || (!profile && !!animation.problem)}
            busy={action.busy === "save"}
          >
            {profile ? agentT("保存", "Save") : agentT("登记", "Register")}
          </Button>
        </>
      }
    >
      <ErrorNote error={action.error ?? nodes.error} />
      <div className="agent-connection-fields">
        <Field
          label={agentT("档案 ID", "Profile ID")}
          hint={profile ? agentT("不可修改", "Cannot be changed") : agentT("例如 claude-local", "For example, claude-local")}
        >
          <input
            className="input mono"
            maxLength={100}
            disabled={!!profile}
            {...text("id")}
          />
        </Field>
        <Field label={agentT("名称", "Name")}>
          <input className="input" maxLength={100} {...text("name")} />
        </Field>
        <Field
          label={agentT("运行节点", "Execution node")}
          hint={
            remote
              ? node
                ? node.connected
                  ? agentT("已连接 · 路径是该服务器上的绝对路径", "Connected · Use absolute paths on that server")
                  : agentT("未连接 · 测试前需先到「节点」连接", "Disconnected · Connect in Nodes before testing")
                : agentT("路径需是该服务器上的绝对路径", "Use an absolute path on that server")
              : agentT("Agent 进程在本机启动", "The Agent runs on this computer")
          }
        >
          <Select
            className="select"
            value={draft.node_id}
            onChange={(e) => set("node_id", e.target.value)}
          >
            <option value="local">{agentT("本机（local）", "This computer (local)")}</option>
            {(nodes.data ?? []).map((n) => (
              <option key={n.id} value={n.id}>
                {n.name} · {n.id}
                {n.connected ? "" : agentT("（未连接）", "(disconnected)")}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={agentT("Agent 类型", "Agent type")} group>
          <ProviderSelect
            label={agentT("Agent 类型", "Agent type")}
            value={draft.provider}
            onChange={(provider) => setDraft(switchProvider(provider))}
          />
        </Field>
      </div>
      {!profile && <AgentAnimationSelect provider={draft.provider} draft={animation} disabled={!!action.busy} />}
      <LocalDiscovery
          nodeId={draft.node_id}
          nodeName={node?.name}
          remotePlatform={node?.remote_platform}
          provider={draft.provider}
          knownProfiles={knownProfiles}
          autoRun
          adopted={adopted}
          onAdopt={adopt}
        />
      <div className="form-grid">
        <Field
          label={agentT("可执行文件", "Executable") + (remote ? agentT("（可选）", "(optional)") : "")}
          hint={remote ? agentT("留空使用节点设置", "Leave blank to use node settings") : undefined}
        >
          <div className="row">
            <input
              className="input mono"
              style={{ minWidth: 0, flex: 1 }}
              {...text("executable")}
              placeholder={remote ? agentT("留空继承节点路径", "Leave blank to inherit the node path") : agentT("选择 Agent 程序", "Choose Agent program")}
            />
            {!remote && (
              <Button
                small
                busy={action.busy === "browse"}
                onClick={() => void pickFile()}
              >{agentT("浏览…", "Browse…")}</Button>
            )}
          </div>
        </Field>
        <Field label={agentT("Node 入口脚本（可选）", "Node entry script (optional)")}>
          <div className="row">
            <input
              className="input mono"
              style={{ minWidth: 0, flex: 1 }}
              {...text("executable_arg")}
              placeholder="…/cli.js"
            />
            {!remote && (
              <Button small onClick={() => void pickFile(true)}>{agentT("选择脚本…", "Choose script…")}</Button>
            )}
          </div>
        </Field>
        <Field label={agentT("联网搜索", "Web search")}>
          <Select
            className="select"
            value={draft.web_search}
            disabled={draft.provider === "dsh" || draft.provider === 'minimax' || draft.provider === 'zcode'}
            onChange={(e) => set("web_search", e.target.value as WebSearch)}
          >
            <option value="disabled">{agentT("关闭", "Off")}</option>
            {draft.provider === "codex" ? (
              <option value="cached">{agentT("缓存", "Cached")}</option>
            ) : null}
            <option value="live">{agentT("实时", "Live")}</option>
          </Select>
        </Field>
        {draft.provider === "claude" ? (
          <Field label={agentT("最大轮数（可选）", "Maximum turns (optional)")} hint="1–1000">
            <input
              className="input"
              inputMode="numeric"
              {...text("max_turns")}
            />
          </Field>
        ) : null}
      </div>
      <div className="stack">
        <ModelOptions
          profile={testProfile}
          profileReady={catalogReady}
          remotePlatform={node?.remote_platform}
          model={draft.model}
          modelProvider={draft.model_provider || undefined}
          effort={draft.reasoning_effort}
          onChange={(model, reasoning_effort, provider) =>
            setDraft((d) => ({
              ...d,
              model,
              reasoning_effort,
              model_provider: provider ?? "",
            }))
          }
        />
        <span className="muted" style={{ fontSize: 12 }}>{agentT("以上为默认值，会话中可随时调整。", "These defaults can be changed during a conversation.")}</span>
      </div>
      <InheritedExecutable
        provider={draft.provider}
        remote={remote}
        node={node}
        executable={draft.executable}
      />
      <Field
        label={agentT("环境变量引用（每行一个名字）", "Environment references (one name per line)")}
        hint={binding.data
          ? agentT("自动引用 {0}", "Automatically includes {0}", { "0": binding.data.keys.join(", ") })
          : agentT("需要额外 API 环境变量时填写", "Add names of additional API environment variables")}
      >
        <textarea
          className="textarea mono"
          {...text("environment_keys")}
          placeholder="ANTHROPIC_API_KEY"
          style={{ minHeight: 64 }}
        />
      </Field>

      {draft.provider === 'minimax' && <MinimaxPlanHelp />}
      <div className="stack tight">
        <label className="check">
          <input
            type="checkbox"
            checked={draft.native}
            onChange={(e) => set("native", e.target.checked)}
          />{agentT("引用一份原生配置（", "Reference a native configuration (")}{providerLabel[draft.provider]}）
        </label>
        {draft.native ? (
          <div className="form-grid">
            {draft.provider === "codex" ? (
              <>
                <Field label={agentT("CODEX_HOME 目录", "CODEX_HOME directory")}>
                  <input className="input mono" {...text("codex_home")} />
                </Field>
                {!draft.codex_home.trim() ? (
                  <p className="muted" style={{ fontSize: 12 }}>
                    {agentT(
                      "留空会沿用默认的 ~/.codex。只想要 Crossnode 自带配置？",
                      "Leaving this empty uses the default ~/.codex. Prefer Crossnode's own configuration?",
                    )}{' '}
                    <button
                      type="button"
                      className="link"
                      onClick={() => set("native", false)}
                    >
                      {agentT("取消引用原生配置", "Stop referencing the native config")}
                    </button>
                  </p>
                ) : null}
                <Field label={agentT("原生配置名", "Native profile name")}>
                  <input className="input mono" {...text("codex_profile")} />
                </Field>
                <Field
                  label={agentT("固定配置摘要（可选）", "Pinned configuration digest (optional)")}
                  hint={agentT("填写后配置文件变化会拒绝启动", "Launch will be rejected if the pinned configuration changes")}
                >
                  <input
                    className="input mono"
                    {...text("codex_sha")}
                    placeholder="sha256:…"
                  />
                </Field>
              </>
            ) : draft.provider === "claude" ? (
              <Field label={agentT("CLAUDE_CONFIG_DIR 目录", "CLAUDE_CONFIG_DIR directory")}>
                <input className="input mono" {...text("claude_dir")} />
              </Field>
            ) : draft.provider === 'antigravity' ? (
              <>
                <Field label={agentT('Antigravity 配置目录（可选）', 'Antigravity configuration directory (optional)')}><input className="input mono" {...text('agy_gemini_dir')} /></Field>
                <Field label={agentT('应用目录名称', 'App directory name')} hint={agentT('使用独立目录；默认 crossnode', 'Uses an independent app directory; default crossnode')}><input className="input mono" {...text('agy_app_data_dir')} /></Field>
              </>
            ) : draft.provider === 'minimax' ? (
              <>
                <Field label={agentT('MiniMax 数据目录（可选）', 'MiniMax data directory (optional)')}>
                  <input className="input mono" {...text('minimax_data_dir')} />
                </Field>
                <Field label={agentT('原生配置名（可选）', 'Native profile name (optional)')}>
                  <input className="input mono" {...text('minimax_profile')} />
                </Field>
              </>
            ) : draft.provider === 'zcode' ? (
              <Field label={agentT('ZCode 数据目录（可选）', 'ZCode data directory (optional)')}>
                <input className="input mono" {...text('zcode_data_dir')} />
              </Field>
            ) : draft.provider === 'grok' ? (
              <Field label={agentT('GROK_HOME 目录（可选）', 'GROK_HOME directory (optional)')} hint={agentT('留空沿用系统的 GROK_HOME 或 ~/.grok', 'Leave blank to use GROK_HOME or ~/.grok')}>
                <input className="input mono" {...text('grok_home')} />
              </Field>
            ) : (
              <>
                <Field label={agentT("DSH 配置来源", "DSH configuration source")}>
                  <Select
                    className="select"
                    value={draft.dsh_source}
                    onChange={(e) => set("dsh_source", e.target.value as Draft["dsh_source"])}
                  >
                    <option value="home">{agentT("原生目录", "Native directory")}</option>
                    <option value="file">{agentT("provider 文件（.json）", "Provider file (.json)")}</option>
                  </Select>
                </Field>
                {draft.dsh_source === "home" ? (
                  <>
                    <Field
                      label={agentT("DSH 原生目录", "DSH native directory")}
                      hint={agentT("填写包含 profiles 的目录，例如用户目录下的 .dsh", "Enter the folder containing profiles, such as .dsh in your home directory")}
                    >
                      <input className="input mono" {...text("dsh_native_home")} />
                    </Field>
                    <Field
                      label={agentT("DSH 原生配置名", "DSH native profile")}
                      hint={agentT("例如 desktop 或 web", "For example, desktop or web")}
                    >
                      <input className="input mono" {...text("dsh_native_profile")} />
                    </Field>
                  </>
                ) : (
                  <Field label={agentT("provider 文件（.json）", "Provider file (.json)")}>
                    <input className="input mono" {...text("dsh_provider_file")} />
                  </Field>
                )}
                {binding.error && (
                  <Button small onClick={binding.reload}>{agentT("重新读取原生配置", "Retry native configuration")}</Button>
                )}
                <Field label={agentT("provider 名称", "Provider name")}>
                  <input className="input mono" {...text("dsh_provider")} />
                </Field>
                <Field label={agentT("provider 摘要（可选）", "Provider digest (optional)")}>
                  <input
                    className="input mono"
                    {...text("dsh_sha")}
                    placeholder={binding.data?.dsh_sha ?? "sha256:…"}
                  />
                </Field>
              </>
            )}
          </div>
        ) : null}
      </div>

      {draft.provider === "dsh" ? (
        <div className="stack tight">
          <span className="h3">{agentT("DeepseekHarness 隔离配置", "DeepSeek Harness isolated configuration")}</span>
          <Field
            label={agentT("专用 DSH 目录", "Dedicated DSH directory")}
            hint={
              agentT("配置名固定为 crossnode，路由 ", "Profile name is crossnode; route") +
              (draft.native ? draft.dsh_provider || "—" : "deepseek-official") +
              agentT("，不加载额外补丁", "; no additional patches loaded")
            }
          >
            <input className="input mono" {...text("dsh_home")} placeholder={binding.data?.home} />
          </Field>
        </div>
      ) : null}

      <DraftTestPanel
        profile={testProfile}
        problem={testProblem}
        provider={draft.provider}
        node={remote ? (node ?? null) : null}
      />
    </Dialog>
  );
}
