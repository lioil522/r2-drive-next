import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../../worker/index';
import type { Env } from '../../worker/types';
import { decryptJson, signSession } from '../../worker/crypto';
import { validateBucket, validateR2Credentials } from '../../worker/services/r2';
import { getR2UsagePeriod } from '../../worker/services/r2-usage';
import { createSqliteCatalog } from '../helpers/catalog';

vi.mock('../../worker/services/r2', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../worker/services/r2')>(),
  validateR2Credentials: vi.fn(),
  validateBucket: vi.fn(),
  clientForAccount: vi.fn(async () => ({})),
}));

const origin = 'https://drive.test';
const credentials = {
  name: '主账号', accountId: '0123456789abcdef0123456789abcdef',
  accessKeyId: 'r2-access-key', secretAccessKey: 'r2-secret-key',
};
const analyticsToken = 'read-only-analytics-token-123';
const providerBuckets = [{ name: 'my-bucket', createdAt: null }];
let db: DatabaseSync;
let catalog: ReturnType<typeof createSqliteCatalog>;
let env: Env;
let cookie: string;
const analyticsFetch = vi.fn();

beforeEach(async () => {
  db = new DatabaseSync(':memory:');
  catalog = createSqliteCatalog(db);
  env = {
    CATALOG: { idFromName: () => 'catalog', get: () => ({ fetch: (request: Request) => catalog.fetch(request) }) },
    ENCRYPTION_KEY: btoa('k'.repeat(32)), SESSION_SECRET: 's'.repeat(48), SETUP_TOKEN: 't'.repeat(32), APP_ORIGIN: origin,
  } as unknown as Env;
  await catalog.fetch(new Request(origin + '/internal/setup', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', salt: 'test-salt', passwordHash: 'test-hash' }),
  }));
  cookie = `r2drive_session=${await signSession('admin', env.SESSION_SECRET, 300, 0)}`;
  vi.mocked(validateR2Credentials).mockReset().mockResolvedValue({ buckets: providerBuckets });
  vi.mocked(validateBucket).mockReset().mockResolvedValue(undefined);
  analyticsFetch.mockReset().mockImplementation(async () => Response.json({ data: { viewer: { accounts: [{
    r2OperationsAdaptiveGroups: [
      { sum: { requests: 12 }, dimensions: { actionType: 'PutObject' } },
      { sum: { requests: 42 }, dimensions: { actionType: 'GetObject' } },
    ],
  }] } } }));
  vi.stubGlobal('fetch', analyticsFetch);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); db.close(); });

function request(path: string, body?: unknown) {
  return worker.fetch(new Request(origin + '/api' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { origin, cookie, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), env);
}
const connect = (extra: Record<string, unknown> = {}) => request('/accounts', { ...credentials, ...extra });

describe('connecting an R2 account with optional usage protection', () => {
  it('marks a mounted bucket missing when Cloudflare confirms it was deleted', async () => {
    const connected = await (await connect()).json() as { account: { id: string } };
    const bucketId = '22222222-2222-4222-8222-222222222222';
    db.prepare('INSERT INTO buckets(id,account_id,name,quota_bytes,created_at,scan_status) VALUES(?,?,?,?,?,?)')
      .run(bucketId, connected.account.id, 'deleted-bucket', 1000, 1, 'ready');
    vi.mocked(validateBucket).mockRejectedValueOnce(Object.assign(new Error('The specified bucket does not exist.'), { name: 'NoSuchBucket', $metadata: { httpStatusCode: 404 } }));

    const response = await request(`/accounts/${connected.account.id}/buckets/verify`, {});
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ checked: 1, missing: [{ id: bucketId, name: 'deleted-bucket' }], errors: [] });
    expect(db.prepare('SELECT scan_status FROM buckets WHERE id=?').get(bucketId)).toEqual({ scan_status: 'missing' });
  });

  it('preserves the original connection flow without an Analytics token', async () => {
    const response = await connect();
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      account: { usageTokenConfigured: false, usageCycleDay: 1 }, providerBuckets,
    });
    expect(analyticsFetch).not.toHaveBeenCalled();
    expect(db.prepare('SELECT analytics_token_ciphertext,usage_cycle_day FROM accounts').get()).toEqual({
      analytics_token_ciphertext: null, usage_cycle_day: 1,
    });
    expect(db.prepare('SELECT * FROM r2_usage_snapshots').all()).toHaveLength(0);
  });

  it('validates and encrypts the token, persisting the cycle and usage before returning success', async () => {
    const response = await connect({ analyticsToken: `  ${analyticsToken}  `, usageCycleDay: 8 });
    expect(response.status).toBe(201);
    const result = await response.json() as { account: { id: string; usageTokenConfigured: boolean; usageCycleDay: number } };
    expect(result).toMatchObject({ account: { usageTokenConfigured: true, usageCycleDay: 8 }, providerBuckets });
    const row = db.prepare('SELECT analytics_token_ciphertext,credentials_ciphertext FROM accounts').get()!;
    expect(await decryptJson(row.analytics_token_ciphertext as string, env.ENCRYPTION_KEY)).toBe(analyticsToken);
    expect(await decryptJson(row.credentials_ciphertext as string, env.ENCRYPTION_KEY)).toEqual({
      accountId: credentials.accountId, accessKeyId: credentials.accessKeyId, secretAccessKey: credentials.secretAccessKey,
    });
    const usage = await (await request(`/accounts/${result.account.id}/usage`)).json();
    expect(usage).toMatchObject({
      tokenConfigured: true, guardEnabled: true, cycleDay: 8, locked: false,
      effectiveClassARequests: 12, effectiveClassBRequests: 42,
      snapshot: { periodStart: getR2UsagePeriod(Date.now(), 8).key, classARequests: 12, classBRequests: 42 },
    });
    expect(analyticsFetch.mock.calls[0][1].headers.authorization).toBe(`Bearer ${analyticsToken}`);
    expect(JSON.parse(analyticsFetch.mock.calls[0][1].body).variables.accountTag).toBe(credentials.accountId);
    const publicData = JSON.stringify([result, usage, await (await request('/accounts')).json(), db.prepare('SELECT * FROM audit_events').all()]);
    for (const secret of [analyticsToken, credentials.accessKeyId, credentials.secretAccessKey]) expect(publicData).not.toContain(secret);
    expect(JSON.stringify(row)).not.toContain(analyticsToken);
  });

  it('treats a blank token as opting out and still saves the selected cycle day', async () => {
    const response = await connect({ analyticsToken: '   ', usageCycleDay: 31 });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ account: { usageTokenConfigured: false, usageCycleDay: 31 } });
    expect(analyticsFetch).not.toHaveBeenCalled();
  });

  it('rejects invalid cycle days and token types before contacting R2', async () => {
    for (const extra of [
      { usageCycleDay: 0 }, { usageCycleDay: 32 }, { usageCycleDay: 1.5 }, { usageCycleDay: '8' },
      { analyticsToken: 123 }, { analyticsToken: 'x'.repeat(4097) },
    ]) {
      const response = await connect(extra);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ code: 'VALIDATION_ERROR' });
    }
    expect(validateR2Credentials).not.toHaveBeenCalled();
    expect(analyticsFetch).not.toHaveBeenCalled();
    expect(db.prepare('SELECT * FROM accounts').all()).toHaveLength(0);
  });

  it('does not create an account on an Analytics error and allows retrying with a corrected token', async () => {
    analyticsFetch.mockImplementationOnce(async () => Response.json({ errors: [{ message: 'Permission denied' }] }));
    const response = await connect({ analyticsToken, usageCycleDay: 8 });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'R2_ANALYTICS_TOKEN_INVALID', error: expect.stringContaining('无法启用用量保护') });
    expect(db.prepare('SELECT * FROM accounts').all()).toHaveLength(0);
    expect(db.prepare('SELECT * FROM r2_usage_snapshots').all()).toHaveLength(0);
    expect((await connect({ analyticsToken, usageCycleDay: 8 })).status).toBe(201);
  });

  it('rolls back the account and token if saving the initial usage snapshot fails', async () => {
    db.exec("CREATE TRIGGER fail_snapshot BEFORE INSERT ON r2_usage_snapshots BEGIN SELECT RAISE(ABORT, 'snapshot failure'); END");
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await connect({ analyticsToken, usageCycleDay: 8 })).status).toBe(500);
    expect(db.prepare('SELECT * FROM accounts').all()).toHaveLength(0);
    expect(db.prepare('SELECT * FROM r2_usage_snapshots').all()).toHaveLength(0);
    db.exec('DROP TRIGGER fail_snapshot');
    expect((await connect({ analyticsToken, usageCycleDay: 8 })).status).toBe(201);
  });

  it('rejects an already connected account without repeating credential or Analytics requests', async () => {
    expect((await connect({ analyticsToken })).status).toBe(201);
    vi.mocked(validateR2Credentials).mockClear();
    analyticsFetch.mockClear();
    const response = await connect({ analyticsToken });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'ACCOUNT_EXISTS' });
    expect(validateR2Credentials).not.toHaveBeenCalled();
    expect(analyticsFetch).not.toHaveBeenCalled();
  });
});
