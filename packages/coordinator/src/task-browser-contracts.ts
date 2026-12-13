import { z } from 'zod';
import { id } from '../../contracts/src/index.ts';
import { browserOwnerActionSchema, browserViewportSchema } from './browser-live.ts';
import { PUBLIC_WEB_SERVICE_ID } from '../../contracts/src/browser-target.ts';

export const browserTaskTargetSchema = z
  .object({
    kind: z.enum(['conversation', 'team_conversation']),
    id,
  })
  .strict();
export type BrowserTaskTarget = z.infer<typeof browserTaskTargetSchema>;
const scope = z.object({ project_id: id, target: browserTaskTargetSchema }).strict();
const tab = scope.extend({ browser_id: id });
export const taskBrowserProcedures = {
  'task_browsers.list': scope,
  'task_browsers.configure': scope.extend({
    enabled: z.boolean(),
    service_ids: z.array(id).max(32),
    web_enabled: z.boolean().optional(),
    app_mode: z.boolean().optional(),
    som_annotate_default: z.boolean().optional(),
    browser_engine: z.enum(['edge_bridge', 'embedded']).optional(),
  }),
  'task_browsers.web_ai_recipes.list': scope,
  'task_browsers.web_ai_recipes.upsert': scope.extend({
    site: z.enum(['grokbot', 'chatgpt', 'gemini', 'flow']),
    url: z.string().min(1).max(2000).optional(),
    editor: z.string().min(1).max(400).optional(),
    send: z.string().min(1).max(400).optional(),
    stop: z.string().min(1).max(400).optional(),
    response: z.string().min(1).max(400).optional(),
    upload: z.string().min(1).max(400).optional(),
    send_confirmation_required: z.boolean().optional(),
    reset: z.boolean().optional(),
  }),
  'task_browsers.web_ai_profile.status': scope,
  'task_browsers.web_ai_profile.reset': scope,
  'task_browsers.confirm_send': tab.extend({
    confirmation_id: id,
    decision: z.enum(['approve', 'reject']),
  }),
  'task_browsers.prepare_native': scope.extend({
    id, url: z.string().min(1).max(2000),
    profile_mode: z.enum(['named', 'project', 'ephemeral']).optional(),
    profile_id: id.optional(),
  }),
  'task_browsers.open': scope
    .extend({
      id,
      native: z.object({ cdp_url: z.string().max(64), target_hint: id }).strict().optional(),
      engine: z.enum(['edge_bridge', 'embedded']).optional(),
      service_id: id.optional(),
      profile_mode: z.enum(['named', 'project', 'ephemeral']).optional(),
      profile_id: id.optional(),
      url: z.string().min(1).max(2000).optional(),
      width: z.number().int().min(320).max(1600).optional(),
      height: z.number().int().min(240).max(1200).optional(),
      initial_snapshot: z.boolean().optional(),
    })
    .refine((input) => !input.profile_id || !input.profile_mode || input.profile_mode === 'named',
      { message: 'profile_id requires a named profile.' })
    .refine(
      (input) =>
        Boolean(input.url) ||
        (Boolean(input.service_id) && input.service_id !== PUBLIC_WEB_SERVICE_ID),
      { message: 'Provide a website URL or a local service ID.' },
    ),
  'task_browsers.open_file': scope.extend({
    id,
    path: z.string().trim().min(1).max(4096),
    width: z.number().int().min(320).max(1600).optional(),
    height: z.number().int().min(240).max(1200).optional(),
    initial_snapshot: z.boolean().optional(),
  }),
  'task_browsers.prewarm': scope.extend({
    width: z.number().int().min(320).max(1600).optional(),
    height: z.number().int().min(240).max(1200).optional(),
  }),
  'task_browsers.close': tab,
  'task_browsers.edge_focus': tab,
  'task_browsers.edge_dock': tab.extend({
    bounds: z
      .object({
        left: z.number().finite().min(-32768).max(32768),
        top: z.number().finite().min(-32768).max(32768),
        width: z.number().finite().min(200).max(16384),
        height: z.number().finite().min(200).max(16384),
      })
      .strict()
      .optional(),
  }),
  'task_browsers.state': tab,
  'task_browsers.sync_viewport': tab.extend({
    viewer_id: id,
    width: z.number().finite(),
    height: z.number().finite(),
    device_scale_factor: z.number().finite(),
    color_scheme: z.enum(['light', 'dark']),
  }),
  'task_browsers.attach_files': tab.extend({
    owner_id: id, control_epoch: z.number().int().nonnegative(), viewport_epoch: z.number().int().positive(),
    page_revision: z.number().int().positive(), mode: z.enum(['drop', 'paste']),
    files: z.array(z.object({
      name: z.string().min(1).max(255).regex(/^[^\\/:\x00-\x1f]+$/),
      data: z.string().max(12 * 1024 * 1024),
    }).strict()).min(1).max(8),
  }),
  'task_browsers.viewport': tab.extend(browserViewportSchema.shape),
  'task_browsers.control': tab.extend({
    owner_id: id,
    action: z.enum(['take', 'return', 'disconnect']),
    control_epoch: z.number().int().nonnegative().optional(),
    automatic: z.boolean().optional(),
  }),
  'task_browsers.input': tab.extend({
    owner_id: id,
    control_epoch: z.number().int().nonnegative(),
    viewport_epoch: z.number().int().positive(),
    sequence: z.number().int().positive(),
    input: browserOwnerActionSchema,
  }),
  'task_browsers.stop': tab.extend({
    owner_id: id.optional(),
    navigation_id: z.number().int().positive().optional(),
  }),
  'task_browsers.pick': z.discriminatedUnion('action', [
    tab.extend({ action: z.literal('start') }),
    tab.extend({ action: z.literal('cancel') }),
    tab.extend({
      action: z.literal('hover'),
      x: z.number().finite().min(0).max(4096),
      y: z.number().finite().min(0).max(4096),
      page_revision: z.number().int().positive(),
      viewport_epoch: z.number().int().positive(),
    }),
    tab.extend({
      action: z.literal('select'),
      x: z.number().finite().min(0).max(4096),
      y: z.number().finite().min(0).max(4096),
      page_revision: z.number().int().positive(),
      viewport_epoch: z.number().int().positive(),
    }),
    tab.extend({
      action: z.literal('screenshot'),
      page_revision: z.number().int().positive(),
      viewport_epoch: z.number().int().positive(),
      rect: z
        .object({
          x: z.number().finite().min(0).max(4096),
          y: z.number().finite().min(0).max(4096),
          width: z.number().finite().positive().max(4096),
          height: z.number().finite().positive().max(4096),
        })
        .strict(),
      label: z.string().max(80).optional(),
    }),
  ]),
} as const;
