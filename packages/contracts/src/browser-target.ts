/** Compatibility target for native sessions whose browser_open schema requires service_id. */
export const PUBLIC_WEB_SERVICE_ID = '__crossnode_public_web__';
export const WEB_AI_HUB_PROFILE = 'web-ai-hub';
export const NATIVE_WEB_PROFILE = 'native-web';
export const webAiHubSites = {
  grokbot: 'https://grok.com/',
  chatgpt: 'https://chatgpt.com/',
  gemini: 'https://gemini.google.com/',
  flow: 'https://labs.google/fx/tools/flow',
} as const;

export type WebAiHubSiteKey = keyof typeof webAiHubSites;

/** Additional HTTPS origins reached via official site redirects (e.g. Google Flow labs.google -> flow.google.com). */
export const webAiHubAlternateOrigins: Readonly<
  Partial<Record<WebAiHubSiteKey, readonly string[]>>
> = {
  flow: ['https://flow.google.com'],
};

export interface WebAiRecipe {
  site: WebAiHubSiteKey;
  url: string;
  editor: string;
  send: string;
  stop: string;
  response: string;
  upload: string;
  send_confirmation_required: boolean;
  source?: 'builtin' | 'project_file' | 'override';
  needs_human_attention?: boolean;
}

export interface BrowserUploadProgress {
  state: 'uploading' | 'done' | 'error';
  files: string[];
  total: number;
}

export interface BrowserSendConfirmation {
  confirmation_id: string;
  site: WebAiHubSiteKey;
  url: string;
  action: string;
  summary: string;
  prompt_preview: string;
  requested_at: string;
  target_selector?: string;
  target_ref?: string;
}

export type BrowserAttention =
  | { reason: 'human_attention_required' }
  | {
      reason: 'send_confirmation_required';
      confirmation_id: string;
      site: WebAiHubSiteKey;
      action: string;
      summary: string;
      prompt_preview: string;
      requested_at: string;
    };

export interface WebAiHubProfileStatus {
  exists: boolean;
  profile_id: string | null;
  profile_name: typeof WEB_AI_HUB_PROFILE;
  directory_bytes: number;
  updated_at: string | null;
  last_used_at: string | null;
  active_tab_count: number;
}
