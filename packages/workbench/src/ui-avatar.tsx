import { t as agentT, useLocale } from './lib-i18n.ts';
import { agentLabels } from './lib-agent-localization.ts';
import { useCallback, useEffect, useMemo, useState, useId, useRef, createContext, useContext, type ReactNode } from 'react';
import { seed } from './lib-format.ts';
import { characterRefForProvider } from './lib-agent-character.ts';
import { read } from './lib-api.ts';
import { takeBootstrap } from './lib-bootstrap.ts';
import { interruptsAnimationMilestone, presenceForAnimationSlot, resolveAnimationBinding, type AnimationBuiltinProvider } from './lib-animation-player.ts';
import type { AnimationCatalogue, AnimationMedia, AnimationPackDefinition, AnimationSlot } from '../../teams/src/animation-contracts.ts';
import type { Appearance, PresenceState } from './lib-types.ts';
import { ImportedCharacter } from './ui-imported-character.tsx';
import { DailyAvatar, type DailyAvatarPack } from './ui-daily-avatar.tsx';
import { smallAvatarSources } from './lib-small-avatar-assets.ts';
import { SessionVideoLayer, usePrefetchSessionClips, useSessionAvatarSurface } from './ui-session-video-layer.tsx';
import { subscribeCelebrations, takeCelebration } from './lib-celebrations.ts';
import { useEventCallback } from './lib-store.ts';
import { selectSessionAvatarSource } from './lib-session-avatar-assets.ts';
import deepseekIdle from './assets/deepseek/idle.mp4';
import deepseekWorking from './assets/deepseek/working.mp4';
import deepseekEating from './assets/deepseek/eating.mp4';
import deepseekWaitingUser from './assets/deepseek/waiting-user.mp4';
import deepseekLongIdle from './assets/deepseek/long-idle.mp4';
import deepseekMilestoneA from './assets/deepseek/milestone-a.mp4';
import deepseekMilestoneB from './assets/deepseek/milestone-b.mp4';
import deepseekIdlePoster from './assets/deepseek/idle-poster.jpg';
import deepseekWorkingPoster from './assets/deepseek/working-poster.jpg';
import deepseekEatingPoster from './assets/deepseek/eating-poster.jpg';
import deepseekWaitingUserPoster from './assets/deepseek/waiting-user-poster.jpg';
import deepseekLongIdlePoster from './assets/deepseek/long-idle-poster.jpg';
import deepseekMilestoneAPoster from './assets/deepseek/milestone-a-poster.jpg';
import deepseekMilestoneBPoster from './assets/deepseek/milestone-b-poster.jpg';
import statusPoster from './assets/deepseek/status-poster.jpg';
import nonSessionIdle from './assets/deepseek/non-session-idle.mp4';
import claudeIdle from './assets/claude/idle.mp4';
import claudeWorking from './assets/claude/working.mp4';
import claudeMilestoneA from './assets/claude/milestone-a.mp4';
import claudeMilestoneB from './assets/claude/milestone-b.mp4';
import claudeMilestoneC from './assets/claude/milestone-c.mp4';
import claudeWaitingUser from './assets/claude/waiting-user.mp4';
import claudeLongIdle from './assets/claude/long-idle.mp4';
import claudeDaily from './assets/claude/non-session-idle.mp4';
import claudeDailyPoster from './assets/claude/status-poster.jpg';
import claudeIdlePoster from './assets/claude/idle-poster.jpg';
import claudeWorkingPoster from './assets/claude/working-poster.jpg';
import claudeMilestoneAPoster from './assets/claude/milestone-a-poster.jpg';
import claudeMilestoneBPoster from './assets/claude/milestone-b-poster.jpg';
import claudeMilestoneCPoster from './assets/claude/milestone-c-poster.jpg';
import claudeWaitingUserPoster from './assets/claude/waiting-user-poster.jpg';
import claudeLongIdlePoster from './assets/claude/long-idle-poster.jpg';
import codexIdle from './assets/codex/idle.mp4';
import codexWorking from './assets/codex/working.mp4';
import codexWaitingUser from './assets/codex/waiting-user.mp4';
import codexLongIdle from './assets/codex/long-idle.mp4';
import codexMilestoneA from './assets/codex/milestone-a.mp4';
import codexMilestoneB from './assets/codex/milestone-b.mp4';
import codexDaily from './assets/codex/non-session-idle.mp4';
import codexDailyPoster from './assets/codex/non-session-idle-poster.jpg';
import codexSquad256 from './assets/codex/squad-card/portrait-256.mp4';
import codexSquad256Poster from './assets/codex/squad-card/portrait-256.webp';


import codexSquad512 from './assets/codex/squad-card/portrait-512.mp4';
import codexSquad512Poster from './assets/codex/squad-card/portrait-512.webp';
import codexIdlePoster from './assets/codex/idle-poster.jpg';
import codexWorkingPoster from './assets/codex/working-poster.jpg';
import codexWaitingUserPoster from './assets/codex/waiting-user-poster.jpg';
import codexLongIdlePoster from './assets/codex/long-idle-poster.jpg';
import codexMilestoneAPoster from './assets/codex/milestone-a-poster.jpg';
import codexMilestoneBPoster from './assets/codex/milestone-b-poster.jpg';
import antigravityIdle from './assets/antigravity/idle.mp4';
import antigravityWorking from './assets/antigravity/working.mp4';
import antigravityMilestoneA from './assets/antigravity/milestone-a.mp4';
import antigravityMilestoneB from './assets/antigravity/milestone-b.mp4';
import antigravityWaitingUser from './assets/antigravity/waiting-user.mp4';
import antigravityLongIdle from './assets/antigravity/long-idle.mp4';
import antigravityIdlePoster from './assets/antigravity/idle-poster.jpg';
import antigravityWorkingPoster from './assets/antigravity/working-poster.jpg';
import antigravityMilestoneAPoster from './assets/antigravity/milestone-a-poster.jpg';
import antigravityMilestoneBPoster from './assets/antigravity/milestone-b-poster.jpg';
import antigravityWaitingUserPoster from './assets/antigravity/waiting-user-poster.jpg';
import antigravityLongIdlePoster from './assets/antigravity/long-idle-poster.jpg';
import antigravityDailyA from './assets/antigravity/small/daily-a-440.mp4';
import antigravityDailyAPoster from './assets/antigravity/small/daily-a-440.webp';
import antigravitySquadA256 from './assets/antigravity/squad-card/daily-a-256.mp4';
import antigravitySquadA256Poster from './assets/antigravity/squad-card/daily-a-256.webp';
import antigravitySquadA512 from './assets/antigravity/squad-card/daily-a-512.mp4';
import antigravitySquadA512Poster from './assets/antigravity/squad-card/daily-a-512.webp';
import minimaxIdle from './assets/minimax/idle.mp4';
import minimaxWorkingA from './assets/minimax/working-a.mp4';
import minimaxWorkingB from './assets/minimax/working-b.mp4';
import minimaxWaitingUserA from './assets/minimax/waiting-user-a.mp4';
import minimaxWaitingUserB from './assets/minimax/waiting-user-b.mp4';
import minimaxLongIdle from './assets/minimax/long-idle.mp4';
import minimaxMilestoneA from './assets/minimax/milestone-a.mp4';
import minimaxMilestoneB from './assets/minimax/milestone-b.mp4';
import minimaxDaily from './assets/minimax/non-session-idle.mp4';
import minimaxDailyPoster from './assets/minimax/non-session-idle-poster.jpg';
import minimaxIdlePoster from './assets/minimax/idle-poster.jpg';
import minimaxWorkingAPoster from './assets/minimax/working-a-poster.jpg';
import minimaxWorkingBPoster from './assets/minimax/working-b-poster.jpg';
import minimaxWaitingUserAPoster from './assets/minimax/waiting-user-a-poster.jpg';
import minimaxWaitingUserBPoster from './assets/minimax/waiting-user-b-poster.jpg';
import minimaxLongIdlePoster from './assets/minimax/long-idle-poster.jpg';
import minimaxMilestoneAPoster from './assets/minimax/milestone-a-poster.jpg';
import minimaxMilestoneBPoster from './assets/minimax/milestone-b-poster.jpg';
import minimaxSquad256 from './assets/minimax/squad-card/portrait-256.mp4';
import minimaxSquad256Poster from './assets/minimax/squad-card/portrait-256.webp';
import minimaxSquad512 from './assets/minimax/squad-card/portrait-512.mp4';
import minimaxSquad512Poster from './assets/minimax/squad-card/portrait-512.webp';
import grokIdle from './assets/grok/idle.mp4';
import grokWorking from './assets/grok/working.mp4';
import grokWaitingUserA from './assets/grok/waiting-user-a.mp4';
import grokWaitingUserB from './assets/grok/waiting-user-b.mp4';
import grokLongIdle from './assets/grok/long-idle.mp4';
import grokMilestoneA from './assets/grok/milestone-a.mp4';
import grokMilestoneB from './assets/grok/milestone-b.mp4';
import grokDaily from './assets/grok/non-session-idle.mp4';
import grokDailyPoster from './assets/grok/non-session-idle-poster.jpg';
import grokIdlePoster from './assets/grok/idle-poster.jpg';
import grokWorkingPoster from './assets/grok/working-poster.jpg';
import grokWaitingUserAPoster from './assets/grok/waiting-user-a-poster.jpg';
import grokWaitingUserBPoster from './assets/grok/waiting-user-b-poster.jpg';
import grokLongIdlePoster from './assets/grok/long-idle-poster.jpg';
import grokMilestoneAPoster from './assets/grok/milestone-a-poster.jpg';
import grokMilestoneBPoster from './assets/grok/milestone-b-poster.jpg';
import grokSquad256 from './assets/grok/squad-card/portrait-256.mp4';
import grokSquad256Poster from './assets/grok/squad-card/portrait-256.webp';
import grokSquad512 from './assets/grok/squad-card/portrait-512.mp4';
import grokSquad512Poster from './assets/grok/squad-card/portrait-512.webp';

/**
 * Explicit animation bindings resolve profile, provider and global overrides before the
 * provider's built-in character. Historical appearance.character_ref/actions stay ignored.
 * Without a binding, the existing provider character (or Pebble) and rendering stay intact.
 */
export type CharacterRenderer = (props: {
  state: PresenceState;
  actionId: string | null;
  size: number;
  label: string;
  onActionEnd?: () => void;
  framing?: 'full' | 'portrait';
  surface?: 'squad-card' | 'board';
  animated?: boolean;
  preview?: boolean;
}) => ReactNode;

const registry = new Map<string, CharacterRenderer>();

const DEEPSEEK_REF = 'deepseek';
const CLAUDE_REF = 'claude';
const CODEX_REF = 'codex';
const ANTIGRAVITY_REF = 'antigravity';
const MINIMAX_REF = 'minimax';
const GROK_REF = 'grok';

const CharacterProviders = createContext<ReadonlyMap<string, string>>(new Map());
const CharacterAnimations = createContext<AnimationCatalogue | null>(null);
export function CharacterProfilesProvider({ profiles, children }: { profiles: ReadonlyArray<{id: string; provider: string}>; children: ReactNode }) {
  useLocale();
  const providers = useMemo(() => new Map(profiles.map((profile) => [profile.id, profile.provider])), [profiles]);
  const initialCatalogue = useRef<AnimationCatalogue | null | undefined>(undefined);
  if (initialCatalogue.current === undefined) {
    initialCatalogue.current = takeBootstrap('character_animations', 'avatar-provider') ?? null;
  }
  const [catalogue, setCatalogue] = useState<AnimationCatalogue | null>(initialCatalogue.current);
  useEffect(() => {
    let alive = true;
    let active: AbortController | null = null;
    let pending = false;
    let lastAttempt = initialCatalogue.current ? Date.now() : 0;
    const refresh = () => {
      if (!alive) return;
      if (document.hidden || active) { pending = true; return; }
      pending = false;
      lastAttempt = Date.now();
      const controller = new AbortController();
      active = controller;
      void read('character_animations.catalogue', {}, controller.signal).then(next => {
        if (alive) setCatalogue(previous => JSON.stringify(previous) === JSON.stringify(next) ? previous : next);
      }).catch(() => {
        // Older/offline coordinators keep the last known catalogue or the built-in default.
      }).finally(() => {
        if (active === controller) active = null;
        if (alive && pending && !document.hidden) refresh();
      });
    };
    const onVisible = () => { if (!document.hidden && (pending || Date.now() - lastAttempt >= 60000)) refresh(); };
    const onChanged = () => refresh();
    if (!initialCatalogue.current) refresh();
    const timer = window.setInterval(() => { if (!document.hidden) refresh(); }, 60000);
    window.addEventListener('crossnode:animations-changed', onChanged);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      alive = false;
      active?.abort();
      window.clearInterval(timer);
      window.removeEventListener('crossnode:animations-changed', onChanged);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);
  return <CharacterProviders.Provider value={providers}><CharacterAnimations.Provider value={catalogue}>{children}</CharacterAnimations.Provider></CharacterProviders.Provider>;
}
export function characterRefFor(_profileId: string, _appearance?: Appearance | null, provider?: string) {
  return characterRefForProvider(provider);
}
const deepseekClips = agentLabels([
  { id: 'non_session', label: '日常头像', usage: '列表、消息与档案 · 日常待机', src: nonSessionIdle, poster: statusPoster },
  { id: 'idle', label: '日常待机', usage: '待机、连接中 · 上 3/5 取景', src: deepseekIdle, poster: deepseekIdlePoster },
  { id: 'working', label: '敲电脑', usage: '工作、等待协作 · 工作 1+2 无缝循环 · 70%', src: deepseekWorking, poster: deepseekWorkingPoster },
  { id: 'making_something', label: '吃大白饭', usage: '工作、等待协作 · 30%', src: deepseekEating, poster: deepseekEatingPoster },
  { id: 'waiting_user', label: '等待用户回答', usage: '等待回答问题或核对权限', src: deepseekWaitingUser, poster: deepseekWaitingUserPoster },
  { id: 'long_idle', label: '盖被睡觉', usage: '长时间未有新活动', src: deepseekLongIdle, poster: deepseekLongIdlePoster },
  { id: 'milestone_level_up', label: '庆祝 1', usage: '验收通过、正面评价 · 随机 50% · 播放一次', src: deepseekMilestoneA, poster: deepseekMilestoneAPoster },
  { id: 'milestone_level_up_b', label: '庆祝 2', usage: '验收通过、正面评价 · 随机 50% · 播放一次', src: deepseekMilestoneB, poster: deepseekMilestoneBPoster },
]);
const claudeClips = agentLabels([
  { id: 'non_session', label: '日常头像', usage: '列表、消息与档案 · 日常待机', src: claudeDaily, poster: claudeDailyPoster },
  { id: 'idle', label: '日常待机', usage: '待机、连接中 · 上 3/5 取景', src: claudeIdle, poster: claudeIdlePoster },
  { id: 'working', label: '专注工作', usage: '工作、等待协作 · 工作 1+2 无缝循环', src: claudeWorking, poster: claudeWorkingPoster },
  { id: 'waiting_user', label: '等待用户回答', usage: '等待回答问题或核对权限', src: claudeWaitingUser, poster: claudeWaitingUserPoster },
  { id: 'long_idle', label: '长时间未对话', usage: '长时间未有新活动', src: claudeLongIdle, poster: claudeLongIdlePoster },
  { id: 'milestone_level_up', label: '庆祝 1', usage: '验收通过、正面评价 · 三段随机 · 播放一次', src: claudeMilestoneA, poster: claudeMilestoneAPoster },
  { id: 'milestone_level_up_b', label: '庆祝 2', usage: '验收通过、正面评价 · 三段随机 · 播放一次', src: claudeMilestoneB, poster: claudeMilestoneBPoster },
  { id: 'milestone_level_up_c', label: '庆祝 3', usage: '验收通过、正面评价 · 三段随机 · 播放一次', src: claudeMilestoneC, poster: claudeMilestoneCPoster },
]);
const codexClips = agentLabels([
  { id: 'non_session', label: '日常头像', usage: '列表、消息与档案 · 大头待机', src: codexDaily, poster: codexDailyPoster },
  { id: 'idle', label: '龙娘待机', usage: '待机、连接中 · 上 3/5 取景', src: codexIdle, poster: codexIdlePoster },
  { id: 'working', label: '敲电脑', usage: '工作、等待协作 · 工作 1+2 无缝循环', src: codexWorking, poster: codexWorkingPoster },
  { id: 'waiting_user', label: '等待用户回答', usage: '等待回答问题或核对权限', src: codexWaitingUser, poster: codexWaitingUserPoster },
  { id: 'long_idle', label: '沙发抱书睡', usage: '长时间未有新活动', src: codexLongIdle, poster: codexLongIdlePoster },
  { id: 'milestone_level_up', label: '庆祝 1', usage: '验收通过、正面评价 · 随机 50% · 播放一次', src: codexMilestoneA, poster: codexMilestoneAPoster },
  { id: 'milestone_level_up_b', label: '庆祝 2', usage: '验收通过、正面评价 · 随机 50% · 播放一次', src: codexMilestoneB, poster: codexMilestoneBPoster },
]);
const antigravityClips = agentLabels([
  { id: 'non_session', label: '日常头像', usage: '列表、消息与档案 · 日常待机', src: antigravityDailyA, poster: antigravityDailyAPoster },
  { id: 'idle', label: '日常待机', usage: '待机、连接中、等待指令 · 上 3/5 取景', src: antigravityIdle, poster: antigravityIdlePoster },
  { id: 'working', label: '执行任务', usage: '工作、等待协作 · 执行 1+2 无缝循环', src: antigravityWorking, poster: antigravityWorkingPoster },
  { id: 'waiting_user', label: '等待用户回答', usage: '等待回答问题或核对权限', src: antigravityWaitingUser, poster: antigravityWaitingUserPoster },
  { id: 'long_idle', label: '长时间未启动', usage: '会话长时间未启动或无活动', src: antigravityLongIdle, poster: antigravityLongIdlePoster },
  { id: 'milestone_level_up', label: '庆祝 1', usage: '验收通过、正面评价 · 随机 50% · 播放一次', src: antigravityMilestoneA, poster: antigravityMilestoneAPoster },
  { id: 'milestone_level_up_b', label: '庆祝 2', usage: '验收通过、正面评价 · 随机 50% · 播放一次', src: antigravityMilestoneB, poster: antigravityMilestoneBPoster },
]);
const minimaxClips = agentLabels([
  { id: 'non_session', label: '日常头像', usage: '列表、消息与档案 · 日常待机', src: minimaxDaily, poster: minimaxDailyPoster },
  { id: 'idle', label: '日常待机', usage: '待机、连接中 · 上 3/5 取景', src: minimaxIdle, poster: minimaxIdlePoster },
  { id: 'working', label: '专注敲键盘', usage: '工作、等待协作 · 随机 50%', src: minimaxWorkingA, poster: minimaxWorkingAPoster },
  { id: 'working_b', label: '敲键盘小动作', usage: '工作、等待协作 · 随机 50%', src: minimaxWorkingB, poster: minimaxWorkingBPoster },
  { id: 'waiting_user', label: '挥手打招呼', usage: '等待回答问题或核对权限 · 随机 50%', src: minimaxWaitingUserA, poster: minimaxWaitingUserAPoster },
  { id: 'waiting_user_b', label: '歪头期待', usage: '等待回答问题或核对权限 · 随机 50%', src: minimaxWaitingUserB, poster: minimaxWaitingUserBPoster },
  { id: 'long_idle', label: '盖被睡觉', usage: '长时间未有新活动', src: minimaxLongIdle, poster: minimaxLongIdlePoster },
  { id: 'milestone_level_up', label: '庆祝 1', usage: '验收通过、正面评价 · 随机 50% · 播放一次', src: minimaxMilestoneA, poster: minimaxMilestoneAPoster },
  { id: 'milestone_level_up_b', label: '庆祝 2', usage: '验收通过、正面评价 · 随机 50% · 播放一次', src: minimaxMilestoneB, poster: minimaxMilestoneBPoster },
]);
const grokClips = agentLabels([
  { id: 'non_session', label: '日常头像', usage: '列表、消息与档案 · 日常待机', src: grokDaily, poster: grokDailyPoster },
  { id: 'idle', label: '日常待机', usage: '待机、连接中 · 上 3/5 取景', src: grokIdle, poster: grokIdlePoster },
  { id: 'working', label: '敲键盘', usage: '工作、等待协作 · 工作 1+2 无缝循环', src: grokWorking, poster: grokWorkingPoster },
  { id: 'waiting_user', label: '挥手打招呼', usage: '等待回答问题或核对权限 · 随机 50%', src: grokWaitingUserA, poster: grokWaitingUserAPoster },
  { id: 'waiting_user_b', label: '歪头期待', usage: '等待回答问题或核对权限 · 随机 50%', src: grokWaitingUserB, poster: grokWaitingUserBPoster },
  { id: 'long_idle', label: '盖被睡觉', usage: '长时间未有新活动', src: grokLongIdle, poster: grokLongIdlePoster },
  { id: 'milestone_level_up', label: '庆祝 1', usage: '验收通过、正面评价 · 随机 50% · 播放一次', src: grokMilestoneA, poster: grokMilestoneAPoster },
  { id: 'milestone_level_up_b', label: '庆祝 2', usage: '验收通过、正面评价 · 随机 50% · 播放一次', src: grokMilestoneB, poster: grokMilestoneBPoster },
]);
interface CharacterVideoPack {
  character: string; idle: string; working: string; milestone: string;
  waitingUser?: string; waitingUserPoster?: string; longIdle?: string; longIdlePoster?: string;
  daily: string; dailyPoster: string; idlePoster: string; workingPoster: string; milestonePoster: string;
}
const claudeBase = {
  character: 'claude', idle: claudeIdle, working: claudeWorking,
  waitingUser: claudeWaitingUser, waitingUserPoster: claudeWaitingUserPoster,
  longIdle: claudeLongIdle, longIdlePoster: claudeLongIdlePoster,
  daily: claudeDaily, dailyPoster: claudeDailyPoster, idlePoster: claudeIdlePoster, workingPoster: claudeWorkingPoster,
};
const claudePacks: readonly CharacterVideoPack[] = [
  { ...claudeBase, milestone: claudeMilestoneA, milestonePoster: claudeMilestoneAPoster },
  { ...claudeBase, milestone: claudeMilestoneB, milestonePoster: claudeMilestoneBPoster },
  { ...claudeBase, milestone: claudeMilestoneC, milestonePoster: claudeMilestoneCPoster },
];
const claudePack: CharacterVideoPack = claudePacks[0];
const codexBase = { character: 'codex', idle: codexIdle, working: codexWorking,
  waitingUser: codexWaitingUser, waitingUserPoster: codexWaitingUserPoster,
  longIdle: codexLongIdle, longIdlePoster: codexLongIdlePoster,
  daily: codexDaily, dailyPoster: codexDailyPoster, idlePoster: codexIdlePoster, workingPoster: codexWorkingPoster };
const codexPacks: readonly CharacterVideoPack[] = [
  { ...codexBase, milestone: codexMilestoneA, milestonePoster: codexMilestoneAPoster },
  { ...codexBase, milestone: codexMilestoneB, milestonePoster: codexMilestoneBPoster },
];
const codexPack: CharacterVideoPack = codexPacks[0];
// DeepSeek's work clip (typing 1+2 loop or eating rice) and celebration are chosen per pack; the rest is shared.
const deepseekBase = { character: 'deepseek', idle: deepseekIdle,
  waitingUser: deepseekWaitingUser, waitingUserPoster: deepseekWaitingUserPoster,
  longIdle: deepseekLongIdle, longIdlePoster: deepseekLongIdlePoster,
  daily: nonSessionIdle, dailyPoster: statusPoster, idlePoster: deepseekIdlePoster };
const deepseekTyping = { working: deepseekWorking, workingPoster: deepseekWorkingPoster };
const deepseekEatingRice = { working: deepseekEating, workingPoster: deepseekEatingPoster };
const deepseekCelebrations = [
  { milestone: deepseekMilestoneA, milestonePoster: deepseekMilestoneAPoster },
  { milestone: deepseekMilestoneB, milestonePoster: deepseekMilestoneBPoster },
] as const;
const deepseekPack: CharacterVideoPack = { ...deepseekBase, ...deepseekTyping, ...deepseekCelebrations[0] };
/** Typing (work 1+2 loop) plays 70% of the time and eating rice 30%. */
const DEEPSEEK_TYPING_SHARE = 0.7;
// The two celebrations share every other clip, so switching packs between milestones never interrupts idle or work.
const antigravityBase = { character: 'antigravity', idle: antigravityIdle, working: antigravityWorking,
  waitingUser: antigravityWaitingUser, waitingUserPoster: antigravityWaitingUserPoster,
  longIdle: antigravityLongIdle, longIdlePoster: antigravityLongIdlePoster,
  daily: antigravityDailyA, dailyPoster: antigravityDailyAPoster, idlePoster: antigravityIdlePoster, workingPoster: antigravityWorkingPoster };
const antigravityPacks: readonly CharacterVideoPack[] = [
  { ...antigravityBase, milestone: antigravityMilestoneA, milestonePoster: antigravityMilestoneAPoster },
  { ...antigravityBase, milestone: antigravityMilestoneB, milestonePoster: antigravityMilestoneBPoster },
];
// MiniMax picks equally (50%/50%) among variants whenever working, waiting-user, or milestone starts.
const minimaxBase = {
  character: 'minimax',
  idle: minimaxIdle,
  idlePoster: minimaxIdlePoster,
  longIdle: minimaxLongIdle,
  longIdlePoster: minimaxLongIdlePoster,
  daily: minimaxDaily,
  dailyPoster: minimaxDailyPoster,
};
const minimaxWorkClips = [
  { working: minimaxWorkingA, workingPoster: minimaxWorkingAPoster },
  { working: minimaxWorkingB, workingPoster: minimaxWorkingBPoster },
] as const;
const minimaxWaitingClips = [
  { waitingUser: minimaxWaitingUserA, waitingUserPoster: minimaxWaitingUserAPoster },
  { waitingUser: minimaxWaitingUserB, waitingUserPoster: minimaxWaitingUserBPoster },
] as const;
const minimaxCelebrations = [
  { milestone: minimaxMilestoneA, milestonePoster: minimaxMilestoneAPoster },
  { milestone: minimaxMilestoneB, milestonePoster: minimaxMilestoneBPoster },
] as const;
const minimaxPack: CharacterVideoPack = {
  ...minimaxBase,
  ...minimaxWorkClips[0],
  ...minimaxWaitingClips[0],
  ...minimaxCelebrations[0],
};
// Grok loops working 1+2 continuously and picks equally (50%/50%) among variants whenever waiting-user or milestone starts.
const grokBase = {
  character: 'grok',
  idle: grokIdle,
  idlePoster: grokIdlePoster,
  working: grokWorking,
  workingPoster: grokWorkingPoster,
  longIdle: grokLongIdle,
  longIdlePoster: grokLongIdlePoster,
  daily: grokDaily,
  dailyPoster: grokDailyPoster,
};
const grokWaitingClips = [
  { waitingUser: grokWaitingUserA, waitingUserPoster: grokWaitingUserAPoster },
  { waitingUser: grokWaitingUserB, waitingUserPoster: grokWaitingUserBPoster },
] as const;
const grokCelebrations = [
  { milestone: grokMilestoneA, milestonePoster: grokMilestoneAPoster },
  { milestone: grokMilestoneB, milestonePoster: grokMilestoneBPoster },
] as const;
const grokPack: CharacterVideoPack = {
  ...grokBase,
  ...grokWaitingClips[0],
  ...grokCelebrations[0],
};
const dailyAvatarPacks = {
  deepseek: { character: 'deepseek', full: { src: nonSessionIdle, poster: statusPoster, width: 444 }, compact: smallAvatarSources.deepseek },
  claude: { character: 'claude', full: { src: claudeDaily, poster: claudeDailyPoster, width: 444 }, compact: smallAvatarSources.claude },
  codex: { character: 'codex', full: { src: codexDaily, poster: codexDailyPoster, width: 444 }, compact: smallAvatarSources.codex },
  antigravity: { character: 'antigravity', full: { src: antigravityDailyA, poster: antigravityDailyAPoster, width: 440 }, compact: smallAvatarSources.antigravityA },
  minimax: { character: 'minimax', full: { src: minimaxDaily, poster: minimaxDailyPoster, width: 444 }, compact: smallAvatarSources.minimax },
  grok: { character: 'grok', full: { src: grokDaily, poster: grokDailyPoster, width: 444 }, compact: smallAvatarSources.grok },
};
/** Compact surfaces (`board`) keep only the smallest tier, so tiny stills are never scaled down hard. */
const smallestDailyPacks = Object.fromEntries(Object.entries(dailyAvatarPacks)
  .map(([key, pack]): [string, DailyAvatarPack] => [key, { ...pack, full: pack.compact[0]!, compact: [pack.compact[0]!] }])) as Record<keyof typeof dailyAvatarPacks, DailyAvatarPack>;
const dailyPackFor = (surface: 'squad-card' | 'board' | undefined, key: keyof typeof dailyAvatarPacks): DailyAvatarPack =>
  surface === 'board' ? smallestDailyPacks[key] : dailyAvatarPacks[key];
const antigravitySquadDailyPack: DailyAvatarPack = {
  character: 'antigravity', full: { src: antigravitySquadA512, poster: antigravitySquadA512Poster, width: 512 }, compactAbove64: true, compact: [
    { src: antigravitySquadA256, poster: antigravitySquadA256Poster, width: 256 },
    { src: antigravitySquadA512, poster: antigravitySquadA512Poster, width: 512 },
  ],
};
const codexSquadDailyPack = {
  character: 'codex', full: { src: codexSquad512, poster: codexSquad512Poster, width: 512 }, compactAbove64: true,
  compact: [
    { src: codexSquad256, poster: codexSquad256Poster, width: 256 },

    { src: codexSquad512, poster: codexSquad512Poster, width: 512 },
  ],
};
const minimaxSquadDailyPack: DailyAvatarPack = {
  character: 'minimax', full: { src: minimaxSquad512, poster: minimaxSquad512Poster, width: 512 }, compactAbove64: true,
  compact: [
    { src: minimaxSquad256, poster: minimaxSquad256Poster, width: 256 },
    { src: minimaxSquad512, poster: minimaxSquad512Poster, width: 512 },
  ],
};
const grokSquadDailyPack: DailyAvatarPack = {
  character: 'grok', full: { src: grokSquad512, poster: grokSquad512Poster, width: 512 }, compactAbove64: true,
  compact: [
    { src: grokSquad256, poster: grokSquad256Poster, width: 256 },
    { src: grokSquad512, poster: grokSquad512Poster, width: 512 },
  ],
};
export function characterClipsFor(profileId: string, appearance?: Appearance | null, provider?: string) {
  const ref = characterRefFor(profileId, appearance, provider);
  return ref === DEEPSEEK_REF ? deepseekClips : ref === CLAUDE_REF ? claudeClips : ref === CODEX_REF ? codexClips : ref === ANTIGRAVITY_REF ? antigravityClips : ref === MINIMAX_REF ? minimaxClips : ref === GROK_REF ? grokClips : [];
}
export function characterStateLabel(profileId: string, state: PresenceState, appearance?: Appearance | null, provider?: string) {
  const ref = characterRefFor(profileId, appearance, provider);
  if (ref === CLAUDE_REF) {
    if (state === 'waiting_approval') return agentT("等待用户回答", "Waiting for answer");
    if (state === 'stale') return agentT("长时间未对话", "Long idle");
    return state === 'working' || state === 'waiting_dependency' ? agentT("专注工作", "Working") : agentT("日常待机", "Idle");
  }
  if (ref === CODEX_REF) {
    if (state === 'waiting_approval') return agentT("等待用户回答", "Waiting for answer");
    if (state === 'stale') return agentT("沙发抱书睡", "Napping on the sofa");
    return state === 'working' || state === 'waiting_dependency' ? agentT("敲电脑", "Typing") : agentT("龙娘待机", "Dragon Girl idle");
  }
  if (ref === ANTIGRAVITY_REF) {
    if (state === 'waiting_approval') return agentT("等待用户回答", "Waiting for answer");
    if (state === 'stale') return agentT("长时间未启动", "Long idle");
    return state === 'working' || state === 'waiting_dependency' ? agentT("执行任务", "Working") : agentT("日常待机", "Idle");
  }
  if (ref === MINIMAX_REF) {
    if (state === 'waiting_approval') return agentT("等待用户回答", "Waiting for answer");
    if (state === 'stale') return agentT("盖被睡觉", "Sleeping");
    return state === 'working' || state === 'waiting_dependency' ? agentT("敲键盘", "Typing") : agentT("日常待机", "Idle");
  }
  if (ref === GROK_REF) {
    if (state === 'waiting_approval') return agentT("等待用户回答", "Waiting for answer");
    if (state === 'stale') return agentT("盖被睡觉", "Sleeping");
    return state === 'working' || state === 'waiting_dependency' ? agentT("敲键盘", "Typing") : agentT("日常待机", "Idle");
  }
  if (ref !== DEEPSEEK_REF) return agentT("默认小人", "Default character");
  if (state === 'waiting_approval') return agentT("等待用户回答", "Waiting for answer");
  if (state === 'stale') return agentT("盖被睡觉", "Sleeping");
  return state === 'working' || state === 'waiting_dependency' ? agentT("敲电脑 70% / 吃大白饭 30%", "Typing 70% / eating rice 30%") : agentT("日常待机", "Idle");
}


/** Alert states settle faster and without the scale (see `character-pose-in-crisp` in styles.css). */
const urgentPresence: ReadonlySet<PresenceState> = new Set<PresenceState>(['waiting_approval', 'blocked', 'failed', 'disconnected', 'unknown']);
/** How long the outgoing pose stays mounted beneath the incoming one. */
function poseSettleMs(urgent: boolean) {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return 0;
  return urgent ? 200 : 320;
}

function claudeVideoFor(state: PresenceState, actionId: string | null, pack: CharacterVideoPack) {
  if (actionId === 'milestone_level_up') return pack.milestone;
  if (actionId === 'waiting_user' && pack.waitingUser) return pack.waitingUser;
  if (actionId === 'long_idle' && pack.longIdle) return pack.longIdle;
  if (['working', 'waiting_for_subagents', 'making_something'].includes(actionId ?? '')) return pack.working;
  if (['connecting', 'idle', 'standby'].includes(actionId ?? '')) return pack.idle;
  if (state === 'waiting_approval' && pack.waitingUser) return pack.waitingUser;
  if (state === 'stale' && pack.longIdle) return pack.longIdle;
  if (state === 'working' || state === 'waiting_dependency') return pack.working;
  return pack.idle;
}

function clipKindFor(src: string, pack: CharacterVideoPack) {
  if (src === pack.milestone) return 'celebration';
  if (src === pack.working) return 'working';
  if (pack.waitingUser && src === pack.waitingUser) return 'waiting_user';
  if (pack.longIdle && src === pack.longIdle) return 'long_idle';
  return 'idle';
}

function packPosterFor(src: string, pack: CharacterVideoPack) {
  if (src === pack.milestone) return pack.milestonePoster;
  if (src === pack.working) return pack.workingPoster;
  if (pack.waitingUser && src === pack.waitingUser) return pack.waitingUserPoster ?? pack.idlePoster;
  if (pack.longIdle && src === pack.longIdle) return pack.longIdlePoster ?? pack.idlePoster;
  return pack.idlePoster;
}

function ClaudeVideo({ state, actionId, size, label, onActionEnd, framing = 'full', surface: surfaceKind, animated = true, pack = claudePack, extraClips = [] }: Parameters<CharacterRenderer>[0] & { pack?: CharacterVideoPack; extraClips?: readonly string[] }) {
  useLocale();
  const source = claudeVideoFor(state, actionId, pack);
  const urgent = urgentPresence.has(state);
  const [slots, setSlots] = useState<[string, string]>([source, '']);
  const [active, setActive] = useState<0 | 1>(0);
  const [incoming, setIncoming] = useState<0 | 1 | null>(null);
  const [entering, setEntering] = useState<0 | 1 | null>(null);
  // The state poster stays beneath the incoming video until its fade completes.
  const [posterLinger, setPosterLinger] = useState(false);
  const [visible, setVisible] = useState(false);
  const container = useRef<HTMLSpanElement>(null);
  const surface = useSessionAvatarSurface(container, size, framing, surfaceKind === 'board');
  usePrefetchSessionClips([pack.idle, pack.working, pack.milestone, ...(pack.waitingUser ? [pack.waitingUser] : []), ...(pack.longIdle ? [pack.longIdle] : []), ...extraClips], surface, visible && animated);
  const videos = useRef<[HTMLVideoElement | null, HTMLVideoElement | null]>([null, null]);
  const timers = useRef<number[]>([]);
  const transitioning = useRef<HTMLVideoElement | null>(null);
  const generation = useRef(0);
  const [failedSource, setFailedSource] = useState<string | null>(null);
  const latestSource = useRef(source);
  latestSource.current = source;
  const playback = useRef({ visible, animated });
  playback.current = { visible, animated };
  useEffect(() => {
    const el = container.current;
    if (!el) return;
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting), { rootMargin: '80px' });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const onVisibility = () => setVisible((current) => document.hidden ? false : !!container.current && container.current.getBoundingClientRect().bottom > 0 && container.current.getBoundingClientRect().top < window.innerHeight);
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);
  const syncSource = useEventCallback(() => {
    timers.current.forEach(window.clearTimeout); timers.current = [];
    setEntering(null); setPosterLinger(false); transitioning.current = null;
    generation.current += 1;
    if (!visible || slots[active] === source) { setIncoming(null); return; }
    if (!animated) { setSlots([source, '']); setActive(0); setIncoming(null); return; }
    const next = (1 - active) as 0 | 1;
    videos.current[next]?.pause();
    setSlots((old) => next === 0 ? [source, old[1]] : [old[0], source]);
    setIncoming(next);
  });
  useEffect(() => {
    syncSource();
  }, [source, visible, animated, syncSource]);
  useEffect(() => () => { generation.current += 1; timers.current.forEach(window.clearTimeout); }, []);
  const playActive = useCallback((index: 0 | 1) => {
    const video = videos.current[index];
    if (!video || video.dataset.originalSource !== latestSource.current || !playback.current.visible || !playback.current.animated) return;
    const epoch = generation.current;
    const current = () => epoch === generation.current && videos.current[index] === video &&
      video.dataset.originalSource === latestSource.current && playback.current.visible && playback.current.animated;
    void video.play().then(() => { if (current()) setFailedSource(null); }).catch(() => {
      if (current()) setFailedSource(latestSource.current);
    });
  }, []);
  useEffect(() => {
    if (!visible || !animated) { videos.current.forEach((v) => v?.pause()); return; }
    playActive(active);
  }, [visible, active, animated, source, playActive]);
  const ready = useEventCallback((index: 0 | 1) => {
    const video = videos.current[index];
    if (!video || incoming !== index || !visible || !animated || slots[index] !== latestSource.current || transitioning.current === video) return;
    const epoch = generation.current;
    const current = () => epoch === generation.current && videos.current[index] === video &&
      video.dataset.originalSource === latestSource.current && playback.current.visible && playback.current.animated;
    transitioning.current = video;
    if (video.currentTime > 0.01) {
      try { video.currentTime = 0; } catch {}
    }
    void video.play().then(() => {
      if (!current()) return;
      setFailedSource(null);
      // The new pose fades in above the old pose and the state poster; both stay
      // opaque beneath it until the fade is done, so the circle never dips to white.
      setActive(index); setEntering(index); setPosterLinger(true);
      timers.current.push(window.setTimeout(() => {
        if (!current()) return;
        videos.current[1 - index]?.pause(); setIncoming(null); setEntering(null); setPosterLinger(false); transitioning.current = null;
      }, poseSettleMs(urgent)));
    }).catch(() => {
      if (!current()) return;
      transitioning.current = null; setIncoming(null); setFailedSource(latestSource.current);
      if (latestSource.current === pack.milestone) timers.current.push(window.setTimeout(() => onActionEnd?.(), 1200));
    });
  });
  useEffect(() => { if (incoming !== null && (videos.current[incoming]?.readyState ?? 0) >= 2) ready(incoming); }, [incoming, slots, ready]);
  // The activity label changes immediately. While the matching clip loads (or cannot
  // play), its poster must replace the old pose rather than showing a stale idle loop.
  const showPoster = slots[active] !== source || failedSource === source;
  const clip = clipKindFor(source, pack);
  const poster = packPosterFor(source, pack);
  const posterVariant = surface.portrait ? selectSessionAvatarSource(source, surface.cssWidth, surface.pixelRatio, surface.half) : undefined;
  const style = useMemo(() => ({ width: size, height: size }), [size]);
  return <span ref={container} className={'character-video character-video-' + pack.character} data-character={pack.character} data-framing={framing} data-urgent={urgent || undefined} style={style} role="img" aria-label={label}>
    {([0, 1] as const).map((index) => <SessionVideoLayer key={index} slotIndex={index} slotRefs={videos} surface={surface} activated={visible}
      className={'character-video-layer' + (index === active && !showPoster ? (index === entering ? ' character-video-entering' : '') : ' character-video-hidden')}
      data-clip={clipKindFor(slots[index], pack)}
      poster={packPosterFor(slots[index], pack)}
      source={slots[index]} muted playsInline preload={index === active || index === incoming ? 'auto' : 'metadata'}
      loop={slots[index] !== pack.milestone}
      onLoadedData={() => { if (index === incoming) ready(index); }}
      onCanPlay={() => { if (index === active) playActive(index); else ready(index); }}
      onEnded={() => { if (index === active && slots[index] === pack.milestone) onActionEnd?.(); }}
      onError={(event) => {
        if (videos.current[index] !== event.currentTarget || slots[index] !== latestSource.current) return;
        generation.current += 1;
        timers.current.forEach(window.clearTimeout); timers.current = [];
        setFailedSource(latestSource.current);
        setEntering(null); setPosterLinger(false);
        if (index === incoming) { transitioning.current = null; setIncoming(null); }
        if (latestSource.current === pack.milestone) timers.current.push(window.setTimeout(() => onActionEnd?.(), 1200));
      }} />)}
    {(showPoster || posterLinger) && <img className="character-video-layer character-video-state-poster" src={posterVariant?.poster ?? poster}
      data-clip={clip} data-preframed={!!posterVariant} alt="" aria-hidden="true" />}
  </span>;
}

const antigravityMilestones = antigravityPacks.map((pack) => pack.milestone);
/** Picks one of the two celebrations each time a milestone starts; idle and work are shared. */
function AntigravityVideo(props: Parameters<CharacterRenderer>[0]) {
  const pack = useMemo(() => {
    void props.actionId;
    return antigravityPacks[Math.floor(Math.random() * antigravityPacks.length)];
  }, [props.actionId]);
  return <ClaudeVideo {...props} pack={pack} extraClips={antigravityMilestones} />;
}

const claudeMilestones = claudePacks.map((pack) => pack.milestone);
/** Picks one of the three celebrations each time a milestone starts; all other states are shared. */
function ClaudeCharacterVideo(props: Parameters<CharacterRenderer>[0]) {
  const pack = useMemo(() => {
    void props.actionId;
    return claudePacks[Math.floor(Math.random() * claudePacks.length)];
  }, [props.actionId]);
  return <ClaudeVideo {...props} pack={pack} extraClips={claudeMilestones} />;
}

const codexMilestones = codexPacks.map((pack) => pack.milestone);
/** Picks one of the two celebrations each time a milestone starts; idle and work are shared. */
function CodexVideo(props: Parameters<CharacterRenderer>[0]) {
  const pack = useMemo(() => {
    void props.actionId;
    return codexPacks[Math.floor(Math.random() * codexPacks.length)];
  }, [props.actionId]);
  return <ClaudeVideo {...props} pack={pack} extraClips={codexMilestones} />;
}

const deepseekExtraClips = [deepseekEating, ...deepseekCelebrations.map((clip) => clip.milestone)];
/**
 * Work picks typing (work 1+2 loop) or eating rice at 7:3 each time work starts (or an action
 * changes), never mid-loop; celebrations pick one of two at random. Other states are shared.
 */
function DeepseekVideo(props: Parameters<CharacterRenderer>[0]) {
  const working = props.state === 'working' || props.state === 'waiting_dependency';
  const work = useMemo(() => {
    void working;
    void props.actionId;
    return Math.random() < DEEPSEEK_TYPING_SHARE ? deepseekTyping : deepseekEatingRice;
  }, [working, props.actionId]);
  const celebration = useMemo(() => {
    void props.actionId;
    return deepseekCelebrations[Math.floor(Math.random() * deepseekCelebrations.length)];
  }, [props.actionId]);
  const pack = useMemo<CharacterVideoPack>(() => ({ ...deepseekBase, ...work, ...celebration }), [work, celebration]);
  return <ClaudeVideo {...props} pack={pack} extraClips={deepseekExtraClips} />;
}

const minimaxExtraClips = [
  ...minimaxWorkClips.map((clip) => clip.working),
  ...minimaxWaitingClips.map((clip) => clip.waitingUser),
  ...minimaxCelebrations.map((clip) => clip.milestone),
];
/** Picks equally (50%/50%) each time a multi-clip state (working, waiting-user, milestone) starts. */
function MinimaxVideo(props: Parameters<CharacterRenderer>[0]) {
  const working =
    props.state === 'working' ||
    props.state === 'waiting_dependency' ||
    ['working', 'waiting_for_subagents', 'making_something'].includes(props.actionId ?? '');
  const waiting = props.actionId === 'waiting_user' || props.state === 'waiting_approval';
  const celebrating = props.actionId === 'milestone_level_up';
  const work = useMemo(() => {
    void working;
    return minimaxWorkClips[Math.floor(Math.random() * minimaxWorkClips.length)]!;
  }, [working]);
  const wait = useMemo(() => {
    void waiting;
    return minimaxWaitingClips[Math.floor(Math.random() * minimaxWaitingClips.length)]!;
  }, [waiting]);
  const celebration = useMemo(() => {
    void celebrating;
    return minimaxCelebrations[Math.floor(Math.random() * minimaxCelebrations.length)]!;
  }, [celebrating]);
  const pack = useMemo<CharacterVideoPack>(
    () => ({ ...minimaxBase, ...work, ...wait, ...celebration }),
    [work, wait, celebration],
  );
  return <ClaudeVideo {...props} pack={pack} extraClips={minimaxExtraClips} />;
}

const grokExtraClips = [
  ...grokWaitingClips.map((clip) => clip.waitingUser),
  ...grokCelebrations.map((clip) => clip.milestone),
];
/** Uses concatenated working 1+2 loop and picks equally (50%/50%) each time waiting-user or milestone starts. */
function GrokVideo(props: Parameters<CharacterRenderer>[0]) {
  const waiting = props.actionId === 'waiting_user' || props.state === 'waiting_approval';
  const celebrating = props.actionId === 'milestone_level_up';
  const wait = useMemo(() => {
    void waiting;
    return grokWaitingClips[Math.floor(Math.random() * grokWaitingClips.length)]!;
  }, [waiting]);
  const celebration = useMemo(() => {
    void celebrating;
    return grokCelebrations[Math.floor(Math.random() * grokCelebrations.length)]!;
  }, [celebrating]);
  const pack = useMemo<CharacterVideoPack>(
    () => ({ ...grokBase, ...wait, ...celebration }),
    [wait, celebration],
  );
  return <ClaudeVideo {...props} pack={pack} extraClips={grokExtraClips} />;
}

registerCharacter(ANTIGRAVITY_REF, (props) => props.animated || props.preview
  ? <AntigravityVideo {...props} />
  : <DailyAvatar size={props.size} label={props.label} pack={props.surface === 'squad-card' ? antigravitySquadDailyPack : dailyPackFor(props.surface, 'antigravity')} />);
registerCharacter(MINIMAX_REF, (props) => props.animated || props.preview
  ? <MinimaxVideo {...props} />
  : <DailyAvatar size={props.size} label={props.label} pack={props.surface === 'squad-card' ? minimaxSquadDailyPack : dailyPackFor(props.surface, 'minimax')} />);
registerCharacter(GROK_REF, (props) => props.animated || props.preview
  ? <GrokVideo {...props} />
  : <DailyAvatar size={props.size} label={props.label} pack={props.surface === 'squad-card' ? grokSquadDailyPack : dailyPackFor(props.surface, 'grok')} />);
registerCharacter(CODEX_REF, (props) => props.animated || props.preview
  ? <CodexVideo {...props} />
  : <DailyAvatar size={props.size} label={props.label} pack={props.surface === 'squad-card' ? codexSquadDailyPack : dailyPackFor(props.surface, 'codex')} />);
registerCharacter(CLAUDE_REF, (props) => props.animated || props.preview
  ? <ClaudeCharacterVideo {...props} />
  : <DailyAvatar size={props.size} label={props.label} pack={dailyPackFor(props.surface, 'claude')} />);
registerCharacter(DEEPSEEK_REF, (props) => props.animated || props.preview
  ? <DeepseekVideo {...props} />
  : <DailyAvatar size={props.size} label={props.label} pack={dailyPackFor(props.surface, 'deepseek')} />);
export function registerCharacter(ref: string, renderer: CharacterRenderer) {
  registry.set(ref, renderer);
}
export function characterRegistered(ref: string | undefined | null) {
  return !!ref && registry.has(ref);
}

/** Uses the existing registry for partial packs and isolated previews. */
function BuiltinAnimationFrame({ provider, slot, size, label, moving, framing = 'full', surface, onActionEnd }: {
  provider: AnimationBuiltinProvider; slot: AnimationSlot; size: number; label: string; moving: boolean;
  framing?: 'full' | 'portrait'; surface?: 'squad-card' | 'board'; onActionEnd?: () => void;
}) {
  useLocale();
  const ref = characterRefForProvider(provider);
  const state = presenceForAnimationSlot(slot);
  const renderer = ref ? registry.get(ref) : undefined;
  if (!ref || !renderer) return <Pebble seedId="default" state={state} size={size} label={label} />;
  if (moving) return renderer({ state, actionId: slot === 'milestone' ? 'milestone_level_up' : null, size, label, framing,
    animated: slot !== 'daily', preview: slot !== 'daily', surface, onActionEnd });
  const clip = slot === 'daily' ? 'daily' : slot === 'milestone' ? 'celebration' : state === 'waiting_approval' ? 'waiting_user' : state === 'stale' ? 'long_idle' : state === 'working' || state === 'waiting_dependency' ? 'working' : 'idle';
  const pack = ref === 'codex' ? codexPack : ref === 'antigravity' ? antigravityPacks[0] : ref === 'deepseek' ? deepseekPack : ref === 'minimax' ? minimaxPack : ref === 'grok' ? grokPack : claudePack;
  const poster = clip === 'daily' ? surface === 'squad-card' && ref === 'codex' ? codexSquad512Poster
      : surface === 'squad-card' && ref === 'antigravity' ? antigravitySquadA512Poster
      : surface === 'squad-card' && ref === 'minimax' ? minimaxSquad512Poster
      : surface === 'squad-card' && ref === 'grok' ? grokSquad512Poster : pack.dailyPoster : clip === 'celebration' ? pack.milestonePoster : clip === 'waiting_user' ? (pack.waitingUserPoster ?? pack.idlePoster) : clip === 'long_idle' ? (pack.longIdlePoster ?? pack.idlePoster) : clip === 'working' ? pack.workingPoster : pack.idlePoster;
  return <span className={`character-video character-video-${ref}`} data-framing={framing} style={{ width: size, height: size }}>
    <img className="character-video-layer" src={poster} data-clip={clip} alt="" draggable={false} decoding="async" />
  </span>;
}

/** Local preview only: it neither observes nor dispatches business milestone events. */
export function CharacterAnimationPreview({ pack, media, slot, size = 220, label = pack.name, playing = false, replayKey }: {
  pack: AnimationPackDefinition; media: readonly AnimationMedia[]; slot: AnimationSlot;
  size?: number; label?: string; playing?: boolean; replayKey?: string | number;
}) {
  useLocale();
  return <ImportedCharacter pack={pack} media={media} state={presenceForAnimationSlot(slot)} slot={slot} size={size} label={label}
    playing={playing} allowReducedMotion replayKey={replayKey}
    renderBuiltin={(provider, requested, moving) => <BuiltinAnimationFrame provider={provider} slot={requested} size={size} label={label} moving={moving} />} />;
}

export function Avatar({
  seedId,
  state,
  appearance,
  size = 52,
  label,
  framing = 'full',
  surface,
  animated = false,
  preview = false,
  provider,
  activityPhase,
  activityState,
  celebrationScope,
  onCelebrationChange,
  waitingForUser = false,
  longIdle = false,
}: {
  seedId: string;
  state: PresenceState;
  appearance?: Appearance | null;
  framing?: 'full' | 'portrait';
  surface?: 'squad-card' | 'board';
  animated?: boolean;
  preview?: boolean;
  provider?: string;
  activityPhase?: string;
  /** Preserve the recorded state where an older surface uses a decorative standby pose. */
  activityState?: PresenceState;
  /** Only celebrations queued for this surface (or unscoped ones) play here. */
  celebrationScope?: string;
  /** Lets a small surface enlarge the figure while the milestone clip plays. */
  onCelebrationChange?: (playing: boolean) => void;
  /** True while the agent is waiting on the user to answer a pending prompt/question. */
  waitingForUser?: boolean;
  /** True when the session has remained idle/unstarted for a long period. */
  longIdle?: boolean;
  size?: number;
  label: string;
}) {
  useLocale();
  const providers = useContext(CharacterProviders);
  const catalogue = useContext(CharacterAnimations);
  const resolvedProvider = provider ?? providers.get(seedId);
  const ref = characterRefFor(seedId, appearance, resolvedProvider);
  const binding = useMemo(() => resolveAnimationBinding(catalogue, seedId, resolvedProvider), [catalogue, seedId, resolvedProvider]);
  const recordedState = activityState ?? state;
  const interrupted = interruptsAnimationMilestone(recordedState, activityPhase);
  const bindingPackId = binding?.pack.id ?? null;
  const [celebrating, setCelebrating] = useState(false);
  useEffect(() => {
    if (!animated || preview || (!ref && !bindingPackId)) { setCelebrating(false); return; }
    // A queued celebration waits while this avatar is hidden or showing an alert, then plays once.
    const claim = () => {
      if (document.hidden || interrupted) return;
      if (takeCelebration(seedId, celebrationScope ?? null)) setCelebrating(true);
    };
    claim();
    const unsubscribe = subscribeCelebrations(claim);
    document.addEventListener('visibilitychange', claim);
    return () => { unsubscribe(); document.removeEventListener('visibilitychange', claim); };
  }, [seedId, celebrationScope, animated, preview, ref, bindingPackId, interrupted]);
  useEffect(() => { if (interrupted) setCelebrating(false); }, [interrupted]);
  const milestone = celebrating && !interrupted;
  // Safety watchdog: a one-shot celebration must never wedge the avatar permanently if a
  // WebView drops its ended event or stalls playback.
  useEffect(() => {
    if (!milestone) return;
    const timer = window.setTimeout(() => setCelebrating(false), 15_000);
    return () => window.clearTimeout(timer);
  }, [milestone]);
  const celebrationListener = useRef(onCelebrationChange);
  celebrationListener.current = onCelebrationChange;
  useEffect(() => { celebrationListener.current?.(milestone); }, [milestone]);
  if (binding && catalogue) return <ImportedCharacter pack={binding.pack} media={catalogue.media} state={recordedState}
    activityPhase={activityPhase} daily={!animated && !preview} milestone={milestone} size={size} label={label}
    onActionEnd={() => setCelebrating(false)}
    renderBuiltin={(builtinProvider, slot, moving) => <BuiltinAnimationFrame provider={builtinProvider} slot={slot} size={size} label={label}
      moving={moving} framing={framing} surface={surface} onActionEnd={() => setCelebrating(false)} />} />;
  const renderer = ref ? registry.get(ref) : undefined;
  const derivedActionId = milestone
    ? 'milestone_level_up'
    : waitingForUser
      ? 'waiting_user'
      : longIdle && (state === 'standby' || state === 'completed' || state === 'stale')
        ? 'long_idle'
        : null;
  if (renderer)
    return (
      // Keyed by character only: alerts change the clip through the normal pose transition
      // (the milestone action is already dropped while interrupted), never by remounting.
      <span key={ref} role="img" aria-label={label} style={{ display: 'inline-block', width: size, height: size, flexShrink: 0, verticalAlign: 'middle' }}>
        {renderer({ state, actionId: derivedActionId, size, label, framing, surface, animated, preview, onActionEnd: () => setCelebrating(false) })}
      </span>
    );
  return <Pebble seedId={seedId} state={state} size={size} label={label} />;
}

const TONES: Array<[string, string]> = [
  ['#e0603c', '#b4472a'],
  ['#e3a53b', '#ad7a1d'],
  ['#5f8d48', '#466f37'],
  ['#8b5ba4', '#6a4181'],
  ['#c98257', '#9f633d'],
  ['#3f8a7e', '#2d6a60'],
];
const INK = '#2a211a';

function eyes(state: PresenceState) {
  const pair = (dx: number, dy: number, rx: number, ry: number) => (
    <>
      <ellipse cx={25 + dx} cy={30 + dy} rx={rx} ry={ry} fill={INK} />
      <ellipse cx={39 + dx} cy={30 + dy} rx={rx} ry={ry} fill={INK} />
    </>
  );
  const stroke = { stroke: INK, strokeWidth: 2.3, strokeLinecap: 'round' as const, fill: 'none' };
  switch (state) {
    case 'working':
      return pair(1, 2, 2.6, 2.3);
    case 'starting':
      return pair(0, -0.5, 2.8, 3.9);
    case 'waiting_dependency':
      return pair(-1.8, 0, 2.6, 3.3);
    case 'waiting_approval':
      return (
        <>
          {pair(0, -0.5, 3, 3.8)}
          <circle cx="26" cy="28.4" r="1" fill="#fff" />
          <circle cx="40" cy="28.4" r="1" fill="#fff" />
        </>
      );
    case 'blocked':
    case 'cancelled':
      return <path d="M22 30h6M36 30h6" {...stroke} />;
    case 'stale':
      return <path d="M22 30.5q3 2.2 6 0M36 30.5q3 2.2 6 0" {...stroke} />;
    case 'disconnected':
      return pair(0, 0, 1.5, 1.5);
    case 'completed':
      return <path d="M22 31.5q3-4.2 6 0M36 31.5q3-4.2 6 0" {...stroke} />;
    case 'failed':
      return <path d="M22.5 27.5l5 5M27.5 27.5l-5 5M36.5 27.5l5 5M41.5 27.5l-5 5" {...stroke} />;
    default:
      return pair(0, 0, 2.6, 3.4);
  }
}

function mouth(state: PresenceState) {
  const stroke = { stroke: INK, strokeWidth: 2, strokeLinecap: 'round' as const, fill: 'none' };
  switch (state) {
    case 'working':
    case 'stale':
    case 'paused':
      return <path d="M30 39.5h4" {...stroke} />;
    case 'waiting_approval':
    case 'starting':
      return <ellipse cx="32" cy="40" rx="1.9" ry="2.2" fill={INK} />;
    case 'failed':
    case 'blocked':
      return <path d="M29 41q3-2.4 6 0" {...stroke} />;
    case 'unknown':
      return <path d="M28.5 40q1.75-1.6 3.5 0t3.5 0" {...stroke} />;
    case 'disconnected':
    case 'cancelled':
      return null;
    default:
      return <path d="M29 38.6q3 2.6 6 0" {...stroke} />;
  }
}

function badge(state: PresenceState) {
  const disc = (fill: string, child: ReactNode, className?: string) => (
    <g className={className}>
      <circle cx="52" cy="12" r="7.6" fill={fill} stroke="var(--paper, #fff)" strokeWidth="2" />
      {child}
    </g>
  );
  const text = (value: string) => (
    <text
      x="52"
      y="15.6"
      textAnchor="middle"
      fontSize="10.5"
      fontWeight="800"
      fill="#fff"
      fontFamily="system-ui, sans-serif"
    >
      {value}
    </text>
  );
  const white = { stroke: '#fff', strokeWidth: 1.8, strokeLinecap: 'round' as const, fill: 'none' };
  switch (state) {
    case 'queued':
      return disc(
        'var(--graphite, #7b7468)',
        <path d="M48.6 12h.01M52 12h.01M55.4 12h.01" {...white} strokeWidth={2.4} />,
      );
    case 'working':
      return (
        <g className="spin">
          <circle
            cx="52"
            cy="12"
            r="6"
            fill="none"
            stroke="var(--persimmon, #dd532e)"
            strokeWidth="2.4"
            strokeDasharray="5 3.4"
            strokeLinecap="round"
          />
        </g>
      );
    case 'starting':
      return disc(
        'var(--persimmon, #dd532e)',
        <path d="M52 7.8v8.4M47.8 12h8.4" {...white} />,
      );
    case 'waiting_dependency':
      return disc(
        'var(--saffron, #d9951f)',
        <path d="M49 8.2h6l-6 7.6h6Z" {...white} strokeWidth={1.5} strokeLinejoin="round" />,
      );
    case 'waiting_approval':
      return disc('var(--saffron, #d9951f)', text('!'));
    case 'blocked':
      return disc('var(--brick, #b0382a)', <path d="M48.5 12h7" {...white} strokeWidth={2.4} />);
    case 'stale':
      return (
        <g className="zz">
          <text x="51" y="14" fontSize="11" fontWeight="800" fill="var(--graphite, #7b7468)" fontFamily="system-ui, sans-serif">
            z
          </text>
        </g>
      );
    case 'disconnected':
      return disc(
        'var(--graphite, #7b7468)',
        <path d="M50 8.5v3M54 8.5v3M48.6 11.5h6.8v1.2a3.4 3.4 0 0 1-6.8 0Z" {...white} strokeWidth={1.4} />,
      );
    case 'failed':
      return disc('var(--brick, #b0382a)', <path d="M49.4 9.4l5.2 5.2M54.6 9.4l-5.2 5.2" {...white} />);
    case 'unknown':
      return disc('var(--graphite, #7b7468)', text('?'));
    case 'paused':
      return disc('var(--graphite, #7b7468)', <path d="M50 9v6M54 9v6" {...white} />);
    default:
      return null;
  }
}

export function Pebble({
  seedId,
  state,
  size = 52,
  label,
  tone,
}: {
  seedId: string;
  state: PresenceState;
  size?: number;
  label?: string;
  tone?: [string, string];
}) {
  useLocale();
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '');
  const [body, shade] = tone ?? TONES[seed(seedId) % TONES.length];
  const hatch = 'pb-h-' + uid;
  return (
    <svg
      className="pebble"
      data-state={state}
      width={size}
      height={size}
      viewBox="0 0 64 64"
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      <defs>
        <pattern id={hatch} width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <rect width="6" height="6" fill={body} />
          <rect width="3" height="6" fill="#000" opacity="0.16" />
        </pattern>
      </defs>
      <ellipse cx="32" cy="58.6" rx="15" ry="2.6" fill="currentColor" opacity="0.12" />
      <g className="body-g">
        <rect x="18" y="48" width="9" height="8" rx="4" fill={shade} />
        <rect x="37" y="48" width="9" height="8" rx="4" fill={shade} />
        <path
          d="M32 9c13.5 0 21 8.6 21 21.5S45.8 53 32 53 11 43.4 11 30.5 18.5 9 32 9Z"
          fill={state === 'unknown' ? 'url(#' + hatch + ')' : body}
          stroke={state === 'disconnected' ? 'currentColor' : 'none'}
          strokeWidth="1.5"
          strokeDasharray="3 3"
        />
        <ellipse cx="23.5" cy="17" rx="6" ry="3" fill="#fff" opacity="0.24" transform="rotate(-22 23.5 17)" />
        <ellipse cx="19.5" cy="37" rx="3.4" ry="2.1" fill="#ff9f8c" opacity="0.4" />
        <ellipse cx="44.5" cy="37" rx="3.4" ry="2.1" fill="#ff9f8c" opacity="0.4" />
        <g className="eyes">{eyes(state)}</g>
        {mouth(state)}
        {state === 'waiting_approval' ? (
          <g className="arm">
            <path d="M49 38c5-3.5 7-9 6.6-15" stroke={shade} strokeWidth="5" strokeLinecap="round" fill="none" />
            <circle cx="55.6" cy="21" r="3.8" fill={body} stroke={shade} strokeWidth="1.6" />
          </g>
        ) : null}
      </g>
      {badge(state)}
    </svg>
  );
}
