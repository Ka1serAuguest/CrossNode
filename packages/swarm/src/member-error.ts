/**
 * Coordinator-facing projection of a Swarm member's persisted `last_error`.
 *
 * `swarm_members.last_error_json` is written from many failure paths with differing
 * shapes (`{code, message}` plus optional `reason`, `reconciliation_note`,
 * `unreconciled_op_ids`, ...), and `message` may carry raw provider stderr. Agents only
 * ever see this sanitized `{code, message}` summary: extra keys are dropped, control /
 * XML-invalid characters are removed, obvious credentials are redacted, and both fields
 * are bounded by code points so the result is safe to embed in JSON and XML attributes.
 */

import { dshFailureCause } from '../../contracts/src/dsh-failure.ts';

export interface SwarmMemberErrorSummary {
  subcode?: string;
  code: string | null;
  message: string | null;
}

export const SWARM_MEMBER_ERROR_CODE_MAX_CHARS = 120;
export const SWARM_MEMBER_ERROR_MESSAGE_MAX_CHARS = 512;
export const SWARM_MEMBER_ERROR_ATTR_MAX_CHARS = 240;

// C0/C1 controls, XML-invalid noncharacters, and lone surrogates.
const UNSAFE_CHARS_RE =
  /[\u0000-\u001F\u007F-\u009F￾￿]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const REDACTED = '[redacted]';

const SECRET_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  // Authorization header values.
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${REDACTED}`],
  // key=value / key: value credentials (an `Authorization: Bearer x` value collapses to one marker).
  // Also covers prefixed keys (`client_secret`, `x-api-key`) and quoted JSON keys, including
  // JSON embedded as an escaped string (`{\"api_key\":\"...\"}`).
  [
    /\b([A-Za-z0-9_-]*?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?key|token|secret|password|passwd|authorization|cookie)\\?["']?\s*[=:]\s*)(?:(?:Bearer|Basic)\s+)?(?:\\?"[^"]*"|\\?'[^']*'|[^\s"'&,;}]+)/gi,
    `$1${REDACTED}`,
  ],
  // Well-known token prefixes (OpenAI/Anthropic-style, GitHub, Google, Slack).
  [/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{16,}/g, REDACTED],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, REDACTED],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, REDACTED],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, REDACTED],
];

function redactSecrets(value: string): string {
  let out = value;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/** Truncates by Unicode code points (never splits a surrogate pair), appending `…`. */
export function truncateCodePoints(value: string, maxChars: number): string {
  const chars = Array.from(value);
  if (chars.length <= maxChars) return value;
  return `${chars.slice(0, Math.max(0, maxChars - 1)).join('')}…`;
}

function cleanField(value: unknown, maxChars: number): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = redactSecrets(value.replace(UNSAFE_CHARS_RE, ' ')).replace(/\s+/g, ' ').trim();
  return cleaned ? truncateCodePoints(cleaned, maxChars) : null;
}

export function sanitizeSwarmMemberError(raw: unknown): SwarmMemberErrorSummary | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const code = cleanField(record.code, SWARM_MEMBER_ERROR_CODE_MAX_CHARS);
  const message =
    cleanField(record.message, SWARM_MEMBER_ERROR_MESSAGE_MAX_CHARS) ??
    cleanField(record.reason, SWARM_MEMBER_ERROR_MESSAGE_MAX_CHARS);
  if (!code && !message) return null;
  return { code, message, ...(code === 'NATIVE_PROVIDER_FAILED' ? dshFailureCause(record.subcode) : {}) };
}

/** One-line `CODE: message` summary for the `<roster>` `error` attribute (not yet XML-escaped). */
export function formatSwarmMemberErrorSummary(
  summary: SwarmMemberErrorSummary | null,
): string | null {
  if (!summary) return null;
  const text =
    summary.code && summary.message
      ? `${summary.code}: ${summary.message}`
      : (summary.code ?? summary.message ?? '');
  return text ? truncateCodePoints(text, SWARM_MEMBER_ERROR_ATTR_MAX_CHARS) : null;
}
