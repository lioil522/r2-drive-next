import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../../worker/index';
import type { Env } from '../../worker/types';
import { base64UrlEncode, hashPassword, signSession, verifyPassword, verifySession } from '../../worker/crypto';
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
