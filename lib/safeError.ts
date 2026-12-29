// Redacts tokens, API keys, and query secrets from Error messages so server
// logs stay actionable for developers without leaking sensitive credentials.

export function safeErrorSummary(err: unknown): string {
  if (!(err instanceof Error)) return typeof err;
  const redacted = (err.message || '')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/\bAIza[0-9A-Za-z_-]{10,}/g, '[REDACTED_KEY]')
    .replace(/\bsk-[0-9A-Za-z_-]{10,}/g, '[REDACTED_KEY]')
    .replace(/([?&](?:key|api_key|token)=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
  return redacted ? `${err.name}: ${redacted}` : err.name;
}
