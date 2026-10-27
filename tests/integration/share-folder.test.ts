import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../../worker/index';
import type { Env } from '../../worker/types';
import { signSession } from '../../worker/crypto';
import { clientForAccount, createR2Client } from '../../worker/services/r2';
import { createSqliteCatalog } from '../helpers/catalog';

vi.mock('../../worker/services/r2', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../worker/services/r2')>(),
  clientForAccount: vi.fn(),
}));

const origin = 'https://drive.test';
const accountId = '11111111-1111-4111-8111-111111111111';
const bucketId = '22222222-2222-4222-8222-222222222222';
const folderId = '33333333-3333-4333-8333-333333333333';
const subFolderId = '44444444-4444-4444-8444-444444444444';
const siblingFolderId = '55555555-5555-4555-8555-555555555555';
const innerFileId = '66666666-6666-4666-8666-666666666666';
const nestedFileId = '77777777-7777-4777-8777-777777777777';
const outsideFileId = '88888888-8888-4888-8888-888888888888';

let db: DatabaseSync;
let env: Env;
let cookie: string;

beforeEach(async () => {
  db = new DatabaseSync(':memory:');
  const catalog = createSqliteCatalog(db);
  env = {
    CATALOG: { idFromName: () => 'catalog', get: () => ({ fetch: (request: Request) => catalog.fetch(request) }) },
    ENCRYPTION_KEY: btoa('k'.repeat(32)), SESSION_SECRET: 's'.repeat(48), SETUP_TOKEN: 't'.repeat(32), APP_ORIGIN: origin,
  } as unknown as Env;
  await catalog.fetch(new Request(origin + '/internal/setup', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', salt: 'test-salt', passwordHash: 'test-hash' }),
  }));
  cookie = `r2drive_session=${await signSession('admin', env.SESSION_SECRET, 300, 0)}`;
  db.prepare('INSERT INTO accounts(id,name,account_id,credentials_ciphertext,created_at,status) VALUES(?,?,?,?,?,?)')
    .run(accountId, '主账号', '0123456789abcdef0123456789abcdef', 'test-ciphertext', 1, 'healthy');
  db.prepare('INSERT INTO buckets(id,account_id,name,quota_bytes,used_bytes,created_at) VALUES(?,?,?,?,?,?)')
    .run(bucketId, accountId, 'my-bucket', 10000, 2048, 1);

  addItem(folderId, '项目资料', null, true);
  addItem(subFolderId, '2026 归档', folderId, true);
  addItem(siblingFolderId, '其他资料', null, true);
  addItem(innerFileId, 'photo.jpg', folderId);
  addItem(nestedFileId, 'report.pdf', subFolderId);
  addItem(outsideFileId, 'private.txt', null);

  const client = createR2Client({
    accountId: '0123456789abcdef0123456789abcdef', accessKeyId: 'a'.repeat(32), secretAccessKey: 'b'.repeat(64),
  });
  // Presigning is offline, but limited shares stream through GetObjectCommand.
  (client as unknown as { send: () => Promise<unknown> }).send = () => Promise.resolve({
    Body: { transformToWebStream: () => new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode('data')); controller.close(); } }) },
    ContentType: 'application/octet-stream', ContentLength: 4,
  });
  vi.mocked(clientForAccount).mockReset().mockResolvedValue(client);
});
afterEach(() => { vi.restoreAllMocks(); db.close(); });

function addItem(id: string, name: string, parentId: string | null = null, folder = false) {
  db.prepare(`INSERT INTO files(id,name,parent_id,bucket_id,object_key,size_bytes,content_type,created_at,updated_at,is_folder,status)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(id, name, parentId, folder ? null : bucketId, folder ? null : name, folder ? 0 : 1024, folder ? 'inode/directory' : 'image/jpeg', 1, 1, Number(folder), 'ready');
}

function request(path: string, method = 'GET', body?: unknown) {
  return worker.fetch(new Request(origin + '/api' + path, {
    method,
    headers: { origin, cookie, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), env);
}

function publicRequest(path: string, method = 'GET', body?: unknown) {
  return worker.fetch(new Request(origin + '/api/public' + path, {
    method,
    headers: { origin, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), env);
}

async function createShare(fileId: string, options: { password?: string; maxDownloads?: number } = {}) {
  const response = await request('/shares', 'POST', { fileId, ...options });
  expect(response.status).toBe(201);
  return await response.json() as { share: { id: string; fileId: string; fileName: string; isFolder: boolean }; token: string; url: string };
}

async function listEntries(token: string, password?: string, parentId?: string) {
  return publicRequest(`/shares/${token}/entries`, 'POST', { ...(password ? { password } : {}), ...(parentId ? { parentId } : {}) });
}

const downloadsOf = (id: string) => (db.prepare('SELECT downloads FROM shares WHERE id=?').get(id) as { downloads: number } | undefined)?.downloads;

describe('folder shares', () => {
  it('shares a folder and lists it in the share history', async () => {
    const created = await createShare(folderId);
    expect(created.token).toMatch(/^[A-Za-z0-9_-]{32,128}$/);
    expect(created.share).toMatchObject({ fileId: folderId, fileName: '项目资料', isFolder: true });

    const rows = await (await request('/shares')).json() as Array<Record<string, unknown>>;
    expect(rows).toEqual([expect.objectContaining({ id: created.share.id, file_id: folderId, file_name: '项目资料', is_folder: 1 })]);

    const meta = await (await publicRequest(`/shares/${created.token}`)).json() as Record<string, unknown>;
    expect(meta).toMatchObject({ fileName: '项目资料', isFolder: true, passwordRequired: false, remainingDownloads: null });
    expect(meta).not.toHaveProperty('password_hash');
    expect(meta).not.toHaveProperty('token_hash');
  });

  it('browses the folder tree without exposing items outside the shared root', async () => {
    const { token } = await createShare(folderId);
    const root = await listEntries(token);
    expect(root.status).toBe(200);
    const rootBody = await root.json() as { folder: Record<string, unknown>; entries: Array<Record<string, unknown>> };
    expect(rootBody.folder).toMatchObject({ id: folderId, name: '项目资料', isRoot: true });
    expect(rootBody.entries.map((entry) => entry.name)).toEqual(['2026 归档', 'photo.jpg']);
    expect(rootBody.entries).toContainEqual(expect.objectContaining({ id: subFolderId, isFolder: true }));
    expect(rootBody.entries.map((entry) => entry.name)).not.toContain('private.txt');

    const nested = await (await listEntries(token, undefined, subFolderId)).json() as { folder: Record<string, unknown>; entries: Array<Record<string, unknown>> };
    expect(nested.folder).toMatchObject({ id: subFolderId, name: '2026 归档', parentId: folderId, isRoot: false });
    expect(nested.entries).toEqual([expect.objectContaining({ id: nestedFileId, name: 'report.pdf', isFolder: false, sizeBytes: 1024 })]);

    // A folder outside the shared subtree must not be reachable by guessing its ID.
    expect((await listEntries(token, undefined, siblingFolderId)).status).toBe(404);
    expect((await listEntries(token, undefined, outsideFileId)).status).toBe(404);

    // A trashed item disappears from listings and stops being downloadable.
    db.prepare('UPDATE files SET deleted_at=? WHERE id=?').run(Date.now(), nestedFileId);
    const afterTrash = await (await listEntries(token, undefined, subFolderId)).json() as { entries: unknown[] };
    expect(afterTrash.entries).toEqual([]);
    const download = await publicRequest(`/shares/${token}/download`, 'POST', { fileId: nestedFileId });
    expect(download.status).toBe(404);
    expect(await download.json()).toMatchObject({ code: 'FILE_NOT_FOUND' });
  });

  it('downloads individual files inside the folder, but only those inside it', async () => {
    const { share, token } = await createShare(folderId);
    const inner = await publicRequest(`/shares/${token}/download`, 'POST', { fileId: innerFileId });
    expect(inner.status).toBe(200);
    const innerBody = await inner.json() as { fileName: string; streamed: boolean; url: string };
    expect(innerBody).toMatchObject({ fileName: 'photo.jpg', streamed: false });
    expect(innerBody.url).toContain('photo.jpg');
    expect(downloadsOf(share.id)).toBe(1);

    expect((await publicRequest(`/shares/${token}/download`, 'POST', { fileId: nestedFileId })).status).toBe(200);
    expect(downloadsOf(share.id)).toBe(2);

    for (const fileId of [outsideFileId, folderId, subFolderId]) {
      const rejected = await publicRequest(`/shares/${token}/download`, 'POST', { fileId });
      expect(rejected.status).toBe(404);
      expect(await rejected.json()).toMatchObject({ code: 'FILE_NOT_FOUND' });
    }
    // Requests for files outside the share never count as downloads.
    expect(downloadsOf(share.id)).toBe(2);

    // Without a fileId there is nothing to hand out for a folder share.
    expect((await publicRequest(`/shares/${token}/download`, 'POST', {})).status).toBe(400);
  });

  it('requires the share password to browse and to download', async () => {
    const { share, token } = await createShare(folderId, { password: 's3cret-passphrase' });
    const meta = await (await publicRequest(`/shares/${token}`)).json() as Record<string, unknown>;
    expect(meta).toMatchObject({ isFolder: true, passwordRequired: true });

    const missing = await listEntries(token);
    expect(missing.status).toBe(403);
    expect(await missing.json()).toMatchObject({ code: 'INVALID_SHARE_PASSWORD' });

    const wrong = await listEntries(token, 'nope');
    expect(wrong.status).toBe(403);

    const unlocked = await listEntries(token, 's3cret-passphrase');
    expect(unlocked.status).toBe(200);
    expect((await unlocked.json() as { entries: unknown[] }).entries.length).toBe(2);

    const downloadWithout = await publicRequest(`/shares/${token}/download`, 'POST', { fileId: innerFileId });
    expect(downloadWithout.status).toBe(403);
    expect(downloadsOf(share.id)).toBe(0);

    const downloadWith = await publicRequest(`/shares/${token}/download`, 'POST', { password: 's3cret-passphrase', fileId: innerFileId });
    expect(downloadWith.status).toBe(200);
    expect(downloadsOf(share.id)).toBe(1);
  });

  it('streams limited folder downloads and stops once the allowance is used up', async () => {
    const { share, token } = await createShare(folderId, { maxDownloads: 1 });
    const prepared = await publicRequest(`/shares/${token}/download`, 'POST', { fileId: innerFileId });
    expect(prepared.status).toBe(200);
    const { url, streamed } = await prepared.json() as { url: string; streamed: boolean };
    expect(streamed).toBe(true);
    expect(url).toContain(`/api/public/shares/${token}/content?ticket=`);

    const content = await worker.fetch(new Request(url), env);
    expect(content.status).toBe(200);
    expect(await content.text()).toBe('data');
    expect(downloadsOf(share.id)).toBe(1);

    const exhausted = await publicRequest(`/shares/${token}/download`, 'POST', { fileId: nestedFileId });
    expect(exhausted.status).toBe(404);
    expect(await exhausted.json()).toMatchObject({ code: 'SHARE_UNAVAILABLE' });
    expect((await listEntries(token)).status).toBe(404);
    expect(downloadsOf(share.id)).toBe(1);
  });

  it('admits a limited-share ticket only once under concurrent non-Range redemption', async () => {
    const { share, token } = await createShare(folderId, { maxDownloads: 1 });
    const prepared = await publicRequest(`/shares/${token}/download`, 'POST', { fileId: innerFileId });
    expect(prepared.status).toBe(200);
    const { url } = await prepared.json() as { url: string };

    const responses = await Promise.all(Array.from({ length: 12 }, () => worker.fetch(new Request(url), env)));
    expect(responses.filter((response) => response.status === 200)).toHaveLength(1);
    expect(responses.filter((response) => response.status === 404)).toHaveLength(11);
    expect(downloadsOf(share.id)).toBe(1);
  });

  it('does not inflate the download count when a Range request reuses an admitted ticket', async () => {
    const { share, token } = await createShare(folderId, { maxDownloads: 1 });
    const prepared = await publicRequest(`/shares/${token}/download`, 'POST', { fileId: innerFileId });
    expect(prepared.status).toBe(200);
    const { url } = await prepared.json() as { url: string };

    // First request admits the ticket and increments the count exactly once.
    const first = await worker.fetch(new Request(url), env);
    expect(first.status).toBe(200);
    expect(downloadsOf(share.id)).toBe(1);

    // Subsequent Range requests for the same session must reuse the ticket without
    // bumping the download count, and must not be rejected as already-used.
    const ranges = await Promise.all([
      worker.fetch(new Request(url, { headers: { range: 'bytes=0-0' } }), env),
      worker.fetch(new Request(url, { headers: { range: 'bytes=0-1' } }), env),
      worker.fetch(new Request(url, { headers: { range: 'bytes=1-3' } }), env),
    ]);
    for (const response of ranges) expect(response.status).toBe(200);
    expect(downloadsOf(share.id)).toBe(1);

    // A non-Range replay of the same ticket is still rejected as already consumed.
    expect((await worker.fetch(new Request(url), env)).status).toBe(404);
    expect(downloadsOf(share.id)).toBe(1);
  });

  it('invalidates an issued ticket when the shared subtree is trashed', async () => {
    const { share, token } = await createShare(folderId, { maxDownloads: 5 });
    const prepared = await publicRequest(`/shares/${token}/download`, 'POST', { fileId: nestedFileId });
    expect(prepared.status).toBe(200);
    const { url } = await prepared.json() as { url: string };

    db.prepare('UPDATE files SET deleted_at=? WHERE id=?').run(Date.now(), subFolderId);
    const content = await worker.fetch(new Request(url), env);
    expect(content.status).toBe(404);
    expect(await content.json()).toMatchObject({ code: 'TICKET_UNAVAILABLE' });
    expect(downloadsOf(share.id)).toBe(0);
  });

  it('hides the share as soon as the shared folder is moved to Trash', async () => {
    const { token } = await createShare(folderId);
    expect((await publicRequest(`/shares/${token}`)).status).toBe(200);
    db.prepare('UPDATE files SET deleted_at=? WHERE id=?').run(Date.now(), folderId);
    const response = await publicRequest(`/shares/${token}`);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: 'SHARE_UNAVAILABLE' });
    expect((await listEntries(token)).status).toBe(404);
  });
});
