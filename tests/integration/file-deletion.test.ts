import { DatabaseSync } from 'node:sqlite';
import { DeleteObjectCommand, type S3Client } from '@aws-sdk/client-s3';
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
const accountId = '11111111-1111-4111-8111-111111111111';
const bucketId = '22222222-2222-4222-8222-222222222222';
const fileId = '33333333-3333-4333-8333-333333333333';
const folderId = '44444444-4444-4444-8444-444444444444';
const secondFileId = '55555555-5555-4555-8555-555555555555';
const fileName = 'WIP-6th-anniversary-wallpaper-dark.jpg';
const send = vi.fn();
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
    .run(bucketId, accountId, 'my-bucket', 10000, 1024, 1);
  addItem(fileId, fileName);
  send.mockReset().mockResolvedValue({});
  vi.mocked(clientForAccount).mockReset().mockResolvedValue({ send } as unknown as S3Client);
});
afterEach(() => { vi.restoreAllMocks(); db.close(); });

function addItem(id: string, name: string, parentId: string | null = null, folder = false) {
  db.prepare(`INSERT INTO files(id,name,parent_id,bucket_id,object_key,size_bytes,content_type,created_at,updated_at,is_folder,status)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(id, name, parentId, folder ? null : bucketId, folder ? null : name, folder ? 0 : 1024, folder ? 'inode/directory' : 'image/jpeg', 1, 1, Number(folder), 'ready');
}
function request(path: string, method = 'GET', authenticated = true) {
  return worker.fetch(new Request(origin + '/api' + path, {
    method, headers: { origin, ...(authenticated ? { cookie } : {}), 'content-type': 'application/json' },
    ...(method === 'POST' ? { body: '{}' } : {}),
  }), env);
}
const permanent = (id = fileId) => request(`/files/${id}/permanent`, 'DELETE');
const logs = () => db.prepare('SELECT event_type,actor,target_id,details FROM audit_events ORDER BY id').all();

describe('file deletion audit events', () => {
  it('permanently deletes a live file with only one final audit event', async () => {
    const response = await permanent();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(logs()).toEqual([{
      event_type: 'file.permanently_deleted', actor: 'admin', target_id: fileId,
      details: JSON.stringify({ name: fileName, sizeBytes: 1024 }),
    }]);
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.any(DeleteObjectCommand));
    expect(send.mock.calls[0][0].input).toEqual({ Bucket: 'my-bucket', Key: fileName });
    expect(db.prepare('SELECT id FROM files WHERE id=?').get(fileId)).toBeUndefined();
    expect(db.prepare('SELECT used_bytes FROM buckets WHERE id=?').get(bucketId)?.used_bytes).toBe(0);
  });

  it.each(['DELETE', 'POST'])('still audits an explicit move to Trash via %s without deleting R2 objects', async (method) => {
    const response = await request(`/files/${fileId}${method === 'POST' ? '/trash' : ''}`, method);
    expect(response.status).toBe(200);
    expect(logs()).toEqual([expect.objectContaining({ event_type: 'file.trashed', target_id: fileId })]);
    expect(db.prepare('SELECT deleted_at FROM files WHERE id=?').get(fileId)?.deleted_at).toEqual(expect.any(Number));
    expect(send).not.toHaveBeenCalled();
    expect(db.prepare('SELECT used_bytes FROM buckets WHERE id=?').get(bucketId)?.used_bytes).toBe(1024);
  });

  it('preserves a genuine earlier Trash event when deleting from the recycle bin', async () => {
    expect((await request(`/files/${fileId}/trash`, 'POST')).status).toBe(200);
    expect((await permanent()).status).toBe(200);
    expect(logs().map(row => row.event_type)).toEqual(['file.trashed', 'file.permanently_deleted']);
  });

  it('keeps a failed direct deletion in Trash and audits only a successful retry', async () => {
    send.mockRejectedValueOnce(new Error('Storage unavailable'));
    const response = await permanent();
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ code: 'R2_DELETE_FAILED', error: expect.stringContaining('保留在回收站') });
    expect(logs()).toEqual([]);
    expect(await (await request('/trash')).json()).toEqual([expect.objectContaining({ id: fileId })]);
    expect(db.prepare('SELECT used_bytes FROM buckets WHERE id=?').get(bucketId)?.used_bytes).toBe(1024);
    expect((await permanent()).status).toBe(200);
    expect(logs()).toEqual([expect.objectContaining({ event_type: 'file.permanently_deleted' })]);
  });

  it('recursively deletes a live folder with only one folder audit event', async () => {
    addItem(folderId, '壁纸', null, true);
    db.prepare('UPDATE files SET parent_id=? WHERE id=?').run(folderId, fileId);
    expect((await permanent(folderId)).status).toBe(200);
    expect(logs()).toEqual([expect.objectContaining({ event_type: 'folder.permanently_deleted', target_id: folderId })]);
    expect(db.prepare('SELECT id FROM files WHERE id IN (?,?)').all(folderId, fileId)).toEqual([]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('retains the full folder tree and quota after partial cleanup failure, allowing an idempotent retry', async () => {
    addItem(folderId, '壁纸', null, true);
    db.prepare('UPDATE files SET parent_id=? WHERE id=?').run(folderId, fileId);
    addItem(secondFileId, 'second.jpg', folderId);
    db.prepare('UPDATE buckets SET used_bytes=2048 WHERE id=?').run(bucketId);
    send.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('Storage unavailable'));
    expect((await permanent(folderId)).status).toBe(502);
    expect(db.prepare('SELECT deleted_at FROM files WHERE id IN (?,?,?)').all(folderId, fileId, secondFileId))
      .toEqual([expect.objectContaining({ deleted_at: expect.any(Number) }), expect.objectContaining({ deleted_at: expect.any(Number) }), expect.objectContaining({ deleted_at: expect.any(Number) })]);
    expect(db.prepare('SELECT used_bytes FROM buckets WHERE id=?').get(bucketId)?.used_bytes).toBe(2048);
    expect(logs()).toEqual([]);
    expect((await permanent(folderId)).status).toBe(200);
    expect(logs()).toEqual([expect.objectContaining({ event_type: 'folder.permanently_deleted' })]);
    expect(db.prepare('SELECT used_bytes FROM buckets WHERE id=?').get(bucketId)?.used_bytes).toBe(0);
  });

  it('rejects a busy file before staging or writing a success event', async () => {
    db.prepare("UPDATE files SET status='migrating' WHERE id=?").run(fileId);
    const response = await permanent();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'FILE_BUSY' });
    expect(db.prepare('SELECT deleted_at FROM files WHERE id=?').get(fileId)?.deleted_at).toBeNull();
    expect(send).not.toHaveBeenCalled();
    expect(logs()).toEqual([]);
  });

  it('requires authentication before staging a permanent deletion', async () => {
    expect((await request(`/files/${fileId}/permanent`, 'DELETE', false)).status).toBe(401);
    expect(db.prepare('SELECT deleted_at FROM files WHERE id=?').get(fileId)?.deleted_at).toBeNull();
    expect(send).not.toHaveBeenCalled();
    expect(logs()).toEqual([]);
  });
});
