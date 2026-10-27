import { DatabaseSync } from 'node:sqlite';
import { GetBucketCorsCommand, ListBucketsCommand, PutBucketCorsCommand } from '@aws-sdk/client-s3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../../worker/index';
import type { Env } from '../../worker/types';
import { signSession } from '../../worker/crypto';
import { clientForAccount } from '../../worker/services/r2';
import { createSqliteCatalog } from '../helpers/catalog';

vi.mock('../../worker/services/r2', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../worker/services/r2')>(),
  clientForAccount: vi.fn(),
}));

const origin = 'https://drive.test';
const attackerOrigin = 'https://attacker.invalid';
const accountId = '11111111-1111-4111-8111-111111111111';
const bucketId = '22222222-2222-4222-8222-222222222222';
let db: DatabaseSync;
let catalog: ReturnType<typeof createSqliteCatalog>;
let env: Env;
let cookie: string;
let corsConfigs: Map<string, { CORSRules?: Array<Record<string, unknown>> }>;
let send: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  db = new DatabaseSync(':memory:');
  catalog = createSqliteCatalog(db);
  corsConfigs = new Map();
  send = vi.fn(async (command: unknown) => {
    if (command instanceof GetBucketCorsCommand) {
      const bucketName = command.input.Bucket!;
      const config = corsConfigs.get(bucketName);
      if (config) return { CORSRules: config.CORSRules as never };
      throw Object.assign(new Error('CORS is not configured yet'), { name: 'NoSuchCORSConfiguration' });
    }
    if (command instanceof PutBucketCorsCommand) {
      corsConfigs.set(command.input.Bucket!, command.input.CORSConfiguration as never);
      return {};
    }
    if (command instanceof ListBucketsCommand) return { Buckets: [] };
    // The other operations exercised in these tests are CreateBucket and HeadBucket.
    return {};
  });
  env = {
    CATALOG: { idFromName: () => 'catalog', get: () => ({ fetch: (request: Request) => catalog.fetch(request) }) },
    JOBS: { idFromName: () => 'jobs', get: () => ({ fetch: async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } }) }) },
    ENCRYPTION_KEY: btoa('k'.repeat(32)), SESSION_SECRET: 's'.repeat(48), SETUP_TOKEN: 't'.repeat(32), APP_ORIGIN: origin,
  } as unknown as Env;
  await catalog.fetch(new Request(origin + '/internal/setup', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', salt: 'test-salt', passwordHash: 'test-hash' }),
  }));
  cookie = `r2drive_session=${await signSession('admin', env.SESSION_SECRET, 300, 0)}`;
  db.prepare('INSERT INTO accounts(id,name,account_id,credentials_ciphertext,created_at,status) VALUES(?,?,?,?,?,?)')
    .run(accountId, 'test account', '0123456789abcdef0123456789abcdef', 'ciphertext', 1, 'healthy');
  db.prepare('INSERT INTO buckets(id,account_id,name,quota_bytes,used_bytes,created_at,scan_status) VALUES(?,?,?,?,?,?,?)')
    .run(bucketId, accountId, 'my-bucket', 10000, 0, 1, 'ready');

  vi.mocked(clientForAccount).mockReset().mockResolvedValue({ send } as never);
});

afterEach(() => { vi.restoreAllMocks(); db.close(); });

function request(path: string, method: string, requestOrigin: string | undefined, body?: unknown) {
  const headers: Record<string, string> = { cookie, 'content-type': 'application/json' };
  if (requestOrigin) headers.origin = requestOrigin;
  return worker.fetch(new Request(origin + '/api' + path, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), env);
}

const corsMutationPaths: Array<[string, unknown, string]> = [
  [`/accounts/${accountId}/remote-buckets`, { name: 'new-bucket' }, 'new-bucket'],
  ['/buckets', { accountId, name: 'attach-bucket', quotaBytes: 10000 }, 'attach-bucket'],
  [`/buckets/${bucketId}/cors`, undefined, 'my-bucket'],
];

describe('Worker-level Origin checks for every R2 CORS mutation route', () => {
  it.each([origin, undefined])('rejects an untrusted Origin before side effects when APP_ORIGIN is %s', async (configuredOrigin) => {
    env.APP_ORIGIN = configuredOrigin;
    for (const [path, body] of corsMutationPaths) {
      const response = await request(path, 'POST', attackerOrigin, body);
      expect(response.status, path).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'ORIGIN_NOT_ALLOWED' });
    }
    expect(clientForAccount).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(corsConfigs.size).toBe(0);
  });

  it.each(corsMutationPaths)('allows the configured app origin to write CORS for route %s', async (path, body, bucketName) => {
    const response = await request(path, 'POST', origin, body);
    expect([200, 201]).toContain(response.status);
    const config = corsConfigs.get(bucketName);
    expect(config).toBeDefined();
    expect(config?.CORSRules?.[0]).toMatchObject({
      ID: 'r2-drive-next-auto',
      AllowedOrigins: [origin],
      AllowedMethods: expect.arrayContaining(['GET', 'HEAD', 'PUT']),
    });
    expect(send.mock.calls.some(([command]) => command instanceof PutBucketCorsCommand)).toBe(true);
  });

  it('attaches the Worker security headers to API responses', async () => {
    const response = await request('/health', 'GET', origin);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
  });
});
