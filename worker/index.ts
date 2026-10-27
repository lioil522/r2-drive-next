import {
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  ListBucketsCommand,
} from '@aws-sdk/client-s3';
import type { AccountRow, AccountCredentials, BucketRow, Env } from './types';
import type { S3Client } from '@aws-sdk/client-s3';
import { DriveCatalog } from './durable-objects/drive-catalog';
import { JobCoordinator } from './durable-objects/job-coordinator';
import { decryptJson, encryptJson, hashPassword, hashShareToken, randomId, randomToken, sha256Hex, signSession, verifyPassword, verifySession, constantTimeStringEqual } from './crypto';
import { isIpLiteral } from './ip';
import { abortMultipart, clientForAccount, completeMultipart, createRemoteBucket, decryptCredentials, ensureBucketCors, headObject, listUploadedParts, presignGet, presignPut, signUploadPart, validateBucket, validateR2Credentials } from './services/r2';
import { assertSafeOrigin, contentDispositionFilename, HttpError, json, parseCookie, readJson, requireInt, requireString, requireUuid } from './http';
import { planMigration, planUpload, R2_LIMITS } from './domain/storage-policy';
import { effectiveR2Usage, fetchR2MonthlyUsage, getR2UsagePeriod, R2_FREE_LIMITS, type R2UsageCounts } from './services/r2-usage';
import { assertAccountR2UsageAllowed, R2_USAGE_GUARD_RATIO } from './services/r2-usage-guard';
import { fetchPlatformUsage, getUtcDayWindow, getUtcMonthWindow, PLATFORM_FREE_LIMITS, type PlatformUsageMetric } from './services/platform-usage';

export { DriveCatalog, JobCoordinator };

const SESSION_COOKIE = 'r2drive_session';
interface AdminSession { username: string; sessionVersion: number }
interface AdminRecord extends AdminSession { salt?: string; passwordHash?: string }

interface InternalUpload {
  id: string; name: string; parentId: string | null; bucketId: string; objectKey: string;
  sizeBytes: number; contentType: string; status: string; strategy: 'single' | 'multipart';
  multipartUploadId: string | null; partSize: number; partCount: number; fingerprint: string;
  createdAt: number; updatedAt: number; error: string | null;
}
interface ManagedFile {
  id: string; name: string; parentId: string | null; bucketId: string | null; objectKey: string | null;
  sizeBytes: number; contentType: string; etag: string | null; checksum: string | null;
  createdAt: number; updatedAt: number; isFolder: boolean; status: string; deletedAt?: number | null;
}
interface InternalShareRecord {
  id: string; file_id: string; token_hash: string; password_salt: string | null; password_hash: string | null;
  expires_at: number | null; max_downloads: number | null; downloads: number; revoked_at: number | null;
  file_name: string; bucket_id: string; object_key: string; size_bytes: number; content_type: string;
  file_status: string; is_folder: number;
}

function catalog(env: Env): DurableObjectStub {
  return env.CATALOG.get(env.CATALOG.idFromName('catalog'));
}
function jobCoordinator(env: Env): DurableObjectStub {
  return env.JOBS.get(env.JOBS.idFromName('job-coordinator'));
}

async function internalFetch(env: Env, path: string, init: RequestInit = {}): Promise<Response> {
  return catalog(env).fetch(new Request(`https://catalog.internal/internal${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
  }));
}
async function internalJson<T>(env: Env, path: string, init: RequestInit = {}): Promise<T> {
  const response = await internalFetch(env, path, init);
  const data = await response.json().catch(() => ({})) as { error?: string; code?: string } & T;
  if (!response.ok) throw new HttpError(response.status, data.error ?? 'Internal catalog request failed.', data.code ?? 'CATALOG_ERROR');
  return data;
}
async function getAccount(env: Env, id: string): Promise<AccountRow> {
  return internalJson<AccountRow>(env, `/accounts/${encodeURIComponent(id)}`);
}
async function getBucket(env: Env, id: string): Promise<BucketRow> {
  return internalJson<BucketRow>(env, `/buckets/${encodeURIComponent(id)}`);
}
async function getUpload(env: Env, id: string): Promise<InternalUpload> {
  return internalJson<InternalUpload>(env, `/uploads/${encodeURIComponent(id)}`);
}
interface InternalR2UsageSnapshot extends R2UsageCounts { lastError?: string | null }
interface InternalR2UsageStatus {
  accountId: string; accountName: string; tokenConfigured: boolean; cycleDay: number;
  snapshot: InternalR2UsageSnapshot | null;
}

const R2_USAGE_CACHE_TTL_MS = 3 * 60_000;
// Block at 95% by default: Cloudflare Analytics is aggregated and can lag behind
// live requests, so a 5% buffer is safer than waiting for an exact reported limit.

async function readR2UsageStatus(env: Env, accountId: string): Promise<InternalR2UsageStatus> {
  return internalJson<InternalR2UsageStatus>(env, `/accounts/${encodeURIComponent(accountId)}/usage`);
}
async function saveR2UsageSnapshot(env: Env, accountId: string, snapshot: InternalR2UsageSnapshot): Promise<void> {
  await internalJson(env, `/accounts/${encodeURIComponent(accountId)}/usage-snapshot`, { method: 'PUT', body: JSON.stringify(snapshot) });
}
async function saveR2UsageToken(env: Env, accountId: string, tokenCiphertext: string | null, cycleDay: number): Promise<void> {
  await internalJson(env, `/accounts/${encodeURIComponent(accountId)}/usage-token`, { method: 'PUT', body: JSON.stringify({ tokenCiphertext, cycleDay }) });
}

async function validateR2UsageToken(accountId: string, token: string, cycleDay: number): Promise<R2UsageCounts> {
  try {
    return await fetchR2MonthlyUsage(accountId, token, cycleDay);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Cloudflare Analytics 查询失败。';
    throw new HttpError(400, `无法启用用量保护：${message}`, 'R2_ANALYTICS_TOKEN_INVALID');
  }
}

async function resolveR2Usage(env: Env, account: AccountRow, force = false, failClosed = true): Promise<InternalR2UsageStatus & { error?: string | null }> {
  let state = await readR2UsageStatus(env, account.id);
  if (!state.tokenConfigured || !account.analytics_token_ciphertext) return state;
  const period = getR2UsagePeriod(Date.now(), state.cycleDay);
  const cached = state.snapshot;
  const fresh = Boolean(cached && cached.periodStart === period.key && !cached.lastError && Date.now() - cached.refreshedAt < R2_USAGE_CACHE_TTL_MS);
  if (!force && fresh) return state;
  try {
    const token = await decryptJson<string>(account.analytics_token_ciphertext, env.ENCRYPTION_KEY);
    const snapshot = await fetchR2MonthlyUsage(account.account_id, token, state.cycleDay);
    await saveR2UsageSnapshot(env, account.id, snapshot);
    return { ...state, snapshot: { ...snapshot, lastError: null }, error: null };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Cloudflare Analytics 查询失败。';
    const fallback = cached && cached.periodStart === period.key ? cached : {
      periodStart: period.key, classARequests: 0, classBRequests: 0, unclassifiedRequests: 0, refreshedAt: 0,
    };
    const errorSnapshot = { ...fallback, lastError: message };
    await saveR2UsageSnapshot(env, account.id, errorSnapshot).catch(() => undefined);
    state = { ...state, snapshot: errorSnapshot };
    if (failClosed) throw new HttpError(503, `无法确认 R2 月度请求用量，为避免超额，已暂时阻止该账号的存储操作。请检查 Analytics Token 权限或在账号卡片中重新配置。详情：${message}`, 'R2_USAGE_CHECK_FAILED');
    return { ...state, error: message };
  }
}

async function assertR2UsageAllowed(env: Env, account: AccountRow): Promise<void> {
  await assertAccountR2UsageAllowed(env, account);
}

async function guardedClientForAccount(env: Env, account: AccountRow, bypassUsageGuard = false) {
  if (!bypassUsageGuard) await assertR2UsageAllowed(env, account);
  return clientForAccount(account, env);
}

async function accountClient(env: Env, id: string, bypassUsageGuard = false) {
  const account = await getAccount(env, id);
  return { account, client: await guardedClientForAccount(env, account, bypassUsageGuard) };
}
function integerEnv(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}
function validateRuntimeSecrets(env: Env): void {
  if (!env.ENCRYPTION_KEY || !env.SESSION_SECRET || !env.SETUP_TOKEN) throw new HttpError(503, 'Missing required Worker secrets. Configure ENCRYPTION_KEY, SESSION_SECRET and SETUP_TOKEN.', 'CONFIGURATION_REQUIRED');
  if (env.SESSION_SECRET.length < 32) throw new HttpError(503, 'SESSION_SECRET must contain at least 32 characters.', 'INVALID_CONFIGURATION');
  if (env.SETUP_TOKEN.length < 24) throw new HttpError(503, 'SETUP_TOKEN must contain at least 24 characters.', 'INVALID_CONFIGURATION');
  try {
    if (atob(env.ENCRYPTION_KEY.trim()).length !== 32) throw new Error('invalid length');
  } catch {
    throw new HttpError(503, 'ENCRYPTION_KEY must be a Base64-encoded 32-byte value.', 'INVALID_CONFIGURATION');
  }
}

// Whether the Worker is explicitly running as the local development environment. Only an explicit
// 'development' binding relaxes the trusted-client-IP requirement; a missing or unknown value is
// treated as production so the environment cannot silently degrade to an insecure mode.
function isDevelopmentEnv(env: Env): boolean {
  return env.APP_RUNTIME_ENV === 'development';
}

// Extract the trusted client identity from the edge request. Returns null when no valid
// CF-Connecting-IP is present. This is the single source of truth for rate-limit client identity
// shared by both login and credential-change routes. The header is only accepted when it is a
// well-formed IPv4 or IPv6 literal (see ./ip.ts); a malformed value never becomes an identity.
function resolveTrustedClientIp(request: Request): string | null {
  const raw = request.headers.get('cf-connecting-ip');
  const candidate = raw?.trim();
  return candidate && isIpLiteral(candidate) ? candidate : null;
}

// Resolve the rate-limit client key. In production (or any environment that is not explicitly
// 'development') a missing/invalid CF-Connecting-IP fails closed BEFORE any expensive password
// verification, rather than falling back to a client-controllable header. Only the local
// development environment (which has no Cloudflare edge to inject the header) may fall back.
async function resolveClientKey(request: Request, env: Env): Promise<string> {
  const trusted = resolveTrustedClientIp(request);
  if (trusted) return sha256Hex(trusted);
  if (!isDevelopmentEnv(env)) {
    throw new HttpError(503, 'Could not determine a trusted client IP. This deployment must be reachable through Cloudflare so CF-Connecting-IP is present.', 'TRUSTED_CLIENT_IP_UNAVAILABLE');
  }
  const fallback = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';
  return sha256Hex(fallback);
}
function cookieHeader(token: string, request: Request, maxAge: number): string {
  const secure = new URL(request.url).protocol === 'https:';
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}
function clearCookie(request: Request): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${new URL(request.url).protocol === 'https:' ? '; Secure' : ''}`;
}
async function authenticate(request: Request, env: Env): Promise<AdminSession> {
  const token = parseCookie(request, SESSION_COOKIE);
  if (!token) throw new HttpError(401, 'Authentication required.', 'UNAUTHENTICATED');
  const session = await verifySession(token, env.SESSION_SECRET);
  if (!session) throw new HttpError(401, 'Session is invalid or expired.', 'SESSION_EXPIRED');
  const current = await internalJson<AdminSession>(env, '/auth/session');
  if (session.username !== current.username || session.sessionVersion !== current.sessionVersion) throw new HttpError(401, '账号信息已更新，请重新登录。', 'SESSION_EXPIRED');
  return { username: session.username, sessionVersion: session.sessionVersion };
}
async function audit(env: Env, eventType: string, actor: string, targetId?: string, details?: unknown): Promise<void> {
  const response = await internalFetch(env, '/audit', { method: 'POST', body: JSON.stringify({ eventType, actor, targetId, details, createdAt: Date.now() }) });
  if (!response.ok) console.error('Audit write failed', eventType, response.status);
}
function safeFileName(value: unknown): string {
  const name = requireString(value, 'name', 1, 255);
  if (name === '.' || name === '..' || /[\\/\u0000-\u001f\u007f]/.test(name)) throw new HttpError(400, 'File name contains unsupported path or control characters.', 'INVALID_FILE_NAME');
  return name;
}
function safeContentType(value: unknown): string {
  if (typeof value !== 'string' || value.length > 255 || !/^[\w!#$&^_.+-]+\/[\w!#$&^_.+-]+(?:\s*;.*)?$/.test(value)) return 'application/octet-stream';
  return value;
}

function resolveCorsOrigin(request: Request, env: Env): string {
  const raw = env.APP_ORIGIN?.trim() || request.headers.get('origin') || new URL(request.url).origin;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new HttpError(503, 'APP_ORIGIN 不是有效的网站 URL，无法自动配置 R2 CORS。', 'INVALID_APP_ORIGIN');
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.origin === 'null') {
    throw new HttpError(503, 'APP_ORIGIN 只允许 HTTP 或 HTTPS 网站地址。', 'INVALID_APP_ORIGIN');
  }
  return parsed.origin;
}

function corsFailureDetails(error: unknown): { status: number; message: string } {
  const failure = error as { name?: string; Code?: string; code?: string; message?: string; $metadata?: { httpStatusCode?: number } };
  const code = failure.name ?? failure.Code ?? failure.code ?? '';
  const status = Number(failure.$metadata?.httpStatusCode ?? 0);
  if (status === 401 || status === 403 || ['AccessDenied', 'Unauthorized', 'Forbidden'].includes(code)) {
    return {
      status: 403,
      message: '当前 R2 API Token 没有读取或修改此桶 CORS 配置的权限。请使用对该桶有管理权限的 R2 API Token（通常需要 Admin Read & Write），再点击“自动配置 CORS”重试。',
    };
  }
  return {
    status: status >= 400 && status < 500 ? status : 502,
    message: `R2 CORS 自动配置失败${code ? `（${code}）` : ''}：${failure.message ?? 'Cloudflare R2 未返回具体错误信息。'}`,
  };
}

async function tryConfigureBucketCors(request: Request, env: Env, client: import('@aws-sdk/client-s3').S3Client, bucketName: string): Promise<{ corsConfigured: boolean; corsOrigin?: string; corsChanged?: boolean; corsError?: string }> {
  let corsOrigin: string | undefined;
  try {
    corsOrigin = resolveCorsOrigin(request, env);
    const result = await ensureBucketCors(client, bucketName, corsOrigin);
    return { corsConfigured: true, corsOrigin, corsChanged: result.changed };
  } catch (error) {
    const detail = error instanceof HttpError ? { status: error.status, message: error.message } : corsFailureDetails(error);
    console.warn('R2 CORS auto-configuration failed', { bucketName, corsOrigin, message: detail.message });
    return { corsConfigured: false, corsOrigin, corsChanged: false, corsError: detail.message };
  }
}
function isMissingMultipartUpload(error: unknown): boolean {
  const record = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  return record?.name === 'NoSuchUpload' || record?.name === 'NotFound' || Number(record?.$metadata?.httpStatusCode ?? 0) === 404;
}
function isMissingBucket(error: unknown): boolean {
  const record = error as { name?: string; Code?: string; code?: string; $metadata?: { httpStatusCode?: number } };
  const code = record?.name ?? record?.Code ?? record?.code;
  return code === 'NoSuchBucket' || code === 'NoSuchBucketException' || (code === 'NotFound' && Number(record?.$metadata?.httpStatusCode ?? 0) === 404);
}

async function requireAdmin(env: Env, request: Request): Promise<AdminSession> {
  validateRuntimeSecrets(env);
  return authenticate(request, env);
}

async function handleApi(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();
  if (method === 'OPTIONS') return new Response(null, { status: 204, headers: { 'Allow': 'GET,POST,PATCH,DELETE,OPTIONS' } });
  if (path === '/api/health' && method === 'GET') return json({ ok: true, service: 'r2-drive-next', now: Date.now() });
  if (path === '/api/setup/status' && method === 'GET') return internalFetch(env, '/setup/status');

  if (path === '/api/setup' && method === 'POST') {
    assertSafeOrigin(request, env.APP_ORIGIN);
    validateRuntimeSecrets(env);
    const input = await readJson<{ token: string; username: string; password: string }>(request);
    if (!constantTimeStringEqual(input.token ?? '', env.SETUP_TOKEN)) throw new HttpError(403, 'Setup token is incorrect.', 'INVALID_SETUP_TOKEN');
    const username = requireString(input.username, 'username', 3, 64);
    const password = requireString(input.password, 'password', 12, 256);
    const status = await internalJson<{ configured: boolean }>(env, '/setup/status');
    if (status.configured) throw new HttpError(409, 'Initial setup has already been completed.', 'ALREADY_CONFIGURED');
    const passwordData = await hashPassword(password);
    await internalJson(env, '/setup', { method: 'POST', body: JSON.stringify({ username, salt: passwordData.salt, passwordHash: passwordData.hash }) });
    await audit(env, 'setup.completed', username);
    const ttl = integerEnv(env.SESSION_TTL_SECONDS, 12 * 60 * 60);
    const session = await signSession(username, env.SESSION_SECRET, ttl);
    return json({ user: { username } }, { status: 201, headers: { 'set-cookie': cookieHeader(session, request, ttl) } });
  }

  if (path === '/api/auth/login' && method === 'POST') {
    assertSafeOrigin(request, env.APP_ORIGIN);
    validateRuntimeSecrets(env);
    const input = await readJson<{ username: string; password: string }>(request);
    const username = requireString(input.username, 'username', 1, 64);
    const password = requireString(input.password, 'password', 1, 256);
    const clientKey = await resolveClientKey(request, env);
    // Atomically reserve one of the eight verification slots before expensive PBKDF2 work.
    // Without a reservation, concurrent requests can all pass /check before any failure is recorded.
    const rate = await internalJson<{ allowed: boolean; retryAfterSeconds: number }>(env, '/auth/rate/reserve', { method: 'POST', body: JSON.stringify({ clientKey }) });
    if (!rate.allowed) throw new HttpError(429, `Too many failed login attempts. Try again in ${rate.retryAfterSeconds} seconds.`, 'LOGIN_RATE_LIMITED');
    let reservationActive = true;
    let record: AdminRecord;
    let valid: boolean;
    try {
      record = await internalJson<AdminRecord>(env, '/auth/record');
      valid = Boolean(record.username && record.salt && record.passwordHash && record.username === username && await verifyPassword(password, record.salt!, record.passwordHash!));
      if (!valid) {
        await internalJson(env, '/auth/rate/failure', { method: 'POST', body: JSON.stringify({ clientKey, reserved: true }) });
        reservationActive = false;
        throw new HttpError(401, 'Username or password is incorrect.', 'INVALID_CREDENTIALS');
      }
      await internalJson(env, '/auth/rate/success', { method: 'POST', body: JSON.stringify({ clientKey, reserved: true }) });
      reservationActive = false;
    } finally {
      // Do not leak a pending slot if catalog lookup or password verification throws unexpectedly.
      if (reservationActive) await internalJson(env, '/auth/rate/release', { method: 'POST', body: JSON.stringify({ clientKey }) }).catch(() => undefined);
    }
    const ttl = integerEnv(env.SESSION_TTL_SECONDS, 12 * 60 * 60);
    const token = await signSession(username, env.SESSION_SECRET, ttl, record.sessionVersion);
    await audit(env, 'auth.login', username);
    return json({ user: { username } }, { headers: { 'set-cookie': cookieHeader(token, request, ttl) } });
  }

  if (path === '/api/auth/logout' && method === 'POST') {
    assertSafeOrigin(request, env.APP_ORIGIN);
    return json({ ok: true }, { headers: { 'set-cookie': clearCookie(request) } });
  }

  if (path.startsWith('/api/public/shares/')) {
    const token = path.split('/')[4];
    if (!token || !/^[A-Za-z0-9_-]{32,128}$/.test(token)) throw new HttpError(404, 'Share link is unavailable.', 'SHARE_UNAVAILABLE');
    const tokenHash = await hashShareToken(token);
    const assertShareAccess = async (password: unknown): Promise<void> => {
      const auth = await internalJson<{ password_salt: string | null; password_hash: string | null }>(env, `/shares/public/${tokenHash}/auth`);
      if (auth.password_hash && (typeof password !== 'string' || !(await verifyPassword(password, auth.password_salt ?? '', auth.password_hash)))) {
        throw new HttpError(403, 'Share password is incorrect.', 'INVALID_SHARE_PASSWORD');
      }
    };
    if (path === `/api/public/shares/${token}` && method === 'GET') return internalFetch(env, `/shares/public/${tokenHash}`);
    if (path === `/api/public/shares/${token}/entries` && method === 'POST') {
      assertSafeOrigin(request, env.APP_ORIGIN);
      const input = await readJson<{ password?: string; parentId?: string | null }>(request);
      await assertShareAccess(input.password);
      const parentId = input.parentId == null ? null : requireUuid(input.parentId, 'parentId');
      const listing = await internalJson<Record<string, unknown>>(env, `/shares/public/${tokenHash}/entries`, { method: 'POST', body: JSON.stringify({ parentId }) });
      return json(listing);
    }
    if (path === `/api/public/shares/${token}/content` && method === 'GET') {
      const ticket = url.searchParams.get('ticket') ?? '';
      const range = request.headers.get('range');
      if (!/^[A-Za-z0-9_-]{32,128}$/.test(ticket)) throw new HttpError(404, 'Download ticket is unavailable.', 'TICKET_UNAVAILABLE');
      const file = await internalJson<{ fileName: string; bucket_id: string; object_key: string; size_bytes: number; content_type: string }>(
        env, `/shares/public/${tokenHash}/redeem`, { method: 'POST', body: JSON.stringify({ ticketHash: await hashShareToken(ticket), isRange: Boolean(range) }) },
      );
      const bucket = await getBucket(env, file.bucket_id);
      const account = await getAccount(env, bucket.account_id);
      const client = await guardedClientForAccount(env, account);
      let output;
      try {
        output = await client.send(new GetObjectCommand({ Bucket: bucket.name, Key: file.object_key, ...(range ? { Range: range } : {}) }));
      } catch (error) {
        const status = Number((error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode ?? 0);
        if (status === 416) return new Response(null, { status: 416, headers: { 'Accept-Ranges': 'bytes', 'Content-Range': `bytes */${file.size_bytes}`, 'Cache-Control': 'no-store' } });
        throw error;
      }
      const body = output.Body as unknown as { transformToWebStream?: () => ReadableStream<Uint8Array> } | ReadableStream<Uint8Array> | undefined;
      if (!body) throw new HttpError(502, 'Storage returned an empty download body.', 'EMPTY_STORAGE_BODY');
      const stream = typeof (body as { transformToWebStream?: unknown }).transformToWebStream === 'function'
        ? (body as { transformToWebStream: () => ReadableStream<Uint8Array> }).transformToWebStream()
        : body as ReadableStream<Uint8Array>;
      const headers = new Headers({
        'content-type': output.ContentType ?? file.content_type ?? 'application/octet-stream',
        'content-disposition': contentDispositionFilename(file.fileName),
        'accept-ranges': 'bytes',
        'cache-control': 'private, no-store',
        'x-content-type-options': 'nosniff',
      });
      if (output.ContentLength !== undefined) headers.set('content-length', String(output.ContentLength));
      if (output.ContentRange) headers.set('content-range', output.ContentRange);
      if (output.ETag) headers.set('etag', output.ETag);
      return new Response(stream, { status: output.ContentRange ? 206 : 200, headers });
    }
    if (path === `/api/public/shares/${token}/download` && method === 'POST') {
      assertSafeOrigin(request, env.APP_ORIGIN);
      const input = await readJson<{ password?: string; fileId?: string | null }>(request);
      await assertShareAccess(input.password);
      const requestedFileId = input.fileId == null ? null : requireUuid(input.fileId, 'fileId');
      const record = await internalJson<InternalShareRecord>(env, `/shares/public/${tokenHash}/record${requestedFileId ? `?fileId=${encodeURIComponent(requestedFileId)}` : ''}`);
      if (record.max_downloads !== null) {
        // Limited shares use a short-lived, single-session ticket and a streaming Worker gateway.
        // A presigned URL could be reused until expiry and would not enforce the configured cap.
        const ticket = randomToken(32);
        const ticketTtl = 300;
        await internalJson(env, `/shares/public/${tokenHash}/ticket`, {
          method: 'POST', body: JSON.stringify({ ticketHash: await hashShareToken(ticket), ttlSeconds: ticketTtl, fileId: record.file_id }),
        });
        await internalJson(env, '/transfer-events', { method: 'POST', body: JSON.stringify({ id: randomId(), type: 'download', fileId: record.file_id, fileName: record.file_name, status: 'started', sizeBytes: record.size_bytes, createdAt: Date.now() }) });
        return json({ url: `${url.origin}/api/public/shares/${token}/content?ticket=${encodeURIComponent(ticket)}`, expiresIn: ticketTtl, fileName: record.file_name, streamed: true });
      }
      const bucket = await getBucket(env, record.bucket_id);
      const account = await getAccount(env, bucket.account_id);
      const client = await guardedClientForAccount(env, account);
      const ttl = integerEnv(env.DOWNLOAD_URL_TTL_SECONDS, 300);
      const downloadUrl = await presignGet(client, bucket.name, record.object_key, ttl, contentDispositionFilename(record.file_name));
      await internalJson(env, `/shares/public/${tokenHash}/consume`, { method: 'POST', body: JSON.stringify({ fileId: record.file_id }) });
      await internalJson(env, '/transfer-events', { method: 'POST', body: JSON.stringify({ id: randomId(), type: 'download', fileId: record.file_id, fileName: record.file_name, status: 'started', sizeBytes: record.size_bytes, createdAt: Date.now() }) });
      return json({ url: downloadUrl, expiresIn: ttl, fileName: record.file_name, streamed: false });
    }
    throw new HttpError(404, 'Route not found.', 'NOT_FOUND');
  }

  const { username, sessionVersion } = await requireAdmin(env, request);
  if (method !== 'GET') assertSafeOrigin(request, env.APP_ORIGIN);

  if (path === '/api/auth/me' && method === 'GET') return json({ user: { username } });

  if (path === '/api/auth/credentials' && method === 'PATCH') {
    const input = await readJson<{ username?: string; currentPassword: string; newPassword?: string }>(request);
    const nextUsername = input.username === undefined ? username : requireString(input.username, 'username', 3, 64);
    if (!/^[a-zA-Z0-9_.-]{3,64}$/.test(nextUsername)) throw new HttpError(400, '用户名需为 3–64 位字母、数字、点、下划线或短横线。', 'VALIDATION_ERROR');
    const currentPassword = requireString(input.currentPassword, 'currentPassword', 1, 256);
    const newPassword = input.newPassword === undefined || input.newPassword === '' ? null : requireString(input.newPassword, 'newPassword', 12, 256);
    if (nextUsername === username && !newPassword) throw new HttpError(400, '请修改用户名或填写新密码。', 'NO_CHANGES');
    const clientKey = await resolveClientKey(request, env);
    const rate = await internalJson<{ allowed: boolean; retryAfterSeconds: number }>(env, '/auth/rate/check', { method: 'POST', body: JSON.stringify({ clientKey }) });
    if (!rate.allowed) throw new HttpError(429, `密码验证失败次数过多，请在 ${rate.retryAfterSeconds} 秒后重试。`, 'LOGIN_RATE_LIMITED');
    const record = await internalJson<AdminRecord>(env, '/auth/record');
    if (record.username !== username || record.sessionVersion !== sessionVersion) throw new HttpError(409, '账号信息已被修改，请重新登录后再试。', 'CREDENTIALS_CHANGED');
    if (!record.salt || !record.passwordHash || !await verifyPassword(currentPassword, record.salt, record.passwordHash)) {
      await internalJson(env, '/auth/rate/failure', { method: 'POST', body: JSON.stringify({ clientKey }) });
      throw new HttpError(403, '当前密码不正确。', 'INVALID_CURRENT_PASSWORD');
    }
    const passwordData = newPassword ? await hashPassword(newPassword) : null;
    const ttl = integerEnv(env.SESSION_TTL_SECONDS, 12 * 60 * 60);
    // Prepare the replacement cookie before committing; after commit no optional work can
    // turn a successful credential update into a reported failure.
    const token = await signSession(nextUsername, env.SESSION_SECRET, ttl, sessionVersion + 1);
    await internalJson(env, '/auth/rate/success', { method: 'POST', body: JSON.stringify({ clientKey }) });
    await internalJson(env, '/auth/credentials', { method: 'PATCH', body: JSON.stringify({
      expectedUsername: username, expectedSessionVersion: sessionVersion, username: nextUsername,
      ...(passwordData ? { salt: passwordData.salt, passwordHash: passwordData.hash } : {}),
    }) });
    return json({ user: { username: nextUsername } }, { headers: { 'set-cookie': cookieHeader(token, request, ttl) } });
  }

  if (path === '/api/dashboard' && method === 'GET') {
    const [accounts, buckets, stats, jobs] = await Promise.all([
      internalJson<Array<{ id: string }>>(env, '/accounts'), internalJson<Array<{ quotaBytes?: number; usedBytes?: number; reservedBytes?: number; availableBytes?: number }>>(env, '/buckets'),
      internalJson<{ files: number; folders: number }>(env, '/stats'), jobCoordinator(env).fetch(new Request('https://jobs.internal/internal/jobs')).then((r) => r.json() as Promise<Array<{ status: string }>>),
    ]);
    return json({
      accounts: accounts.length, buckets: buckets.length, files: stats.files,
      quotaBytes: buckets.reduce((sum, row) => sum + Number(row.quotaBytes ?? 0), 0),
      usedBytes: buckets.reduce((sum, row) => sum + Number(row.usedBytes ?? 0), 0),
      reservedBytes: buckets.reduce((sum, row) => sum + Number(row.reservedBytes ?? 0), 0),
      activeJobs: jobs.filter((job) => !['completed', 'failed'].includes(job.status)).length,
    });
  }

  if (path === '/api/accounts' && method === 'GET') return internalFetch(env, '/accounts');
  const accountUsageMatch = /^\/api\/accounts\/([0-9a-f-]{36})\/usage$/.exec(path);
  if (accountUsageMatch && method === 'GET') {
    const id = requireUuid(accountUsageMatch[1]);
    const account = await getAccount(env, id);
    const state = await resolveR2Usage(env, account, false, false);
    const snapshot = state.snapshot;
    const effective = snapshot ? effectiveR2Usage(snapshot) : null;
    return json({
      accountId: account.account_id, accountName: account.name, tokenConfigured: state.tokenConfigured,
      cycleDay: state.cycleDay, limits: R2_FREE_LIMITS, guardRatio: R2_USAGE_GUARD_RATIO,
      guardEnabled: state.tokenConfigured, locked: Boolean(effective && (effective.classA >= Math.floor(R2_FREE_LIMITS.classA * R2_USAGE_GUARD_RATIO) || effective.classB >= Math.floor(R2_FREE_LIMITS.classB * R2_USAGE_GUARD_RATIO))),
      effectiveClassARequests: effective?.classA ?? 0, effectiveClassBRequests: effective?.classB ?? 0,
      snapshot, error: state.error ?? snapshot?.lastError ?? null,
    });
  }
  const accountUsageProtectionMatch = /^\/api\/accounts\/([0-9a-f-]{36})\/usage-protection$/.exec(path);
  if (accountUsageProtectionMatch && method === 'POST') {
    const id = requireUuid(accountUsageProtectionMatch[1]);
    const account = await getAccount(env, id);
    const input = await readJson<{ token?: string; cycleDay?: number; enabled?: boolean }>(request);
    const current = await readR2UsageStatus(env, id);
    const cycleDay = input.cycleDay === undefined ? current.cycleDay : requireInt(input.cycleDay, 'cycleDay', 1, 31);
    if (input.enabled === false) {
      await saveR2UsageToken(env, id, null, cycleDay);
      await audit(env, 'account.usage_guard.disabled', username, id, { cycleDay });
      return json({ ok: true, tokenConfigured: false, guardEnabled: false, cycleDay });
    }
    const suppliedToken = typeof input.token === 'string' ? input.token.trim() : '';
    let token = suppliedToken;
    if (!token && account.analytics_token_ciphertext) token = await decryptJson<string>(account.analytics_token_ciphertext, env.ENCRYPTION_KEY);
    if (!token) {
      await saveR2UsageToken(env, id, null, cycleDay);
      return json({ ok: true, tokenConfigured: false, guardEnabled: false, cycleDay, message: '尚未配置 Analytics Token；用量保护未启用。' });
    }
    const snapshot = await validateR2UsageToken(account.account_id, token, cycleDay);
    const tokenCiphertext = suppliedToken ? await encryptJson(token, env.ENCRYPTION_KEY) : account.analytics_token_ciphertext!;
    await saveR2UsageToken(env, id, tokenCiphertext, cycleDay);
    await saveR2UsageSnapshot(env, id, snapshot);
    await audit(env, 'account.usage_guard.configured', username, id, { cycleDay, refreshedAt: snapshot.refreshedAt });
    const effective = effectiveR2Usage(snapshot);
    return json({ ok: true, tokenConfigured: true, guardEnabled: true, cycleDay, limits: R2_FREE_LIMITS, guardRatio: R2_USAGE_GUARD_RATIO,
      locked: effective.classA >= Math.floor(R2_FREE_LIMITS.classA * R2_USAGE_GUARD_RATIO) || effective.classB >= Math.floor(R2_FREE_LIMITS.classB * R2_USAGE_GUARD_RATIO), snapshot });
  }
  const accountUsageRefreshMatch = /^\/api\/accounts\/([0-9a-f-]{36})\/usage\/refresh$/.exec(path);
  if (accountUsageRefreshMatch && method === 'POST') {
    const id = requireUuid(accountUsageRefreshMatch[1]);
    const account = await getAccount(env, id);
    const state = await resolveR2Usage(env, account, true, false);
    const effective = state.snapshot ? effectiveR2Usage(state.snapshot) : null;
    return json({ ...state, limits: R2_FREE_LIMITS, guardRatio: R2_USAGE_GUARD_RATIO,
      effectiveClassARequests: effective?.classA ?? 0, effectiveClassBRequests: effective?.classB ?? 0,
      locked: Boolean(effective && (effective.classA >= Math.floor(R2_FREE_LIMITS.classA * R2_USAGE_GUARD_RATIO) || effective.classB >= Math.floor(R2_FREE_LIMITS.classB * R2_USAGE_GUARD_RATIO))) });
  }
  const accountPlatformUsageMatch = /^\/api\/accounts\/([0-9a-f-]{36})\/platform-usage$/.exec(path);
  if (accountPlatformUsageMatch && method === 'GET') {
    const id = requireUuid(accountPlatformUsageMatch[1]);
    const account = await getAccount(env, id);
    const now = Date.now();
    const base = {
      accountId: account.account_id, accountName: account.name,
      tokenConfigured: Boolean(account.analytics_token_ciphertext), limits: PLATFORM_FREE_LIMITS,
    };
    const empty = (message: string): PlatformUsageMetric => ({ value: null, error: message });
    let payload;
    if (!account.analytics_token_ciphertext) {
      const message = '尚未配置 Analytics Token。请先在“账号与存储桶”中为该账号添加只读 Token。';
      payload = {
        dayKey: getUtcDayWindow(now).key, monthKey: getUtcMonthWindow(now).key, refreshedAt: 0,
        requests: empty(message), observabilityEvents: empty(message), buildMinutes: empty(message),
      };
    } else {
      try {
        const token = await decryptJson<string>(account.analytics_token_ciphertext, env.ENCRYPTION_KEY);
        payload = await fetchPlatformUsage(account.account_id, token, now);
      } catch (error) {
        const message = error instanceof Error ? error.message : '查询 Workers & Pages 用量失败。';
        payload = {
          dayKey: getUtcDayWindow(now).key, monthKey: getUtcMonthWindow(now).key, refreshedAt: now,
          requests: empty(message), observabilityEvents: empty(message), buildMinutes: empty(message),
        };
      }
    }
    return json({ ...base, ...payload });
  }
  if (path === '/api/accounts' && method === 'POST') {
    const input = await readJson<{ name: string; accountId: string; accessKeyId: string; secretAccessKey: string; analyticsToken?: string; usageCycleDay?: number }>(request);
    const name = requireString(input.name, 'name', 1, 80);
    const accountId = requireString(input.accountId, 'accountId', 32, 32).toLowerCase();
    const accessKeyId = requireString(input.accessKeyId, 'accessKeyId', 1, 256);
    const secretAccessKey = requireString(input.secretAccessKey, 'secretAccessKey', 1, 512);
    const analyticsToken = input.analyticsToken === undefined ? '' : requireString(input.analyticsToken, 'analyticsToken', 0, 4096);
    const usageCycleDay = input.usageCycleDay === undefined ? 1 : requireInt(input.usageCycleDay, 'usageCycleDay', 1, 31);
    const creds: AccountCredentials = { accountId, accessKeyId, secretAccessKey };
    // Avoid an unnecessary S3 ListBuckets request when the same Cloudflare account is already connected.
    const existingAccounts = await internalJson<Array<{ accountId: string }>>(env, '/accounts');
    if (existingAccounts.some((item) => item.accountId.toLowerCase() === accountId)) {
      throw new HttpError(409, 'This Cloudflare R2 account is already connected.', 'ACCOUNT_EXISTS');
    }
    const provider = await validateR2Credentials(creds);
    // Validate Analytics before saving, so a bad token can be corrected and retried without leaving a connected account behind.
    const usageSnapshot = analyticsToken ? await validateR2UsageToken(accountId, analyticsToken, usageCycleDay) : undefined;
    const analyticsTokenCiphertext = analyticsToken ? await encryptJson(analyticsToken, env.ENCRYPTION_KEY) : null;
    const id = randomId();
    const now = Date.now();
    const credentialsCiphertext = await encryptJson(creds, env.ENCRYPTION_KEY);
    const created = await internalJson(env, '/accounts', { method: 'POST', body: JSON.stringify({ id, name, accountId, credentialsCiphertext, createdAt: now, analyticsTokenCiphertext, usageCycleDay, usageSnapshot }) });
    await audit(env, 'account.created', username, id, { name, accountId });
    return json({ account: created, providerBuckets: provider.buckets }, { status: 201 });
  }
  const remoteBucketsMatch = /^\/api\/accounts\/([0-9a-f-]{36})\/remote-buckets$/.exec(path);
  if (remoteBucketsMatch && method === 'GET') {
    const account = await getAccount(env, requireUuid(remoteBucketsMatch[1]));
    const client = await guardedClientForAccount(env, account);
    const output = await client.send(new ListBucketsCommand({}));
    return json({ buckets: (output.Buckets ?? []).filter((item) => item.Name).map((item) => ({ name: item.Name!, createdAt: item.CreationDate?.getTime() ?? null })) });
  }
  if (remoteBucketsMatch && method === 'POST') {
    const id = requireUuid(remoteBucketsMatch[1]);
    const input = await readJson<{ name: string }>(request);
    const name = requireString(input.name, 'name', 3, 63).trim();
    // Cloudflare R2 bucket names must be lowercase alphanumeric/hyphen, 3–63 chars,
    // and cannot start or end with a hyphen.
    if (!/^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/.test(name)) {
      throw new HttpError(400, '桶名称需为 3–63 位小写字母、数字或连字符，且不能以连字符开头或结尾。', 'INVALID_BUCKET_NAME');
    }
    const account = await getAccount(env, id);
    const client = await guardedClientForAccount(env, account);
    try {
      await createRemoteBucket(client, name);
    } catch (error) {
      const failure = error as { name?: string; message?: string; $metadata?: { httpStatusCode?: number } };
      const status = Number(failure.$metadata?.httpStatusCode ?? 0);
      const code = String(failure.name ?? '');
      if (status === 403 || code === 'AccessDenied' || code === 'Unauthorized') {
        throw new HttpError(403, '当前 R2 API Token 没有创建桶的权限。请在 Cloudflare R2 中使用具有 Admin Read & Write 权限的 API Token，然后重新连接此账号。', 'R2_BUCKET_CREATE_FORBIDDEN');
      }
      if (status === 409 || code === 'BucketAlreadyExists' || code === 'BucketAlreadyOwnedByYou') {
        throw new HttpError(409, `桶“${name}”已存在或名称不可用，请换一个名称。`, 'R2_BUCKET_ALREADY_EXISTS');
      }
      throw new HttpError(502, `Cloudflare R2 创建桶失败：${failure.message ?? code ?? '未知错误'}`, 'R2_BUCKET_CREATE_FAILED');
    }
    // Configure CORS immediately after creation. CORS failure must not make the
    // UI report bucket creation as failed because the remote bucket already exists.
    const cors = await tryConfigureBucketCors(request, env, client, name);
    const output = await client.send(new ListBucketsCommand({}));
    const buckets = (output.Buckets ?? []).filter((item) => item.Name).map((item) => ({ name: item.Name!, createdAt: item.CreationDate?.getTime() ?? null }));
    const bucket = buckets.find((item) => item.name === name) ?? { name, createdAt: Date.now() };
    // Include the just-created bucket even if ListBuckets is briefly stale.
    if (!buckets.some((item) => item.name === name)) buckets.unshift(bucket);
    await audit(env, 'account.bucket.created', username, id, { name, corsConfigured: cors.corsConfigured, corsOrigin: cors.corsOrigin });
    return json({ bucket, buckets, ...cors }, { status: 201 });
  }
  const testAccountMatch = /^\/api\/accounts\/([0-9a-f-]{36})\/test$/.exec(path);
  if (testAccountMatch && method === 'POST') {
    const id = requireUuid(testAccountMatch[1]);
    const account = await getAccount(env, id);
    await assertR2UsageAllowed(env, account);
    const output = await validateR2Credentials(await decryptCredentials(account, env));
    await audit(env, 'account.tested', username, id, { bucketCount: output.buckets.length });
    return json({ ok: true, bucketCount: output.buckets.length });
  }
  const accountMatch = /^\/api\/accounts\/([0-9a-f-]{36})$/.exec(path);
  if (accountMatch && method === 'DELETE') {
    const id = requireUuid(accountMatch[1]);
    const result = await internalJson(env, `/accounts/${id}`, { method: 'DELETE' });
    await audit(env, 'account.deleted', username, id);
    return json(result);
  }

  if (path === '/api/buckets' && method === 'GET') return internalFetch(env, '/buckets');
  if (path === '/api/buckets' && method === 'POST') {
    const input = await readJson<{ accountId: string; name: string; quotaBytes: number }>(request);
    const accountId = requireUuid(input.accountId, 'accountId');
    const name = requireString(input.name, 'name', 1, 255);
    if (/[\\/\u0000-\u001f\u007f]/.test(name)) throw new HttpError(400, 'Bucket name is invalid.', 'INVALID_BUCKET_NAME');
    const quotaBytes = requireInt(input.quotaBytes, 'quotaBytes', 1, Number.MAX_SAFE_INTEGER);
    const account = await getAccount(env, accountId);
    const client = await guardedClientForAccount(env, account);
    await validateBucket(client, name);
    const cors = await tryConfigureBucketCors(request, env, client, name);
    const bucket = await internalJson<{ id: string } & Record<string, unknown>>(env, '/buckets', { method: 'POST', body: JSON.stringify({ id: randomId(), accountId, name, quotaBytes, createdAt: Date.now() }) });
    const scanJobId = randomId();
    const scanPayload = { bucketId: bucket.id, scannedCount: 0, importedCount: 0, bytesSeen: 0 };
    let scanQueued = false;
    try {
      await internalJson(env, '/jobs', { method: 'POST', body: JSON.stringify({ id: scanJobId, type: 'scan_bucket', payload: scanPayload, total: 0 }) });
      const queueResponse = await jobCoordinator(env).fetch(new Request('https://jobs.internal/internal/enqueue', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: scanJobId, type: 'scan_bucket', payload: scanPayload, total: 0 }) }));
      if (!queueResponse.ok) throw new Error('Job coordinator refused the bucket scan.');
      scanQueued = true;
    } catch (error) {
      await internalFetch(env, `/buckets/${bucket.id}/scan-fail`, { method: 'POST', body: JSON.stringify({ scanId: scanJobId }) }).catch(() => undefined);
      console.error('Could not enqueue initial bucket scan', error);
    }
    await audit(env, 'bucket.attached', username, bucket.id, { accountId, name, quotaBytes, scanQueued, corsConfigured: cors.corsConfigured, corsOrigin: cors.corsOrigin });
    return json({ ...bucket, scanQueued, scanJobId: scanQueued ? scanJobId : null, ...cors }, { status: 201 });
  }
  const bucketScanRetryMatch = /^\/api\/buckets\/([0-9a-f-]{36})\/scan$/.exec(path);
  if (bucketScanRetryMatch && method === 'POST') {
    const bucketId = requireUuid(bucketScanRetryMatch[1]);
    const bucket = await getBucket(env, bucketId);
    if (bucket.scan_status === 'scanning') throw new HttpError(409, 'A bucket inventory scan is already running.', 'BUCKET_SCAN_ACTIVE');
    const scanJobId = randomId();
    const scanPayload = { bucketId, scannedCount: 0, importedCount: 0, bytesSeen: 0 };
    try {
      await internalJson(env, '/jobs', { method: 'POST', body: JSON.stringify({ id: scanJobId, type: 'scan_bucket', payload: scanPayload, total: 0 }) });
      const queued = await jobCoordinator(env).fetch(new Request('https://jobs.internal/internal/enqueue', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: scanJobId, type: 'scan_bucket', payload: scanPayload, total: 0 }),
      }));
      if (!queued.ok) throw new Error('Job coordinator refused the bucket scan.');
    } catch (error) {
      await internalFetch(env, `/buckets/${bucketId}/scan-fail`, { method: 'POST', body: JSON.stringify({ scanId: scanJobId }) }).catch(() => undefined);
      throw new HttpError(503, 'Could not queue bucket scan. The bucket remains unavailable until the scan is retried.', 'SCAN_QUEUE_FAILED');
    }
    await audit(env, bucket.scan_status === 'error' ? 'bucket.scan_retried' : 'bucket.inventory_refreshed', username, bucketId, { scanJobId });
    return json({ ok: true, scanJobId, scanStatus: 'scanning' }, { status: 202 });
  }
  const bucketCorsMatch = /^\/api\/buckets\/([0-9a-f-]{36})\/cors$/.exec(path);
  if (bucketCorsMatch && method === 'POST') {
    const bucketId = requireUuid(bucketCorsMatch[1]);
    const bucket = await getBucket(env, bucketId);
    const account = await getAccount(env, bucket.account_id);
    const client = await guardedClientForAccount(env, account);
    const origin = resolveCorsOrigin(request, env);
    let result: { changed: boolean };
    try {
      result = await ensureBucketCors(client, bucket.name, origin);
    } catch (error) {
      const detail = error instanceof HttpError ? { status: error.status, message: error.message } : corsFailureDetails(error);
      throw new HttpError(detail.status, detail.message, 'R2_CORS_CONFIG_FAILED');
    }
    await audit(env, 'bucket.cors.configured', username, bucketId, { bucketName: bucket.name, origin, changed: result.changed });
    return json({ ok: true, bucketId, bucketName: bucket.name, origin, changed: result.changed });
  }

  const bucketMatch = /^\/api\/buckets\/([0-9a-f-]{36})$/.exec(path);
  if (bucketMatch && method === 'PATCH') {
    const input = await readJson<{ quotaBytes?: number; enabled?: boolean }>(request);
    const data: Record<string, unknown> = {};
    if (input.quotaBytes !== undefined) data.quotaBytes = requireInt(input.quotaBytes, 'quotaBytes', 1, Number.MAX_SAFE_INTEGER);
    if (input.enabled !== undefined) data.enabled = Boolean(input.enabled);
    const id = requireUuid(bucketMatch[1]);
    const result = await internalJson(env, `/buckets/${id}`, { method: 'PATCH', body: JSON.stringify(data) });
    await audit(env, 'bucket.updated', username, id, data);
    return json(result);
  }
  if (bucketMatch && method === 'DELETE') {
    const id = requireUuid(bucketMatch[1]);
    const result = await internalJson(env, `/buckets/${id}`, { method: 'DELETE' });
    await audit(env, 'bucket.detached', username, id);
    return json(result);
  }

  if (path === '/api/folders' && method === 'GET') return internalFetch(env, '/folders');
  if (path === '/api/trash' && method === 'GET') return internalFetch(env, '/trash');
  if (path === '/api/transfer-events' && method === 'GET') return internalFetch(env, '/transfer-events');
  if (path === '/api/transfer-events' && method === 'DELETE') {
    const result = await internalJson<{ ok: boolean; deleted: number }>(env, '/transfer-events', { method: 'DELETE', body: '{}' });
    await audit(env, 'transfer.download_history_cleared', username, undefined, { deleted: result.deleted });
    return json(result);
  }
  const transferEventMatch = /^\/api\/transfer-events\/([0-9a-f-]{36})$/.exec(path);
  if (transferEventMatch && method === 'DELETE') {
    const id = requireUuid(transferEventMatch[1]);
    const result = await internalJson<{ ok: boolean; deleted: number; id: string; fileName: string; type: string }>(env, `/transfer-events/${id}`, { method: 'DELETE', body: '{}' });
    await audit(env, 'transfer.download_record_deleted', username, id, { fileName: result.fileName, type: result.type });
    return json(result);
  }
  if (path === '/api/shares/history' && method === 'DELETE') {
    const result = await internalJson<{ ok: boolean; deleted: number }>(env, '/shares/history', { method: 'DELETE' });
    await audit(env, 'share.history.cleared', username, undefined, { deleted: result.deleted });
    return json(result);
  }

  if (path === '/api/files' && method === 'GET') {
    const parentId = url.searchParams.get('parentId');
    const bucketId = url.searchParams.get('bucketId');
    if (parentId && parentId !== 'root') requireUuid(parentId, 'parentId');
    if (bucketId) requireUuid(bucketId, 'bucketId');
    const params = new URLSearchParams();
    if (parentId) params.set('parentId', parentId);
    if (bucketId) params.set('bucketId', bucketId);
    const suffix = params.size ? `?${params.toString()}` : '';
    return internalFetch(env, `/files${suffix}`);
  }
  const accountBucketVerifyMatch = /^\/api\/accounts\/([0-9a-f-]{36})\/buckets\/verify$/.exec(path);
  if (accountBucketVerifyMatch && method === 'POST') {
    const id = requireUuid(accountBucketVerifyMatch[1]);
    const account = await getAccount(env, id);
    const client = await clientForAccount(account, env);
    const buckets = (await internalJson<Array<{ id: string; accountId: string; name: string }>>(env, '/buckets')).filter((bucket) => bucket.accountId === id);
    const missing: Array<{ id: string; name: string }> = [];
    const errors: Array<{ id: string; name: string; error: string }> = [];
    for (const bucket of buckets) {
      try {
        await validateBucket(client, bucket.name);
      } catch (error) {
        if (isMissingBucket(error)) {
          await internalJson(env, `/buckets/${bucket.id}/missing`, { method: 'POST', body: '{}' });
          missing.push({ id: bucket.id, name: bucket.name });
        } else {
          errors.push({ id: bucket.id, name: bucket.name, error: error instanceof Error ? error.message : String(error) });
        }
      }
    }
    await audit(env, 'bucket.availability_checked', username, id, { checked: buckets.length, missing: missing.map((bucket) => bucket.name), errors: errors.map((item) => ({ name: item.name, error: item.error })) });
    return json({ checked: buckets.length, missing, errors });
  }
  if (path === '/api/files/category' && method === 'GET') {
    const type = url.searchParams.get('type') ?? '';
    const bucketId = url.searchParams.get('bucketId');
    if (bucketId) requireUuid(bucketId, 'bucketId');
    return internalFetch(env, `/files/category?type=${encodeURIComponent(type)}${bucketId ? `&bucketId=${encodeURIComponent(bucketId)}` : ''}`);
  }
  if (path === '/api/files/category-counts' && method === 'GET') {
    const parentId = url.searchParams.get('parentId');
    const bucketId = url.searchParams.get('bucketId');
    if (parentId) requireUuid(parentId, 'parentId');
    if (bucketId) requireUuid(bucketId, 'bucketId');
    const params = new URLSearchParams();
    if (parentId) params.set('parentId', parentId);
    if (bucketId) params.set('bucketId', bucketId);
    const suffix = params.size ? `?${params.toString()}` : '';
    return internalFetch(env, `/files/category-counts${suffix}`);
  }
  if (path === '/api/files/folders' && method === 'POST') {
    const input = await readJson<{ name: string; parentId?: string | null }>(request);
    const name = safeFileName(input.name);
    const parentId = input.parentId ? requireUuid(input.parentId, 'parentId') : null;
    const response = await internalJson(env, '/files/folder', { method: 'POST', body: JSON.stringify({ id: randomId(), name, parentId, createdAt: Date.now() }) });
    await audit(env, 'folder.created', username, undefined, { name, parentId });
    return json(response, { status: 201 });
  }

  if (path === '/api/uploads/history' && method === 'DELETE') {
    const result = await internalJson<{ ok: boolean; deleted: number; retained?: number }>(env, '/uploads/history', { method: 'DELETE', body: '{}' });
    await audit(env, 'transfer.upload_history_cleared', username, undefined, { deleted: result.deleted, retained: result.retained ?? 0, terminalOnly: true });
    return json(result);
  }
  const uploadHistoryMatch = /^\/api\/uploads\/([0-9a-f-]{36})\/history$/.exec(path);
  if (uploadHistoryMatch && method === 'DELETE') {
    const id = requireUuid(uploadHistoryMatch[1]);
    const upload = await getUpload(env, id);
    if (!['complete', 'aborted', 'failed'].includes(upload.status)) throw new HttpError(409, '正在进行的上传不能清理记录。请先完成或取消任务。', 'UPLOAD_HISTORY_ACTIVE');
    const result = await internalJson<{ ok: boolean; deleted: number; name: string; status: string }>(env, `/uploads/${id}/history`, { method: 'DELETE', body: '{}' });
    await audit(env, 'transfer.upload_record_deleted', username, id, { name: upload.name, status: upload.status });
    return json(result);
  }
  if (path === '/api/uploads' && method === 'GET') return internalFetch(env, '/uploads');
  if (path === '/api/uploads' && method === 'POST') {
    const input = await readJson<{ name: string; sizeBytes: number; contentType?: string; parentId?: string | null; fingerprint?: string; allocationMode?: 'balanced' | 'mounted_order' | 'selected'; selectedBucketId?: string | null }>(request);
    const name = safeFileName(input.name);
    const sizeBytes = requireInt(input.sizeBytes, 'sizeBytes', 0, R2_LIMITS.maxObjectBytes);
    const contentType = safeContentType(input.contentType ?? 'application/octet-stream');
    const parentId = input.parentId ? requireUuid(input.parentId, 'parentId') : null;
    const fingerprint = requireString(input.fingerprint ?? `${name}:${sizeBytes}`, 'fingerprint', 1, 500);
    const allocationMode = input.allocationMode ?? 'balanced';
    if (!['balanced', 'mounted_order', 'selected'].includes(allocationMode)) throw new HttpError(400, 'Invalid bucket allocation mode.', 'INVALID_ALLOCATION_MODE');
    const selectedBucketId = input.selectedBucketId ? requireUuid(input.selectedBucketId, 'selectedBucketId') : null;
    if (allocationMode === 'selected' && !selectedBucketId) throw new HttpError(400, 'Select a storage bucket for this upload.', 'BUCKET_REQUIRED');
    const id = randomId();
    const objectKey = `managed/v1/${id}`;
    let plan: ReturnType<typeof planUpload>;
    try {
      plan = planUpload(sizeBytes, integerEnv(env.MAX_UPLOAD_PART_SIZE_BYTES, R2_LIMITS.defaultPartBytes), integerEnv(env.MIN_MULTIPART_SIZE_BYTES, R2_LIMITS.defaultMultipartThresholdBytes));
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : 'Upload plan is invalid.', 'UPLOAD_TOO_LARGE');
    }
    const { strategy, partSize, partCount } = plan;
    await internalJson(env, '/uploads/reserve', { method: 'POST', body: JSON.stringify({ id, name, parentId, sizeBytes, contentType, strategy, partSize, partCount, fingerprint, objectKey, createdAt: Date.now(), allocationMode, selectedBucketId }) });
    let createdMultipartUploadId: string | null = null;
    let multipartCreateAttempted = false;
    try {
      const session = await getUpload(env, id);
      const bucket = await getBucket(env, session.bucketId);
      const { client } = await accountClient(env, bucket.account_id);
      if (strategy === 'multipart') {
        multipartCreateAttempted = true;
        const created = await client.send(new CreateMultipartUploadCommand({ Bucket: bucket.name, Key: session.objectKey, ContentType: contentType }));
        if (!created.UploadId) throw new Error('R2 did not return a multipart upload ID.');
        createdMultipartUploadId = created.UploadId;
        await internalJson(env, `/uploads/${id}/multipart`, { method: 'POST', body: JSON.stringify({ uploadId: createdMultipartUploadId }) });
        return json({ session: await getUpload(env, id), uploadUrl: null }, { status: 201 });
      }
      const ttl = integerEnv(env.UPLOAD_URL_TTL_SECONDS, 900);
      const uploadUrl = await presignPut(client, bucket.name, session.objectKey, ttl, contentType);
      await internalJson(env, `/uploads/${id}/start`, { method: 'POST', body: '{}' });
      return json({ session: await getUpload(env, id), uploadUrl, expiresIn: ttl }, { status: 201 });
    } catch (error) {
      // No upload URL is returned before this block, so a single-PUT session has no
      // remote object to clean. Likewise, a multipart session is safe to release if
      // CreateMultipartUpload was never attempted. Once creation may have happened,
      // require a known UploadId and a successful remote abort before releasing quota.
      try {
        await internalJson(env, `/uploads/${id}/abort-reserve`, { method: 'POST', body: '{}' });
        const cleanupSession = await getUpload(env, id);
        const uploadIdToAbort = createdMultipartUploadId ?? cleanupSession.multipartUploadId;
        if (!multipartCreateAttempted) {
          await internalJson(env, `/uploads/${id}/abort-commit`, { method: 'POST', body: '{}' });
        } else if (!uploadIdToAbort) {
          console.error('Multipart initialization cleanup is pending because R2 did not return an upload ID', id);
          // R2 lifecycle expiration is the only safe automatic cleanup for an upload
          // whose ID was lost to a network timeout. Keep the reservation for now.
        } else {
          const cleanupBucket = await getBucket(env, cleanupSession.bucketId);
          const { client: cleanupClient } = await accountClient(env, cleanupBucket.account_id, true);
          try { await abortMultipart(cleanupClient, cleanupBucket.name, cleanupSession.objectKey, uploadIdToAbort); }
          catch (cleanupError) { if (!isMissingMultipartUpload(cleanupError)) throw cleanupError; }
          await cleanupClient.send(new DeleteObjectCommand({ Bucket: cleanupBucket.name, Key: cleanupSession.objectKey }));
          await internalJson(env, `/uploads/${id}/abort-commit`, { method: 'POST', body: '{}' });
        }
      } catch (cleanupError) {
        console.error('Upload initialization cleanup is pending', id, cleanupError);
      }
      throw error;
    }
  }
  const uploadMatch = /^\/api\/uploads\/([0-9a-f-]{36})(?:\/(parts|complete|abort))?$/.exec(path);
  if (uploadMatch && method === 'GET' && uploadMatch[2] === undefined) return internalFetch(env, `/uploads/${requireUuid(uploadMatch[1])}`);
  if (uploadMatch && method === 'GET' && uploadMatch[2] === 'parts') {
    const id = requireUuid(uploadMatch[1]);
    const session = await getUpload(env, id);
    if (session.strategy !== 'multipart' || !session.multipartUploadId) return json({ parts: [] });
    const bucket = await getBucket(env, session.bucketId);
    const { client } = await accountClient(env, bucket.account_id);
    const parts = await listUploadedParts(client, bucket.name, session.objectKey, session.multipartUploadId);
    return json({ parts });
  }
  const signPartsMatch = /^\/api\/uploads\/([0-9a-f-]{36})\/parts\/sign$/.exec(path);
  if (signPartsMatch && method === 'POST') {
    const id = requireUuid(signPartsMatch[1]);
    const input = await readJson<{ partNumbers: number[] }>(request);
    const session = await getUpload(env, id);
    if (session.strategy !== 'multipart' || session.status !== 'uploading' || !session.multipartUploadId) throw new HttpError(409, 'Upload session is not an active multipart session.', 'UPLOAD_NOT_ACTIVE');
    if (!Array.isArray(input.partNumbers) || input.partNumbers.length < 1 || input.partNumbers.length > 100) throw new HttpError(400, 'Request between 1 and 100 part numbers per batch.', 'INVALID_PARTS');
    const unique = [...new Set(input.partNumbers)];
    if (unique.some((part) => !Number.isInteger(part) || part < 1 || part > session.partCount)) throw new HttpError(400, 'One or more part numbers are invalid.', 'INVALID_PARTS');
    const bucket = await getBucket(env, session.bucketId);
    const { client } = await accountClient(env, bucket.account_id);
    const ttl = integerEnv(env.UPLOAD_URL_TTL_SECONDS, 900);
    const parts = await Promise.all(unique.map(async (partNumber) => ({ partNumber, url: await signUploadPart(client, bucket.name, session.objectKey, session.multipartUploadId!, partNumber, ttl) })));
    return json({ parts, expiresIn: ttl });
  }
  if (uploadMatch && method === 'POST' && uploadMatch[2] === 'complete') {
    const id = requireUuid(uploadMatch[1]);
    const session = await getUpload(env, id);
    if (session.status === 'complete') return internalFetch(env, `/uploads/${id}/commit`, { method: 'POST', body: '{}' });
    if (session.status !== 'uploading' && session.status !== 'verifying') throw new HttpError(409, 'Upload session is not active.', 'UPLOAD_NOT_ACTIVE');
    const bucket = await getBucket(env, session.bucketId);
    const { client } = await accountClient(env, bucket.account_id);
    try {
      // Recover the case where R2 completed the object but the Worker died before the
      // SQLite catalog commit. A repeated CompleteMultipartUpload would now fail with
      // NoSuchUpload, so the committed object itself is checked first.
      try {
        const existingObject = await headObject(client, bucket.name, session.objectKey);
        if (existingObject.size !== session.sizeBytes) {
          throw new HttpError(409, 'An object already exists at the reserved upload key but its size does not match this session.', 'OBJECT_SIZE_MISMATCH');
        }
        await internalJson(env, `/uploads/${id}/complete-reserve`, { method: 'POST', body: '{}' });
        const recovered = await internalJson<{ file: unknown }>(env, `/uploads/${id}/commit`, { method: 'POST', body: JSON.stringify({ etag: existingObject.etag, checksum: existingObject.checksum }) });
        await audit(env, 'upload.completed', username, id, { sizeBytes: session.sizeBytes, strategy: session.strategy, recovered: true });
        return json(recovered);
      } catch (error) {
        const status = Number((error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode ?? 0);
        const name = String((error as { name?: string })?.name ?? '');
        if (status !== 404 && name !== 'NotFound' && name !== 'NoSuchKey') throw error;
      }
      if (session.strategy === 'multipart') {
        if (!session.multipartUploadId) throw new HttpError(409, 'Multipart upload is not initialized.', 'UPLOAD_NOT_READY');
        const actualParts = await listUploadedParts(client, bucket.name, session.objectKey, session.multipartUploadId);
        if (actualParts.length !== session.partCount) throw new HttpError(409, `Expected ${session.partCount} uploaded parts, found ${actualParts.length}.`, 'PARTS_INCOMPLETE');
        for (let index = 0; index < actualParts.length; index += 1) {
          const expectedPartNumber = index + 1;
          const part = actualParts[index];
          if (part.partNumber !== expectedPartNumber) throw new HttpError(409, `Part ${expectedPartNumber} is missing.`, 'PARTS_INCOMPLETE');
          const expectedSize = expectedPartNumber === session.partCount ? session.sizeBytes - session.partSize * (session.partCount - 1) : session.partSize;
          if (part.size !== expectedSize) throw new HttpError(409, `Part ${expectedPartNumber} has an unexpected size.`, 'PART_SIZE_MISMATCH');
        }
        await internalJson(env, `/uploads/${id}/complete-reserve`, { method: 'POST', body: '{}' });
        const etag = await completeMultipart(client, bucket.name, session.objectKey, session.multipartUploadId, actualParts.map((part) => ({ PartNumber: part.partNumber, ETag: part.etag })));
        const head = await headObject(client, bucket.name, session.objectKey);
        if (head.size !== session.sizeBytes) throw new HttpError(409, 'Completed object size does not match the requested file size.', 'OBJECT_SIZE_MISMATCH');
        const result = await internalJson(env, `/uploads/${id}/commit`, { method: 'POST', body: JSON.stringify({ etag: head.etag ?? etag, checksum: head.checksum }) });
        await audit(env, 'upload.completed', username, id, { sizeBytes: session.sizeBytes, strategy: session.strategy });
        return json(result);
      }
      const head = await headObject(client, bucket.name, session.objectKey);
      if (head.size !== session.sizeBytes) throw new HttpError(409, 'Uploaded object size does not match the requested file size.', 'OBJECT_SIZE_MISMATCH');
      const result = await internalJson(env, `/uploads/${id}/commit`, { method: 'POST', body: JSON.stringify({ etag: head.etag, checksum: head.checksum }) });
      await audit(env, 'upload.completed', username, id, { sizeBytes: session.sizeBytes, strategy: session.strategy });
      return json(result);
    } catch (error) {
      // Keep multipart sessions resumable for transient errors; only record the failure for diagnosis.
      await internalFetch(env, `/uploads/${id}/failed`, { method: 'POST', body: JSON.stringify({ error: error instanceof Error ? error.message : String(error) }) }).catch(() => undefined);
      throw error;
    }
  }
  if (uploadMatch && method === 'POST' && uploadMatch[2] === 'abort') {
    const id = requireUuid(uploadMatch[1]);
    await internalJson(env, `/uploads/${id}/abort-reserve`, { method: 'POST', body: '{}' });
    const session = await getUpload(env, id);
    if (session.status !== 'aborted') {
      const bucket = await getBucket(env, session.bucketId);
      const { client } = await accountClient(env, bucket.account_id, true);
      if (session.multipartUploadId) {
        try { await abortMultipart(client, bucket.name, session.objectKey, session.multipartUploadId); }
        catch (error) { if (!isMissingMultipartUpload(error)) throw error; }
      }
      // Also delete the object for single PUTs and for a multipart upload whose
      // CompleteMultipartUpload succeeded before the catalog commit was interrupted.
      await client.send(new DeleteObjectCommand({ Bucket: bucket.name, Key: session.objectKey }));
    }
    const result = await internalJson(env, `/uploads/${id}/abort-commit`, { method: 'POST', body: '{}' });
    await audit(env, 'upload.aborted', username, id);
    return json(result);
  }

  const trashFileMatch = /^\/api\/files\/([0-9a-f-]{36})\/trash$/.exec(path);
  if (trashFileMatch && method === 'POST') {
    const id = requireUuid(trashFileMatch[1]);
    const file = await internalJson<ManagedFile>(env, `/files/${id}`);
    const result = await internalJson(env, `/files/${id}/trash`, { method: 'POST', body: '{}' });
    await audit(env, file.isFolder ? 'folder.trashed' : 'file.trashed', username, id, { name: file.name, sizeBytes: file.sizeBytes });
    return json(result);
  }
  const restoreFileMatch = /^\/api\/files\/([0-9a-f-]{36})\/restore$/.exec(path);
  if (restoreFileMatch && method === 'POST') {
    const id = requireUuid(restoreFileMatch[1]);
    const file = await internalJson<ManagedFile>(env, `/files/${id}`);
    const result = await internalJson(env, `/files/${id}/restore`, { method: 'POST', body: '{}' });
    await audit(env, file.isFolder ? 'folder.restored' : 'file.restored', username, id, { name: file.name });
    return json(result);
  }
  const moveParentMatch = /^\/api\/files\/([0-9a-f-]{36})\/move-parent$/.exec(path);
  if (moveParentMatch && (method === 'POST' || method === 'PATCH')) {
    const id = requireUuid(moveParentMatch[1]);
    const file = await internalJson<ManagedFile>(env, `/files/${id}`);
    const input = await readJson<{ parentId?: string | null }>(request);
    const parentId = input.parentId ? requireUuid(input.parentId, 'parentId') : null;
    const result = await internalJson(env, `/files/${id}/move-parent`, { method: 'POST', body: JSON.stringify({ parentId }) });
    await audit(env, 'file.moved', username, id, { name: file.name, parentId });
    return json(result);
  }
  const permanentFileMatch = /^\/api\/files\/([0-9a-f-]{36})\/permanent$/.exec(path);
  if (permanentFileMatch && method === 'DELETE') {
    const id = requireUuid(permanentFileMatch[1]);
    const file = await internalJson<ManagedFile>(env, `/files/${id}`);
    // Stage live items internally for recursive cleanup and safe retries. This is part
    // of permanent deletion, not a separate user Trash action, so only audit the final result.
    if (file.deletedAt == null) await internalJson(env, `/files/${id}/trash`, { method: 'POST', body: '{}' });
    const tree = await internalJson<ManagedFile[]>(env, `/files/${id}/trash-tree`);
    const objectGroups = new Map<string, { bucketName: string; client: S3Client; keys: string[] }>();
    const bucketContexts = new Map<string, Promise<{ bucketName: string; client: S3Client }>>();
    for (const item of tree) {
      if (item.isFolder) continue;
      if (!item.bucketId || !item.objectKey) throw new HttpError(409, `文件“${item.name}”缺少 R2 对象位置，无法永久删除。`, 'FILE_LOCATION_MISSING');
      let contextPromise = bucketContexts.get(item.bucketId);
      if (!contextPromise) {
        contextPromise = (async () => {
          const bucket = await getBucket(env, item.bucketId!);
          const { client } = await accountClient(env, bucket.account_id);
          return { bucketName: bucket.name, client };
        })();
        bucketContexts.set(item.bucketId, contextPromise);
      }
      const context = await contextPromise;
      const group = objectGroups.get(item.bucketId) ?? { ...context, keys: [] };
      group.keys.push(item.objectKey);
      objectGroups.set(item.bucketId, group);
    }
    // Delete in bounded parallel batches. If a batch partially fails, leave the index in Trash;
    // DeleteObject is idempotent so the user can safely retry permanent deletion.
    for (const group of objectGroups.values()) {
      for (let offset = 0; offset < group.keys.length; offset += 12) {
        const results = await Promise.allSettled(group.keys.slice(offset, offset + 12).map((key) => group.client.send(new DeleteObjectCommand({ Bucket: group.bucketName, Key: key }))));
        const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
        if (failure) throw new HttpError(502, `R2 对象删除未全部成功。项目仍保留在回收站中，可以重试永久删除。${failure.reason instanceof Error ? ` 详情：${failure.reason.message}` : ''}`, 'R2_DELETE_FAILED');
      }
    }
    const result = await internalJson(env, `/files/${id}/permanent-commit`, { method: 'POST', body: '{}' });
    await audit(env, file.isFolder ? 'folder.permanently_deleted' : 'file.permanently_deleted', username, id, { name: file.name, sizeBytes: file.sizeBytes });
    return json(result);
  }

  const downloadMatch = /^\/api\/files\/([0-9a-f-]{36})\/download-url$/.exec(path);
  if (downloadMatch && method === 'POST') {
    const id = requireUuid(downloadMatch[1]);
    const file = await internalJson<ManagedFile>(env, `/files/${id}`);
    if (file.isFolder || file.status !== 'ready' || file.deletedAt != null || !file.bucketId || !file.objectKey) throw new HttpError(409, 'This item is not currently downloadable.', 'FILE_NOT_READY');
    const bucket = await getBucket(env, file.bucketId);
    const { client } = await accountClient(env, bucket.account_id);
    const ttl = integerEnv(env.DOWNLOAD_URL_TTL_SECONDS, 300);
    const downloadUrl = await presignGet(client, bucket.name, file.objectKey, ttl, contentDispositionFilename(file.name));
    await internalJson(env, '/transfer-events', { method: 'POST', body: JSON.stringify({ id: randomId(), type: 'download', fileId: file.id, fileName: file.name, status: 'started', sizeBytes: file.sizeBytes, createdAt: Date.now() }) });
    await audit(env, 'download.started', username, file.id, { name: file.name, sizeBytes: file.sizeBytes });
    return json({ url: downloadUrl, expiresIn: ttl });
  }
  const previewMatch = /^\/api\/files\/([0-9a-f-]{36})\/preview-url$/.exec(path);
  if (previewMatch && method === 'GET') {
    const id = requireUuid(previewMatch[1]);
    const file = await internalJson<ManagedFile>(env, `/files/${id}`);
    if (file.isFolder || file.status !== 'ready' || file.deletedAt != null || !file.bucketId || !file.objectKey) throw new HttpError(409, '该文件当前不可预览。', 'FILE_NOT_READY');
    const bucket = await getBucket(env, file.bucketId);
    const { client } = await accountClient(env, bucket.account_id);
    const ttl = integerEnv(env.DOWNLOAD_URL_TTL_SECONDS, 300);
    const encodedName = encodeURIComponent(file.name).replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
    const previewUrl = await presignGet(client, bucket.name, file.objectKey, ttl, `inline; filename*=UTF-8''${encodedName}`);
    return json({ url: previewUrl, expiresIn: ttl });
  }

  const fileMatch = /^\/api\/files\/([0-9a-f-]{36})$/.exec(path);
  if (fileMatch && method === 'DELETE') {
    const id = requireUuid(fileMatch[1]);
    const file = await internalJson<ManagedFile>(env, `/files/${id}`);
    const result = await internalJson(env, `/files/${id}/trash`, { method: 'POST', body: '{}' });
    await audit(env, file.isFolder ? 'folder.trashed' : 'file.trashed', username, id, { name: file.name, sizeBytes: file.sizeBytes });
    return json(result);
  }

  if (path === '/api/shares' && method === 'GET') {
    const rows = await internalJson<Array<Record<string, unknown> & { token_ciphertext?: string | null }>>(env, '/shares');
    const shares = await Promise.all(rows.map(async (row) => {
      let shareUrl: string | null = null;
      if (row.token_ciphertext) {
        try { shareUrl = `${resolveCorsOrigin(request, env)}/share/${await decryptJson<string>(row.token_ciphertext, env.ENCRYPTION_KEY)}`; } catch { shareUrl = null; }
      }
      const { token_ciphertext: _tokenCiphertext, ...safe } = row;
      return { ...safe, url: shareUrl };
    }));
    return json(shares);
  }
  if (path === '/api/shares' && method === 'POST') {
    const input = await readJson<{ fileId: string; password?: string; expiresAt?: number | null; maxDownloads?: number | null }>(request);
    const fileId = requireUuid(input.fileId, 'fileId');
    const token = randomToken(32);
    const password = input.password ? requireString(input.password, 'password', 1, 128) : null;
    const passwordData = password ? await hashPassword(password) : null;
    const id = randomId();
    const expiresAt = input.expiresAt == null ? null : requireInt(input.expiresAt, 'expiresAt', Date.now() + 1000, Number.MAX_SAFE_INTEGER);
    const maxDownloads = input.maxDownloads == null ? null : requireInt(input.maxDownloads, 'maxDownloads', 1, 1_000_000);
    const share = await internalJson(env, '/shares', { method: 'POST', body: JSON.stringify({
      id, fileId, tokenHash: await hashShareToken(token), tokenCiphertext: await encryptJson(token, env.ENCRYPTION_KEY), passwordSalt: passwordData?.salt ?? null, passwordHash: passwordData?.hash ?? null, expiresAt, maxDownloads,
    }) });
    await audit(env, 'share.created', username, id, { fileId, expiresAt, maxDownloads, passwordProtected: Boolean(password) });
    return json({ share, token, url: `${resolveCorsOrigin(request, env)}/share/${token}` }, { status: 201 });
  }
  const revokeShareMatch = /^\/api\/shares\/([0-9a-f-]{36})\/revoke$/.exec(path);
  if (revokeShareMatch && method === 'POST') {
    const id = requireUuid(revokeShareMatch[1]);
    const result = await internalJson(env, `/shares/${id}/revoke`, { method: 'POST', body: '{}' });
    await audit(env, 'share.revoked', username, id);
    return json(result);
  }

  if (path === '/api/jobs/history' && method === 'DELETE') {
    const response = await jobCoordinator(env).fetch(new Request('https://jobs.internal/internal/jobs/history', { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: '{}' }));
    const result = await response.json().catch(() => ({})) as { ok?: boolean; deleted?: number; ids?: string[]; error?: string };
    if (!response.ok) throw new HttpError(response.status, result.error ?? '无法清理后台任务记录。', 'JOB_HISTORY_DELETE_FAILED');
    for (const id of result.ids ?? []) {
      try { await internalJson(env, `/jobs/${id}`, { method: 'DELETE', body: '{}' }); }
      catch (error) { console.error('Catalog job history cleanup failed after queue cleanup', { id, error }); }
    }
    await audit(env, 'transfer.job_history_cleared', username, undefined, { deleted: result.deleted ?? 0 });
    return json({ ok: true, deleted: result.deleted ?? 0 });
  }
  const jobHistoryMatch = /^\/api\/jobs\/([0-9a-f-]{36})$/.exec(path);
  if (jobHistoryMatch && method === 'DELETE') {
    const id = requireUuid(jobHistoryMatch[1]);
    const response = await jobCoordinator(env).fetch(new Request(`https://jobs.internal/internal/jobs/${id}`, { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: '{}' }));
    const result = await response.json().catch(() => ({})) as { ok?: boolean; deleted?: number; id?: string; error?: string };
    if (!response.ok) throw new HttpError(response.status, result.error ?? '无法清理后台任务记录。', 'JOB_HISTORY_DELETE_FAILED');
    try { await internalJson(env, `/jobs/${id}`, { method: 'DELETE', body: '{}' }); }
    catch (error) { console.error('Catalog job history cleanup failed after queue cleanup', error); }
    await audit(env, 'transfer.job_record_deleted', username, id, { deleted: result.deleted ?? 0 });
    return json(result);
  }
  if (path === '/api/jobs' && method === 'GET') {
    const response = await jobCoordinator(env).fetch(new Request('https://jobs.internal/internal/jobs'));
    return new Response(response.body, { status: response.status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
  }
  const jobActionMatch = /^\/api\/jobs\/([0-9a-f-]{36})\/(retry|cancel)$/.exec(path);
  if (jobActionMatch && method === 'POST') {
    const id = requireUuid(jobActionMatch[1]);
    const response = await jobCoordinator(env).fetch(new Request(`https://jobs.internal/internal/jobs/${id}/${jobActionMatch[2]}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }));
    const text = await response.text();
    if (!response.ok) throw new HttpError(response.status, text || 'Job action failed.', 'JOB_ACTION_FAILED');
    return new Response(text, { headers: { 'content-type': 'application/json' } });
  }
  if (path === '/api/transfers' && method === 'POST') {
    const input = await readJson<{ fileId: string; targetBucketId: string }>(request);
    const fileId = requireUuid(input.fileId, 'fileId');
    const targetBucketId = requireUuid(input.targetBucketId, 'targetBucketId');
    const file = await internalJson<ManagedFile>(env, `/files/${fileId}`);
    if (file.isFolder || file.deletedAt != null || !file.bucketId || !file.objectKey || file.status !== 'ready') throw new HttpError(409, 'Only active, ready files can be migrated.', 'FILE_NOT_READY');
    try { planMigration(file.sizeBytes); } catch (error) { throw new HttpError(413, error instanceof Error ? error.message : 'File exceeds the safe cross-account migration limit.', 'MIGRATION_TOO_LARGE'); }
    const reserved = await internalJson<{ sourceBucketId: string; targetBucketId: string; sizeBytes: number }>(env, `/files/${fileId}/migration-reserve`, { method: 'POST', body: JSON.stringify({ targetBucketId }) });
    const id = randomId();
    const migrationPartSize = file.sizeBytes === 0 ? 32 * 1024 * 1024 : planMigration(file.sizeBytes).partSize;
    const total = Math.max(1, Math.ceil(file.sizeBytes / migrationPartSize));
    const payload = { fileId, targetBucketId, sourceBucketId: reserved.sourceBucketId, sourceKey: file.objectKey, sizeBytes: file.sizeBytes, partSize: migrationPartSize, stage: 'copying' };
    try {
      await internalJson(env, '/jobs', { method: 'POST', body: JSON.stringify({ id, type: 'move_file', payload, total }) });
      const response = await jobCoordinator(env).fetch(new Request('https://jobs.internal/internal/enqueue', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, type: 'move_file', payload, total }) }));
      if (!response.ok) throw new Error('Job coordinator refused the migration task.');
    } catch (error) {
      await internalFetch(env, `/files/${fileId}/migration-cancel`, { method: 'POST', body: JSON.stringify({ targetBucketId }) }).catch(() => undefined);
      throw error;
    }
    await audit(env, 'migration.created', username, id, { fileId, targetBucketId, sizeBytes: file.sizeBytes });
    return json({ id, status: 'queued', fileId, targetBucketId }, { status: 202 });
  }

  if (path === '/api/audit' && method === 'GET') return internalFetch(env, '/audit');
  throw new HttpError(404, 'API route not found.', 'NOT_FOUND');
}

function withSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set('x-content-type-options', 'nosniff');
  headers.set('referrer-policy', 'no-referrer');
  headers.set('x-frame-options', 'DENY');
  headers.set('permissions-policy', 'camera=(), microphone=(), geolocation=()');
  headers.set('content-security-policy', "default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; form-action 'self'; img-src 'self' data: blob: https://*.r2.cloudflarestorage.com; media-src 'self' blob: https://*.r2.cloudflarestorage.com; frame-src 'self' https://*.r2.cloudflarestorage.com; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; font-src 'self' data:");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    let response: Response;
    if (url.pathname.startsWith('/api/')) {
      try {
        response = await handleApi(request, env);
      } catch (error) {
        if (error instanceof HttpError) response = json({ error: error.message, code: error.code, details: error.details }, { status: error.status });
        else {
          const message = error instanceof Error ? error.message : String(error);
          console.error('Unhandled API error', { path: url.pathname, method: request.method, message });
          response = json({ error: 'The request could not be completed.', code: 'INTERNAL_ERROR' }, { status: 500 });
        }
      }
    } else {
      response = await env.ASSETS.fetch(request);
    }
    return withSecurityHeaders(response);
  },
};
