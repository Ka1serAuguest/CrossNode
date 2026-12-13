import { MinimaxPlanHelp } from './ui-minimax-plan.tsx';
import { patchAgentProfile, useAgentProfiles, useAppearances } from './lib-catalog-resources.ts';
import { t as agentT, useLocale } from './lib-i18n.ts';
import { agentLabels } from './lib-agent-localization.ts';
import { startTransition, useEffect, useRef, useState } from 'react';
import { mutate, read, type Params } from './lib-api.ts';
import { useResource } from './lib-hooks.ts';
import { ago, clock, pretty } from './lib-format.ts';
import { presenceLabel, providerLabel } from './lib-labels.ts';
import {
  PRESENCE_STATES,
  type Appearance,
  type AppearanceRecord,
  type NodeRecord,
  type PresenceState,
  type Profile,
} from './lib-types.ts';
import { Button, CopyId, Empty, ErrorNote, Field, Loading, Notice, Pill, Tabs, useAction } from './ui-kit.tsx';
import { Icon } from './ui-icons.tsx';
import { ProviderMark } from './ui-provider-mark.tsx';
import { CodexNetworkSettings } from './ui-codex-network.tsx';
import { ProfileSessionDefaults } from './ui-profile-defaults.tsx';
import { Avatar, characterClipsFor } from './ui-avatar.tsx';
import { characterLabelForProvider } from './lib-agent-character.ts';
import { CharacterLibrary } from './ui-character-library.tsx';
import { ProfileEditor } from './form-profile.tsx';
import { lazyView } from './ui-lazy-view.tsx';
import { markMemberCardSeen, memberCardArt, memberCardSeen, memberNumber, preloadMemberCardArt, type MemberCardArt } from './lib-member-card.ts';
import './styles-agents.css';

const loadMemberCard = () => import('./ui-member-card.tsx');
const MemberCardReveal = lazyView(async () => ({ default: (await loadMemberCard()).MemberCardReveal }));
/** Longest the reveal waits for its code and art before opening anyway. */
const MEMBER_CARD_WAIT_MS = 1500;
/** A short breath after the editor closes, so the reveal reads as its own moment. */
const MEMBER_CARD_PAUSE_MS = 280;

/** Code and art for the reveal, so it can open the moment the editor closes. */
function prepareMemberCard(art?: MemberCardArt): Promise<void> {
  const ready = Promise.all([loadMemberCard(), preloadMemberCardArt(art)]).then(() => undefined, () => undefined);
  return Promise.race([ready, new Promise<void>((resolve) => window.setTimeout(resolve, MEMBER_CARD_WAIT_MS))]);
}

const AnimationEditor = lazyView(async () => ({ default: (await import('./ui-animation-editor.tsx')).AnimationEditor }));
const ProfileMemoriesTab = lazyView(async () => ({ default: (await import('./view-memories.tsx')).ProfileMemoriesTab }));

const ID = /^[a-zA-Z0-9_-]{1,100}$/;
const CONTROL = /[\x00-\x1f\x7f]/;

function webSearchText(mode: Profile['web_search']): string {
  switch (mode) {
    case 'live':
      return agentT('实时搜索', 'Live');
    case 'cached':
      return agentT('缓存优先', 'Cached');
    default:
      return agentT('已关闭', 'Off');
  }
}

export function AgentsView() {
  useLocale();
  // Archived profiles are a separate, explicitly entered view; it never persists
  // across visits so the page always opens on the active roster.
  const [showArchived, setShowArchived] = useState(false);
  const profiles = useAgentProfiles(true);
  const appearances = useAppearances();
  const nodes = useResource('nodes', (signal) => read('nodes.list', {}, signal));
  const [selected, setSelected] = useState<string | null>(null);
  const [editing, setEditing] = useState<Profile | 'new' | null>(null);
  const [reveal, setReveal] = useState<{ profile: Profile; art: MemberCardArt; number: number } | null>(null);
  const [query, setQuery] = useState('');

  // Registering may end in a card reveal: fetch it while the form is being filled in.
  useEffect(() => {
    if (editing === 'new') void prepareMemberCard();
  }, [editing]);

  const allProfiles = profiles.data ?? [];
  const archivedCount = allProfiles.filter((profile) => profile.archived_at).length;
  const list = allProfiles.filter((profile) => !!profile.archived_at === showArchived);
  const showSearch = list.length > 5;
  const openView = (archived: boolean) => {
    setShowArchived(archived);
    setSelected(null);
    setQuery('');
  };
  const trimmedQuery = showSearch ? query.trim().toLowerCase() : '';
  const filteredList = trimmedQuery
    ? list.filter((profile) => {
        const appearance = appearances.data?.find((a) => a.agent_profile_id === profile.id);
        const node = profile.node_id === 'local' ? null : nodes.data?.find((n) => n.id === profile.node_id);
        const haystack = [
          profile.name,
          profile.id,
          profile.provider,
          providerLabel[profile.provider] ?? '',
          profile.node_id,
          node?.name ?? '',
          appearance?.appearance.label ?? '',
        ]
          .join(' ')
          .toLowerCase();
        return haystack.includes(trimmedQuery);
      })
    : list;

  const current = filteredList.find((p) => p.id === selected) ?? filteredList[0] ?? list.find((p) => p.id === selected) ?? list[0] ?? null;
  const currentAppearance = current ? appearances.data?.find((a) => a.agent_profile_id === current.id) : undefined;
  const currentNode = current && current.node_id !== 'local' ? nodes.data?.find((n) => n.id === current.node_id) ?? null : null;

  return (
    <div className="page agents-page master-detail-page" data-view={showArchived ? 'archived' : 'active'}>
      <header className="page-head agents-page-head">
        <div className="titles">
          {showArchived ? (
            <nav className="agents-crumbs" aria-label={agentT('位置', 'Location')}>
              <button type="button" className="agents-crumb-link" onClick={() => openView(false)}>
                {agentT('成员档案', 'Agent profiles')}
              </button>
              <Icon name="chev" size={12} />
              <span aria-current="page">{agentT('已归档', 'Archived')}</span>
            </nav>
          ) : null}
          <h1 className="h1">{showArchived ? agentT('已归档的成员档案', 'Archived profiles') : agentT('成员档案', 'Agent profiles')}</h1>
          <p className="lede">
            {showArchived
              ? agentT(
                  '这些成员已停用，配置为只读，新建会话时无法选择。永久删除后不可恢复，已有会话记录会保留。',
                  'These profiles are read-only and unavailable for new conversations. Permanent deletion keeps existing conversation history.',
                )
              : agentT('管理 Agent 的连接、诊断与展示设置。', 'Manage Agent connections, diagnostics and appearance.')}
          </p>
        </div>
        <div className="agents-head-actions">
          <Button
            variant="quiet"
            icon="refresh"
            disabled={profiles.loading}
            onClick={() => {
              profiles.reload();
              nodes.reload();
              appearances.reload();
            }}
          >
            {agentT('刷新', 'Refresh')}
          </Button>
          {showArchived ? (
            <Button variant="primary" icon="back" onClick={() => openView(false)}>
              {agentT('返回成员档案', 'Back to profiles')}
            </Button>
          ) : (
            <>
              {archivedCount ? (
                <Button icon="archive" onClick={() => openView(true)}>
                  {agentT('已归档', 'Archived')}
                  <span className="agents-count-badge">{archivedCount}</span>
                </Button>
              ) : null}
              <Button variant="primary" icon="plus" onClick={() => setEditing('new')}>
                {agentT('登记档案', 'Register profile')}
              </Button>
            </>
          )}
        </div>
      </header>
      <ErrorNote error={profiles.error} onRetry={profiles.reload} />
      {!profiles.data && profiles.loading ? (
        <Loading label={agentT('读取档案', 'Load profile')} />
      ) : !list.length && showArchived ? (
        <div className="agents-detail-card">
          <div className="agents-detail-body">
            <Empty
              title={agentT('没有已归档的档案', 'No archived profiles')}
              action={
                <Button variant="primary" icon="back" onClick={() => openView(false)}>
                  {agentT('返回成员档案', 'Back to profiles')}
                </Button>
              }
            >
              {agentT('归档的成员会出现在这里，可以查看或永久删除。', 'Archived members appear here, where you can review or permanently delete them.')}
            </Empty>
          </div>
        </div>
      ) : !list.length ? (
        <div className="agents-detail-card">
          <div className="agents-detail-body">
            <Empty
              title={agentT('还没有 Agent 档案', 'No Agent profiles yet')}
              action={
                <Button variant="primary" icon="plus" onClick={() => setEditing('new')}>
                  {agentT('登记第一个档案', 'Register your first profile')}
                </Button>
              }
            >
              {agentT(
                '档案引用一个已在原生环境里配好的 Claude Code、Codex 或 DeepseekHarness，以及它运行的节点。',
                'Profiles reference a configured native Agent and its execution node.',
              )}
            </Empty>
          </div>
        </div>
      ) : (
        <div className="agents-studio">
          <aside
            className="agents-roster-card"
            aria-label={showArchived ? agentT('已归档成员', 'Archived members') : agentT('已登记成员', 'Registered members')}
          >
            <div className="agents-roster-head">
              <span>
                {showArchived ? <Icon name="archive" size={13} /> : null}
                {showArchived ? agentT('已归档成员', 'Archived members') : agentT('已登记成员', 'Registered members')}
              </span>
              <span className="agents-roster-count">{filteredList.length}</span>
            </div>
            {showSearch ? (
              <div className="agents-roster-search">
                <Icon name="search" size={14} />
                <input
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={agentT('搜索成员名称或节点…', 'Filter by name or node…')}
                  aria-label={agentT('搜索成员档案', 'Search Agent profiles')}
                />
              </div>
            ) : null}
            <div className="agents-roster-list" role="listbox" aria-label={agentT('Agent 档案', 'Agent profile')}>
              {filteredList.length ? (
                filteredList.map((profile) => {
                  const appearance = appearances.data?.find((a) => a.agent_profile_id === profile.id);
                  const node = profile.node_id === 'local' ? null : nodes.data?.find((n) => n.id === profile.node_id);
                  const online = profile.node_id === 'local' || !!node?.connected;
                  const dotState = profile.archived_at ? 'archived' : online ? 'live' : 'offline';
                  return (
                    <button
                      key={profile.id}
                      type="button"
                      className="agents-roster-item"
                      role="option"
                      aria-selected={current?.id === profile.id}
                      data-archived={profile.archived_at ? '1' : undefined}
                      onClick={() => setSelected(profile.id)}
                    >
                      <span className="agents-roster-avatar">
                        <Avatar
                          seedId={profile.id}
                          provider={profile.provider}
                          state={profile.archived_at ? 'cancelled' : online ? 'standby' : 'disconnected'}
                          appearance={appearance?.appearance}
                          size={38}
                          label={profile.name}
                        />
                        <span className="agents-roster-dot" data-state={dotState} aria-hidden="true" />
                      </span>
                      <span className="agents-roster-meta">
                        <span className="agents-roster-title-row">
                          <span className="agents-roster-name">{appearance?.appearance.label ?? profile.name}</span>
                          <ProviderMark provider={profile.provider} size={13} />
                        </span>
                        <span className="agents-roster-sub">
                          {providerLabel[profile.provider] ?? profile.provider} ·{' '}
                          {profile.node_id === 'local' ? agentT('本机', 'This computer') : (node?.name ?? profile.node_id)}
                          {profile.archived_at
                            ? agentT(' · 归档于 ', ' · Archived ') + ago(profile.archived_at)
                            : online
                              ? ''
                              : agentT(' · 未连接', ' · Disconnected')}
                        </span>
                      </span>
                    </button>
                  );
                })
              ) : (
                <p className="agents-roster-empty">{agentT('没有匹配的成员档案。', 'No matching profiles.')}</p>
              )}
            </div>
          </aside>
          {current ? (
            <ProfileDetail
              key={current.id}
              profile={current}
              appearance={currentAppearance}
              node={currentNode}
              onAppearanceSaved={appearances.reload}
              onEdit={() => setEditing(current)}
              onChanged={(updated) => {
                if (updated) patchAgentProfile(updated);
                else profiles.reload();
              }}
              onDeleted={() => {
                setSelected(null);
                profiles.reload();
              }}
            />
          ) : null}
        </div>
      )}
      {editing ? (
        <ProfileEditor
          knownProfiles={profiles.data ?? []}
          profile={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onDone={(id, created) => {
            setEditing(null);
            setSelected(id);
            profiles.reload();
            // A brand-new member with card art gets its collectible once, after the dialog has closed.
            const art = created ? memberCardArt(created.provider) : null;
            if (created && art && !memberCardSeen(created.id)) {
              markMemberCardSeen(created.id);
              const number = memberNumber(created, [...(profiles.data ?? []), created]);
              // Usually already prepared while the form was open; after a short pause the reveal
              // fades in. The transition keeps a loading placeholder from flashing.
              const pause = new Promise<void>((resolve) => window.setTimeout(resolve, MEMBER_CARD_PAUSE_MS));
              void Promise.all([prepareMemberCard(art), pause]).then(() =>
                startTransition(() => setReveal({ profile: created, art, number })),
              );
            }
          }}
        />
      ) : null}
      {reveal ? (
        <MemberCardReveal
          profile={reveal.profile}
          art={reveal.art}
          number={reveal.number}
          onClose={() => setReveal(null)}
        />
      ) : null}
    </div>
  );
}

type DetailTab = 'info' | 'diagnose' | 'look' | 'memories' | 'history';

function ProfileDetail({
  profile,
  appearance,
  node,
  onAppearanceSaved,
  onEdit,
  onChanged,
  onDeleted,
}: {
  profile: Profile;
  appearance?: AppearanceRecord;
  node?: NodeRecord | null;
  onAppearanceSaved: () => void;
  onEdit: () => void;
  onChanged: (updated?: Profile) => void;
  onDeleted: () => void;
}) {
  useLocale();
  const [tab, setTab] = useState<DetailTab>('info');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const action = useAction();
  const archived = !!profile.archived_at;
  const local = profile.node_id === 'local';
  const online = local || !!node?.connected;
  const displayName = appearance?.appearance.label?.trim() || profile.name;
  const showRawName = displayName !== profile.name;
  const nodeLabel = local ? agentT('本机', 'Local') : (node?.name ?? profile.node_id);

  return (
    <section className="agents-detail-card" aria-label={profile.name}>
      <header className="agents-detail-head">
        <div className="agents-hero-main">
          <Avatar
            seedId={profile.id}
            provider={profile.provider}
            state={archived ? 'cancelled' : online ? 'standby' : 'disconnected'}
            appearance={appearance?.appearance}
            size={48}
            label={profile.name}
          />
          <div className="agents-hero-copy">
            <div className="agents-hero-title-row">
              <h2 className="agents-hero-title">{displayName}</h2>
              {showRawName ? <span className="agents-hero-alias">({profile.name})</span> : null}
              <span className="agents-engine-chip">
                <ProviderMark provider={profile.provider} size={13} />
                {providerLabel[profile.provider] ?? profile.provider}
              </span>
              {archived ? (
                <Pill tone="muted">{agentT('已归档', 'Archived')}</Pill>
              ) : local ? (
                <Pill tone="ended">{agentT('本机就绪', 'Local ready')}</Pill>
              ) : online ? (
                <Pill tone="ended">{nodeLabel} · {agentT('已连接', 'Connected')}</Pill>
              ) : (
                <Pill tone="wait">{nodeLabel} · {agentT('未连接', 'Disconnected')}</Pill>
              )}
            </div>
            <div className="agents-hero-sub">
              <CopyId value={profile.id} />
              <span className="agents-hero-sep" aria-hidden="true">·</span>
              <span className="mono">r{profile.revision}</span>
              <span className="agents-hero-sep" aria-hidden="true">·</span>
              <span>{agentT('更新于 ', 'Updated ')}{clock(profile.updated_at)}</span>
            </div>
          </div>
        </div>
        <div className="agents-hero-actions">
          {!archived ? (
            <>
              <Button small icon="rename" onClick={onEdit}>
                {agentT('编辑', 'Edit')}
              </Button>
              <Button
                small
                variant="quiet"
                icon="archive"
                busy={action.busy === 'archive'}
                onClick={() => {
                  void action
                    .run(
                      'archive',
                      () =>
                        mutate(
                          'agent_profiles.archive',
                          { id: profile.id, expected_revision: profile.revision },
                          agentT('归档档案 ', 'Archive profile ') + profile.name,
                        ),
                      agentT('档案已归档', 'Profile archived'),
                    )
                    .then((r) => r && onChanged());
                }}
              >
                {agentT('归档', 'Archive')}
              </Button>
            </>
          ) : confirmDelete ? (
            <div className="agents-delete-confirm" role="group" aria-label={agentT('确认永久删除', 'Confirm permanent delete')}>
              <span>{agentT('删除后无法恢复', 'This cannot be undone')}</span>
              <Button small variant="quiet" onClick={() => setConfirmDelete(false)} disabled={action.busy === 'delete'}>
                {agentT('取消', 'Cancel')}
              </Button>
              <Button
                small
                variant="danger"
                icon="trash"
                busy={action.busy === 'delete'}
                onClick={() => {
                  void action
                    .run(
                      'delete',
                      () =>
                        mutate(
                          'agent_profiles.delete',
                          { id: profile.id, expected_revision: profile.revision },
                          agentT('永久删除档案 ', 'Delete profile ') + profile.name,
                        ),
                      agentT('档案已永久删除', 'Profile deleted'),
                    )
                    .then((r) => {
                      setConfirmDelete(false);
                      if (r) onDeleted();
                    });
                }}
              >
                {agentT('确认删除', 'Delete')}
              </Button>
            </div>
          ) : (
            <Button small variant="danger" icon="trash" onClick={() => setConfirmDelete(true)}>
              {agentT('永久删除', 'Delete permanently')}
            </Button>
          )}
        </div>
      </header>
      {archived ? (
        <div className="agents-archived-banner" role="note">
          <Icon name="archive" size={14} />
          <span>
            {agentT('此档案已于 ', 'Archived ')}
            {clock(profile.archived_at!)}
            {agentT(' 归档，只能查看，不能编辑或启动新会话。', '. Read only; it cannot be edited or start new conversations.')}
          </span>
        </div>
      ) : null}
      {action.error ? (
        <div className="agents-detail-error">
          <ErrorNote error={action.error} onRetry={() => onChanged()} />
        </div>
      ) : null}
      <Tabs
        label={agentT('档案分页', 'Profile pages')}
        value={tab}
        onChange={(id) => setTab(id as DetailTab)}
        items={[
          { id: 'info', label: agentT('概况', 'Overview') },
          { id: 'diagnose', label: agentT('诊断', 'Diagnostics') },
          { id: 'look', label: agentT('角色形象', 'Character') },
          { id: 'memories', label: agentT('角色记忆', 'Memory') },
          { id: 'history', label: agentT('修订历史', 'Revision history') },
        ]}
      />
      <div className="agents-detail-body">
        {tab === 'info' ? (
          <ProfileInfo profile={profile} node={node} onChanged={onChanged} />
        ) : tab === 'diagnose' ? (
          <Diagnose key={profile.id + ':' + profile.revision} profile={profile} />
        ) : tab === 'look' ? (
          <AppearanceEditor profile={profile} onSaved={onAppearanceSaved} />
        ) : tab === 'memories' ? (
          <ProfileMemoriesTab profileId={profile.id} />
        ) : (
          <ProfileHistory profile={profile} />
        )}
      </div>
    </section>
  );
}

function ProfileHistory({ profile }: { profile: Profile }) {
  useLocale();
  const history = useResource('profile-history:' + profile.id, (signal) =>
    read('agent_profiles.history', { id: profile.id, limit: 20 }, signal),
  );
  const reloadHistory = history.reload;
  const lastRev = useRef(profile.revision);
  useEffect(() => {
    if (lastRev.current !== profile.revision) {
      lastRev.current = profile.revision;
      reloadHistory();
    }
  }, [profile.revision, reloadHistory]);
  const rows = (Array.isArray(history.data) ? history.data : []) as Array<Record<string, unknown>>;
  if (!history.data) return history.error ? <ErrorNote error={history.error} onRetry={history.reload} /> : <Loading />;
  return (
    <div className="stack">
      <span className="muted" style={{ fontSize: 12.5 }}>
        {agentT(
          '每次保存都会生成新的修订。会话启动时冻结当时的运行配置，之后的修改不会影响它。',
          'Saving creates a revision. Sessions retain the runtime configuration captured at launch.',
        )}
      </span>
      {rows.length ? (
        <div className="agents-disclosures">
          {rows.map((row, i) => {
            const rev = row.revision;
            const isCurrent = typeof rev === 'number' && rev === profile.revision && !row.archived_at;
            return (
              <details key={String(rev ?? i)} className="agents-disclosure">
                <summary>
                  <Icon name="chev" size={13} className="agents-disc-chev" />
                  <span className="mono">r{String(rev ?? '?')}</span>
                  {isCurrent ? <span className="agents-history-tag">{agentT('当前版本', 'Current')}</span> : null}
                  {row.archived_at ? <span className="agents-history-tag">{agentT('已归档', 'Archived')}</span> : null}
                  <span className="agents-disc-meta">{clock(String(row.updated_at ?? row.created_at ?? ''))}</span>
                </summary>
                <div className="agents-disc-body">
                  <pre className="pre">{pretty(row)}</pre>
                </div>
              </details>
            );
          })}
        </div>
      ) : (
        <span className="muted">{agentT('没有历史修订。', 'No revision history.')}</span>
      )}
    </div>
  );
}

function ProfileInfo({ profile, node, onChanged }: { profile: Profile; node?: NodeRecord | null; onChanged: (updated?: Profile) => void }) {
  useLocale();
  const preview = useResource(profile.archived_at ? null : 'preview:' + profile.id, (signal) =>
    read('agent_profiles.preview', { id: profile.id }, signal),
  );
  const reloadPreview = preview.reload;
  const lastPreviewRev = useRef(profile.revision);
  useEffect(() => {
    if (lastPreviewRev.current !== profile.revision) {
      lastPreviewRev.current = profile.revision;
      if (!profile.archived_at) reloadPreview();
    }
  }, [profile.revision, profile.archived_at, reloadPreview]);

  const nodeName =
    profile.node_id === 'local' ? agentT('本机', 'This computer') : (node?.name ?? profile.node_id);
  const resolvedExecutable = profile.executable ?? preview.data?.executable ?? null;
  const runtimeHash = preview.data?.runtime_hash ? String(preview.data.runtime_hash) : null;

  return (
    <div className="agents-info-stack">
      <ProfileSessionDefaults profile={profile} onSaved={onChanged} />
      {profile.provider === 'minimax' && !profile.archived_at && <MinimaxPlanHelp />}
      {profile.provider === 'codex' && !profile.archived_at &&
        <CodexNetworkSettings key={profile.id} id={profile.id} revision={profile.revision} />}

      <dl className="agents-kv-list">
        <div className="agents-kv-row">
          <dt className="agents-kv-key">{agentT('运行位置', 'Execution node')}</dt>
          <dd className="agents-kv-val" title={profile.node_id}>{nodeName}</dd>
        </div>
        <div className="agents-kv-row">
          <dt className="agents-kv-key">{agentT('联网搜索', 'Web search')}</dt>
          <dd className="agents-kv-val">{webSearchText(profile.web_search)}</dd>
        </div>
        <div className="agents-kv-row">
          <dt className="agents-kv-key">{agentT('可执行文件', 'Executable')}</dt>
          <dd className="agents-kv-val">
            {resolvedExecutable ? (
              <span className="agents-path-box mono">
                {resolvedExecutable}
                {profile.executable_args.length ? ' ' + profile.executable_args.join(' ') : ''}
              </span>
            ) : (
              <span className="muted">{agentT('跟随节点默认路径', 'Node default path')}</span>
            )}
          </dd>
        </div>
        <div className="agents-kv-row">
          <dt className="agents-kv-key">{agentT('环境变量引用', 'Environment references')}</dt>
          <dd className="agents-kv-val">
            {profile.environment_keys.length ? (
              <div className="agents-chip-list">
                {profile.environment_keys.map((key) => (
                  <span key={key} className="agents-env-chip mono">
                    {key}
                  </span>
                ))}
              </div>
            ) : (
              <span className="muted">{agentT('无', 'None')}</span>
            )}
          </dd>
        </div>
        {typeof profile.max_turns === 'number' ? (
          <div className="agents-kv-row">
            <dt className="agents-kv-key">{agentT('最大轮数', 'Maximum turns')}</dt>
            <dd className="agents-kv-val mono">{profile.max_turns}</dd>
          </div>
        ) : null}
      </dl>

      <ErrorNote error={preview.error} onRetry={preview.reload} />

      {profile.native_config || !profile.archived_at ? (
        <div className="agents-disclosures">
          {profile.native_config ? (
            <details className="agents-disclosure">
              <summary>
                <Icon name="chev" size={13} className="agents-disc-chev" />
                <span>{agentT('原生配置引用', 'Native configuration reference')}</span>
                <span className="agents-disc-meta mono">{profile.native_config.kind}</span>
              </summary>
              <div className="agents-disc-body">
                <pre className="pre">{pretty(profile.native_config)}</pre>
              </div>
            </details>
          ) : null}
          {!profile.archived_at ? (
            <details className="agents-disclosure">
              <summary>
                <Icon name="chev" size={13} className="agents-disc-chev" />
                <span>{agentT('运行快照预览', 'Runtime snapshot preview')}</span>
                <span className="agents-disc-meta mono">
                  {runtimeHash
                    ? runtimeHash.slice(0, 19) + '…'
                    : preview.loading
                      ? agentT('读取中…', 'Loading…')
                      : ''}
                </span>
              </summary>
              <div className="agents-disc-body">
                {preview.data ? (
                  <pre className="pre">{pretty(preview.data)}</pre>
                ) : preview.loading ? (
                  <Loading />
                ) : null}
              </div>
            </details>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function Diagnose({ profile }: { profile: Profile }) {
  useLocale();
  const action = useAction();
  const [report, setReport] = useState<{ kind: 'diagnose' | 'probe'; at: string; data: unknown } | null>(null);
  const run = (kind: 'diagnose' | 'probe') =>
    void action.run(kind, async () => {
      const data =
        kind === 'diagnose'
          ? await read('agent_profiles.diagnose', { id: profile.id })
          : await read('agent_profiles.probe', { id: profile.id });
      setReport({ kind, at: new Date().toISOString(), data });
    });
  const record = (report?.data ?? null) as Record<string, unknown> | null;
  return (
    <div className="stack loose">
      <div className="agents-diag-bar">
        <div className="agents-diag-copy">
          <b>{agentT('连接与运行环境检查', 'Connection and runtime checks')}</b>
          <p>
            {agentT(
              '检查可执行文件、执行用户、环境变量与原生配置摘要，不调用模型。',
              'Checks the executable, user, environment presence, and configuration digest without calling models.',
            )}
          </p>
        </div>
        <div className="agents-diag-actions">
          <Button icon="shield" busy={action.busy === 'diagnose'} onClick={() => run('diagnose')}>
            {agentT('运行非推理诊断', 'Run diagnostics without inference')}
          </Button>
          <Button variant="quiet" icon="terminal" busy={action.busy === 'probe'} onClick={() => run('probe')}>
            {agentT('版本探测', 'Version check')}
          </Button>
        </div>
      </div>
      <ErrorNote error={action.error} />
      {!record && !action.error ? (
        <div className="agents-diag-empty">
          <Icon name="info" size={16} />
          <span>{agentT('点击上方按钮运行诊断或探测 CLI 版本，检查结果将在这里展开显示。', 'Run diagnostics or version check above to inspect environment details here.')}</span>
        </div>
      ) : null}
      {record ? (
        <div className="agents-diag-report">
          <div className="agents-diag-head">
            <span className="h3">
              {report?.kind === 'diagnose' ? agentT('诊断报告', 'Diagnostic report') : agentT('探测结果', 'Probe result')} · {ago(report?.at)}
            </span>
            <div className="agents-diag-pills">
              {record.stale ? <Pill tone="wait">{agentT('档案在运行期间已变化', 'Profile changed while running')}</Pill> : null}
              {record.model_called === false ? <Pill tone="muted">{agentT('未调用模型', 'No model call')}</Pill> : null}
              {record.model_verified === false ? <Pill tone="unknown">{agentT('模型未验证', 'Model not verified')}</Pill> : null}
              {record.tool_roundtrip_verified === false ? <Pill tone="unknown">{agentT('工具往返未验证', 'Tool round trip not verified')}</Pill> : null}
            </div>
          </div>
          <div className="agents-disclosures">
            {Object.entries(record)
              .filter(([key]) => !['stale', 'model_called', 'model_verified', 'tool_roundtrip_verified'].includes(key))
              .map(([key, value]) => (
                <details
                  key={key}
                  className="agents-disclosure"
                  open={['executable', 'authentication', 'native_configuration'].includes(key)}
                >
                  <summary>
                    <Icon name="chev" size={13} className="agents-disc-chev" />
                    <span>{diagnoseLabel[key] ?? key}</span>
                  </summary>
                  <div className="agents-disc-body">
                    <pre className="pre">{pretty(value)}</pre>
                  </div>
                </details>
              ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}

const diagnoseLabel: Record<string, string> = agentLabels({
  executable: '可执行文件（--version 结果，不是认证）',
  execution: '执行用户与 HOME 来源',
  environment: '环境变量引用（只报告是否存在）',
  native_configuration: '原生配置摘要',
  authentication: '认证类别（不返回邮箱、套餐或令牌）',
  requested_execution_user: '节点选定的执行用户',
  execution_user_matches_request: '实际用户与选定是否一致',
});

/* ---------- appearance ---------- */

interface FlavorDraft {
  id: string;
  text: string;
  states: PresenceState[];
}
interface Draft {
  label: string;
  flavorEnabled: boolean;
  lines: FlavorDraft[];
}

function fromRecord(record: AppearanceRecord | null): Draft {
  const a = record?.appearance;
  return {
    label: a?.label ?? '',
    flavorEnabled: a?.flavor?.enabled ?? false,
    lines: (a?.flavor?.lines ?? []).map((line) => ({ id: line.id, text: line.text, states: [...(line.states ?? [])] })),
  };
}

function toAppearance(draft: Draft): Appearance {
  return {
    ...(draft.label.trim() ? { label: draft.label.trim() } : {}),
    ...(draft.flavorEnabled || draft.lines.length
      ? {
          flavor: {
            enabled: draft.flavorEnabled,
            lines: draft.lines.map((line) => ({
              id: line.id,
              text: line.text.trim(),
              source: 'flavor' as const,
              ...(line.states.length ? { states: line.states } : {}),
            })),
          },
        }
      : {}),
  };
}

function problemsOf(draft: Draft) {
  const problems: string[] = [];
  if (draft.label && (draft.label.trim().length > 100 || CONTROL.test(draft.label)))
    problems.push(agentT('显示名最多 100 字，不能含控制字符', 'Display name: up to 100 characters, no control characters'));
  const ids = draft.lines.map((l) => l.id);
  if (new Set(ids).size !== ids.length) problems.push(agentT('台词 ID 不能重复', 'Line IDs must be unique'));
  if (draft.lines.length > 64) problems.push(agentT('台词最多 64 条', 'At most 64 decorative lines'));
  for (const line of draft.lines) {
    if (!ID.test(line.id)) problems.push(agentT('台词 ID 格式不对：', 'Invalid line ID: ') + line.id);
    if (!line.text.trim() || line.text.trim().length > 280 || CONTROL.test(line.text))
      problems.push(agentT('每条台词 1–280 字，单行', 'Each line must contain 1–280 characters on one line'));
  }
  return problems;
}

function AppearanceEditor({ profile, onSaved }: { profile: Profile; onSaved: () => void }) {
  useLocale();
  const record = useResource('appearance:' + profile.id, (signal) =>
    read('appearances.get', { agent_profile_id: profile.id }, signal),
  );
  const history = useResource('appearance-history:' + profile.id, (signal) =>
    read('appearances.history', { agent_profile_id: profile.id, limit: 10 }, signal),
  );
  const [draft, setDraft] = useState<Draft | null>(null);
  const [focusState, setFocusState] = useState<PresenceState>('working');
  const [animationEditorOpen, setAnimationEditorOpen] = useState(false);
  const action = useAction();
  useEffect(() => {
    if (record.data !== undefined && draft === null) setDraft(fromRecord(record.data));
  }, [record.data, draft]);
  if (!draft)
    return record.error ? (
      <ErrorNote error={record.error} onRetry={record.reload} />
    ) : (
      <Loading label={agentT('读取形象', 'Load appearance')} />
    );
  const appearance = toAppearance(draft);
  const problems = problemsOf(draft);
  const characterName = characterLabelForProvider(profile.provider);
  const save = () =>
    void action
      .run(
        'save',
        () =>
          mutate(
            'appearances.set',
            {
              agent_profile_id: profile.id,
              expected_revision: record.data?.revision ?? 0,
              appearance: appearance as Params<'appearances.set'>['appearance'],
            },
            agentT('保存 ', 'Save ') + profile.name + agentT(' 的角色形象', "'s character"),
          ),
        agentT('展示设置已保存', 'Appearance saved'),
      )
      .then((saved) => {
        record.reload();
        history.reload();
        if (saved) {
          setDraft(fromRecord(saved));
          onSaved();
        }
      });
  const setLine = (index: number, patch: Partial<FlavorDraft>) =>
    setDraft({ ...draft, lines: draft.lines.map((line, i) => (i === index ? { ...line, ...patch } : line)) });

  return (
    <div className="stack loose">
      <details
        className="agents-anim-entry"
        onToggle={(event) => {
          if (event.currentTarget.open) setAnimationEditorOpen(true);
        }}
      >
        <summary>
          <Icon name="chev" size={13} className="agents-disc-chev" />
          <b>{agentT('编辑角色与动画', 'Edit character and animations')}</b>
          <span className="agents-disc-meta">
            {agentT('导入素材 · 专属形象 · 恢复继承', 'Import media · Custom character · Restore defaults')}
          </span>
        </summary>
        {animationEditorOpen ? (
          <div className="agents-anim-entry-body">
            <AnimationEditor profile={profile} onApplied={onSaved} />
          </div>
        ) : null}
      </details>

      <div className="stack tight">
        <div className="row wrap-row">
          <span className="h3 grow">{agentT('状态对应动画', 'Animations by state')}</span>
          <span className="muted" style={{ fontSize: 12 }}>
            {agentT('跟随真实执行状态 · 点击预览单态动画', 'Follows live status · Click a state to preview')}
          </span>
        </div>
        <div className="state-grid" role="list">
          {PRESENCE_STATES.map((state) => (
            <button
              key={state}
              type="button"
              role="listitem"
              className="state-cell"
              aria-pressed={focusState === state}
              onClick={() => setFocusState(state)}
            >
              <Avatar
                seedId={profile.id}
                provider={profile.provider}
                state={state}
                appearance={appearance}
                size={48}
                preview
                animated={focusState === state}
                label={presenceLabel[state][0]}
              />
              <span>{presenceLabel[state][0]}</span>
            </button>
          ))}
        </div>
      </div>

      <details className="agents-disclosure">
        <summary>
          <Icon name="chev" size={13} className="agents-disc-chev" />
          <span>{agentT('内置形象参考 · ', 'Built-in character · ')}{characterName}</span>
        </summary>
        <div className="agents-disc-body">
          <CharacterLibrary name={characterName} clips={characterClipsFor(profile.id, appearance, profile.provider)} />
        </div>
      </details>

      <div className="agents-section-block">
        <Field label={agentT('显示名', 'Display name')} hint={agentT('可选，只用于展示', 'Optional; display only')}>
          <input
            className="input agents-display-input"
            value={draft.label}
            maxLength={100}
            onChange={(e) => setDraft({ ...draft, label: e.target.value })}
          />
        </Field>
      </div>

      <div className="agents-section-block">
        <div className="row wrap-row">
          <span className="h3 grow">{agentT('装饰台词', 'Decorative lines')}</span>
          <label className="check">
            <input
              type="checkbox"
              checked={draft.flavorEnabled}
              onChange={(e) => setDraft({ ...draft, flavorEnabled: e.target.checked })}
            />
            {agentT('在泳道里显示', 'Show in lanes')}
          </label>
        </div>
        <span className="muted" style={{ fontSize: 12 }}>
          {agentT('等待处理、失败或离线时不显示台词。', 'Lines are hidden while waiting for action, failed or offline.')}
        </span>
        {draft.lines.map((line, index) => (
          <div key={index} className="agents-line-card">
            <div className="row wrap-row">
              <input
                className="input mono agents-line-id"
                value={line.id}
                maxLength={100}
                onChange={(e) => setLine(index, { id: e.target.value })}
                aria-label={agentT('台词 ID', 'Line ID')}
              />
              <input
                className="input grow"
                value={line.text}
                maxLength={280}
                onChange={(e) => setLine(index, { text: e.target.value })}
                aria-label={agentT('台词', 'Line')}
                placeholder={agentT('例如：在呢', 'For example: I\'m here')}
              />
              <Button
                small
                variant="quiet"
                iconOnly
                icon="close"
                onClick={() => setDraft({ ...draft, lines: draft.lines.filter((_, i) => i !== index) })}
              >
                {agentT('删除台词', 'Delete line')}
              </Button>
            </div>
            <div className="row wrap-row" style={{ gap: 8 }}>
              <span className="muted" style={{ fontSize: 12 }}>
                {agentT('出现在（不选=全部）：', 'Show for (none selected = all):')}
              </span>
              {PRESENCE_STATES.map((state) => (
                <label key={state} className="check" style={{ fontSize: 12 }}>
                  <input
                    type="checkbox"
                    checked={line.states.includes(state)}
                    onChange={(e) =>
                      setLine(index, {
                        states: e.target.checked ? [...line.states, state] : line.states.filter((s) => s !== state),
                      })
                    }
                  />
                  {presenceLabel[state][0]}
                </label>
              ))}
            </div>
          </div>
        ))}
        <div>
          <Button
            small
            icon="plus"
            disabled={draft.lines.length >= 64}
            onClick={() =>
              setDraft({ ...draft, lines: [...draft.lines, { id: 'line-' + (draft.lines.length + 1), text: '', states: [] }] })
            }
          >
            {agentT('添加一条', 'Add a line')}
          </Button>
        </div>
      </div>

      {problems.length ? <Notice tone="wait">{problems[0]}</Notice> : null}
      <ErrorNote error={action.error} onRetry={record.reload} />

      <div className="agents-save-bar">
        <span className="muted" style={{ fontSize: 12 }}>
          {agentT('当前修订 ', 'Current revision ')}
          {record.data ? 'r' + record.data.revision : agentT('未设置', 'Not set')}
          {agentT('。保存显示名与台词，历史保留。', '. Save display name and lines; history is retained.')}
        </span>
        <div className="row">
          <Button variant="quiet" onClick={() => setDraft(fromRecord(record.data ?? null))}>
            {agentT('还原草稿', 'Reset draft')}
          </Button>
          <Button variant="primary" icon="check" busy={action.busy === 'save'} disabled={problems.length > 0} onClick={save}>
            {agentT('保存展示设置', 'Save appearance')}
          </Button>
        </div>
      </div>

      {history.data?.length ? (
        <details className="agents-disclosure">
          <summary>
            <Icon name="chev" size={13} className="agents-disc-chev" />
            <span>{agentT('历史修订', 'Revision history')}</span>
            <span className="agents-disc-meta">{history.data.length}</span>
          </summary>
          <div className="agents-disc-body">
            {history.data.map((rev) => (
              <div key={rev.revision} className="row wrap-row">
                <span className="mono">r{rev.revision}</span>
                <span className="grow muted" style={{ fontSize: 12 }}>
                  {clock(rev.updated_at)}
                  {agentT(' · 展示设置 · ', ' · Appearance · ')}
                  {rev.appearance.flavor?.lines.length ?? 0}
                  {agentT(' 条台词', ' lines')}
                </span>
                <Button small variant="quiet" onClick={() => setDraft(fromRecord(rev))}>
                  {agentT('载入到草稿', 'Load into draft')}
                </Button>
              </div>
            ))}
          </div>
        </details>
      ) : null}
    </div>
  );
}
