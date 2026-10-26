import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FileCategoryCounts } from '../../packages/contracts/file-category';
import { createSqliteCatalog } from '../helpers/catalog';

let db: DatabaseSync;
let catalog: ReturnType<typeof createSqliteCatalog>;

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  catalog = createSqliteCatalog(db);
  // Drop the seeded default folders so each scenario starts from a clean tree.
  db.exec('DELETE FROM files');
  db.prepare('INSERT INTO accounts(id,name,account_id,credentials_ciphertext,created_at,status) VALUES(?,?,?,?,?,?)')
    .run('account', 'Account', '0123456789abcdef0123456789abcdef', 'ciphertext', 1, 'healthy');
  db.prepare('INSERT INTO buckets(id,account_id,name,quota_bytes,used_bytes,created_at) VALUES(?,?,?,?,?,?)')
    .run('bucket-a', 'account', 'bucket-a', 10000, 0, 1);
});
afterEach(() => db.close());

function folder(id: string, name: string, parentId: string | null = null) {
  db.prepare(`INSERT INTO files(id,name,parent_id,content_type,created_at,updated_at,is_folder,status)
    VALUES(?,?,?,'inode/directory',1,1,1,'ready')`).run(id, name, parentId);
}
function file(id: string, name: string, parentId: string | null, contentType: string, deletedAt: number | null = null) {
  db.prepare(`INSERT INTO files(id,name,parent_id,bucket_id,object_key,size_bytes,content_type,created_at,updated_at,is_folder,status,deleted_at)
    VALUES(?,?,?,?,?,?,?,1,1,0,'ready',?)`).run(id, name, parentId, 'bucket-a', id, 1, contentType, deletedAt);
}
async function counts(parentId?: string): Promise<FileCategoryCounts> {
  const suffix = parentId ? `?parentId=${encodeURIComponent(parentId)}` : '';
  const response = await catalog.fetch(new Request(`https://catalog.test/internal/files/category-counts${suffix}`));
  expect(response.status).toBe(200);
  return response.json();
}

describe('file category counts', () => {
  it('counts every live item in the drive at the root', async () => {
    folder('photos', 'Photos');
    folder('nested', 'Nested', 'photos');
    file('one', 'one.jpg', 'photos', 'image/jpeg');
    file('two', 'two.mp4', 'nested', 'video/mp4');
    file('three', 'three.pdf', 'nested', 'application/pdf');

    expect(await counts()).toEqual({
      all: 5, folder: 2, image: 1, document: 1, video: 1, audio: 0, archive: 0, other: 0,
    });
  });

  it('counts only direct items when scoped to a folder', async () => {
    folder('photos', 'Photos');
    folder('nested', 'Nested', 'photos');
    file('one', 'one.jpg', 'photos', 'image/jpeg');
    file('two', 'two.mp4', 'nested', 'video/mp4');

    expect(await counts('photos')).toEqual({
      all: 2, folder: 1, image: 1, document: 0, video: 0, audio: 0, archive: 0, other: 0,
    });
    expect(await counts('nested')).toEqual({
      all: 1, folder: 0, image: 0, document: 0, video: 1, audio: 0, archive: 0, other: 0,
    });
  });

  it('falls back to the file extension when the content type is generic', async () => {
    file('one', 'backup.zip', null, 'application/octet-stream');
    file('two', 'notes.md', null, 'application/octet-stream');
    file('three', 'mystery.bin', null, 'application/octet-stream');

    expect(await counts()).toMatchObject({ all: 3, archive: 1, document: 1, other: 1 });
  });

  it('excludes items already in the recycle bin', async () => {
    folder('photos', 'Photos');
    file('one', 'one.jpg', 'photos', 'image/jpeg');
    file('two', 'two.jpg', 'photos', 'image/jpeg', Date.now());

    expect(await counts()).toMatchObject({ all: 2, folder: 1, image: 1 });
  });

  it('returns zeros for an empty folder', async () => {
    folder('empty', 'Empty');
    expect(await counts('empty')).toEqual({
      all: 0, folder: 0, image: 0, document: 0, video: 0, audio: 0, archive: 0, other: 0,
    });
  });
});
