import { z } from 'zod';
import { nativeAgentSourceSchema, type NativeAgentSource } from './native-subagents.ts';
import { elicitationSchema, type Elicitation, type ElicitationResponse, type ElicitationCompletion } from './elicitation.ts';

/** A native question is a request for information, never an execution approval. */
export const userQuestionSchema = z.object({
  id: z.string().min(1),
  question: z.string().min(1),
  header: z.string().optional(),
  detail: z.string().optional(),
  options: z
    .array(z.object({ label: z.string().min(1), description: z.string().optional() }))
    .optional(),
  multi_select: z.boolean().default(false),
  allow_custom: z.boolean().default(true),
  secret: z.boolean().default(false),
});
export const userAnswerSchema = z.object({
  id: z.string().min(1),
  selected: z.array(z.string()).default([]),
  custom: z.string().optional(),
});
export const userAnswersSchema = z.array(userAnswerSchema);
export const userInputRequestSchema = z
  .object({
    idempotency_key: z.string().min(1).max(200),
    provider: z.enum(['claude', 'codex', 'dsh', 'antigravity', 'minimax', 'zcode', 'grok']),
    native_tool: z.string().min(1),
    execution_node: z.string().min(1),
    source: nativeAgentSourceSchema.optional(),
    questions: z.array(userQuestionSchema),
    elicitation: elicitationSchema.optional(),
  })
  .strict().refine(value => value.elicitation ? value.questions.length === 0 : value.questions.length > 0, 'Provide either native questions or one elicitation.');

export type UserQuestion = z.infer<typeof userQuestionSchema>;
export type UserAnswer = z.infer<typeof userAnswerSchema>;
export type UserInputRequest = z.infer<typeof userInputRequestSchema>;

/** Model-facing schema for Crossnode's universal `ask_user_questions` MCP tool. */
export const askUserQuestionOptionSchema = z
  .object({
    label: z.string().trim().min(1).max(200),
    description: z.string().trim().max(500).optional(),
  })
  .strict();

export const askUserQuestionItemSchema = z
  .object({
    id: z.string().trim().min(1).max(80).optional(),
    header: z.string().trim().max(80).optional(),
    question: z.string().trim().min(1).max(1000),
    detail: z.string().trim().max(2000).optional(),
    options: z.array(askUserQuestionOptionSchema).max(12).optional(),
    multi_select: z.boolean().optional(),
    allow_custom: z.boolean().optional(),
  })
  .strict();

export const askUserQuestionsSchema = z
  .object({
    idempotency_key: z.string().min(1).max(200),
    questions: z.array(askUserQuestionItemSchema).min(1).max(10),
  })
  .strict();

export type AskUserQuestionsInput = z.infer<typeof askUserQuestionsSchema>;

/** Normalize model-facing `ask_user_questions` input into a Host `UserInputRequest`. */
export function buildUserInputRequestFromAskTool(
  raw: AskUserQuestionsInput,
  meta: {
    provider: UserInputRequest['provider'];
    execution_node: string;
    source?: NativeAgentSource;
  },
): UserInputRequest {
  const usedIds = new Set<string>();
  const questions: UserQuestion[] = raw.questions.map((item, index) => {
    const base = item.id?.trim() || `q${index + 1}`;
    let uniqueId = base;
    let suffix = 2;
    while (usedIds.has(uniqueId)) {
      uniqueId = `${base}_${suffix++}`;
    }
    usedIds.add(uniqueId);
    return {
      id: uniqueId,
      question: item.question,
      ...(item.header ? { header: item.header } : {}),
      ...(item.detail ? { detail: item.detail } : {}),
      ...(item.options?.length ? { options: item.options } : {}),
      multi_select: item.multi_select ?? false,
      allow_custom: item.allow_custom ?? true,
      secret: false,
    };
  });
  return userInputRequestSchema.parse({
    idempotency_key: raw.idempotency_key,
    provider: meta.provider,
    native_tool: 'ask_user_questions',
    execution_node: meta.execution_node,
    ...(meta.source ? { source: meta.source } : {}),
    questions,
  });
}
export interface UserInputRecord {
  id: string;
  project_id: string;
  session_id: string | null;
  conversation_id: string | null;
  team_id: string | null;
  member_id: string | null;
  job_id: string | null;
  provider: UserInputRequest['provider'];
  native_tool: string;
  execution_node: string;
  source?: NativeAgentSource;
  status: 'pending' | 'answered' | 'cancelled';
  questions: UserQuestion[];
  answers: UserAnswer[] | null;
  elicitation?: Elicitation;
  elicitation_response?: ElicitationResponse;
  elicitation_completion?: ElicitationCompletion;
  created_at: string;
  updated_at: string;
}
