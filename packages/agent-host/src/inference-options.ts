import { z } from 'zod';
import type { DatabaseSync } from 'node:sqlite';
import { fail } from '../../contracts/src/index.ts';
import { modelIdentifierSchema } from '../../contracts/src/model-identifier.ts';
import { antigravitySubagentPolicySchema } from './profile.ts';
export const autoCompactOptionSchema = z
  .object({
    mode: z.enum(['default', 'off', 'window']),
    window_tokens: z.number().int().min(16_000).max(2_000_000).nullable().optional(),
  })
  .strict()
  .refine(
    (value) => value.mode !== 'window' || (typeof value.window_tokens === 'number' && value.window_tokens >= 16_000),
    'window_tokens (>= 16000) is required when auto_compact.mode is window.',
  );
export type AutoCompactOption = z.infer<typeof autoCompactOptionSchema>;

export const inferenceOptionsSchema = z
  .object({
    model: modelIdentifierSchema.nullable().optional(),
    reasoning_effort: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/)
      .nullable()
      .optional(),
    model_provider: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/)
      .nullable()
      .optional(),
    subagent_policy: antigravitySubagentPolicySchema.nullable().optional(),
    auto_compact: autoCompactOptionSchema.nullable().optional(),
  })
  .strict();
export type InferenceOptions = z.infer<typeof inferenceOptionsSchema>;
export class InferenceOptionsStore {
  readonly db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(
      'CREATE TABLE IF NOT EXISTS conversation_options(scope TEXT NOT NULL,id TEXT NOT NULL,revision INTEGER NOT NULL,options_json TEXT NOT NULL,PRIMARY KEY(scope,id))',
    );
  }
  get(scope: string, id: string): { revision: number; options: InferenceOptions } {
    const row = this.db
      .prepare('SELECT revision,options_json FROM conversation_options WHERE scope=? AND id=?')
      .get(scope, id);
    return row
      ? {
          revision: Number(row.revision),
          options: inferenceOptionsSchema.parse(JSON.parse(String(row.options_json))),
        }
      : { revision: 0, options: {} };
  }
  set(scope: string, id: string, expected: number, input: unknown) {
    const options = inferenceOptionsSchema.parse(input),
      previous = this.get(scope, id);
    if (previous.revision !== expected)
      fail('VERSION_CONFLICT', 'Conversation options changed. Reload before saving.');
    const changed = this.db
      .prepare(
        'INSERT INTO conversation_options(scope,id,revision,options_json) VALUES(?,?,1,?) ON CONFLICT(scope,id) DO UPDATE SET revision=conversation_options.revision+1,options_json=excluded.options_json WHERE conversation_options.revision=?',
      )
      .run(scope, id, JSON.stringify(options), expected);
    if (changed.changes !== 1)
      fail('VERSION_CONFLICT', 'Conversation options changed. Reload before saving.');
    return this.get(scope, id);
  }
}
/** Inference choices may vary between turns; executable, node and tool policy stay pinned. */
export function inferenceIndependentBinding(snapshot: any) {
  if (!snapshot) return null;
  const { reasoning_effort, model_provider, subagent_policy, auto_compact, ...runtime } = snapshot.runtime ?? {};
  return JSON.parse(
    JSON.stringify({
      profile_id: snapshot.profile_id,
      provider: snapshot.provider,
      node_id: snapshot.node_id,
      node_runtime_hash: snapshot.node_runtime_hash,
      executable: snapshot.executable,
      executable_args: snapshot.executable_args,
      runtime,
    }),
  );
}
