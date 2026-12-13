/** Only structured, public request causes. Never include native error text or infer retry safety. */
export function dshFailureCause(value: unknown) {
  return value === 'TRANSPORT' || value === 'MALFORMED_RESPONSE' ? { subcode: value } : {};
}
