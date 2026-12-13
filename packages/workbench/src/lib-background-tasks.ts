import type {
  BackgroundTaskCategory,
  BackgroundTaskItem,
} from '../../client/src/index.ts';
import { t as tr } from './lib-i18n.ts';

export interface BackgroundTasksSummary {
  total: number;
  liveCount: number;
  activelyRunningCount: number;
  waitingCount: number;
  scheduledCount: number;
  pausedCount: number;
}

export function summarizeBackgroundTasks(
  tasks: readonly BackgroundTaskItem[],
): BackgroundTasksSummary {
  let liveCount = 0;
  let activelyRunningCount = 0;
  let waitingCount = 0;
  let scheduledCount = 0;
  let pausedCount = 0;
  for (const task of tasks) {
    if (task.status === 'scheduled') {
      scheduledCount++;
    } else if (task.status === 'paused') {
      pausedCount++;
    } else {
      liveCount++;
      if (task.status === 'waiting') {
        waitingCount++;
      } else {
        activelyRunningCount++;
      }
    }
  }
  return {
    total: tasks.length,
    liveCount,
    activelyRunningCount,
    waitingCount,
    scheduledCount,
    pausedCount,
  };
}

export function formatBackgroundTasksPillLabel(
  tasks: readonly BackgroundTaskItem[],
  translate: (zh: string, en: string) => string = tr,
): string {
  const summary = summarizeBackgroundTasks(tasks);
  if (summary.total === 0) return '';
  if (summary.liveCount > 0) {
    return translate(
      `${summary.liveCount} 个运行中的任务`,
      summary.liveCount === 1 ? '1 running task' : `${summary.liveCount} running tasks`,
    );
  }
  return translate(
    `${summary.total} 个后台任务`,
    summary.total === 1 ? '1 background task' : `${summary.total} background tasks`,
  );
}

export function formatBackgroundTasksCategorySummary(
  tasks: readonly BackgroundTaskItem[],
  translate: (zh: string, en: string) => string = tr,
): string {
  const counts = new Map<string, number>();
  const bump = (label: string) => counts.set(label, (counts.get(label) ?? 0) + 1);
  for (const task of tasks) {
    switch (task.kind) {
      case 'command':
      case 'service':
        bump(translate('命令', 'cmd'));
        break;
      case 'model_turn':
      case 'compact':
        bump(translate('模型', 'model'));
        break;
      case 'subagent':
      case 'swarm_member':
        bump('Swarm');
        break;
      case 'schedule':
        bump(translate('定时', 'timer'));
        break;
      case 'browser':
        bump(translate('浏览器', 'browser'));
        break;
      default:
        bump(translate('连接', 'job'));
        break;
    }
  }
  return [...counts.entries()].map(([name, n]) => `${name} ${n}`).join(' · ');
}

export function formatDurationCompact(totalSeconds: number): string {
  const sec = Math.max(0, Math.floor(totalSeconds));
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (mins < 60) return remSec > 0 ? `${mins}m ${remSec}s` : `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
}

export function formatTaskTimingLabel(
  task: Pick<BackgroundTaskItem, 'status' | 'started_at' | 'next_run_at'>,
  nowMs: number,
  translate: (zh: string, en: string) => string = tr,
): string {
  if (task.status === 'paused') return '';
  if (task.status === 'scheduled') {
    if (!task.next_run_at) return '';
    const dueMs = Date.parse(task.next_run_at);
    if (!Number.isFinite(dueMs)) return '';
    const diffSec = Math.ceil((dueMs - nowMs) / 1000);
    if (diffSec <= 0) return translate('即将触发', 'due now');
    const dur = formatDurationCompact(diffSec);
    return translate(`${dur} 后`, `in ${dur}`);
  }
  if (!task.started_at) return '';
  const startedMs = Date.parse(task.started_at);
  if (!Number.isFinite(startedMs)) return '';
  const elapsedSec = Math.max(0, Math.floor((nowMs - startedMs) / 1000));
  return formatDurationCompact(elapsedSec);
}

export function formatTaskStatusBadge(
  status: BackgroundTaskItem['status'],
  translate: (zh: string, en: string) => string = tr,
): string | null {
  switch (status) {
    case 'waiting':
      return translate('等待处理', 'Waiting');
    case 'paused':
      return translate('已暂停', 'Paused');
    case 'reconnecting':
      return translate('重连中', 'Reconnecting');
    case 'cancelling':
      return translate('停止中', 'Stopping');
    default:
      return null;
  }
}

export type CategoryGlyphType = 'terminal' | 'spark' | 'diamond' | 'clock' | 'globe' | 'transfer';

export function categoryGlyphKind(kind: BackgroundTaskCategory): CategoryGlyphType {
  switch (kind) {
    case 'command':
    case 'service':
      return 'terminal';
    case 'model_turn':
    case 'compact':
      return 'spark';
    case 'subagent':
    case 'swarm_member':
      return 'diamond';
    case 'schedule':
      return 'clock';
    case 'browser':
      return 'globe';
    case 'connection':
    case 'workflow':
    default:
      return 'transfer';
  }
}
