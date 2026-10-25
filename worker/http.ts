export class HttpError extends Error {
  constructor(public status: number, message: string, public code = 'REQUEST_FAILED', public details?: unknown) {
    super(message);
    this.name = 'HttpError';
  }
}

export function json(data: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set('content-type', 'application/json; charset=utf-8');
  headers.set('cache-control', 'no-store');
  return new Response(JSON.stringify(data), { ...init, headers });
}

export async function readJson<T = Record<string, unknown>>(request: Request): Promise<T> {
  const type = request.headers.get('content-type') ?? '';
  if (!type.toLowerCase().includes('application/json')) throw new HttpError(415, 'Content-Type must be application/json.', 'UNSUPPORTED_MEDIA_TYPE');
  try {
    return await request.json() as T;
  } catch {
    throw new HttpError(400, 'Invalid JSON request body.', 'INVALID_JSON');
  }
}

export function requireString(value: unknown, field: string, min = 1, max = 300): string {
  if (typeof value !== 'string') throw new HttpError(400, `${field} must be a string.`, 'VALIDATION_ERROR');
  const trimmed = value.trim();
  if (trimmed.length < min || trimmed.length > max) throw new HttpError(400, `${field} must be between ${min} and ${max} characters.`, 'VALIDATION_ERROR');
  return trimmed;
}

export function requireInt(value: unknown, field: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || Number(value) < min || Number(value) > max) throw new HttpError(400, `${field} must be an integer between ${min} and ${max}.`, 'VALIDATION_ERROR');
  return Number(value);
}

export function parseCookie(request: Request, name: string): string | null {
  const cookie = request.headers.get('cookie');
  if (!cookie) return null;
  for (const part of cookie.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=') || '';
  }
  return null;
}

export function requireUuid(value: string, field = 'id'): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    throw new HttpError(400, `${field} must be a valid UUID.`, 'VALIDATION_ERROR');
  }
  return value;
}

export function contentDispositionFilename(name: string): string {
  const safe = name.replace(/[\r\n"\\]/g, '_').slice(0, 200) || 'download';
  return `attachment; filename="${safe}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

export function assertSafeOrigin(request: Request, configuredOrigin?: string): void {
  const origin = request.headers.get('origin');
  if (!origin) return;
  const raw = configuredOrigin?.trim();
  let expected = new URL(request.url).origin;
  if (raw) {
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      throw new HttpError(503, 'APP_ORIGIN 配置无效：请填写完整站点地址（例如 https://drive.example.com），不要包含引号或 APP_ORIGIN=。', 'INVALID_APP_ORIGIN');
    }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.origin === 'null' || parsed.username || parsed.password) {
      throw new HttpError(503, 'APP_ORIGIN 必须是 HTTP 或 HTTPS 站点地址，且不能包含用户名或密码。', 'INVALID_APP_ORIGIN');
    }
    expected = parsed.origin;
  }
  if (origin !== expected) throw new HttpError(403, 'Request origin is not allowed.', 'ORIGIN_NOT_ALLOWED');
}
