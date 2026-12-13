import { useAgentProfiles } from './lib-catalog-resources.ts';
import { t as agentT, useLocale } from './lib-i18n.ts';
import { useState } from 'react';
import { ID_PATTERN, mutate, read, type Data, type Params } from './lib-api.ts';
import { useResource } from './lib-hooks.ts';
import { bytes } from './lib-format.ts';
import { providerLabel } from './lib-labels.ts';
import { ChipSet, FileDrop, Segmented, fileBase64, isAbsolutePath, lines } from './ui-forms.tsx';
import { Button, Dialog, ErrorNote, Field, Notice, useAction } from './ui-kit.tsx';
import { Select } from './ui-select.tsx';
import {
  AGENT_PROVIDERS,
  AgentProviderPicker,
  type AgentProviderId,
} from './form-extension-import.tsx';

type ExtensionRecord = Data<'extensions.list'>[number];
type BindingRecord = Data<'extension_bindings.list'>[number];
type Provider = AgentProviderId;
type SkillFile = { path: string; content: string; encoding: 'utf8' | 'base64' };

const MAX_FILE = 256 * 1024;
const MAX_TOTAL = 1024 * 1024;
const MAX_FILES = 128;
const LABEL = /^[^\x00-\x1f\x7f]+$/;
const BLOCKED_ENV = new Set([
  'NODE_OPTIONS', 'NODE_PATH', 'PYTHONPATH', 'PYTHONSTARTUP', 'PYTHONHOME', 'DSH_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR',
  'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME',
  'XDG_CACHE_HOME', 'PATH', 'PATHEXT', 'COMSPEC', 'SHELL', 'BASH_ENV', 'ENV', 'RUBYOPT', 'PERL5OPT', 'JAVA_TOOL_OPTIONS',
  '_JAVA_OPTIONS',
]);
const envOk = (key: string) =>
  /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key) && !/^(LD_|DYLD_|CROSSNODE_)/i.test(key) && !BLOCKED_ENV.has(key.toUpperCase());

function fileBytes(file: SkillFile) {
  return file.encoding === 'utf8' ? new TextEncoder().encode(file.content).length : Math.floor((file.content.length * 3) / 4) - (file.content.endsWith('==') ? 2 : file.content.endsWith('=') ? 1 : 0);
}

/** Same rules as the backend's safeSkillPath, so problems show before submit. */
function safeSkillPath(value: string) {
  if (!value || value.length > 512 || value !== value.normalize('NFC') || /[\\<>:"|?*\x00-\x1f\x7f]/.test(value)) return false;
  if (value.startsWith('/') || /%(?:2e|2f|5c)/i.test(value)) return false;
  return value.split('/').every((segment) => {
    const n = segment.normalize('NFKC').toLowerCase();
    return (
      !!segment &&
      n !== '.' &&
      n !== '..' &&
      !/[. ]$/.test(segment) &&
      segment === segment.trim() &&
      !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment) &&
      !n.startsWith('.env') &&
      !['.git', '.ssh', '.aws', '.gnupg'].includes(n) &&
      !/^(?:auth|credentials?|secrets?|tokens?)(?:\.|$)/i.test(n) &&
      !/^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.|$)/i.test(n) &&
      !/\.(?:pem|key|p12|pfx)$/i.test(n)
    );
  });
}

async function readSkillFiles(files: File[]): Promise<{ files: SkillFile[]; skipped: string[] }> {
  const relative = files.map((f) => (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name);
  // A picked folder arrives as "folder/..."; strip the shared top-level folder so SKILL.md lands at the root.
  const tops = new Set(relative.map((p) => (p.includes('/') ? p.split('/')[0] : '')));
  const strip = tops.size === 1 && !tops.has('') ? [...tops][0].length + 1 : 0;
  const out: SkillFile[] = [];
  const skipped: string[] = [];
  for (let i = 0; i < files.length; i++) {
    const path = relative[i].slice(strip).normalize('NFC');
    if (!safeSkillPath(path)) {
      skipped.push(path);
      continue;
    }
    const buffer = new Uint8Array(await files[i].arrayBuffer());
    try {
      out.push({ path, content: new TextDecoder('utf-8', { fatal: true }).decode(buffer), encoding: 'utf8' });
    } catch {
      out.push({ path, content: await fileBase64(files[i]), encoding: 'base64' });
    }
  }
  return { files: out, skipped };
}

/* ---------- extension editor ---------- */

export function ExtensionEditor({
  kind,
  record,
  onClose,
  onDone,
}: {
  kind: 'skill' | 'mcp';
  record: ExtensionRecord | null;
  onClose: () => void;
  onDone: () => void;
}) {
  useLocale();
  const def = record?.definition;
  const skill = def?.kind === 'skill' ? def : null;
  const mcp = def?.kind === 'mcp' ? def : null;
  const nodes = useResource('nodes', (signal) => read('nodes.list', {}, signal));
  const extensions = useResource('extensions', (signal) => read('extensions.list', { include_archived: false }, signal));
  const [id, setId] = useState(def?.id ?? '');
  const [enabled, setEnabled] = useState(def?.enabled ?? true);
  // skill
  const [name, setName] = useState(skill?.metadata.name ?? mcp?.name ?? '');
  const [description, setDescription] = useState(skill?.metadata.description ?? '');
  const [version, setVersion] = useState(skill?.metadata.version ?? '1.0.0');
  const [providers, setProviders] = useState<Provider[]>(
    (skill?.metadata.providers as Provider[] | undefined) ?? [...AGENT_PROVIDERS],
  );
  const [enableProviders, setEnableProviders] = useState<AgentProviderId[]>([...AGENT_PROVIDERS]);
  const [requiredMcp, setRequiredMcp] = useState<string[]>(skill?.metadata.required_mcp_ids ?? []);
  const [files, setFiles] = useState<SkillFile[]>(skill?.files ?? [{ path: 'SKILL.md', content: '', encoding: 'utf8' }]);
  const [skipped, setSkipped] = useState<string[]>([]);
  // mcp
  const [nodeId, setNodeId] = useState(mcp?.node_id ?? 'local');
  const [transport, setTransport] = useState<'stdio' | 'http'>(mcp?.transport.type ?? 'stdio');
  const [command, setCommand] = useState(mcp?.transport.type === 'stdio' ? mcp.transport.command : '');
  const [args, setArgs] = useState(mcp?.transport.type === 'stdio' ? mcp.transport.args.join('\n') : '');
  const [cwd, setCwd] = useState(mcp?.transport.type === 'stdio' ? mcp.transport.cwd : '');
  const [envKeys, setEnvKeys] = useState(mcp?.transport.type === 'stdio' ? mcp.transport.environment_keys.join('\n') : '');
  const [url, setUrl] = useState(mcp?.transport.type === 'http' ? mcp.transport.url : '');
  const [bearer, setBearer] = useState(mcp?.transport.type === 'http' ? (mcp.transport.bearer_token_env ?? '') : '');
  const [startup, setStartup] = useState(mcp?.startup_timeout_ms ? String(mcp.startup_timeout_ms) : '');
  const [callTimeout, setCallTimeout] = useState(mcp?.call_timeout_ms ? String(mcp.call_timeout_ms) : '');
  const [tools, setTools] = useState((mcp?.allowed_tools ?? []).join('\n'));
  const [probeWarnings, setProbeWarnings] = useState<string[]>([]);
  const [trusted, setTrusted] = useState(!!mcp);
  const action = useAction();

  const total = files.reduce((n, f) => n + fileBytes(f), 0);
  const skillMd = files.find((f) => f.path === 'SKILL.md' && f.encoding === 'utf8');
  const problems: string[] = [];
  if (!record && !ID_PATTERN.test(id)) problems.push(agentT("ID 只能包含字母、数字、_ 和 -", "ID may contain letters, numbers, _ and - only"));
  if (!name.trim() || name.trim().length > 200 || !LABEL.test(name)) problems.push(agentT("名称 1–200 字", "Name must contain 1–200 characters"));
  if (kind === 'skill') {
    if (!description.trim() || description.length > 4000) problems.push(agentT("说明 1–4000 字", "Description must contain 1–4000 characters"));
    if (!/^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(version) || version.length > 100) problems.push(agentT("版本标签格式不对（如 1.0.0）", "Invalid version label (e.g. 1.0.0)"));
    if (!providers.length) problems.push(agentT("至少选一个适配产品", "Select at least one supported product"));
    if (!skillMd?.content.trim()) problems.push(agentT("根目录必须有非空的 UTF-8 SKILL.md", "The root must contain a non-empty UTF-8 SKILL.md"));
    if (files.length > MAX_FILES) problems.push(agentT("文件最多 128 个", "At most 128 files"));
    if (files.some((f) => fileBytes(f) > MAX_FILE)) problems.push(agentT("单个文件不能超过 256 KiB", "Each file must be at most 256 KiB"));
    if (total > MAX_TOTAL) problems.push(agentT("整个包不能超过 1 MiB", "The package must be at most 1 MiB"));
    const lower = files.map((f) => f.path.normalize('NFKC').toLowerCase());
    if (new Set(lower).size !== lower.length) problems.push(agentT("文件路径不能重复（不区分大小写）", "File paths must be unique (case insensitive)"));
  } else {
    if (transport === 'stdio') {
      if (!isAbsolutePath(command)) problems.push(agentT("命令须为连接器节点上的绝对路径", "Command must be an absolute path on the connector node"));
      if (!isAbsolutePath(cwd)) problems.push(agentT("工作目录须为绝对路径", "Working directory must be an absolute path"));
      if (lines(args).length > 128) problems.push(agentT("参数最多 128 个", "At most 128 arguments"));
      const keys = lines(envKeys);
      if (keys.some((k) => !envOk(k))) problems.push(agentT("包含不允许的环境变量引用", "Contains disallowed environment references"));
      if (new Set(keys.map((k) => k.toUpperCase())).size !== keys.length) problems.push(agentT("环境变量引用不能重复", "Environment references must be unique"));
    } else {
      let ok = false;
      try {
        const u = new URL(url);
        const host = u.hostname.toLowerCase();
        ok = !u.username && !u.password && !u.search && !u.hash && (u.protocol === 'https:' || (u.protocol === 'http:' && (host === 'localhost' || host === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(host))));
      } catch {
        ok = false;
      }
      if (!ok) problems.push(agentT("地址须为 HTTPS，或本机回环 HTTP；不要带用户名、查询或 #", "Use HTTPS or loopback HTTP without a username, query or fragment"));
      if (bearer && !envOk(bearer)) problems.push(agentT("令牌环境变量名不允许", "Token environment variable name is not allowed"));
    }
    const t = lines(tools);
    if (!t.length) problems.push(agentT("至少允许一个工具", "Allow at least one tool"));
    if (t.some((x) => !/^[A-Za-z0-9][A-Za-z0-9_.:/-]*$/.test(x) || x.length > 200)) problems.push(agentT("工具名格式不对", "Invalid tool name"));
    if (new Set(t).size !== t.length) problems.push(agentT("工具名不能重复", "Tool names must be unique"));
    for (const [label, v, max] of [[agentT("启动超时", "Startup timeout"), startup, 120000], [agentT("调用超时", "Call timeout"), callTimeout, 600000]] as const)
      if (v && (!/^\d+$/.test(v) || +v < 100 || +v > max)) problems.push(label + agentT("范围 100–", "Range 100–") + max + ' ms');
    if (!trusted) problems.push(agentT("确认你信任这个 MCP 服务", "Confirm that you trust this MCP service"));
  }

  const definition = (): Params<'extensions.create'> =>
    kind === 'skill'
      ? {
          id: id.trim(),
          kind: 'skill',
          enabled,
          metadata: { name: name.trim(), description: description.trim(), version, providers, required_mcp_ids: requiredMcp },
          files,
        }
      : {
          id: id.trim(),
          kind: 'mcp',
          name: name.trim(),
          node_id: nodeId,
          enabled,
          transport:
            transport === 'stdio'
              ? { type: 'stdio', command: command.trim(), args: lines(args), cwd: cwd.trim(), environment_keys: lines(envKeys) }
              : { type: 'http', url: url.trim(), ...(bearer ? { bearer_token_env: bearer } : {}) },
          ...(startup ? { startup_timeout_ms: Number(startup) } : {}),
          ...(callTimeout ? { call_timeout_ms: Number(callTimeout) } : {}),
          allowed_tools: lines(tools),
          approval: 'never',
          trust: 'owner_trusted',
        };

  const submit = () => {
    if (problems.length) return;
    const next = definition();
    void action
      .run(
        'save',
        async () => {
          if (record) {
            return mutate(
              'extensions.update',
              { id: record.definition.id, expected_revision: record.revision, definition: next },
              agentT('更新扩展 ', 'Update extension') + record.definition.id,
            );
          }
          const created = await mutate(
            'extensions.create',
            next,
            agentT('登记扩展 ', 'Register extension') + next.id,
          );
          if (enableProviders.length > 0) {
            await mutate(
              'extensions.set_providers',
              { id: next.id, providers: enableProviders },
              agentT('为所选 Agent 启用 ', 'Enable for selected Agents ') + next.id,
            );
          }
          return created;
        },
        record
          ? agentT(
              '已保存为新修订；已启动的会话不会自动切换',
              'New revision saved. Running sessions retain their current version.',
            )
          : enableProviders.length > 0
            ? agentT(
                '扩展已登记并为所选 Agent 启用',
                'Extension registered and enabled for selected Agents',
              )
            : agentT(
                '扩展已登记；可在列表中勾选要启用的 Agent',
                'Extension registered. Check the Agents you want to enable in the list.',
              ),
      )
      .then((r) => r && onDone());
  };

  const detectMcpTools = () => {
    if (nodeId !== 'local') return;
    if (transport === 'stdio' && !command.trim()) return;
    if (transport === 'http' && !url.trim()) return;
    setProbeWarnings([]);
    void action.run('detect-tools', async () => {
      const report = await read('extensions.probe_draft', {
        node_id: nodeId,
        transport:
          transport === 'stdio'
            ? {
                type: 'stdio',
                command: command.trim(),
                args: lines(args),
                ...(cwd.trim() ? { cwd: cwd.trim() } : {}),
                environment_keys: lines(envKeys),
              }
            : { type: 'http', url: url.trim(), ...(bearer ? { bearer_token_env: bearer } : {}) },
        ...(startup && /^\d+$/.test(startup) ? { startup_timeout_ms: Number(startup) } : {}),
      });
      if (report.resolved_transport.type === 'stdio') {
        setCommand(report.resolved_transport.command);
        setCwd(report.resolved_transport.cwd);
      }
      const names = report.tools
        .map((t) => t.name)
        .filter((n) => /^[A-Za-z0-9][A-Za-z0-9_.:/-]*$/.test(n))
        .slice(0, 256);
      if (!names.length && report.warnings?.length) throw new Error(report.warnings[0]);
      setProbeWarnings(report.warnings ?? []);
      if (names.length) setTools(names.join('\n'));
    }, agentT('已自动探测工具并补全路径', 'Tools detected and command resolved'));
  };

  const pick = (picked: File[]) =>
    void readSkillFiles(picked).then(({ files: next, skipped: rejected }) => {
      if (!next.length) return setSkipped(rejected);
      setFiles(next);
      setSkipped(rejected);
    });

  return (
    <Dialog
      open
      wide
      layout="fixed"
      height="lg"
      onClose={onClose}
      title={(record ? agentT("编辑", "Edit") : agentT("登记", "Register")) + (kind === 'skill' ? agentT(" Skill 包", "Skill package") : agentT(" MCP 服务", "MCP server"))}
      description={
        kind === 'skill'
          ? agentT("Skill 是按版本固定的任务说明和资源文件，由 Crossnode 提供给会话读取；其中的脚本不会自动执行，也不安装为原生插件。", "Skills provide versioned instructions and resources. Scripts do not run automatically and are not installed as native plugins.")
          : agentT("MCP 服务在连接器节点上运行或连接，只暴露允许的工具；它没有操作系统沙箱。保存后需要重新探测才能用于会话。", "MCP servers run or connect on the connector node with allowed tools and no OS sandbox. Probe again after saving.")
      }
      onSubmit={submit}
      footer={
        <>
          <span className="grow" style={{ fontSize: 12.5, color: 'var(--saffron-ink)' }}>
            {problems[0]}
          </span>
          <Button variant="quiet" onClick={onClose}>{agentT("取消", "Cancel")}</Button>
          <Button type="submit" variant="primary" disabled={problems.length > 0} busy={action.busy === 'save'}>
            {record ? agentT("保存为新修订", "Save new revision") : agentT("登记", "Register")}
          </Button>
        </>
      }
    >
      <ErrorNote error={action.error} />
      <div className="form-grid">
        <Field label="ID" hint={record ? agentT("不可修改", "Cannot be changed") : agentT("归档后不可复用", "Cannot be reused after archiving")}>
          <input className="input mono" value={id} disabled={!!record} onChange={(e) => setId(e.target.value)} />
        </Field>
        <Field label={agentT("名称", "Name")}>
          <input className="input" value={name} maxLength={200} onChange={(e) => setName(e.target.value)} />
        </Field>
        {kind === 'skill' ? (
          <Field label={agentT("版本标签", "Version label")}>
            <input className="input mono" value={version} onChange={(e) => setVersion(e.target.value)} />
          </Field>
        ) : (
          <Field label={agentT("连接器节点", "Connector node")} hint={nodeId === 'local' ? agentT("在本机运行或连接", "Run or connect locally") : agentT("当前版本只支持本机连接器，会话启动会被阻塞", "This version supports local connectors only; session launch will be blocked.")}>
            <Select className="select" value={nodeId} onChange={(e) => setNodeId(e.target.value)}>
              <option value="local">{agentT("本机（local）", "This computer (local)")}</option>
              {(nodes.data ?? []).map((n) => (
                <option key={n.id} value={n.id}>
                  {n.name}
                </option>
              ))}
            </Select>
          </Field>
        )}
      </div>
      <label className="check">
        <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />{agentT("启用", "Enable")}</label>

      {kind === 'skill' ? (
        <>
          <Field label={agentT("说明", "Description")} hint={agentT("会告诉模型什么时候应该用它", "Tells the model when to use it")}>
            <textarea className="textarea" value={description} maxLength={4000} onChange={(e) => setDescription(e.target.value)} />
          </Field>
          <div className="form-grid">
            <div className="field">
              <span>{agentT("适配产品", "Supported products")}</span>
              <ChipSet label={agentT("适配", "Compatibility")} value={providers} onChange={setProviders} options={([...AGENT_PROVIDERS] as Provider[]).map((p) => ({ id: p, label: providerLabel[p] }))} />
            </div>
            <div className="field">
              <span>{agentT("依赖的 MCP", "Required MCP servers")}</span>
              <ChipSet
                label={agentT("依赖", "Dependencies")}
                value={requiredMcp}
                onChange={setRequiredMcp}
                options={(extensions.data ?? []).filter((x) => x.definition.kind === 'mcp').map((x) => ({ id: x.definition.id, label: <span className="mono">{x.definition.id}</span> }))}
              />
            </div>
          </div>
          <div className="field">
            <span>{agentT("文件（", "Files (")}{files.length}{agentT("个 ·", "items ·")}{bytes(total)} / 1 MiB）
            </span>
            <FileDrop directory multiple onFiles={pick}>
              <b style={{ color: 'var(--ink)' }}>{agentT("选择 Skill 文件夹替换全部文件", "Choose a Skill folder to replace all files")}</b>
              <span>{agentT("须包含根目录 SKILL.md；凭据、.env、.git 等路径会被拒绝。仅在本地读取，保存时才提交。", "Include SKILL.md at the root. Credentials, .env and .git paths are rejected. Files stay local until saving.")}</span>
            </FileDrop>
            {skipped.length ? <span className="err">{agentT("已跳过不允许的路径：", "Skipped disallowed paths: ")}{skipped.slice(0, 6).join('、')}{skipped.length > 6 ? agentT(" 等", "and others") : ''}</span> : null}
            <div className="chips">
              {files.map((f) => (
                <span key={f.path} className="tag" title={f.encoding}>
                  <span className="mono">{f.path}</span> · {bytes(fileBytes(f))}
                </span>
              ))}
            </div>
          </div>
          {skillMd ? (
            <Field label="SKILL.md" hint={agentT("可直接编辑", "Editable")}>
              <textarea
                className="textarea mono"
                style={{ minHeight: 180 }}
                value={skillMd.content}
                onChange={(e) => setFiles(files.map((f) => (f === skillMd ? { ...f, content: e.target.value } : f)))}
              />
            </Field>
          ) : null}
        </>
      ) : (
        <>
          <div className="field">
            <span>{agentT("传输", "Transport")}</span>
            <Segmented label={agentT("传输", "Transport")} value={transport} onChange={setTransport} options={[['stdio', agentT("本地进程 stdio", "Local process (stdio)")], ['http', agentT("远程 HTTP", "Remote HTTP")]]} />
          </div>
          {transport === 'stdio' ? (
            <div className="form-grid">
              <Field label={agentT("命令（绝对路径）", "Command (absolute path)")}>
                <input className="input mono" value={command} onChange={(e) => setCommand(e.target.value)} />
              </Field>
              <Field label={agentT("工作目录（绝对路径）", "Working directory (absolute path)")}>
                <input className="input mono" value={cwd} onChange={(e) => setCwd(e.target.value)} />
              </Field>
              <Field label={agentT("参数（每行一个）", "Arguments (one per line)")}>
                <textarea className="textarea mono" value={args} onChange={(e) => setArgs(e.target.value)} style={{ minHeight: 64 }} />
              </Field>
              <Field label={agentT("环境变量引用（每行一个名字）", "Environment references (one name per line)")} hint={agentT("只引用名字，由节点解析取值", "Reference names only; values are resolved on the node")}>
                <textarea className="textarea mono" value={envKeys} onChange={(e) => setEnvKeys(e.target.value)} style={{ minHeight: 64 }} />
              </Field>
            </div>
          ) : (
            <div className="form-grid">
              <Field label={agentT("地址", "Address")}>
                <input className="input mono" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://mcp.example.com/mcp" />
              </Field>
              <Field label={agentT("令牌环境变量（可选）", "Token environment variable (optional)")} hint={agentT("令牌值不会进入定义", "Token values are not stored in the definition")}>
                <input className="input mono" value={bearer} onChange={(e) => setBearer(e.target.value)} />
              </Field>
            </div>
          )}
          <div className="form-grid">
            <div className="field">
              <div className="ext-probe-draft-row">
                <span>{agentT("允许的工具（每行一个）", "Allowed tools (one per line)")}</span>
                {nodeId === 'local' && (
                  <Button
                    small
                    variant="quiet"
                    icon="link"
                    busy={action.busy === 'detect-tools'}
                    disabled={
                      transport === 'stdio' ? !command.trim() : !url.trim()
                    }
                    onClick={detectMcpTools}
                  >
                    {agentT("自动探测工具", "Auto-detect tools")}
                  </Button>
                )}
              </div>
              <textarea className="textarea mono" value={tools} onChange={(e) => setTools(e.target.value)} />
              {probeWarnings.length > 0 && (
                <div role="status" className="hint">
                  {agentT('已跳过以下工具', 'Skipped tools')}
                  <ul>{probeWarnings.map((warning, i) => <li key={i}>{warning}</li>)}</ul>
                </div>
              )}
              <span className="hint">{agentT("可点「自动探测工具」自动解析命令路径并填入可用工具", "Click Auto-detect tools to resolve command paths and populate discovered tools")}</span>
            </div>
            <div className="stack tight">
              <Field label={agentT("启动超时 ms（可选）", "Startup timeout in ms (optional)")}>
                <input className="input" inputMode="numeric" value={startup} onChange={(e) => setStartup(e.target.value.trim())} />
              </Field>
              <Field label={agentT("调用超时 ms（可选）", "Call timeout in ms (optional)")}>
                <input className="input" inputMode="numeric" value={callTimeout} onChange={(e) => setCallTimeout(e.target.value.trim())} />
              </Field>
            </div>
          </div>
          <label className="check">
            <input type="checkbox" checked={trusted} onChange={(e) => setTrusted(e.target.checked)} />{agentT("我信任这个服务：它以连接器节点上的用户身份运行，没有操作系统沙箱", "I trust this service: it runs as the connector node user without an OS sandbox")}</label>
        </>
      )}
      {!record && (
        <AgentProviderPicker
          value={enableProviders}
          onChange={setEnableProviders}
          title={agentT("登记后在这些 Agent 里启用", "Enable in these Agents after registering")}
          hint={agentT("可在列表随时勾选调整", "Toggle anytime in the list")}
        />
      )}
      {record ? <Notice tone="muted">{agentT("保存会产生新修订和新的定义摘要。引用旧版本的活动会话保持冻结版本，续接时会因版本变化被拒绝。", "Saving creates a new revision and digest. Active sessions retain their pinned version; resuming may be rejected after a version change.")}</Notice> : null}
    </Dialog>
  );
}

/* ---------- binding editor ---------- */

type ScopeType = 'global' | 'provider' | 'agent' | 'project' | 'session';

export function BindingEditor({ record, onClose, onDone }: { record: BindingRecord | null; onClose: () => void; onDone: () => void }) {
  useLocale();
  const def = record?.definition;
  const extensions = useResource('extensions', (signal) => read('extensions.list', { include_archived: false }, signal));
  const profiles = useAgentProfiles(false);
  const projects = useResource('projects', (signal) => read('projects.list', {}, signal));
  const [id, setId] = useState(def?.id ?? '');
  const [scope, setScope] = useState<ScopeType>(def?.scope.type ?? 'global');
  const [target, setTarget] = useState(def && 'target_id' in def.scope ? def.scope.target_id : '');
  const [allow, setAllow] = useState<string[]>(def?.allow ?? []);
  const [deny, setDeny] = useState<string[]>(def?.deny ?? []);
  const [enabled, setEnabled] = useState(def?.enabled ?? true);
  const action = useAction();
  const options = (extensions.data ?? []).map((x) => ({
    id: x.definition.id,
    label: (
      <>
        {x.definition.kind === 'mcp' ? 'MCP' : 'Skill'} · <span className="mono">{x.definition.id}</span>
      </>
    ),
  }));
  const known = new Set(options.map((o) => o.id));
  // Archived IDs stay visible so an edit never silently drops them.
  for (const extra of [...allow, ...deny]) if (!known.has(extra)) options.push({ id: extra, label: <span className="mono">{extra}{agentT("（已归档或未知）", "(archived or unknown)")}</span> });
  const problems = [
    !record && !ID_PATTERN.test(id) && agentT("ID 格式不对", "Invalid ID"),
    scope !== 'global' && !ID_PATTERN.test(target) && agentT("填写作用对象", "Enter a target"),
    allow.some((x) => deny.includes(x)) && agentT("同一个扩展不要同时允许和拒绝（拒绝会优先）", "Do not allow and deny the same extension; deny takes precedence"),
    !allow.length && !deny.length && agentT("至少设置一项允许或拒绝", "Add at least one allow or deny entry"),
  ].filter(Boolean) as string[];
  const binding: Params<'extension_bindings.create'> = {
    id: id.trim(),
    scope:
      scope === 'global'
        ? { type: 'global' }
        : scope === 'provider'
          ? { type: 'provider', target_id: target.trim() as AgentProviderId }
          : { type: scope, target_id: target.trim() },
    allow,
    deny,
    enabled,
  };
  return (
    <Dialog
      open
      wide
      layout="fixed"
      height="md"
      onClose={onClose}
      title={record ? agentT("编辑分配规则 ", "Edit assignment rule") + record.definition.id : agentT("新建分配规则", "New assignment rule")}
      description={agentT("所有适用规则的允许项合并，任何适用的拒绝项优先。规则变化不会给已启动的会话增权；移除或拒绝会撤销受影响的活动会话。", "Applicable allows are combined; any deny takes precedence. Changes do not expand running-session access. Removal or denial revokes affected sessions.")}
      onSubmit={() =>
        !problems.length &&
        void action
          .run(
            'save',
            () =>
              record
                ? mutate('extension_bindings.update', { id: record.definition.id, expected_revision: record.revision, binding }, agentT("更新分配规则 ", "Update assignment rule") + record.definition.id)
                : mutate('extension_bindings.create', binding, agentT("新建分配规则 ", "New assignment rule") + binding.id),
            agentT("规则已保存", "Rule saved"),
          )
          .then((r) => r && onDone())
      }
      footer={
        <>
          <span className="grow" style={{ fontSize: 12.5, color: 'var(--saffron-ink)' }}>
            {problems[0]}
          </span>
          <Button variant="quiet" onClick={onClose}>{agentT("取消", "Cancel")}</Button>
          <Button type="submit" variant="primary" disabled={problems.length > 0} busy={action.busy === 'save'}>{agentT("保存", "Save")}</Button>
        </>
      }
    >
      <ErrorNote error={action.error} />
      <div className="form-grid">
        <Field label={agentT("规则 ID", "Rule ID")}>
          <input className="input mono" value={id} disabled={!!record} onChange={(e) => setId(e.target.value)} />
        </Field>
        <div className="field">
          <span>{agentT("作用范围", "Scope")}</span>
          <Segmented
            label={agentT("范围", "Scope")}
            value={scope}
            onChange={(next) => (setScope(next), setTarget(''))}
            options={[
              ['global', agentT("全局", "Global")],
              ['provider', agentT("Agent 类型", "Agent type")],
              ['agent', agentT("Agent 档案", "Agent profile")],
              ['project', agentT("项目", "Project")],
              ['session', agentT("单个会话", "Single session")],
            ]}
          />
        </div>
        {scope === 'provider' ? (
          <Field label={agentT("Agent 类型", "Agent type")}>
            <Select className="select" value={target} onChange={(e) => setTarget(e.target.value)}>
              <option value="">{agentT("选择…", "Choose…")}</option>
              {AGENT_PROVIDERS.map((p) => (
                <option key={p} value={p}>
                  {providerLabel[p] ?? p}
                </option>
              ))}
            </Select>
          </Field>
        ) : scope === 'agent' ? (
          <Field label={agentT("档案", "Profile")}>
            <Select className="select" value={target} onChange={(e) => setTarget(e.target.value)}>
              <option value="">{agentT("选择…", "Choose…")}</option>
              {(profiles.data ?? []).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </Select>
          </Field>
        ) : scope === 'project' ? (
          <Field label={agentT("项目", "Project")}>
            <Select className="select" value={target} onChange={(e) => setTarget(e.target.value)}>
              <option value="">{agentT("选择…", "Choose…")}</option>
              {(projects.data ?? []).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </Select>
          </Field>
        ) : scope === 'session' ? (
          <Field label={agentT("会话 ID", "Session ID")} hint={agentT("可以是将要创建的会话", "May refer to a session not created yet")}>
            <input className="input mono" value={target} onChange={(e) => setTarget(e.target.value)} />
          </Field>
        ) : null}
      </div>
      <div className="field">
        <span>{agentT("允许", "Allow")}</span>
        <ChipSet label={agentT("允许", "Allow")} value={allow} onChange={setAllow} options={options} />
      </div>
      <div className="field">
        <span>{agentT("拒绝（优先于任何允许）", "Deny (overrides all allow rules)")}</span>
        <ChipSet label={agentT("拒绝", "Deny")} value={deny} onChange={setDeny} options={options} />
      </div>
      <label className="check">
        <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />{agentT("启用这条规则", "Enable this rule")}</label>
    </Dialog>
  );
}
