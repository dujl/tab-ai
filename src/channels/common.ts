// Split on Unicode code points, respecting each transport's byte limits.
export function splitText(text: string, maxBytes = 3000): string[] {
  if (maxBytes < 4) throw new Error('maxBytes must be at least 4');
  const parts: string[] = [];
  let part = '',
    size = 0;
  for (const character of text) {
    const bytes = Buffer.byteLength(character);
    if (size + bytes > maxBytes) {
      parts.push(part);
      part = '';
      size = 0;
    }
    part += character;
    size += bytes;
  }
  if (part) parts.push(part);
  return parts;
}
// Never copy arbitrary SDK strings, even from code/name: they can contain signed URLs.
const safeCodes = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'ENOSPC',
  'EACCES',
  'EPERM',
  'ENOENT',
  'ERR_NETWORK',
  'ERR_BAD_REQUEST',
  'ERR_BAD_RESPONSE',
  'ERR_CANCELED',
  'ABORT_ERR',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'WS_AUTH_FAILURE_EXHAUSTED',
  'WS_RECONNECT_EXHAUSTED',
]);
const safeNames = new Set([
  'Error',
  'TypeError',
  'SyntaxError',
  'RangeError',
  'AbortError',
  'TimeoutError',
  'AxiosError',
  'FetchError',
  'WechatApiError',
  'ZodError',
  'WSAuthFailureError',
  'WSReconnectExhaustedError',
]);

export function channelError(account: string, error?: unknown): void {
  const err = error as
    | {
        code?: unknown;
        cause?: { code?: unknown };
        name?: unknown;
        status?: unknown;
        statusCode?: unknown;
        response?: { status?: unknown };
      }
    | undefined;
  const code = [err?.code, err?.cause?.code].find(
    (value) => Number.isSafeInteger(value) || (typeof value === 'string' && safeCodes.has(value)),
  );
  const status = [err?.status, err?.statusCode, err?.response?.status].find(
    (value) => typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599,
  );
  const name = [err?.name, error instanceof Error ? error.constructor?.name : undefined].find(
    (value) => typeof value === 'string' && safeNames.has(value),
  );
  console.error(
    JSON.stringify({
      at: new Date().toISOString(),
      account: /^[\p{L}\p{N}_.-]{1,64}$/u.test(account) ? account : '[redacted]',
      event: 'channel error',
      name,
      code,
      status,
    }),
  );
}
