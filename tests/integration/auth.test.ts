import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../../worker/index';
import type { Env } from '../../worker/types';
import { base64UrlEncode, hashPassword, sha256Hex, signSession, verifyPassword, verifySession } from '../../worker/crypto';
import { createSqliteCatalog } from '../helpers/catalog';
import { enforceWorkersPbkdf2Limit } from '../helpers/web-crypto';

const origin = 'https://drive.test';
const oldPassword = 'old-password-123';
const newPassword = 'new-password-456';
let directory: string;
let db: DatabaseSync;
let catalog: ReturnType<typeof createSqliteCatalog>;
let env: Env;
let initialPassword: Awaited<ReturnType<typeof hashPassword>>;

beforeAll(async () => { initialPassword = await hashPassword(oldPassword); });
beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'r2-auth-'));
  db = new DatabaseSync(join(directory, 'catalog.sqlite'));
  catalog = createSqliteCatalog(db);
  env = {
    CATALOG: { idFromName: () => 'catalog', get: () => ({ fetch: (request: Request) => catalog.fetch(request) }) },
    ENCRYPTION_KEY: btoa('k'.repeat(32)), SESSION_SECRET: 's'.repeat(48), SETUP_TOKEN: 't'.repeat(32), APP_ORIGIN: origin,
  } as unknown as Env;
  const response = await catalog.fetch(new Request(origin + '/internal/setup', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', salt: initialPassword.salt, passwordHash: initialPassword.hash }),
  }));
  expect(response.status).toBe(201);
});
afterEach(() => { vi.restoreAllMocks(); db.close(); rmSync(directory, { recursive: true, force: true }); });

function request(path: string, { method = 'GET', body, cookie, headers = {} }: { method?: string; body?: unknown; cookie?: string; headers?: Record<string, string> } = {}) {
  return worker.fetch(new Request(origin + '/api' + path, {
    method, headers: { origin, 'content-type': 'application/json', 'cf-connecting-ip': '192.0.2.1', ...(cookie ? { cookie } : {}), ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }), env);
}
const cookieOf = (response: Response) => response.headers.get('set-cookie')!.split(';')[0];
const change = (cookie: string, body: unknown) => request('/auth/credentials', { method: 'PATCH', cookie, body });
const login = (username = 'admin', password = oldPassword) => request('/auth/login', { method: 'POST', body: { username, password } });
const settings = () => db.prepare('SELECT * FROM settings ORDER BY key').all();

describe('administrator credential updates through the Worker API', () => {
  it('renames the administrator, refreshes the secure cookie and persists across restart', async () => {
    const cookie = cookieOf(await login());
    const beforeHash = db.prepare("SELECT value FROM settings WHERE key='admin_hash'").get();
    const response = await change(cookie, { username: 'new.admin', currentPassword: oldPassword });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ user: { username: 'new.admin' } });
    expect(response.headers.get('set-cookie')).toContain('HttpOnly; SameSite=Strict; Max-Age=43200; Secure');
    const newCookie = cookieOf(response);
    expect(await (await request('/auth/me', { cookie: newCookie })).json()).toEqual({ user: { username: 'new.admin' } });
    expect((await request('/auth/me', { cookie })).status).toBe(401);
    expect((await login()).status).toBe(401);
    expect((await login('new.admin')).status).toBe(200);
    expect(db.prepare("SELECT value FROM settings WHERE key='admin_hash'").get()).toEqual(beforeHash);
    db.close(); db = new DatabaseSync(join(directory, 'catalog.sqlite')); catalog = createSqliteCatalog(db);
    expect((await request('/auth/me', { cookie: newCookie })).status).toBe(200);
    expect((await request('/files', { cookie })).status).toBe(401);
    expect((await request('/files', { cookie: newCookie })).status).toBe(200);
  });

  it('changes only the password, invalidating other same-username sessions and keeping secrets out of audit', async () => {
    const cookie = cookieOf(await login());
    const otherCookie = cookieOf(await login());
    const response = await change(cookie, { currentPassword: oldPassword, newPassword });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ user: { username: 'admin' } });
    expect((await request('/auth/me', { cookie: cookieOf(response) })).status).toBe(200);
    for (const old of [cookie, otherCookie]) expect((await request('/files', { cookie: old })).status).toBe(401);
    expect((await login()).status).toBe(401);
    expect((await login('admin', newPassword)).status).toBe(200);
    const salt = db.prepare("SELECT value FROM settings WHERE key='admin_salt'").get()!.value as string;
    const hash = db.prepare("SELECT value FROM settings WHERE key='admin_hash'").get()!.value as string;
    expect(salt).not.toBe(initialPassword.salt);
    expect(await verifyPassword(newPassword, salt, hash)).toBe(true);
    const events = db.prepare("SELECT actor,details FROM audit_events WHERE event_type='auth.credentials_updated'").all();
    expect(events).toEqual([{ actor: 'admin', details: JSON.stringify({ previousUsername: 'admin', username: 'admin', passwordChanged: true }) }]);
    const audit = JSON.stringify(db.prepare('SELECT * FROM audit_events').all());
    for (const secret of [oldPassword, newPassword, salt, hash]) expect(audit).not.toContain(secret);
  });

  it('supports changing both fields and rejects stale concurrent updates atomically', async () => {
    const cookie = cookieOf(await login());
    const responses = await Promise.all([
      change(cookie, { username: 'first-admin', currentPassword: oldPassword, newPassword }),
      change(cookie, { username: 'second-admin', currentPassword: oldPassword, newPassword: 'second-password-789' }),
    ]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    const winner = responses.findIndex((response) => response.status === 200);
    const username = winner === 0 ? 'first-admin' : 'second-admin';
    expect((await login(username, winner === 0 ? newPassword : 'second-password-789')).status).toBe(200);
    expect((await request('/auth/me', { cookie: cookieOf(responses[winner]) })).status).toBe(200);
    expect(db.prepare("SELECT value FROM settings WHERE key='admin_session_version'").get()?.value).toBe('1');
    expect(db.prepare("SELECT * FROM audit_events WHERE event_type='auth.credentials_updated'").all()).toHaveLength(1);
  });

  it('requires a session, a safe origin, valid fields and the correct current password', async () => {
    const cookie = cookieOf(await login());
    const body = { username: 'new-admin', currentPassword: oldPassword, newPassword };
    const before = settings();
    expect((await change('', body)).status).toBe(401);
    expect((await request('/auth/credentials', { method: 'PATCH', cookie, body, headers: { origin: 'https://other.test' } })).status).toBe(403);
    for (const invalid of [
      { ...body, username: 'ab' }, { ...body, username: 'a'.repeat(65) }, { ...body, username: 'bad name' },
      { ...body, currentPassword: '' }, { ...body, newPassword: 'too-short' }, { ...body, newPassword: 'x'.repeat(257) },
      { ...body, newPassword: 123 }, { username: 'admin', currentPassword: oldPassword, newPassword: '' },
    ]) expect((await change(cookie, invalid)).status).toBe(400);
    const wrong = await change(cookie, { ...body, currentPassword: 'wrong-password' });
    expect(wrong.status).toBe(403);
    expect(await wrong.json()).toMatchObject({ code: 'INVALID_CURRENT_PASSWORD' });
    expect(settings()).toEqual(before);
    expect((await request('/auth/me', { cookie })).status).toBe(200);
  });

  it('atomically caps concurrent failed login attempts before password verification', async () => {
    // All requests use the same client address and start together. Admission is reserved
    // atomically in the Catalog before PBKDF2, so only eight requests can verify at once.
    const responses = await Promise.all(Array.from({ length: 16 }, () => login('admin', 'wrong-password')));
    const statuses = responses.map((response) => response.status);
    expect(statuses.filter((status) => status === 401)).toHaveLength(8);
    expect(statuses.filter((status) => status === 429)).toHaveLength(8);
    expect((await login('admin', 'wrong-password')).status).toBe(429);
    const row = db.prepare('SELECT failures,in_flight,blocked_until FROM auth_attempts').get() as { failures: number; in_flight: number; blocked_until: number };
    expect(row.failures).toBe(8);
    expect(row.in_flight).toBe(0);
    expect(row.blocked_until).toBeGreaterThan(Date.now());
  });

  it('reserves and releases slots for successful logins without leaking in_flight', async () => {
    // Eight concurrent correct-password logins each reserve a slot, verify, then release
    // it via /auth/rate/success. The failures counter must reset and in_flight must return to 0.
    const responses = await Promise.all(Array.from({ length: 8 }, () => login('admin', oldPassword)));
    expect(responses.map((response) => response.status)).toEqual(Array(8).fill(200));
    const row = db.prepare('SELECT failures,in_flight,blocked_until FROM auth_attempts').get() as { failures: number; in_flight: number; blocked_until: number } | undefined;
    expect(row).toBeUndefined();
    // A subsequent login still works and is not throttled by the burst.
    expect((await login('admin', oldPassword)).status).toBe(200);
  });

  it('releases the reserved slot when password verification throws unexpectedly', async () => {
    // Simulate a failure after the slot is reserved but before verification completes:
    // the /auth/record lookup throws, so the Worker's finally block must release the slot.
    const originalFetch = (env.CATALOG as { get: (id: unknown) => { fetch: (r: Request) => Promise<Response> } }).get('catalog').fetch;
    let failed = false;
    (env.CATALOG as { get: (id: unknown) => { fetch: (r: Request) => Promise<Response> } }).get = () => ({
      fetch: async (request: Request) => {
        if (request.url.includes('/auth/record') && !failed) {
          failed = true;
          throw new Error('catalog lookup failure');
        }
        return originalFetch(request);
      },
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const response = await login('admin', 'wrong-password');
    expect(response.status).toBe(500);
    const row = db.prepare('SELECT failures,in_flight FROM auth_attempts').get() as { failures: number; in_flight: number };
    // The reservation was released and no failure was recorded because verification never ran.
    expect(row.in_flight).toBe(0);
    expect(row.failures).toBe(0);
    // Restore the catalog and confirm the client is not permanently locked out.
    (env.CATALOG as { get: (id: unknown) => { fetch: (r: Request) => Promise<Response> } }).get = () => ({ fetch: originalFetch });
    expect((await login('admin', oldPassword)).status).toBe(200);
  });

  it('does not clear an active lockout just because the original failure window expired', async () => {
    const clientKey = await sha256Hex('192.0.2.1');
    const blockedUntil = Date.now() + 5 * 60_000;
    db.prepare('INSERT INTO auth_attempts(client_key,failures,window_start,blocked_until,in_flight) VALUES(?,?,?,?,?)')
      .run(clientKey, 8, Date.now() - 16 * 60_000, blockedUntil, 0);

    const response = await login('admin', 'wrong-password');
    expect(response.status).toBe(429);
    const row = db.prepare('SELECT failures,blocked_until,in_flight FROM auth_attempts WHERE client_key=?').get(clientKey) as { failures: number; blocked_until: number; in_flight: number };
    expect(row.failures).toBe(8);
    expect(row.blocked_until).toBe(blockedUntil);
    expect(row.in_flight).toBe(0);
  });

  it('rate limits repeated incorrect current passwords', async () => {
    const cookie = cookieOf(await login());
    for (let attempt = 0; attempt < 8; attempt++) {
      expect((await change(cookie, { username: 'renamed', currentPassword: 'wrong' })).status).toBe(403);
    }
    expect((await change(cookie, { username: 'renamed', currentPassword: oldPassword })).status).toBe(429);
    expect(db.prepare("SELECT value FROM settings WHERE key='admin_username'").get()?.value).toBe('admin');
  });

  it('rolls back credentials and session invalidation if the audit transaction fails', async () => {
    const cookie = cookieOf(await login());
    const before = settings();
    db.exec("CREATE TRIGGER fail_audit BEFORE INSERT ON audit_events WHEN NEW.event_type='auth.credentials_updated' BEGIN SELECT RAISE(ABORT, 'audit failure'); END");
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const response = await change(cookie, { username: 'renamed', currentPassword: oldPassword, newPassword });
    expect(response.status).toBe(500);
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(settings()).toEqual(before);
    expect((await request('/auth/me', { cookie })).status).toBe(200);
    db.exec('DROP TRIGGER fail_audit');
    expect((await change(cookie, { username: 'renamed', currentPassword: oldPassword, newPassword })).status).toBe(200);
  });

  it('accepts pre-upgrade cookies until credentials change, then rejects even a renamed-back account', async () => {
    // Build the old payload with no version field, rather than using the new signer.
    const payload = base64UrlEncode(JSON.stringify({ sub: 'admin', exp: Math.floor(Date.now() / 1000) + 300, nonce: 'legacy' }));
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.SESSION_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload)));
    const cookie = `r2drive_session=${payload}.${base64UrlEncode(signature)}`;
    expect((await request('/auth/me', { cookie })).status).toBe(200);
    const renamed = await change(cookie, { username: 'renamed', currentPassword: oldPassword });
    expect(renamed.status).toBe(200);
    const reverted = await change(cookieOf(renamed), { username: 'admin', currentPassword: oldPassword });
    expect(reverted.status).toBe(200);
    expect((await request('/auth/me', { cookie })).status).toBe(401);
    expect((await request('/auth/me', { cookie: cookieOf(reverted) })).status).toBe(200);
    const token = await signSession('admin', env.SESSION_SECRET, 300, 2);
    expect(await verifySession(token, env.SESSION_SECRET)).toMatchObject({ username: 'admin', sessionVersion: 2 });
    expect(await verifySession(token + '.extra', env.SESSION_SECRET)).toBeNull();
  });

  it('supports setup, login and password updates under the production PBKDF2 limit', async () => {
    enforceWorkersPbkdf2Limit();
    db.exec("DELETE FROM settings WHERE key LIKE 'admin_%' OR key='initialized_at'");
    const response = await request('/setup', { method: 'POST', body: { token: env.SETUP_TOKEN, username: 'first-admin', password: oldPassword } });
    expect(response.status).toBe(201);
    expect((await request('/auth/me', { cookie: cookieOf(response) })).status).toBe(200);
    expect((await login('first-admin')).status).toBe(200);
    expect((await change(cookieOf(response), { username: 'first-admin', currentPassword: oldPassword, newPassword })).status).toBe(200);
    expect((await request('/auth/me', { cookie: cookieOf(response) })).status).toBe(401);
    expect((await login('first-admin')).status).toBe(401);
    expect((await login('first-admin', newPassword)).status).toBe(200);
  });

  it('reports invalid APP_ORIGIN without initializing and allows setup after correcting it', async () => {
    db.exec("DELETE FROM settings WHERE key LIKE 'admin_%' OR key='initialized_at'");
    const body = { token: env.SETUP_TOKEN, username: 'first-admin', password: oldPassword };
    for (const invalid of ['drive.test', '"https://drive.test"', 'APP_ORIGIN=https://drive.test', 'ftp://drive.test', 'null', 'https://user:password@drive.test']) {
      env.APP_ORIGIN = invalid;
      const response = await request('/setup', { method: 'POST', body });
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ code: 'INVALID_APP_ORIGIN', error: expect.stringContaining('APP_ORIGIN') });
      expect(response.headers.get('set-cookie')).toBeNull();
      expect(await (await request('/setup/status')).json()).toEqual({ configured: false });
    }
    env.APP_ORIGIN = `  ${origin}/  `;
    const forbidden = await request('/setup', { method: 'POST', body, headers: { origin: 'https://other.test' } });
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toMatchObject({ code: 'ORIGIN_NOT_ALLOWED' });
    expect(await (await request('/setup/status')).json()).toEqual({ configured: false });
    const response = await request('/setup', { method: 'POST', body });
    expect(response.status).toBe(201);
    expect((await request('/auth/me', { cookie: cookieOf(response) })).status).toBe(200);
  });
});

describe('trusted client IP resolution for login rate limiting', () => {
  // These requests build the Request directly so we can omit or set the IP headers precisely,
  // rather than relying on the shared `request` helper which always injects `cf-connecting-ip`.
  const attempt = (ipHeaders: Record<string, string>, password = 'wrong-password') => worker.fetch(new Request(origin + '/api/auth/login', {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json', ...ipHeaders },
    body: JSON.stringify({ username: 'admin', password }),
  }), env);

  const clientKeyOf = () => db.prepare('SELECT client_key FROM auth_attempts').get() as { client_key: string } | undefined;
  const clearAttempts = () => db.exec('DELETE FROM auth_attempts');
  const failuresOf = () => (db.prepare('SELECT failures FROM auth_attempts').get() as { failures: number } | undefined)?.failures;

  // By default env.APP_RUNTIME_ENV is unset, which is treated as production (fail-closed).
  it('prefers a valid CF-Connecting-IP and ignores a client-supplied X-Forwarded-For', async () => {
    await attempt({ 'cf-connecting-ip': '203.0.113.7', 'x-forwarded-for': '6.6.6.6' });
    expect(clientKeyOf()?.client_key).toBe(await sha256Hex('203.0.113.7'));
  });

  it('rejects a missing CF-Connecting-IP with a single X-Forwarded-For before password verification', async () => {
    clearAttempts();
    const response = await attempt({ 'x-forwarded-for': '198.51.100.9' });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: 'TRUSTED_CLIENT_IP_UNAVAILABLE' });
    // No rate-limit row was written, so the expensive PBKDF2 path never ran.
    expect(clientKeyOf()).toBeUndefined();
  });

  it('rejects a missing CF-Connecting-IP with a multi-value X-Forwarded-For', async () => {
    clearAttempts();
    const response = await attempt({ 'x-forwarded-for': '198.51.100.9, 10.0.0.1, 203.0.113.5' });
    expect(response.status).toBe(503);
    expect(clientKeyOf()).toBeUndefined();
  });

  it('rejects a request missing both IP headers', async () => {
    clearAttempts();
    const response = await attempt({});
    expect(response.status).toBe(503);
    expect(clientKeyOf()).toBeUndefined();
  });

  it('rejects a malformed CF-Connecting-IP instead of trusting it', async () => {
    clearAttempts();
    for (const invalid of ['not-an-ip', '999.999.999.999', '1.2.3', '1.2.3.4:443', '[::1]']) {
      const response = await attempt({ 'cf-connecting-ip': invalid });
      expect(response.status).toBe(503);
    }
    expect(clientKeyOf()).toBeUndefined();
  });

  it('does not permit forging X-Forwarded-For to obtain a fresh rate-limit identity', async () => {
    // Previously each forged value produced a distinct key and bypassed the ceiling. Now every
    // request without a valid CF-Connecting-IP fails closed, so no identity is ever created.
    clearAttempts();
    for (const forged of ['198.51.100.9', '198.51.100.10', '198.51.100.11', '198.51.100.12']) {
      const response = await attempt({ 'x-forwarded-for': forged });
      expect(response.status).toBe(503);
    }
    expect(db.prepare('SELECT COUNT(*) AS n FROM auth_attempts').get()).toEqual({ n: 0 });
  });

  it('falls back to X-Forwarded-For only in the explicit development environment', async () => {
    env.APP_RUNTIME_ENV = 'development';
    try {
      clearAttempts();
      await attempt({ 'x-forwarded-for': '198.51.100.9' });
      expect(clientKeyOf()?.client_key).toBe(await sha256Hex('198.51.100.9'));
    } finally {
      delete env.APP_RUNTIME_ENV;
    }
  });

  it('treats an unknown APP_RUNTIME_ENV value as production (fail-closed)', async () => {
    env.APP_RUNTIME_ENV = 'staging';
    try {
      clearAttempts();
      const response = await attempt({ 'x-forwarded-for': '198.51.100.9' });
      expect(response.status).toBe(503);
      expect(clientKeyOf()).toBeUndefined();
    } finally {
      delete env.APP_RUNTIME_ENV;
    }
  });

  it('applies the same fail-closed rule to the credential-change route', async () => {
    const cookie = cookieOf(await login());
    clearAttempts();
    // Build directly to omit cf-connecting-ip, which the shared request helper injects by default.
    const direct = await worker.fetch(new Request(origin + '/api/auth/credentials', {
      method: 'PATCH',
      headers: { origin, 'content-type': 'application/json', cookie, 'x-forwarded-for': '198.51.100.9' },
      body: JSON.stringify({ currentPassword: oldPassword, newPassword }),
    }), env);
    expect(direct.status).toBe(503);
    expect(await direct.json()).toMatchObject({ code: 'TRUSTED_CLIENT_IP_UNAVAILABLE' });
    // No rate-limit row was written for this route either.
    expect(clientKeyOf()).toBeUndefined();
  });
});
