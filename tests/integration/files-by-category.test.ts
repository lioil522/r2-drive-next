import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../../worker/index';
import type { Env } from '../../worker/types';
import { signSession } from '../../worker/crypto';
import { createSqliteCatalog } from '../helpers/catalog';

const origin = 'https://drive.test';
const accountId = '11111111-1111-4111-8111-111111111111';
const bucketId = '22222222-2222-4222-8222-222222222222';
const secondBucketId = '77777777-7777-4777-8777-777777777777';
const photosId = '33333333-3333-4333-8333-333333333333';
const nestedId = '44444444-4444-4444-8444-444444444444';
const docsId = '55555555-5555-4555-8555-555555555555';
const trashedFolderId = '66666666-6666-4666-8666-666666666666';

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
    .run(bucketId, accountId, 'my-bucket', 10000, 0, 1);
  // Start from a clean catalog so assertions only see the tree built below.
  db.exec('DELETE FROM files');

  addItem(photosId, '项目资料', null, 'inode/directory', { folder: true });
  addItem(nestedId, '2026 归档', photosId, 'inode/directory', { folder: true });
  addItem(docsId, '文档', null, 'inode/directory', { folder: true });
  addItem(trashedFolderId, '已删除文件夹', null, 'inode/directory', { folder: true, deletedAt: 2 });

  addItem('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'root-photo.jpg', null, 'image/jpeg');
  addItem('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'deep-photo.png', nestedId, 'image/png');
  addItem('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'notes.pdf', photosId, 'application/pdf');
  addItem('dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'clip.mp4', docsId, 'video/mp4');
  addItem('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'backup.bin', docsId, 'application/octet-stream');
  addItem('99999999-9999-4999-8999-999999999999', 'bundle.zip', docsId, 'application/zip');
  addItem('ffffffff-ffff-4fff-8fff-ffffffffffff', 'song.mp3', null, 'audio/mpeg');

  // A file inside a trashed folder and a directly trashed file must both stay hidden.
  addItem('11111111-2222-4333-8444-555555555555', 'trashed-photo.jpg', trashedFolderId, 'image/jpeg', { deletedAt: 2 });
  addItem('22222222-3333-4444-8555-666666666666', 'old-photo.jpg', nestedId, 'image/jpeg', { deletedAt: 2 });
});

afterEach(() => { vi.restoreAllMocks(); db.close(); });

function addItem(id: string, name: string, parentId: string | null, contentType: string, options: { folder?: boolean; deletedAt?: number } = {}) {
  const folder = options.folder ?? false;
  db.prepare(`INSERT INTO files(id,name,parent_id,bucket_id,object_key,size_bytes,content_type,created_at,updated_at,is_folder,status,deleted_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id, name, parentId, folder ? null : bucketId, folder ? null : name, folder ? 0 : 1024,
    contentType, 1, 1, Number(folder), 'ready', options.deletedAt ?? null,
  );
}

function request(path: string) {
  return worker.fetch(new Request(origin + '/api' + path, { headers: { origin, cookie } }), env);
}

async function names(path: string): Promise<string[]> {
  const response = await request(path);
  expect(response.status).toBe(200);
  const rows = await response.json() as Array<{ name: string }>;
  return rows.map((row) => row.name).sort();
}

describe('recursive file category listing', () => {
  it('scopes file management, folder summaries, categories and counts to one bucket', async () => {
    db.prepare('INSERT INTO buckets(id,account_id,name,quota_bytes,used_bytes,created_at) VALUES(?,?,?,?,?,?)')
      .run(secondBucketId, accountId, 'second-bucket', 10000, 0, 2);
    db.prepare(`INSERT INTO files(id,name,parent_id,bucket_id,object_key,size_bytes,content_type,created_at,updated_at,is_folder,status,deleted_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,NULL)`).run(
      '88888888-8888-4888-8888-888888888888', 'second-only.webp', photosId, secondBucketId,
      'second-only.webp', 2048, 'image/webp', 1, 1, 0, 'ready',
    );

    const rootResponse = await request(`/files?bucketId=${secondBucketId}`);
    expect(rootResponse.status).toBe(200);
    const root = await rootResponse.json() as Array<{ name: string; sizeBytes: number; bucketId: string | null; bucketCount: number }>;
    expect(root).toEqual([expect.objectContaining({ name: '项目资料', sizeBytes: 2048, bucketId: secondBucketId, bucketCount: 1 })]);
    expect(await names(`/files?parentId=${photosId}&bucketId=${secondBucketId}`)).toEqual(['second-only.webp']);
    expect(await names(`/files/category?type=image&bucketId=${secondBucketId}`)).toEqual(['second-only.webp']);

    const countsResponse = await request(`/files/category-counts?bucketId=${secondBucketId}`);
    expect(countsResponse.status).toBe(200);
    expect(await countsResponse.json()).toMatchObject({ all: 2, folder: 1, image: 1, document: 0, video: 0, audio: 0, archive: 0, other: 0 });
    expect(await names(`/files?bucketId=${bucketId}`)).not.toContain('second-only.webp');
  });

  it('lists matching files from every folder at the drive root', async () => {
    expect(await names('/files/category?type=image')).toEqual(['deep-photo.png', 'root-photo.jpg']);
    expect(await names('/files/category?type=document')).toEqual(['notes.pdf']);
    expect(await names('/files/category?type=video')).toEqual(['clip.mp4']);
    expect(await names('/files/category?type=audio')).toEqual(['song.mp3']);
    expect(await names('/files/category?type=archive')).toEqual(['bundle.zip']);
    expect(await names('/files/category?type=other')).toEqual(['backup.bin']);
  });

  it('returns file rows only, with their real parent folder', async () => {
    const response = await request('/files/category?type=image');
    const rows = await response.json() as Array<{ name: string; parentId: string | null; isFolder: boolean }>;
    expect(rows).toContainEqual(expect.objectContaining({ name: 'deep-photo.png', parentId: nestedId, isFolder: false }));
    expect(rows).toContainEqual(expect.objectContaining({ name: 'root-photo.jpg', parentId: null, isFolder: false }));
    expect(rows.every((row) => !row.isFolder)).toBe(true);
  });

  it('leaves folder-scoped listings untouched', async () => {
    // Inside a folder the UI keeps using the direct-children listing.
    expect(await names(`/files?parentId=${photosId}`)).toEqual(['2026 归档', 'notes.pdf']);
    expect(await names(`/files?parentId=${nestedId}`)).toEqual(['deep-photo.png']);
    expect(await names('/files')).toEqual(['root-photo.jpg', 'song.mp3', '文档', '项目资料']);
  });

  it('excludes trashed files and files inside trashed folders', async () => {
    const images = await names('/files/category?type=image');
    expect(images).not.toContain('trashed-photo.jpg');
    expect(images).not.toContain('old-photo.jpg');
  });

  it('rejects categories that are not listed recursively', async () => {
    for (const type of ['', 'all', 'folder', 'nope']) {
      const response = await request(`/files/category${type ? `?type=${type}` : ''}`);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ code: 'VALIDATION_ERROR' });
    }
  });
});
