import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FileItem } from '../../packages/contracts/api';
import { createSqliteCatalog } from '../helpers/catalog';

let db: DatabaseSync;
let catalog: ReturnType<typeof createSqliteCatalog>;

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  catalog = createSqliteCatalog(db);
  db.exec('DELETE FROM files');
  db.prepare('INSERT INTO accounts(id,name,account_id,credentials_ciphertext,created_at,status) VALUES(?,?,?,?,?,?)')
    .run('account', 'Account', '0123456789abcdef0123456789abcdef', 'ciphertext', 1, 'healthy');
  const bucket = db.prepare('INSERT INTO buckets(id,account_id,name,quota_bytes,used_bytes,created_at) VALUES(?,?,?,?,?,?)');
  bucket.run('bucket-a', 'account', 'bucket-a', 10000, 0, 1);
  bucket.run('bucket-b', 'account', 'bucket-b', 10000, 0, 1);
});
afterEach(() => db.close());

function folder(id: string, name: string, parentId: string | null = null) {
  db.prepare(`INSERT INTO files(id,name,parent_id,content_type,created_at,updated_at,is_folder,status)
    VALUES(?,?,?,'inode/directory',1,1,1,'ready')`).run(id, name, parentId);
}
function file(id: string, name: string, parentId: string, bucketId: string, size: number) {
  db.prepare(`INSERT INTO files(id,name,parent_id,bucket_id,object_key,size_bytes,content_type,created_at,updated_at,is_folder,status)
    VALUES(?,?,?,?,?,?,'application/octet-stream',1,1,0,'ready')`).run(id, name, parentId, bucketId, id, size);
}
async function get(path: string): Promise<FileItem[]> {
  const response = await catalog.fetch(new Request('https://catalog.test/internal' + path));
  expect(response.status).toBe(200);
  return response.json();
}
async function post(path: string) {
  return catalog.fetch(new Request('https://catalog.test/internal' + path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  }));
}

describe('folder storage summaries', () => {
  it('aggregates nested file sizes and reports a single bucket', async () => {
    folder('root-folder', 'Root');
    folder('child', 'Child', 'root-folder');
    file('one', 'one.bin', 'root-folder', 'bucket-a', 1024);
    file('two', 'two.bin', 'child', 'bucket-a', 2048);

    const root = (await get('/files')).find(item => item.id === 'root-folder');
    const childItems = await get('/files?parentId=root-folder');
    const child = childItems.find(item => item.id === 'child');
    expect(root).toMatchObject({ isFolder: true, sizeBytes: 3072, bucketCount: 1, bucketId: 'bucket-a' });
    expect(childItems).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'child' })]));
    expect(child).toMatchObject({ isFolder: true, sizeBytes: 2048, bucketCount: 1, bucketId: 'bucket-a' });
  });

  it('reports multiple buckets and keeps empty folders explicit', async () => {
    folder('mixed', 'Mixed');
    folder('empty', 'Empty');
    file('one', 'one.bin', 'mixed', 'bucket-a', 100);
    file('two', 'two.bin', 'mixed', 'bucket-b', 200);

    const items = await get('/files');
    expect(items.find(item => item.id === 'mixed')).toMatchObject({ sizeBytes: 300, bucketCount: 2, bucketId: null });
    expect(items.find(item => item.id === 'empty')).toMatchObject({ sizeBytes: 0, bucketCount: 0, bucketId: null });
  });

  it('excludes independently trashed descendants from a live folder summary', async () => {
    folder('root-folder', 'Root');
    folder('trashed', 'Trashed', 'root-folder');
    file('live-file', 'live.bin', 'root-folder', 'bucket-a', 100);
    file('trashed-file', 'trashed.bin', 'trashed', 'bucket-b', 900);
    expect((await post('/files/trashed/trash')).status).toBe(200);

    expect((await get('/files')).find(item => item.id === 'root-folder')).toMatchObject({ sizeBytes: 100, bucketCount: 1, bucketId: 'bucket-a' });
  });

  it('keeps size and bucket summaries for folders in the recycle bin', async () => {
    folder('root-folder', 'Root');
    folder('child', 'Child', 'root-folder');
    file('one', 'one.bin', 'root-folder', 'bucket-a', 100);
    file('two', 'two.bin', 'child', 'bucket-b', 200);
    expect((await post('/files/root-folder/trash')).status).toBe(200);

    expect(await get('/trash')).toEqual([expect.objectContaining({ id: 'root-folder', sizeBytes: 300, bucketCount: 2, bucketId: null })]);
  });

  it('returns the same summary when a folder is fetched directly', async () => {
    folder('root-folder', 'Root');
    file('one', 'one.bin', 'root-folder', 'bucket-a', 512);
    const response = await catalog.fetch(new Request('https://catalog.test/internal/files/root-folder'));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: 'root-folder', sizeBytes: 512, bucketCount: 1, bucketId: 'bucket-a' });
  });
});
