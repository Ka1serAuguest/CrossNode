/**
 * Zero-dependency Swarm Visual Workflow Orchestrator model:
 * Nodes, typed directed edges, 3 built-in templates, Undo/Redo reducer,
 * per-Swarm localStorage persistence, strict DAG/roster/slot validation, and `<swarm_workflow_plan>` compiler.
 */

export const SWARM_FLOW_MAX_HISTORY = 50;
export const SWARM_DEFAULT_MAX_ACTIVE_WORKERS = 6;
export const MIN_FLOW_ZOOM = 0.4;
export const MAX_FLOW_ZOOM = 1.8;
export const SWARM_MEMBER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;

export const SWARM_FLOW_EDGE_KINDS = ['supervise', 'report', 'review', 'handoff', 'parallel'] as const;
export type SwarmFlowEdgeKind = (typeof SWARM_FLOW_EDGE_KINDS)[number];
export type SwarmFlowRole = 'coordinator' | 'worker';
export type SwarmFlowPermission = 'workspace_full' | 'read_only';
export type SwarmFlowWorkspace = 'inherit' | 'worktree' | 'target_checkout';

export interface SwarmFlowNode {
  id: string;
  name: string;
  role: SwarmFlowRole;
  roleLabel?: string;
  permission: SwarmFlowPermission;
  workspace: SwarmFlowWorkspace;
  provider?: string | null;
  profileId?: string | null;
  model?: string | null;
  reasoningEffort?: string | null;
  responsibility: string;
  ownedPaths: string[];
  x: number;
  y: number;
}

export interface SwarmFlowEdge {
  id: string;
  sourceId: string;
  targetId: string;
  kind: SwarmFlowEdgeKind;
  label?: string;
}

export interface SwarmFlowEdgeAnchors {
  sx: number;
  sy: number;
  tx: number;
  ty: number;
  vertical: boolean;
  flip: boolean;
}

/**
 * Where an edge leaves the source and enters the target. A plan laid out top-down (coordinator
 * above its workers) would otherwise loop back over its own node, so an edge runs sideways when
 * the target sits beside the source and top-down when it sits above or below it.
 */
export function swarmFlowEdgeAnchors(
  source: Pick<SwarmFlowNode, 'x' | 'y'>,
  target: Pick<SwarmFlowNode, 'x' | 'y'>,
  half: { width: number; height: number },
): SwarmFlowEdgeAnchors {
  const dx = target.x - source.x;
  const dy = target.y - source.y;
  if (Math.abs(dx) >= Math.abs(dy) * 0.6) {
    return dx >= 0
      ? { sx: source.x + half.width, sy: source.y, tx: target.x - half.width, ty: target.y, vertical: false, flip: false }
      : { sx: source.x - half.width, sy: source.y, tx: target.x + half.width, ty: target.y, vertical: false, flip: true };
  }
  return dy >= 0
    ? { sx: source.x, sy: source.y + half.height, tx: target.x, ty: target.y - half.height, vertical: true, flip: false }
    : { sx: source.x, sy: source.y - half.height, tx: target.x, ty: target.y + half.height, vertical: true, flip: true };
}

/** Cubic Bezier between two anchors; each control point pushes away from the node it leaves. */
export function swarmFlowEdgePath(anchors: SwarmFlowEdgeAnchors): string {
  const { sx, sy, tx, ty, vertical, flip } = anchors;
  const dir = flip ? -1 : 1;
  if (vertical) {
    const bend = Math.max(24, Math.min(80, Math.abs(ty - sy) * 0.5));
    return `M ${sx} ${sy} C ${sx} ${sy + bend * dir}, ${tx} ${ty - bend * dir}, ${tx} ${ty}`;
  }
  const bend = Math.max(24, Math.min(80, Math.abs(tx - sx) * 0.5));
  return `M ${sx} ${sy} C ${sx + bend * dir} ${sy}, ${tx - bend * dir} ${ty}, ${tx} ${ty}`;
}

export interface SwarmFlowViewport {
  panX: number;
  panY: number;
  zoom: number;
}

export interface SwarmFlowBlueprint {
  version: 1;
  nodes: SwarmFlowNode[];
  edges: SwarmFlowEdge[];
  viewport: SwarmFlowViewport;
}

export interface SwarmFlowTemplate {
  id: string;
  titleZh: string;
  titleEn: string;
  summaryZh: string;
  summaryEn: string;
  build: () => SwarmFlowBlueprint;
}

export interface SwarmFlowStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export function clampFlowZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1;
  return Math.min(MAX_FLOW_ZOOM, Math.max(MIN_FLOW_ZOOM, Math.round(zoom * 100) / 100));
}

export function isValidSwarmMemberName(name: string, role: SwarmFlowRole = 'worker'): boolean {
  const trimmed = name.trim();
  if (!SWARM_MEMBER_NAME_RE.test(trimmed)) return false;
  if (trimmed === 'all') return false;
  if (role === 'coordinator') return trimmed === 'coordinator';
  if (trimmed === 'coordinator' || trimmed.startsWith('coordinator-')) return false;
  return true;
}

function cloneBlueprint(bp: SwarmFlowBlueprint): SwarmFlowBlueprint {
  return {
    version: 1,
    nodes: bp.nodes.map((n) => ({ ...n, ownedPaths: [...n.ownedPaths] })),
    edges: bp.edges.map((e) => ({ ...e })),
    viewport: { ...bp.viewport },
  };
}

export const SWARM_FLOW_TEMPLATES: ReadonlyArray<SwarmFlowTemplate> = [
  {
    id: 'fullstack-review',
    titleZh: '主控 + 前后端并行 + 只读深审',
    titleEn: 'Coordinator + FE/BE Parallel + Read-Only Audit',
    summaryZh: '前后端严格分片并行落盘，完成后交接只读审查官逐行验收。',
    summaryEn: 'Frontend and backend workers build in parallel with a read-only code auditor.',
    build: () => ({
      version: 1,
      viewport: { panX: 32, panY: 28, zoom: 1 },
      nodes: [
        {
          id: 'node-coordinator',
          name: 'coordinator',
          role: 'coordinator',
          permission: 'workspace_full',
          workspace: 'inherit',
          responsibility: '拆解契约、派发并行分片、汇总终审与门禁验收',
          ownedPaths: [],
          x: 300,
          y: 36,
        },
        {
          id: 'node-fe',
          name: 'fe-worker',
          role: 'worker',
          permission: 'workspace_full',
          workspace: 'inherit',
          responsibility: '负责前端组件、交互状态与样式主题适配',
          ownedPaths: ['packages/workbench/src/**'],
          x: 100,
          y: 196,
        },
        {
          id: 'node-be',
          name: 'be-worker',
          role: 'worker',
          permission: 'workspace_full',
          workspace: 'inherit',
          responsibility: '负责后端服务契约、存储与接口单测',
          ownedPaths: ['packages/coordinator/src/**', 'tests/**'],
          x: 500,
          y: 196,
        },
        {
          id: 'node-auditor',
          name: 'code-auditor',
          role: 'worker',
          permission: 'read_only',
          workspace: 'inherit',
          responsibility: '只读深度代码审查：排查边界安全、并发竞态与回归漏项',
          ownedPaths: [],
          x: 300,
          y: 360,
        },
      ],
      edges: [
        { id: 'edge-c-fe', sourceId: 'node-coordinator', targetId: 'node-fe', kind: 'supervise' },
        { id: 'edge-c-be', sourceId: 'node-coordinator', targetId: 'node-be', kind: 'supervise' },
        { id: 'edge-fe-be', sourceId: 'node-fe', targetId: 'node-be', kind: 'parallel' },
        { id: 'edge-fe-aud', sourceId: 'node-fe', targetId: 'node-auditor', kind: 'handoff' },
        { id: 'edge-be-aud', sourceId: 'node-be', targetId: 'node-auditor', kind: 'handoff' },
        { id: 'edge-aud-fe', sourceId: 'node-auditor', targetId: 'node-fe', kind: 'review' },
      ],
    }),
  },
  {
    id: 'sharded-coding',
    titleZh: '主控 + 3 路分片并行编码 + 验收',
    titleEn: 'Coordinator + 3 Parallel Shards + QA Gate',
    summaryZh: '3 个零重叠文件分片并行推进，统一汇入 QA 门禁 Worker 跑全量检查。',
    summaryEn: 'Three non-overlapping file shards fan out in parallel and converge into QA verification.',
    build: () => ({
      version: 1,
      viewport: { panX: 24, panY: 24, zoom: 0.95 },
      nodes: [
        {
          id: 'node-coordinator',
          name: 'coordinator',
          role: 'coordinator',
          permission: 'workspace_full',
          workspace: 'inherit',
          responsibility: '统筹 3 路零重叠模块分片与最终合并门禁',
          ownedPaths: [],
          x: 320,
          y: 30,
        },
        {
          id: 'node-s1',
          name: 'shard-core',
          role: 'worker',
          permission: 'workspace_full',
          workspace: 'inherit',
          responsibility: '实现核心纯逻辑引擎与状态机',
          ownedPaths: ['packages/workbench/src/lib-*'],
          x: 60,
          y: 190,
        },
        {
          id: 'node-s2',
          name: 'shard-ui',
          role: 'worker',
          permission: 'workspace_full',
          workspace: 'inherit',
          responsibility: '实现交互视图组件与无障碍键盘流',
          ownedPaths: ['packages/workbench/src/ui-*'],
          x: 320,
          y: 190,
        },
        {
          id: 'node-s3',
          name: 'shard-style',
          role: 'worker',
          permission: 'workspace_full',
          workspace: 'inherit',
          responsibility: '完成深浅双主题 Token 与动效降级适配',
          ownedPaths: ['packages/workbench/src/styles-*'],
          x: 580,
          y: 190,
        },
        {
          id: 'node-qa',
          name: 'qa-verifier',
          role: 'worker',
          permission: 'workspace_full',
          workspace: 'inherit',
          responsibility: '编写高覆盖回归单测并执行 tsc + eslint 门禁',
          ownedPaths: ['tests/**'],
          x: 320,
          y: 356,
        },
      ],
      edges: [
        { id: 'edge-c-s1', sourceId: 'node-coordinator', targetId: 'node-s1', kind: 'supervise' },
        { id: 'edge-c-s2', sourceId: 'node-coordinator', targetId: 'node-s2', kind: 'supervise' },
        { id: 'edge-c-s3', sourceId: 'node-coordinator', targetId: 'node-s3', kind: 'supervise' },
        { id: 'edge-s1-qa', sourceId: 'node-s1', targetId: 'node-qa', kind: 'handoff' },
        { id: 'edge-s2-qa', sourceId: 'node-s2', targetId: 'node-qa', kind: 'handoff' },
        { id: 'edge-s3-qa', sourceId: 'node-s3', targetId: 'node-qa', kind: 'handoff' },
      ],
    }),
  },
  {
    id: 'sequential-pipeline',
    titleZh: '顺序流水线（设计 → 实现 → 审校）',
    titleEn: 'Sequential Pipeline (Design -> Build -> Audit)',
    summaryZh: '先由只读架构师定稿契约，再交接实现者落盘，最后由独立审校官把关。',
    summaryEn: 'Staged pipeline from read-only architecture design to implementation and final review.',
    build: () => ({
      version: 1,
      viewport: { panX: 36, panY: 32, zoom: 1 },
      nodes: [
        {
          id: 'node-coordinator',
          name: 'coordinator',
          role: 'coordinator',
          permission: 'workspace_full',
          workspace: 'inherit',
          responsibility: '驱动三阶段流水线并掌控阶段准入标准',
          ownedPaths: [],
          x: 80,
          y: 140,
        },
        {
          id: 'node-design',
          name: 'arch-designer',
          role: 'worker',
          permission: 'read_only',
          workspace: 'inherit',
          responsibility: '调研现有源码并输出精确接口契约与文件边界',
          ownedPaths: [],
          x: 310,
          y: 140,
        },
        {
          id: 'node-impl',
          name: 'impl-builder',
          role: 'worker',
          permission: 'workspace_full',
          workspace: 'inherit',
          responsibility: '按定稿契约完成代码实现与自测',
          ownedPaths: ['packages/**', 'tests/**'],
          x: 540,
          y: 140,
        },
        {
          id: 'node-audit',
          name: 'final-reviewer',
          role: 'worker',
          permission: 'read_only',
          workspace: 'inherit',
          responsibility: '逐条核对需求红线与边缘用例，给出放行或返工结论',
          ownedPaths: [],
          x: 540,
          y: 310,
        },
      ],
      edges: [
        { id: 'edge-c-d', sourceId: 'node-coordinator', targetId: 'node-design', kind: 'supervise' },
        { id: 'edge-d-i', sourceId: 'node-design', targetId: 'node-impl', kind: 'handoff' },
        { id: 'edge-i-a', sourceId: 'node-impl', targetId: 'node-audit', kind: 'handoff' },
        { id: 'edge-a-i', sourceId: 'node-audit', targetId: 'node-impl', kind: 'review' },
      ],
    }),
  },
];

export function createDefaultSwarmFlowBlueprint(): SwarmFlowBlueprint {
  return SWARM_FLOW_TEMPLATES[0]!.build();
}

export function blueprintFromSwarmMembers(
  members: ReadonlyArray<{
    name: string;
    role?: string;
    depth?: number;
    spawned_by?: string | null;
    permission?: string;
    workspace_mode?: string;
    provider?: string;
    agent_profile_id?: string;
    model?: string | null;
    reasoning_effort?: string | null;
    member_state?: string;
  }>,
): SwarmFlowBlueprint {
  const active = members.filter((m) => m.member_state !== 'killed');
  if (active.length === 0) return createDefaultSwarmFlowBlueprint();
  const nodes: SwarmFlowNode[] = [];
  const idByName = new Map<string, string>();
  active.forEach((m, idx) => {
    const role: SwarmFlowRole = m.name === 'coordinator' || m.role === 'coordinator' ? 'coordinator' : 'worker';
    const id = `node-${m.name}-${idx}`;
    idByName.set(m.name, id);
    nodes.push({
      id,
      name: m.name,
      role,
      permission: m.permission === 'read_only' ? 'read_only' : 'workspace_full',
      workspace:
        m.workspace_mode === 'worktree' || m.workspace_mode === 'target_checkout' ? m.workspace_mode : 'inherit',
      provider: m.provider ?? null,
      profileId: m.agent_profile_id ?? null,
      model: m.model ?? null,
      reasoningEffort: m.reasoning_effort ?? null,
      responsibility: role === 'coordinator' ? '统筹编队任务分发与验收' : `执行 @${m.name} 分配的专项任务`,
      ownedPaths: [],
      x: 120 + (idx % 3) * 240,
      y: 40 + Math.min(2, m.depth ?? (role === 'coordinator' ? 0 : 1)) * 165,
    });
  });
  if (!nodes.some((n) => n.role === 'coordinator')) {
    nodes.unshift({
      id: 'node-coordinator',
      name: 'coordinator',
      role: 'coordinator',
      permission: 'workspace_full',
      workspace: 'inherit',
      responsibility: '统筹编队任务分发与验收',
      ownedPaths: [],
      x: 300,
      y: 36,
    });
    idByName.set('coordinator', 'node-coordinator');
  }
  const edges: SwarmFlowEdge[] = [];
  for (const m of active) {
    if (m.name === 'coordinator') continue;
    const targetId = idByName.get(m.name);
    const parentId = idByName.get(m.spawned_by || 'coordinator') ?? idByName.get('coordinator');
    if (parentId && targetId && parentId !== targetId) {
      edges.push({
        id: `edge-${parentId}-${targetId}`,
        sourceId: parentId,
        targetId,
        kind: 'supervise',
      });
    }
  }
  return autoLayoutSwarmFlow({
    version: 1,
    nodes,
    edges,
    viewport: { panX: 32, panY: 28, zoom: 1 },
  });
}

export function autoLayoutSwarmFlow(blueprint: SwarmFlowBlueprint): SwarmFlowBlueprint {
  const next = cloneBlueprint(blueprint);
  const depthById = new Map<string, number>();
  for (const node of next.nodes) {
    depthById.set(node.id, node.role === 'coordinator' ? 0 : 1);
  }
  const forwardEdges = next.edges.filter((e) => e.kind !== 'review' && e.kind !== 'report');
  for (let pass = 0; pass < next.nodes.length; pass += 1) {
    for (const edge of forwardEdges) {
      if (edge.kind === 'parallel') continue;
      const srcDepth = depthById.get(edge.sourceId);
      const dstDepth = depthById.get(edge.targetId);
      if (srcDepth != null && dstDepth != null && dstDepth < srcDepth + 1) {
        depthById.set(edge.targetId, Math.min(5, srcDepth + 1));
      }
    }
  }
  const rows = new Map<number, SwarmFlowNode[]>();
  for (const node of next.nodes) {
    const d = depthById.get(node.id) ?? 1;
    const list = rows.get(d) ?? [];
    list.push(node);
    rows.set(d, list);
  }
  for (const [depth, row] of [...rows.entries()].sort((a, b) => a[0] - b[0])) {
    const totalWidth = (row.length - 1) * 240;
    const startX = Math.max(48, 320 - totalWidth / 2);
    row.forEach((node, idx) => {
      node.x = Math.round(startX + idx * 240);
      node.y = Math.round(36 + depth * 164);
    });
  }
  return next;
}

export interface SwarmFlowEditorState {
  present: SwarmFlowBlueprint;
  past: SwarmFlowBlueprint[];
  future: SwarmFlowBlueprint[];
  selectedNodeId: string | null;
  selectedEdgeId: string | null;
}

export type SwarmFlowAction =
  | { type: 'push_checkpoint' }
  | { type: 'add_node'; node?: Partial<SwarmFlowNode>; parentId?: string }
  | { type: 'reparent'; id: string; parentId: string }
  | { type: 'reorder'; id: string; targetId: string }
  | { type: 'update_node'; id: string; patch: Partial<SwarmFlowNode>; recordHistory?: boolean }
  | { type: 'move_node'; id: string; x: number; y: number; recordHistory?: boolean }
  | { type: 'add_edge'; sourceId: string; targetId: string; kind?: SwarmFlowEdgeKind; id?: string }
  | { type: 'update_edge'; id: string; kind: SwarmFlowEdgeKind; label?: string }
  | { type: 'select_node'; id: string | null }
  | { type: 'select_edge'; id: string | null }
  | { type: 'delete_selected' }
  | { type: 'delete_edge'; id: string }
  | { type: 'delete_node'; id: string }
  | { type: 'apply_template'; templateId: string }
  | { type: 'load_blueprint'; blueprint: SwarmFlowBlueprint; recordHistory?: boolean }
  | { type: 'auto_layout' }
  | { type: 'set_viewport'; viewport: Partial<SwarmFlowViewport> }
  | { type: 'undo' }
  | { type: 'redo' };

export function createSwarmFlowState(initial?: SwarmFlowBlueprint): SwarmFlowEditorState {
  return {
    present: initial ? cloneBlueprint(initial) : createDefaultSwarmFlowBlueprint(),
    past: [],
    future: [],
    selectedNodeId: null,
    selectedEdgeId: null,
  };
}

function pushHistory(state: SwarmFlowEditorState, nextPresent: SwarmFlowBlueprint): SwarmFlowEditorState {
  const past = [...state.past, cloneBlueprint(state.present)].slice(-SWARM_FLOW_MAX_HISTORY);
  return {
    ...state,
    present: nextPresent,
    past,
    future: [],
  };
}

function nextUniqueWorkerName(existing: ReadonlyArray<SwarmFlowNode>): string {
  const taken = new Set(existing.map((n) => n.name.toLowerCase()));
  for (let i = 1; i <= 99; i += 1) {
    const candidate = `worker-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `worker-${Date.now() % 10000}`;
}

function deleteNodeFromState(state: SwarmFlowEditorState, targetId: string): SwarmFlowEditorState {
  const node = state.present.nodes.find((n) => n.id === targetId);
  if (!node || node.role === 'coordinator') return state;
  const next = cloneBlueprint(state.present);
  next.nodes = next.nodes.filter((n) => n.id !== targetId);
  next.edges = next.edges.filter((e) => e.sourceId !== targetId && e.targetId !== targetId);
  const committed = pushHistory(state, next);
  return {
    ...committed,
    selectedNodeId: committed.selectedNodeId === targetId ? null : committed.selectedNodeId,
    selectedEdgeId:
      committed.selectedEdgeId && next.edges.some((e) => e.id === committed.selectedEdgeId)
        ? committed.selectedEdgeId
        : null,
  };
}

function deleteEdgeFromState(state: SwarmFlowEditorState, edgeId: string): SwarmFlowEditorState {
  if (!state.present.edges.some((e) => e.id === edgeId)) return state;
  const next = cloneBlueprint(state.present);
  next.edges = next.edges.filter((e) => e.id !== edgeId);
  const committed = pushHistory(state, next);
  return {
    ...committed,
    selectedEdgeId: committed.selectedEdgeId === edgeId ? null : committed.selectedEdgeId,
  };
}

export function canReparent(blueprint: SwarmFlowBlueprint, id: string, parentId: string): boolean {
  if (!blueprint.nodes.some(n => n.id === id && n.role === 'worker') ||
      !blueprint.nodes.some(n => n.id === parentId) || id === parentId) return false;
  if (blueprint.edges.some(e => e.sourceId === parentId && e.targetId === id && e.kind === 'supervise')) return false;
  const children = new Set([id]);
  for (const current of children) {
    for (const edge of blueprint.edges) {
      if (edge.sourceId === current && edge.kind !== 'review' && edge.kind !== 'report') children.add(edge.targetId);
    }
  }
  return !children.has(parentId);
}

export function swarmFlowReducer(state: SwarmFlowEditorState, action: SwarmFlowAction): SwarmFlowEditorState {
  switch (action.type) {
    case 'push_checkpoint':
      return {
        ...state,
        past: [...state.past, cloneBlueprint(state.present)].slice(-SWARM_FLOW_MAX_HISTORY),
        future: [],
      };

    case 'add_node': {
      const next = cloneBlueprint(state.present);
      const name = action.node?.name?.trim() || nextUniqueWorkerName(next.nodes);
      const id = action.node?.id || `node-${name}-${next.nodes.length + 1}`;
      const workerCount = next.nodes.filter((n) => n.role === 'worker').length;
      const newNode: SwarmFlowNode = {
        id,
        name,
        ...(action.node?.roleLabel ? { roleLabel: action.node.roleLabel } : {}),
        role: action.node?.role === 'coordinator' ? 'coordinator' : 'worker',
        permission: action.node?.permission ?? 'workspace_full',
        workspace: action.node?.workspace ?? 'inherit',
        provider: action.node?.provider ?? null,
        profileId: action.node?.profileId ?? null,
        model: action.node?.model ?? null,
        reasoningEffort: action.node?.reasoningEffort ?? null,
        responsibility: action.node?.responsibility ?? '负责独立模块开发与单测验证',
        ownedPaths: action.node?.ownedPaths ? [...action.node.ownedPaths] : [],
        x: action.node?.x ?? 100 + (workerCount % 3) * 230,
        y: action.node?.y ?? 200 + Math.floor(workerCount / 3) * 150,
      };
      next.nodes.push(newNode);
      const coordinator = next.nodes.find(n => n.id === action.parentId && n.id !== newNode.id)
        ?? next.nodes.find((n) => n.role === 'coordinator' && n.id !== newNode.id);
      if (coordinator && newNode.role === 'worker') {
        next.edges.push({
          id: `edge-${coordinator.id}-${newNode.id}`,
          sourceId: coordinator.id,
          targetId: newNode.id,
          kind: 'supervise',
        });
      }
      const committed = pushHistory(state, next);
      return { ...committed, selectedNodeId: newNode.id, selectedEdgeId: null };
    }

    case 'reparent': {
      if (!canReparent(state.present, action.id, action.parentId)) return state;
      const next = cloneBlueprint(state.present);
      next.edges = next.edges.filter(e => e.targetId !== action.id || e.kind !== 'supervise');
      next.edges.push({
        id: 'parent-' + action.parentId + '-' + action.id, sourceId: action.parentId,
        targetId: action.id, kind: 'supervise',
      });
      return pushHistory(state, next);
    }
    case 'reorder': {
      const next = cloneBlueprint(state.present);
      const from = next.nodes.findIndex(n => n.id === action.id && n.role === 'worker');
      const to = next.nodes.findIndex(n => n.id === action.targetId && n.role === 'worker');
      if (from < 0 || to < 0 || from === to) return state;
      next.nodes.splice(to, 0, next.nodes.splice(from, 1)[0]!);
      return pushHistory(state, next);
    }

    case 'update_node': {
      const idx = state.present.nodes.findIndex((n) => n.id === action.id);
      if (idx < 0) return state;
      const next = cloneBlueprint(state.present);
      const current = next.nodes[idx]!;
      const role: SwarmFlowRole = current.role === 'coordinator' ? 'coordinator' : (action.patch.role ?? current.role);
      next.nodes[idx] = {
        ...current,
        ...action.patch,
        id: current.id,
        role,
        name: role === 'coordinator' && action.patch.name === undefined ? current.name : (action.patch.name ?? current.name),
        ownedPaths: action.patch.ownedPaths ? [...action.patch.ownedPaths] : current.ownedPaths,
      };
      if (action.recordHistory === false) {
        return { ...state, present: next };
      }
      return pushHistory(state, next);
    }

    case 'move_node': {
      const idx = state.present.nodes.findIndex((n) => n.id === action.id);
      if (idx < 0) return state;
      const current = state.present.nodes[idx]!;
      const rx = Math.round(action.x);
      const ry = Math.round(action.y);
      if (current.x === rx && current.y === ry) return state;
      const next = cloneBlueprint(state.present);
      next.nodes[idx] = { ...current, x: rx, y: ry };
      if (action.recordHistory === false) {
        return { ...state, present: next };
      }
      return pushHistory(state, next);
    }

    case 'add_edge': {
      if (action.sourceId === action.targetId) return state;
      const hasSrc = state.present.nodes.some((n) => n.id === action.sourceId);
      const hasDst = state.present.nodes.some((n) => n.id === action.targetId);
      if (!hasSrc || !hasDst) return state;
      const kind = action.kind ?? 'handoff';
      const duplicate = state.present.edges.find(
        (e) => e.sourceId === action.sourceId && e.targetId === action.targetId && e.kind === kind,
      );
      if (duplicate) {
        return { ...state, selectedEdgeId: duplicate.id, selectedNodeId: null };
      }
      const next = cloneBlueprint(state.present);
      const edgeId = action.id || `edge-${action.sourceId}-${action.targetId}-${kind}-${next.edges.length + 1}`;
      next.edges.push({
        id: edgeId,
        sourceId: action.sourceId,
        targetId: action.targetId,
        kind,
      });
      const committed = pushHistory(state, next);
      return { ...committed, selectedEdgeId: edgeId, selectedNodeId: null };
    }

    case 'update_edge': {
      const idx = state.present.edges.findIndex((e) => e.id === action.id);
      if (idx < 0) return state;
      const next = cloneBlueprint(state.present);
      next.edges[idx] = {
        ...next.edges[idx]!,
        kind: action.kind,
        ...(action.label !== undefined ? { label: action.label } : {}),
      };
      return pushHistory(state, next);
    }

    case 'select_node':
      return { ...state, selectedNodeId: action.id, selectedEdgeId: null };

    case 'select_edge':
      return { ...state, selectedEdgeId: action.id, selectedNodeId: null };

    case 'delete_edge':
      return deleteEdgeFromState(state, action.id);

    case 'delete_node':
      return deleteNodeFromState(state, action.id);

    case 'delete_selected': {
      if (state.selectedEdgeId) return deleteEdgeFromState(state, state.selectedEdgeId);
      if (state.selectedNodeId) return deleteNodeFromState(state, state.selectedNodeId);
      return state;
    }

    case 'apply_template': {
      const tpl = SWARM_FLOW_TEMPLATES.find((t) => t.id === action.templateId);
      if (!tpl) return state;
      const committed = pushHistory(state, tpl.build());
      return { ...committed, selectedNodeId: null, selectedEdgeId: null };
    }

    case 'load_blueprint': {
      const next = cloneBlueprint(action.blueprint);
      if (action.recordHistory) {
        const committed = pushHistory(state, next);
        return { ...committed, selectedNodeId: null, selectedEdgeId: null };
      }
      return {
        ...state,
        present: next,
        selectedNodeId: null,
        selectedEdgeId: null,
      };
    }

    case 'auto_layout':
      return pushHistory(state, autoLayoutSwarmFlow(state.present));

    case 'set_viewport':
      return {
        ...state,
        present: {
          ...state.present,
          viewport: {
            panX: action.viewport.panX ?? state.present.viewport.panX,
            panY: action.viewport.panY ?? state.present.viewport.panY,
            zoom:
              action.viewport.zoom !== undefined
                ? clampFlowZoom(action.viewport.zoom)
                : state.present.viewport.zoom,
          },
        },
      };

    case 'undo': {
      if (state.past.length === 0) return state;
      const previous = state.past[state.past.length - 1]!;
      const past = state.past.slice(0, -1);
      const future = [cloneBlueprint(state.present), ...state.future].slice(0, SWARM_FLOW_MAX_HISTORY);
      return {
        present: cloneBlueprint(previous),
        past,
        future,
        selectedNodeId:
          state.selectedNodeId && previous.nodes.some((n) => n.id === state.selectedNodeId)
            ? state.selectedNodeId
            : null,
        selectedEdgeId:
          state.selectedEdgeId && previous.edges.some((e) => e.id === state.selectedEdgeId)
            ? state.selectedEdgeId
            : null,
      };
    }

    case 'redo': {
      if (state.future.length === 0) return state;
      const next = state.future[0]!;
      const future = state.future.slice(1);
      const past = [...state.past, cloneBlueprint(state.present)].slice(-SWARM_FLOW_MAX_HISTORY);
      return {
        present: cloneBlueprint(next),
        past,
        future,
        selectedNodeId:
          state.selectedNodeId && next.nodes.some((n) => n.id === state.selectedNodeId)
            ? state.selectedNodeId
            : null,
        selectedEdgeId:
          state.selectedEdgeId && next.edges.some((e) => e.id === state.selectedEdgeId)
            ? state.selectedEdgeId
            : null,
      };
    }

    default:
      return state;
  }
}

export function swarmFlowStorageKey(projectId: string, swarmId: string): string {
  return `crossnode:swarm-flow:${projectId}:${swarmId}`;
}

function resolveDefaultStorage(storage?: SwarmFlowStorageLike | null): SwarmFlowStorageLike | null {
  if (storage !== undefined) return storage;
  try {
    return typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

export function sanitizeSwarmFlowBlueprint(raw: unknown): SwarmFlowBlueprint | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.nodes) || !Array.isArray(obj.edges)) return null;

  const nodes: SwarmFlowNode[] = [];
  for (const item of obj.nodes) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    const name = typeof rec.name === 'string' ? rec.name.trim() : '';
    if (!id || !name) continue;
    nodes.push({
      id,
      name,
      ...(typeof rec.roleLabel === 'string' ? { roleLabel: rec.roleLabel.slice(0, 80) } : {}),
      role: rec.role === 'coordinator' ? 'coordinator' : 'worker',
      permission: rec.permission === 'read_only' ? 'read_only' : 'workspace_full',
      workspace:
        rec.workspace === 'worktree' || rec.workspace === 'target_checkout' ? rec.workspace : 'inherit',
      provider: typeof rec.provider === 'string' && rec.provider.trim() ? rec.provider.trim() : null,
      profileId: typeof rec.profileId === 'string' && rec.profileId.trim() ? rec.profileId.trim() : null,
      model: typeof rec.model === 'string' && rec.model.trim() ? rec.model.trim() : null,
      reasoningEffort:
        typeof rec.reasoningEffort === 'string' && rec.reasoningEffort.trim() ? rec.reasoningEffort.trim() : null,
      responsibility: typeof rec.responsibility === 'string' ? rec.responsibility : '',
      ownedPaths: Array.isArray(rec.ownedPaths)
        ? rec.ownedPaths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0).map((p) => p.trim())
        : [],
      x: typeof rec.x === 'number' && Number.isFinite(rec.x) ? rec.x : 120,
      y: typeof rec.y === 'number' && Number.isFinite(rec.y) ? rec.y : 120,
    });
  }
  if (nodes.length === 0) return null;

  const validNodeIds = new Set(nodes.map((n) => n.id));
  const edges: SwarmFlowEdge[] = [];
  for (const item of obj.edges) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    const sourceId = typeof rec.sourceId === 'string' ? rec.sourceId.trim() : '';
    const targetId = typeof rec.targetId === 'string' ? rec.targetId.trim() : '';
    const kind = typeof rec.kind === 'string' && (SWARM_FLOW_EDGE_KINDS as readonly string[]).includes(rec.kind)
      ? (rec.kind as SwarmFlowEdgeKind)
      : 'handoff';
    if (!id || !validNodeIds.has(sourceId) || !validNodeIds.has(targetId)) continue;
    edges.push({
      id,
      sourceId,
      targetId,
      kind,
      ...(typeof rec.label === 'string' && rec.label.trim() ? { label: rec.label.trim() } : {}),
    });
  }

  const vp = obj.viewport && typeof obj.viewport === 'object' ? (obj.viewport as Record<string, unknown>) : {};
  return {
    version: 1,
    nodes,
    edges,
    viewport: {
      panX: typeof vp.panX === 'number' && Number.isFinite(vp.panX) ? vp.panX : 32,
      panY: typeof vp.panY === 'number' && Number.isFinite(vp.panY) ? vp.panY : 28,
      zoom: typeof vp.zoom === 'number' ? clampFlowZoom(vp.zoom) : 1,
    },
  };
}

export function saveSwarmFlowBlueprint(
  projectId: string,
  swarmId: string,
  blueprint: SwarmFlowBlueprint,
  storage?: SwarmFlowStorageLike | null,
): boolean {
  const store = resolveDefaultStorage(storage);
  if (!store || !projectId || !swarmId) return false;
  try {
    store.setItem(swarmFlowStorageKey(projectId, swarmId), JSON.stringify(blueprint));
    return true;
  } catch {
    return false;
  }
}

export function loadSwarmFlowBlueprint(
  projectId: string,
  swarmId: string,
  storage?: SwarmFlowStorageLike | null,
): SwarmFlowBlueprint | null {
  const store = resolveDefaultStorage(storage);
  if (!store || !projectId || !swarmId) return null;
  try {
    const raw = store.getItem(swarmFlowStorageKey(projectId, swarmId));
    if (!raw) return null;
    return sanitizeSwarmFlowBlueprint(JSON.parse(raw));
  } catch {
    return null;
  }
}

export type SwarmFlowIssueCode =
  | 'COORDINATOR_COUNT_INVALID'
  | 'INVALID_MEMBER_NAME'
  | 'DUPLICATE_MEMBER_NAME'
  | 'MAX_WORKERS_EXCEEDED'
  | 'SELF_LOOP_EDGE'
  | 'DANGLING_EDGE'
  | 'DAG_CYCLE_DETECTED'
  | 'DEADLOCK_CYCLE_DETECTED'
  | 'UNKNOWN_AGENT_PROFILE'
  | 'CROSS_VENDOR_SLOT_REQUIRED'
  | 'ORPHAN_WORKER_NODE'
  | 'OVERLAPPING_FILE_OWNERSHIP'
  | 'REVIEW_FEEDBACK_LOOP';

export interface SwarmFlowValidationIssue {
  code: SwarmFlowIssueCode;
  severity: 'error' | 'warning';
  messageZh: string;
  messageEn: string;
  nodeIds?: string[];
  edgeIds?: string[];
}

export interface SwarmFlowValidateOptions {
  maxActiveWorkers?: number;
  coordinatorProvider?: string | null;
  knownProfiles?: ReadonlyArray<{ id: string; name: string; provider: string }>;
  authorizedSlots?: ReadonlyArray<{
    agent_profile_id?: string | null;
    provider: string;
    display_label?: string | null;
  }>;
}

export interface SwarmFlowValidationResult {
  valid: boolean;
  errors: SwarmFlowValidationIssue[];
  warnings: SwarmFlowValidationIssue[];
  workerCount: number;
  maxActiveWorkers: number;
  unauthorizedProviders: string[];
  topologicalOrder: string[];
}

function findDirectedCycle(
  nodeIds: ReadonlyArray<string>,
  edges: ReadonlyArray<{ sourceId: string; targetId: string }>,
): string[] | null {
  const adj = new Map<string, string[]>();
  for (const id of nodeIds) adj.set(id, []);
  for (const edge of edges) {
    adj.get(edge.sourceId)?.push(edge.targetId);
  }
  const color = new Map<string, 0 | 1 | 2>();
  const parent = new Map<string, string>();
  for (const id of nodeIds) color.set(id, 0);

  for (const start of nodeIds) {
    if (color.get(start) !== 0) continue;
    const dfs = (u: string): string[] | null => {
      color.set(u, 1);
      for (const v of adj.get(u) ?? []) {
        const state = color.get(v) ?? 0;
        if (state === 1) {
          const cycle: string[] = [v];
          let cur: string | undefined = u;
          while (cur && cur !== v) {
            cycle.push(cur);
            cur = parent.get(cur);
          }
          cycle.push(v);
          cycle.reverse();
          return cycle;
        }
        if (state === 0) {
          parent.set(v, u);
          const found = dfs(v);
          if (found) return found;
        }
      }
      color.set(u, 2);
      return null;
    };
    const found = dfs(start);
    if (found) return found;
  }
  return null;
}

export function validateSwarmWorkflow(
  blueprint: SwarmFlowBlueprint,
  options?: SwarmFlowValidateOptions,
): SwarmFlowValidationResult {
  const errors: SwarmFlowValidationIssue[] = [];
  const warnings: SwarmFlowValidationIssue[] = [];
  const maxActiveWorkers = options?.maxActiveWorkers ?? SWARM_DEFAULT_MAX_ACTIVE_WORKERS;

  const coordinators = blueprint.nodes.filter((n) => n.role === 'coordinator');
  const workers = blueprint.nodes.filter((n) => n.role === 'worker');

  if (coordinators.length !== 1) {
    errors.push({
      code: 'COORDINATOR_COUNT_INVALID',
      severity: 'error',
      messageZh: `编排图必须包含且仅包含 1 个主控节点（当前 ${coordinators.length} 个）。`,
      messageEn: `Workflow must have exactly 1 coordinator node (found ${coordinators.length}).`,
      nodeIds: coordinators.map((n) => n.id),
    });
  }

  const seenNames = new Map<string, SwarmFlowNode>();
  for (const node of blueprint.nodes) {
    const trimmed = node.name.trim();
    if (!isValidSwarmMemberName(trimmed, node.role)) {
      errors.push({
        code: 'INVALID_MEMBER_NAME',
        severity: 'error',
        messageZh:
          node.role === 'coordinator'
            ? `主控节点名称必须为 "coordinator"（当前为 "${node.name}"）。`
            : `成员名称 "${node.name}" 不合法（需匹配 ^[a-z0-9][a-z0-9_-]{0,23}$，禁止 all / coordinator-*）。`,
        messageEn:
          node.role === 'coordinator'
            ? `Coordinator node must be named "coordinator" (got "${node.name}").`
            : `Invalid member name "${node.name}" (must match ^[a-z0-9][a-z0-9_-]{0,23}$ and avoid all / coordinator-*).`,
        nodeIds: [node.id],
      });
    }
    const lower = trimmed.toLowerCase();
    const prev = seenNames.get(lower);
    if (prev) {
      errors.push({
        code: 'DUPLICATE_MEMBER_NAME',
        severity: 'error',
        messageZh: `成员名称 "@${trimmed}" 重复，Swarm 中所有成员名必须唯一。`,
        messageEn: `Duplicate member name "@${trimmed}". Every Swarm member name must be unique.`,
        nodeIds: [prev.id, node.id],
      });
    } else if (lower) {
      seenNames.set(lower, node);
    }
  }

  if (workers.length > maxActiveWorkers) {
    errors.push({
      code: 'MAX_WORKERS_EXCEEDED',
      severity: 'error',
      messageZh: `Worker 数量（${workers.length}）超过当前 Swarm 并发上限 max_active_workers=${maxActiveWorkers}。`,
      messageEn: `Worker count (${workers.length}) exceeds max_active_workers=${maxActiveWorkers}.`,
      nodeIds: workers.slice(maxActiveWorkers).map((w) => w.id),
    });
  }

  const nodeById = new Map(blueprint.nodes.map((n) => [n.id, n]));
  const validEdges: SwarmFlowEdge[] = [];
  for (const edge of blueprint.edges) {
    if (!nodeById.has(edge.sourceId) || !nodeById.has(edge.targetId)) {
      errors.push({
        code: 'DANGLING_EDGE',
        severity: 'error',
        messageZh: `连线 "${edge.id}" 指向不存在的节点。`,
        messageEn: `Edge "${edge.id}" references a missing node.`,
        edgeIds: [edge.id],
      });
      continue;
    }
    if (edge.sourceId === edge.targetId) {
      errors.push({
        code: 'SELF_LOOP_EDGE',
        severity: 'error',
        messageZh: `节点 "@${nodeById.get(edge.sourceId)?.name}" 存在自环连线。`,
        messageEn: `Self-loop edge on "@${nodeById.get(edge.sourceId)?.name}" is not allowed.`,
        nodeIds: [edge.sourceId],
        edgeIds: [edge.id],
      });
      continue;
    }
    validEdges.push(edge);
  }

  const nodeIds = blueprint.nodes.map((n) => n.id);
  const forwardEdges = validEdges.filter((e) => e.kind !== 'review' && e.kind !== 'report');
  const forwardCycle = findDirectedCycle(nodeIds, forwardEdges);
  if (forwardCycle) {
    const cycleNames = forwardCycle.map((id) => `@${nodeById.get(id)?.name ?? id}`).join(' -> ');
    errors.push({
      code: 'DAG_CYCLE_DETECTED',
      severity: 'error',
      messageZh: `检测到有向调度环（${cycleNames}）。supervise / handoff / parallel 连线必须构成无环 DAG。`,
      messageEn: `Directed cycle detected (${cycleNames}). supervise / handoff / parallel edges must form a DAG.`,
      nodeIds: forwardCycle,
    });
  } else {
    const fullCycle = findDirectedCycle(nodeIds, validEdges.filter(e => e.kind !== 'report'));
    if (fullCycle) {
      const coordinatorId = coordinators[0]?.id;
      const reachableFromCoord = new Set<string>();
      if (coordinatorId) {
        const queue = [coordinatorId];
        reachableFromCoord.add(coordinatorId);
        while (queue.length > 0) {
          const cur = queue.shift()!;
          for (const edge of forwardEdges) {
            if (edge.sourceId === cur && !reachableFromCoord.has(edge.targetId)) {
              reachableFromCoord.add(edge.targetId);
              queue.push(edge.targetId);
            }
          }
        }
      }
      const hasEntry = fullCycle.some((id) => reachableFromCoord.has(id)) && !fullCycle.includes(coordinatorId ?? '');
      const cycleNames = fullCycle.map((id) => `@${nodeById.get(id)?.name ?? id}`).join(' -> ');
      if (!hasEntry) {
        errors.push({
          code: 'DEADLOCK_CYCLE_DETECTED',
          severity: 'error',
          messageZh: `审校闭环（${cycleNames}）缺少来自主控的正向启动入口或卷入主控死锁。`,
          messageEn: `Review cycle (${cycleNames}) lacks a forward entry from coordinator or deadlocks coordinator.`,
          nodeIds: fullCycle,
        });
      } else {
        warnings.push({
          code: 'REVIEW_FEEDBACK_LOOP',
          severity: 'warning',
          messageZh: `包含显式审校返工回路（${cycleNames}），主控需控制最大返工轮次以唤醒额度为准。`,
          messageEn: `Includes explicit review feedback loop (${cycleNames}); bound rework turns within wake budget.`,
          nodeIds: fullCycle,
        });
      }
    }
  }

  // Compute topological order over forward DAG edges (Kahn's algorithm)
  const inDegree = new Map<string, number>(nodeIds.map((id) => [id, 0]));
  for (const edge of forwardEdges) {
    inDegree.set(edge.targetId, (inDegree.get(edge.targetId) ?? 0) + 1);
  }
  const ready = nodeIds.filter((id) => (inDegree.get(id) ?? 0) === 0);
  const topologicalOrder: string[] = [];
  while (ready.length > 0) {
    const cur = ready.shift()!;
    topologicalOrder.push(cur);
    for (const edge of forwardEdges) {
      if (edge.sourceId === cur) {
        const nextDeg = (inDegree.get(edge.targetId) ?? 1) - 1;
        inDegree.set(edge.targetId, nextDeg);
        if (nextDeg === 0) ready.push(edge.targetId);
      }
    }
  }
  for (const id of nodeIds) {
    if (!topologicalOrder.includes(id)) topologicalOrder.push(id);
  }

  const profilesById = new Map((options?.knownProfiles ?? []).map((p) => [p.id, p]));
  const authorizedProviders = new Set((options?.authorizedSlots ?? []).map((s) => s.provider.toLowerCase()));
  const authorizedProfileIds = new Set(
    (options?.authorizedSlots ?? [])
      .map((s) => s.agent_profile_id)
      .filter((v): v is string => typeof v === 'string' && v.length > 0),
  );
  const coordProvider = options?.coordinatorProvider?.trim().toLowerCase() || null;
  const unauthorizedProviderSet = new Set<string>();

  for (const worker of workers) {
    if (worker.profileId && profilesById.size > 0 && !profilesById.has(worker.profileId)) {
      errors.push({
        code: 'UNKNOWN_AGENT_PROFILE',
        severity: 'error',
        messageZh: `节点 "@${worker.name}" 绑定的档案 "${worker.profileId}" 当前不可用。`,
        messageEn: `Node "@${worker.name}" references unavailable profile "${worker.profileId}".`,
        nodeIds: [worker.id],
      });
    }

    const effectiveProvider = (
      worker.provider ||
      (worker.profileId ? profilesById.get(worker.profileId)?.provider : null) ||
      ''
    )
      .trim()
      .toLowerCase();

    if (effectiveProvider && coordProvider && effectiveProvider !== coordProvider) {
      const slotAuthorized =
        authorizedProviders.has(effectiveProvider) ||
        (worker.profileId ? authorizedProfileIds.has(worker.profileId) : false);
      if (!slotAuthorized) {
        unauthorizedProviderSet.add(effectiveProvider);
        warnings.push({
          code: 'CROSS_VENDOR_SLOT_REQUIRED',
          severity: 'warning',
          messageZh: `跨厂商节点 "@${worker.name}" 请求 "${effectiveProvider}"，但当前会话尚未授予该厂商 @槽位；请在主聊天框通过 @${effectiveProvider} 授权槽位，否则主控将按同档案模型降级执行。`,
          messageEn: `Cross-vendor node "@${worker.name}" requests "${effectiveProvider}" without an authorized @slot; authorize via @${effectiveProvider} in chat or coordinator must fall back to its own profile.`,
          nodeIds: [worker.id],
        });
      }
    }

    const hasIncoming = validEdges.some((e) => e.targetId === worker.id);
    if (!hasIncoming) {
      warnings.push({
        code: 'ORPHAN_WORKER_NODE',
        severity: 'warning',
        messageZh: `Worker "@${worker.name}" 没有任何上游派发/交接连线。`,
        messageEn: `Worker "@${worker.name}" has no incoming dispatch or handoff edge.`,
        nodeIds: [worker.id],
      });
    }
  }

  const pathOwners = new Map<string, SwarmFlowNode>();
  for (const worker of workers) {
    if (worker.permission === 'read_only' || worker.workspace === 'worktree') continue;
    for (const rawPath of worker.ownedPaths) {
      const norm = rawPath.trim().toLowerCase();
      if (!norm) continue;
      const prev = pathOwners.get(norm);
      if (prev && prev.id !== worker.id) {
        warnings.push({
          code: 'OVERLAPPING_FILE_OWNERSHIP',
          severity: 'warning',
          messageZh: `共享工作区下 "@${prev.name}" 与 "@${worker.name}" 声明了重叠文件范围 "${rawPath}"。`,
          messageEn: `"@${prev.name}" and "@${worker.name}" claim overlapping path "${rawPath}" in shared workspace.`,
          nodeIds: [prev.id, worker.id],
        });
      } else {
        pathOwners.set(norm, worker);
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    workerCount: workers.length,
    maxActiveWorkers,
    unauthorizedProviders: [...unauthorizedProviderSet],
    topologicalOrder,
  };
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export interface CompiledSwarmWorkflowPlan {
  valid: boolean;
  validation: SwarmFlowValidationResult;
  xmlPlan: string;
  dispatchPrompt: string;
}

export function compileSwarmWorkflowPlan(
  blueprint: SwarmFlowBlueprint,
  options?: SwarmFlowValidateOptions,
): CompiledSwarmWorkflowPlan {
  const validation = validateSwarmWorkflow(blueprint, options);
  const nodeById = new Map(blueprint.nodes.map((n) => [n.id, n]));
  const orderedNodes = validation.topologicalOrder
    .map((id) => nodeById.get(id))
    .filter((n): n is SwarmFlowNode => Boolean(n));

  const coordinator = orderedNodes.find((n) => n.role === 'coordinator') ?? blueprint.nodes[0];
  const workers = orderedNodes.filter((n) => n.role === 'worker');

  const lines: string[] = [];
  lines.push(`<swarm_workflow_plan version="1" max_active_workers="${validation.maxActiveWorkers}">`);
  if (coordinator) {
    lines.push(
      `  <coordinator name="${escapeXml(coordinator.name)}" permission="${coordinator.permission}">` +
        `${escapeXml(coordinator.responsibility || 'Coordinate workflow execution and verify gates')}</coordinator>`,
    );
  }
  lines.push('  <workers>');
  for (const w of workers) {
    const attrs = [
      `name="${escapeXml(w.name)}"`,
      `permission="${w.permission}"`,
      `workspace="${w.workspace}"`,
      w.roleLabel ? 'role="' + escapeXml(w.roleLabel) + '"' : '',
      w.profileId ? 'profile="' + escapeXml(w.profileId) + '"' : '',
      w.provider ? `provider="${escapeXml(w.provider)}"` : '',
      w.model ? `model="${escapeXml(w.model)}"` : '',
      w.reasoningEffort ? `effort="${escapeXml(w.reasoningEffort)}"` : '',
      w.ownedPaths.length > 0 ? `owned_paths="${escapeXml(w.ownedPaths.join(', '))}"` : '',
    ]
      .filter(Boolean)
      .join(' ');
    lines.push(`    <worker ${attrs}>${escapeXml(w.responsibility || `Execute @${w.name} task slice`)}</worker>`);
  }
  lines.push('  </workers>');

  lines.push('  <dependencies>');
  for (const edge of blueprint.edges) {
    const src = nodeById.get(edge.sourceId);
    const dst = nodeById.get(edge.targetId);
    if (!src || !dst) continue;
    const labelAttr = edge.label ? ` note="${escapeXml(edge.label)}"` : '';
    lines.push(
      `    <edge kind="${edge.kind}" from="${escapeXml(src.name)}" to="${escapeXml(dst.name)}"${labelAttr} />`,
    );
  }
  lines.push('  </dependencies>');

  lines.push('  <workstreams>');
  workers.forEach((w, i) => {
    lines.push(
      `    <workstream id="ws-${i + 1}" owner="${escapeXml(w.name)}" title="${escapeXml(
        w.responsibility || `@${w.name}`,
      )}" />`,
    );
  });
  lines.push('  </workstreams>');
  lines.push('</swarm_workflow_plan>');

  const xmlPlan = lines.join('\n');
  const dispatchPrompt = [
    '请严格按以下经用户确认的可视化编排蓝图驱动本轮 Swarm 执行（遵守权限上限、不重叠文件所有权，跨厂商节点仅在已有已授权 @槽位 时按指定厂商派生，严禁绕过槽位护栏）：',
    '',
    xmlPlan,
  ].join('\n');

  return {
    valid: validation.valid,
    validation,
    xmlPlan,
    dispatchPrompt,
  };
}

export interface SwarmAuthorizedSlotLike {
  agent_profile_id: string;
  provider: string;
  model?: string | null;
  reasoning_effort?: string | null;
  display_label: string;
  node_id?: string;
  slot_id?: string;
  max_instances?: number;
  count?: number;
}

export interface BuildSwarmSendParamsInput<TSlot extends SwarmAuthorizedSlotLike = never> {
  swarmId: string;
  text: string;
  idempotencyKey: string;
  authorizedSlots?: ReadonlyArray<TSlot>;
}

export function buildSwarmWorkflowSendParams<TSlot extends SwarmAuthorizedSlotLike = never>(
  input: BuildSwarmSendParamsInput<TSlot>,
): {
  swarm_id: string;
  text: string;
  idempotency_key: string;
  authorized_slots?: TSlot[];
} {
  const trimmed = input.text.trim();
  if (!input.swarmId.trim()) {
    throw new Error('swarm_id is required to dispatch a Swarm workflow plan.');
  }
  if (!trimmed) {
    throw new Error('Workflow plan text cannot be empty.');
  }
  return {
    swarm_id: input.swarmId.trim(),
    text: trimmed,
    ...(input.authorizedSlots && input.authorizedSlots.length > 0
      ? { authorized_slots: [...input.authorizedSlots] }
      : {}),
    idempotency_key: input.idempotencyKey,
  };
}
