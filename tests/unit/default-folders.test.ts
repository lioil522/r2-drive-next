import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DriveCatalog } from '../../worker/durable-objects/drive-catalog';
import { createSqliteCatalog } from '../helpers/catalog';
import type { FileItem } from '../../packages/contracts/api';

const names = ['图片', '文档', '视频', '音频'];
const marker = 'default_folders_v1_initialized_at';
let directory: string;
let db: DatabaseSync;

// Exercise the catalog's real SQL against a disk-backed SQLite database, including rollback.
function catalog() {
  return createSqliteCatalog(db);
}

function restart() {
  db.close();
  db = new DatabaseSync(join(directory, 'catalog.sqlite'));
  return catalog();
}

function legacyCatalog() {
  catalog();
  // The previous release had these tables but no seeded folders or initialization marker.
  db.exec('DELETE FROM files');
  db.prepare('DELETE FROM settings WHERE key = ?').run(marker);
  db.exec("INSERT INTO settings(key,value) VALUES('admin_username','existing-admin'),('admin_hash','existing-hash')");
}

function addFolder(id: string, name: string, parentId: string | null = null) {
  db.prepare(`INSERT INTO files(id,name,parent_id,content_type,created_at,updated_at,is_folder)
    VALUES(?,?,?,'inode/directory',1,2,1)`).run(id, name, parentId);
}

async function files(instance: DriveCatalog, path = '/files'): Promise<FileItem[]> {
  const response = await instance.fetch(new Request('https://catalog.test/internal' + path));
  expect(response.status).toBe(200);
  return response.json();
}

async function post(instance: DriveCatalog, path: string, body = {}) {
  return instance.fetch(new Request('https://catalog.test/internal' + path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }));
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'r2-default-folders-'));
  db = new DatabaseSync(join(directory, 'catalog.sqlite'));
});
afterEach(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });

describe('default root folders', () => {
  it('keeps managed object keys internal and removes empty folders created by older scans', async () => {
    const instance = catalog();
    db.exec('DELETE FROM files');
    db.exec("INSERT INTO accounts(id,name,account_id,credentials_ciphertext,created_at,status) VALUES('account','Account','cloudflare-account','cipher',1,'ready')");
    db.exec("INSERT INTO buckets(id,account_id,name,quota_bytes,used_bytes,created_at,scan_status) VALUES('bucket','account','bucket-name',1000,10,1,'ready')");
    db.exec("INSERT INTO files(id,name,parent_id,content_type,created_at,updated_at,is_folder,status) VALUES('photos','图片',NULL,'inode/directory',1,1,1,'ready')");
    db.exec("INSERT INTO files(id,name,parent_id,bucket_id,object_key,size_bytes,content_type,created_at,updated_at,is_folder,status) VALUES('file','photo.jpg','photos','bucket','managed/v1/file',10,'image/jpeg',1,1,0,'ready')");
    db.exec("INSERT INTO files(id,name,parent_id,content_type,created_at,updated_at,is_folder,status) VALUES('legacy-managed','managed',NULL,'application/x-directory',1,1,1,'ready'),('legacy-v1','v1','legacy-managed','application/x-directory',1,1,1,'ready')");

    await post(instance, '/buckets/bucket/scan-start', { scanId: 'scan' });
    await post(instance, '/scan/import', { bucketId: 'bucket', scanId: 'scan', objects: [
      { key: 'managed/v1/file', size: 10, etag: 'etag' },
      { key: 'managed/v1/orphan', size: 5, etag: 'orphan' },
    ] });
    await post(instance, '/buckets/bucket/scan-finish', { scanId: 'scan' });

    expect(await files(instance)).toEqual([expect.objectContaining({ id: 'photos', name: '图片', sizeBytes: 10 })]);
    expect(await files(instance, '/files?parentId=photos')).toEqual([expect.objectContaining({ id: 'file', name: 'photo.jpg', parentId: 'photos' })]);
    expect(db.prepare("SELECT COUNT(*) AS count FROM files WHERE name IN ('managed','v1')").get()?.count).toBe(0);
    expect(db.prepare("SELECT COUNT(*) AS count FROM files WHERE object_key='managed/v1/orphan'").get()?.count).toBe(0);
  });

  it('allocates uploads by mounted order or strictly to the selected bucket', async () => {
    const instance = catalog();
    db.exec("INSERT INTO accounts(id,name,account_id,credentials_ciphertext,created_at,status) VALUES('account','Account','cloudflare-account','cipher',1,'ready')");
    db.exec("INSERT INTO buckets(id,account_id,name,quota_bytes,created_at,scan_status) VALUES('first','account','first-bucket',100,1,'ready'),('second','account','second-bucket',100,2,'ready')");
    const reserve = (id: string, allocationMode: string, selectedBucketId?: string) => post(instance, '/uploads/reserve', {
      id, name: `${id}.txt`, sizeBytes: 10, contentType: 'text/plain', parentId: null, strategy: 'single',
      partSize: 10, partCount: 1, fingerprint: id, objectKey: `managed/${id}`, createdAt: 10,
      allocationMode, selectedBucketId,
    });
    const mountedOrder = await reserve('ordered', 'mounted_order');
    expect(await mountedOrder.json()).toMatchObject({ upload: { bucketId: 'first', bucketName: 'first-bucket' } });

    const selected = await reserve('chosen', 'selected', 'second');
    expect(await selected.json()).toMatchObject({ upload: { bucketId: 'second', bucketName: 'second-bucket' } });

    db.exec("UPDATE buckets SET used_bytes=95 WHERE id='second'");
    const fullSelected = await reserve('full', 'selected', 'second');
    expect(fullSelected.status).toBe(409);
    expect(await fullSelected.json()).toMatchObject({ code: 'SELECTED_BUCKET_UNAVAILABLE' });
  });

  it('reconciles missing objects only after a complete scan and restores objects that reappear', async () => {
    const instance = catalog();
    db.exec("INSERT INTO accounts(id,name,account_id,credentials_ciphertext,created_at,status) VALUES('account','Account','cloudflare-account','cipher',1,'ready')");
    db.exec("INSERT INTO buckets(id,account_id,name,quota_bytes,used_bytes,created_at,scan_status) VALUES('bucket','account','bucket-name',1000,15,1,'ready')");
    db.exec("INSERT INTO files(id,name,bucket_id,object_key,size_bytes,content_type,created_at,updated_at) VALUES('old','gone.txt','bucket','gone.txt',10,'text/plain',1,1),('kept','kept.txt','bucket','kept.txt',5,'text/plain',1,1)");
    const scanStart = (scanId: string) => post(instance, '/buckets/bucket/scan-start', { scanId });
    const importPage = (scanId: string, objects: Array<{ key: string; size: number }>) => post(instance, '/scan/import', { bucketId: 'bucket', scanId, objects });

    await scanStart('failed-scan');
    await importPage('failed-scan', [{ key: 'kept.txt', size: 5 }]);
    await post(instance, '/buckets/bucket/scan-fail', { scanId: 'failed-scan' });
    expect(db.prepare("SELECT deleted_at FROM files WHERE id='old'").get()?.deleted_at).toBeNull();

    await scanStart('complete-scan');
    await importPage('complete-scan', [{ key: 'kept.txt', size: 5 }]);
    expect((await post(instance, '/buckets/bucket/scan-finish', { scanId: 'complete-scan' })).status).toBe(200);
    expect(db.prepare("SELECT deleted_at FROM files WHERE id='old'").get()?.deleted_at).not.toBeNull();
    expect(db.prepare("SELECT used_bytes FROM buckets WHERE id='bucket'").get()?.used_bytes).toBe(5);
    expect(await files(instance)).not.toContainEqual(expect.objectContaining({ id: 'old' }));

    await scanStart('restore-scan');
    await importPage('restore-scan', [{ key: 'gone.txt', size: 10 }, { key: 'kept.txt', size: 5 }]);
    await post(instance, '/buckets/bucket/scan-finish', { scanId: 'restore-scan' });
    expect(db.prepare("SELECT deleted_at FROM files WHERE id='old'").get()?.deleted_at).toBeNull();
    expect(db.prepare("SELECT used_bytes FROM buckets WHERE id='bucket'").get()?.used_bytes).toBe(15);
  });

  it('creates four usable folders on a fresh installation without any R2 buckets', async () => {
    const instance = catalog();
    expect(await (await instance.fetch(new Request('https://catalog.test/internal/setup/status'))).json()).toEqual({ configured: false });
    expect((await post(instance, '/setup', { username: 'admin', salt: 'salt', passwordHash: 'hash' })).status).toBe(201);
    const folders = await files(instance);
    expect(folders.map((file) => file.name).sort()).toEqual([...names].sort());
    expect(new Set(folders.map((file) => file.id)).size).toBe(4);
    for (const folder of folders) {
      expect(folder).toMatchObject({ parentId: null, bucketId: null, objectKey: null, sizeBytes: 0, contentType: 'inode/directory', isFolder: true, status: 'ready', deletedAt: null });
      expect(folder.createdAt).toBeGreaterThan(0);
      expect(await files(instance, '/files?parentId=' + folder.id)).toEqual([]);
    }
    expect(await files(instance, '/folders')).toHaveLength(4);
    expect((await post(instance, '/files/folder', { id: 'duplicate', name: '图片', createdAt: 1 })).status).toBe(409);
    expect((await post(instance, '/files/folder', { id: 'child', name: '旅行', parentId: folders[0].id, createdAt: 1 })).status).toBe(201);
    expect(await files(instance, '/files?parentId=' + folders[0].id)).toEqual([expect.objectContaining({ id: 'child' })]);
  });

  it('keeps IDs and timestamps stable across repeated persisted restarts', async () => {
    const original = await files(catalog());
    const settings = db.prepare('SELECT * FROM settings').all();
    expect(await files(restart())).toEqual(original);
    expect(await files(restart())).toEqual(original);
    expect(db.prepare('SELECT * FROM settings').all()).toEqual(settings);
  });

  it('upgrades an older schema and preserves existing folders, children and administrator', async () => {
    legacyCatalog();
    addFolder('existing-images', '图片');
    addFolder('existing-child', '旅行', 'existing-images');
    addFolder('custom', '工作');
    db.exec('ALTER TABLE files DROP COLUMN deleted_at');
    const instance = restart();
    const root = await files(instance);
    expect(root.map((file) => file.name).sort()).toEqual([...names, '工作'].sort());
    expect(root.find((file) => file.name === '图片')).toMatchObject({ id: 'existing-images', createdAt: 1, updatedAt: 2 });
    expect(await files(instance, '/files?parentId=existing-images')).toEqual([expect.objectContaining({ id: 'existing-child' })]);
    expect(db.prepare("SELECT value FROM settings WHERE key='admin_username'").get()?.value).toBe('existing-admin');
    expect(db.prepare("SELECT value FROM settings WHERE key='admin_hash'").get()?.value).toBe('existing-hash');
    expect(await files(restart())).toEqual(root);
  });

  it('retains same-name files and only treats live root items as conflicts', async () => {
    legacyCatalog();
    addFolder('images', '图片');
    addFolder('document-file', '文档');
    db.exec("UPDATE files SET is_folder=0, content_type='text/plain', size_bytes=42 WHERE id='document-file'");
    addFolder('nested-video', '视频', 'images');
    addFolder('trashed-audio', '音频');
    db.exec("UPDATE files SET deleted_at=3 WHERE id='trashed-audio'");
    const root = await files(restart());
    expect(root).toHaveLength(4);
    expect(root.find((file) => file.name === '文档')).toMatchObject({ id: 'document-file', isFolder: false, sizeBytes: 42 });
    expect(root.find((file) => file.name === '视频')?.id).not.toBe('nested-video');
    expect(root.find((file) => file.name === '音频')?.id).not.toBe('trashed-audio');
    expect(db.prepare("SELECT parent_id FROM files WHERE id='nested-video'").get()?.parent_id).toBe('images');
    expect(db.prepare("SELECT deleted_at FROM files WHERE id='trashed-audio'").get()?.deleted_at).toBe(3);
  });

  it('respects unfinished root uploads but ignores finished uploads and other directories', async () => {
    legacyCatalog();
    addFolder('custom', '工作');
    db.exec("INSERT INTO accounts(id,name,account_id,credentials_ciphertext,created_at) VALUES('account','Account','cf-account','ciphertext',1)");
    db.exec("INSERT INTO buckets(id,account_id,name,quota_bytes,created_at) VALUES('bucket','account','bucket',100,1)");
    const insert = db.prepare(`INSERT INTO upload_sessions(id,name,parent_id,bucket_id,object_key,size_bytes,content_type,status,strategy,part_size,part_count,fingerprint,reservation_bytes,created_at,updated_at)
      VALUES(?,?,?,'bucket',?,0,'text/plain',?,'single',1,1,'fingerprint',0,1,1)`);
    insert.run('pending', '图片', null, 'pending', 'failed');
    insert.run('complete', '文档', null, 'complete', 'complete');
    insert.run('aborted', '视频', null, 'aborted', 'aborted');
    insert.run('nested', '音频', 'custom', 'nested', 'uploading');
    const uploads = db.prepare('SELECT * FROM upload_sessions ORDER BY id').all();
    const root = await files(restart());
    expect(root.map((file) => file.name).sort()).toEqual(['文档', '视频', '音频', '工作'].sort());
    expect(db.prepare('SELECT * FROM upload_sessions ORDER BY id').all()).toEqual(uploads);
  });

  it('preserves user moves, trash and permanent deletion after initialization', async () => {
    const instance = catalog();
    const folders = await files(instance);
    const id = (name: string) => folders.find((file) => file.name === name)!.id;
    expect((await post(instance, `/files/${id('图片')}/trash`)).status).toBe(200);
    expect((await post(instance, `/files/${id('文档')}/move-parent`, { parentId: id('视频') })).status).toBe(200);
    expect((await post(instance, `/files/${id('音频')}/trash`)).status).toBe(200);
    expect((await post(instance, `/files/${id('音频')}/permanent-commit`)).status).toBe(200);
    const restarted = restart();
    expect(await files(restarted)).toEqual([expect.objectContaining({ id: id('视频') })]);
    expect(await files(restarted, '/trash')).toEqual([expect.objectContaining({ id: id('图片') })]);
    expect(await files(restarted, '/files?parentId=' + id('视频'))).toEqual([expect.objectContaining({ id: id('文档') })]);
    expect(db.prepare('SELECT id FROM files WHERE id=?').get(id('音频'))).toBeUndefined();
  });

  it('rolls back all seed writes on failure and retries on the next startup', async () => {
    legacyCatalog();
    addFolder('custom', '工作');
    db.exec(`CREATE TRIGGER fail_seed BEFORE INSERT ON settings WHEN NEW.key='${marker}'
      BEGIN SELECT RAISE(ABORT, 'seed failure'); END`);
    expect(() => catalog()).toThrow('seed failure');
    expect(db.prepare('SELECT id FROM files').all()).toEqual([{ id: 'custom' }]);
    expect(db.prepare('SELECT value FROM settings WHERE key=?').get(marker)).toBeUndefined();
    db.exec('DROP TRIGGER fail_seed');
    expect((await files(restart())).map((file) => file.name).sort()).toEqual([...names, '工作'].sort());
  });
});
