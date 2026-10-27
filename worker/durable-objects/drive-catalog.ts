import type { Env, AccountRow, BucketRow, FileRow, UploadRow } from '../types';
import { emptyFileCategoryCounts, fileCategoryOf, isRecursiveFileCategory } from '../../packages/contracts/file-category';
import { json, HttpError, readJson } from '../http';
import type { R2UsageCounts } from '../services/r2-usage';

interface SetupInput { username: string; salt: string; passwordHash: string }
interface CredentialsInput {
  expectedUsername: string; expectedSessionVersion: number; username: string;
  salt?: string; passwordHash?: string;
}
interface AccountInput {
  id: string; name: string; accountId: string; credentialsCiphertext: string; createdAt: number;
  analyticsTokenCiphertext?: string | null; usageCycleDay?: number; usageSnapshot?: R2UsageCounts;
}
interface BucketInput { id: string; accountId: string; name: string; quotaBytes: number; createdAt: number }
interface UploadReservationInput {
  id: string; name: string; parentId: string | null; sizeBytes: number; contentType: string;
  strategy: 'single' | 'multipart'; partSize: number; partCount: number; fingerprint: string;
  objectKey: string; createdAt: number;
  allocationMode?: 'balanced' | 'mounted_order' | 'selected'; selectedBucketId?: string | null;
}
interface FileDto {
  id: string; name: string; parentId: string | null; bucketId: string | null; objectKey: string | null;
  bucketCount: number; sizeBytes: number; contentType: string; etag: string | null; checksum: string | null; createdAt: number;
  updatedAt: number; isFolder: boolean; status: string; deletedAt: number | null;
}
interface FolderSummaryRow extends Record<string, SqlStorageValue> {
  root_id: string; size_bytes: number; bucket_count: number; bucket_id: string | null;
}
interface CategoryCountRow extends Record<string, SqlStorageValue> {
  name: string; content_type: string; is_folder: number;
}
interface ShareRootRow extends Record<string, SqlStorageValue> {
  id: string; file_id: string; token_hash: string; password_salt: string | null; password_hash: string | null;
  expires_at: number | null; max_downloads: number | null; downloads: number; revoked_at: number | null;
  file_name: string; size_bytes: number; content_type: string; file_status: string; is_folder: number;
  deleted_at: number | null;
}
const SHARE_ROOT_SQL = `SELECT s.*, f.name AS file_name, f.bucket_id, f.object_key, f.size_bytes, f.content_type, f.status AS file_status, f.is_folder, f.deleted_at
  FROM shares s JOIN files f ON f.id = s.file_id WHERE s.token_hash = ?`;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, account_id TEXT NOT NULL UNIQUE,
    credentials_ciphertext TEXT NOT NULL, analytics_token_ciphertext TEXT, usage_cycle_day INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'unknown'
  )`,
  `CREATE TABLE IF NOT EXISTS r2_usage_snapshots (
    account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    period_start TEXT NOT NULL, class_a_requests INTEGER NOT NULL DEFAULT 0, class_b_requests INTEGER NOT NULL DEFAULT 0,
    unclassified_requests INTEGER NOT NULL DEFAULT 0, refreshed_at INTEGER NOT NULL DEFAULT 0, last_error TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS buckets (
    id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
    name TEXT NOT NULL, quota_bytes INTEGER NOT NULL CHECK(quota_bytes >= 0),
    used_bytes INTEGER NOT NULL DEFAULT 0 CHECK(used_bytes >= 0),
    reserved_bytes INTEGER NOT NULL DEFAULT 0 CHECK(reserved_bytes >= 0),
     enabled INTEGER NOT NULL DEFAULT 1, scan_status TEXT NOT NULL DEFAULT 'pending', last_scanned_at INTEGER,
     active_scan_id TEXT,
     created_at INTEGER NOT NULL, UNIQUE(account_id, name)
   )`,
  `CREATE TABLE IF NOT EXISTS bucket_scan_seen (
     bucket_id TEXT NOT NULL, scan_id TEXT NOT NULL, object_key TEXT NOT NULL,
     PRIMARY KEY(bucket_id, scan_id, object_key)
   )`,
  `CREATE TABLE IF NOT EXISTS files (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, parent_id TEXT REFERENCES files(id) ON DELETE RESTRICT,
    bucket_id TEXT REFERENCES buckets(id) ON DELETE RESTRICT, object_key TEXT,
    size_bytes INTEGER NOT NULL DEFAULT 0 CHECK(size_bytes >= 0), content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
    etag TEXT, checksum TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    is_folder INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'ready', deleted_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_files_parent_name ON files(parent_id, name COLLATE NOCASE)`,
  `CREATE INDEX IF NOT EXISTS idx_files_bucket ON files(bucket_id)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_files_bucket_object ON files(bucket_id, object_key) WHERE bucket_id IS NOT NULL AND object_key IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS upload_sessions (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, parent_id TEXT REFERENCES files(id) ON DELETE RESTRICT,
    bucket_id TEXT NOT NULL REFERENCES buckets(id) ON DELETE RESTRICT, object_key TEXT NOT NULL UNIQUE,
    size_bytes INTEGER NOT NULL CHECK(size_bytes >= 0), content_type TEXT NOT NULL,
    status TEXT NOT NULL, strategy TEXT NOT NULL, multipart_upload_id TEXT,
    part_size INTEGER NOT NULL, part_count INTEGER NOT NULL, fingerprint TEXT NOT NULL,
    reservation_bytes INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, error TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_upload_status ON upload_sessions(status, updated_at)`,
  `CREATE TABLE IF NOT EXISTS upload_parts (
    session_id TEXT NOT NULL REFERENCES upload_sessions(id) ON DELETE CASCADE,
    part_number INTEGER NOT NULL, etag TEXT NOT NULL, size_bytes INTEGER NOT NULL,
    PRIMARY KEY(session_id, part_number)
  )`,
  `CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY, type TEXT NOT NULL, status TEXT NOT NULL, payload TEXT NOT NULL,
    progress INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL DEFAULT 0, attempt INTEGER NOT NULL DEFAULT 0,
    next_run_at INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, error TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_jobs_status_next ON jobs(status, next_run_at)`,
  `CREATE TABLE IF NOT EXISTS shares (
    id TEXT PRIMARY KEY, file_id TEXT NOT NULL REFERENCES files(id) ON DELETE RESTRICT,
    token_hash TEXT NOT NULL UNIQUE, token_ciphertext TEXT, password_salt TEXT, password_hash TEXT, expires_at INTEGER,
    max_downloads INTEGER, downloads INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, revoked_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_shares_file ON shares(file_id)`,
  `CREATE TABLE IF NOT EXISTS share_tickets (
    token_hash TEXT PRIMARY KEY, share_id TEXT NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
    file_id TEXT, expires_at INTEGER NOT NULL, used_at INTEGER, created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_share_tickets_expiry ON share_tickets(expires_at, used_at)`,
  `CREATE TABLE IF NOT EXISTS transfer_events (
    id TEXT PRIMARY KEY, type TEXT NOT NULL, file_id TEXT NOT NULL, file_name TEXT NOT NULL,
    status TEXT NOT NULL, size_bytes INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, completed_at INTEGER, error TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_transfer_events_created ON transfer_events(created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS auth_attempts (client_key TEXT PRIMARY KEY, failures INTEGER NOT NULL, window_start INTEGER NOT NULL, blocked_until INTEGER NOT NULL DEFAULT 0, in_flight INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS migration_cleanup (
    cleanup_id TEXT PRIMARY KEY, file_id TEXT NOT NULL, source_bucket_id TEXT NOT NULL, size_bytes INTEGER NOT NULL, completed_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS audit_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, event_type TEXT NOT NULL, actor TEXT NOT NULL,
    target_id TEXT, details TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL
  )`,
];

function one<T>(cursor: { toArray(): T[] }): T | undefined { return cursor.toArray()[0]; }
function fileDto(row: FileRow, folderSummary?: FolderSummaryRow): FileDto {
  const isFolder = Boolean(row.is_folder);
  const bucketCount = isFolder ? Number(folderSummary?.bucket_count ?? 0) : row.bucket_id ? 1 : 0;
  return {
    id: row.id, name: row.name, parentId: row.parent_id,
    bucketId: isFolder && bucketCount === 1 ? folderSummary?.bucket_id ?? null : row.bucket_id,
    bucketCount, objectKey: row.object_key,
    sizeBytes: isFolder ? Number(folderSummary?.size_bytes ?? 0) : Number(row.size_bytes), contentType: row.content_type,
    etag: row.etag, checksum: row.checksum, createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at), isFolder, status: row.status, deletedAt: row.deleted_at == null ? null : Number(row.deleted_at),
  };
}
function uploadDto(row: UploadRow) {
  return {
    id: row.id, name: row.name, parentId: row.parent_id, bucketId: row.bucket_id,
    objectKey: row.object_key, sizeBytes: Number(row.size_bytes), contentType: row.content_type,
    status: row.status, strategy: row.strategy, multipartUploadId: row.multipart_upload_id,
    partSize: Number(row.part_size), partCount: Number(row.part_count), fingerprint: row.fingerprint,
    createdAt: Number(row.created_at), updatedAt: Number(row.updated_at), error: row.error,
  };
}

export class DriveCatalog {
  private readonly sql: SqlStorage;

  constructor(private readonly ctx: DurableObjectState, _env: Env) {
    this.sql = ctx.storage.sql;
    for (const statement of SCHEMA) this.sql.exec(statement);
    // CREATE TABLE IF NOT EXISTS does not add columns to an existing Durable Object DB.
    // Keep these additive migrations safe for upgrades from earlier project versions.
    this.ensureColumn('files', 'deleted_at', 'INTEGER');
    this.ensureColumn('buckets', 'active_scan_id', 'TEXT');
    this.ensureColumn('shares', 'token_ciphertext', 'TEXT');
    this.ensureColumn('share_tickets', 'file_id', 'TEXT');
    this.ensureColumn('accounts', 'analytics_token_ciphertext', 'TEXT');
    this.ensureColumn('accounts', 'usage_cycle_day', 'INTEGER NOT NULL DEFAULT 1');
    this.ensureColumn('auth_attempts', 'in_flight', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureDefaultFolders();
  }

  private ensureColumn(table: string, column: string, declaration: string): void {
    const columns = this.sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray();
    if (!columns.some((item) => item.name === column)) this.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${declaration}`);
  }

  private ensureDefaultFolders(): void {
    const marker = 'default_folders_v1_initialized_at';
    if (this.setting(marker)) return;
    // Seed new catalogs and existing installations once. Keep user moves/deletions on later starts.
    this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      for (const name of ['图片', '文档', '视频', '音频']) {
        if (one(this.sql.exec('SELECT id FROM files WHERE name = ? AND parent_id IS NULL AND deleted_at IS NULL LIMIT 1', name))) continue;
        if (one(this.sql.exec("SELECT id FROM upload_sessions WHERE name = ? AND parent_id IS NULL AND status NOT IN ('complete','aborted') LIMIT 1", name))) continue;
        this.sql.exec(
          `INSERT INTO files(id, name, parent_id, bucket_id, object_key, size_bytes, content_type, created_at, updated_at, is_folder, status)
           VALUES(?, ?, NULL, NULL, NULL, 0, 'inode/directory', ?, ?, 1, 'ready')`,
          crypto.randomUUID(), name, now, now,
        );
      }
      // Commit the marker together with the folders so a failed migration can be retried.
      this.putSetting(marker, String(now));
    });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/internal/, '') || '/';
    try {
      if (path === '/setup/status' && request.method === 'GET') return json({ configured: Boolean(this.setting('admin_username')) });
      if (path === '/stats' && request.method === 'GET') return json({ files: one(this.sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM files WHERE is_folder=0 AND deleted_at IS NULL'))?.count ?? 0, folders: one(this.sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM files WHERE is_folder=1 AND deleted_at IS NULL'))?.count ?? 0 });
      if (path === '/setup' && request.method === 'POST') return await this.setup(await readJson<SetupInput>(request));
      if (path === '/auth/session' && request.method === 'GET') return json({ username: this.setting('admin_username'), sessionVersion: this.sessionVersion() });
      if (path === '/auth/record' && request.method === 'GET') return json({ username: this.setting('admin_username'), salt: this.setting('admin_salt'), passwordHash: this.setting('admin_hash'), sessionVersion: this.sessionVersion() });
      if (path === '/auth/credentials' && request.method === 'PATCH') return this.updateCredentials(await readJson<CredentialsInput>(request));
      if (path === '/auth/rate/check' && request.method === 'POST') return this.checkLoginRate(await readJson<{ clientKey: string }>(request));
      if (path === '/auth/rate/reserve' && request.method === 'POST') return this.reserveLoginAttempt(await readJson<{ clientKey: string }>(request));
      if (path === '/auth/rate/failure' && request.method === 'POST') return this.recordLoginFailure(await readJson<{ clientKey: string; reserved?: boolean }>(request));
      if (path === '/auth/rate/success' && request.method === 'POST') return this.resetLoginRate(await readJson<{ clientKey: string; reserved?: boolean }>(request));
      if (path === '/auth/rate/release' && request.method === 'POST') return this.releaseLoginAttempt(await readJson<{ clientKey: string }>(request));
      if (path === '/accounts' && request.method === 'GET') return this.listAccounts();
      if (path === '/accounts' && request.method === 'POST') return this.createAccount(await readJson<AccountInput>(request));
      const usageAccountMatch = /^\/accounts\/([^/]+)\/usage$/.exec(path);
      if (usageAccountMatch && request.method === 'GET') return this.getAccountUsage(usageAccountMatch[1]);
      const usageTokenMatch = /^\/accounts\/([^/]+)\/usage-token$/.exec(path);
      if (usageTokenMatch && request.method === 'PUT') return this.setAccountUsageToken(usageTokenMatch[1], await readJson<{ tokenCiphertext: string | null; cycleDay: number }>(request));
      const usageSnapshotMatch = /^\/accounts\/([^/]+)\/usage-snapshot$/.exec(path);
      if (usageSnapshotMatch && request.method === 'PUT') return this.saveAccountUsageSnapshot(usageSnapshotMatch[1], await readJson<{ periodStart: string; classARequests: number; classBRequests: number; unclassifiedRequests: number; refreshedAt: number; lastError?: string | null }>(request));
      if (path.startsWith('/accounts/') && request.method === 'GET') return this.getAccount(path.split('/')[2]);
      if (path.startsWith('/accounts/') && request.method === 'DELETE') return this.deleteAccount(path.split('/')[2]);
      if (path === '/buckets' && request.method === 'GET') return this.listBuckets();
      if (path === '/buckets' && request.method === 'POST') return this.createBucket(await readJson<BucketInput>(request));
      if (path.startsWith('/buckets/') && path.endsWith('/scan-start') && request.method === 'POST') return this.startBucketScan(path.split('/')[2], await readJson<{ scanId: string }>(request));
      if (path.startsWith('/buckets/') && path.endsWith('/scan-finish') && request.method === 'POST') return this.finishBucketScan(path.split('/')[2], await readJson<{ scanId: string }>(request));
      if (path.startsWith('/buckets/') && path.endsWith('/scan-fail') && request.method === 'POST') return this.failBucketScan(path.split('/')[2], await readJson<{ scanId: string }>(request));
      if (path.startsWith('/buckets/') && path.endsWith('/missing') && request.method === 'POST') return this.markBucketMissing(path.split('/')[2]);
      if (path === '/scan/import' && request.method === 'POST') return this.importObjects(await readJson<Record<string, unknown>>(request));
      if (path.startsWith('/buckets/') && request.method === 'GET') return this.getBucket(path.split('/')[2]);
      if (path.startsWith('/buckets/') && request.method === 'PATCH') return this.updateBucket(path.split('/')[2], await readJson<Record<string, unknown>>(request));
      if (path.startsWith('/buckets/') && request.method === 'DELETE') return this.deleteBucket(path.split('/')[2]);
      if (path === '/uploads/reserve' && request.method === 'POST') return this.reserveUpload(await readJson<UploadReservationInput>(request));
      if (path === '/uploads' && request.method === 'GET') return this.listUploads();
      if (path === '/uploads/history' && request.method === 'DELETE') return this.clearUploadHistory();
      if (path.startsWith('/uploads/') && path.endsWith('/history') && request.method === 'DELETE') return this.deleteUploadHistory(path.split('/')[2]);
      if (path.startsWith('/uploads/') && request.method === 'GET') return this.getUpload(path.split('/')[2]);
      if (path.startsWith('/uploads/') && path.endsWith('/start') && request.method === 'POST') return this.startUpload(path.split('/')[2]);
      if (path.startsWith('/uploads/') && path.endsWith('/complete-reserve') && request.method === 'POST') return this.reserveUploadCompletion(path.split('/')[2]);
      if (path.startsWith('/uploads/') && path.endsWith('/abort-reserve') && request.method === 'POST') return this.reserveUploadAbort(path.split('/')[2]);
      if (path.startsWith('/uploads/') && path.endsWith('/multipart') && request.method === 'POST') return this.setMultipart(path.split('/')[2], await readJson<{ uploadId: string }>(request));
      if (path.startsWith('/uploads/') && path.endsWith('/part') && request.method === 'POST') return this.recordPart(path.split('/')[2], await readJson<{ partNumber: number; etag: string; sizeBytes: number }>(request));
      if (path.startsWith('/uploads/') && path.endsWith('/failed') && request.method === 'POST') return this.failUpload(path.split('/')[2], await readJson<{ error: string }>(request));
      if (path.startsWith('/uploads/') && path.endsWith('/commit') && request.method === 'POST') return this.commitUpload(path.split('/')[2], await readJson<{ etag?: string | null; checksum?: string | null }>(request));
      if (path.startsWith('/uploads/') && path.endsWith('/abort-commit') && request.method === 'POST') return this.abortUpload(path.split('/')[2]);
      if (path === '/files' && request.method === 'GET') return this.listFiles(url.searchParams.get('parentId'), url.searchParams.get('bucketId'));
      if (path === '/files/category' && request.method === 'GET') return this.listFilesByCategory(url.searchParams.get('type'), url.searchParams.get('bucketId'));
      if (path === '/files/category-counts' && request.method === 'GET') return this.categoryCounts(url.searchParams.get('parentId'), url.searchParams.get('bucketId'));
      if (path === '/folders' && request.method === 'GET') return this.listFolders();
      if (path === '/trash' && request.method === 'GET') return this.listTrash();
      if (path === '/transfer-events' && request.method === 'GET') return this.listTransferEvents();
      if (path === '/transfer-events' && request.method === 'POST') return this.addTransferEvent(await readJson<Record<string, unknown>>(request));
      if (path === '/transfer-events' && request.method === 'DELETE') return this.clearTransferEvents();
      if (path.startsWith('/transfer-events/') && request.method === 'DELETE') return this.deleteTransferEvent(path.split('/')[2]);
      if (path === '/shares/history' && request.method === 'DELETE') return this.clearShareHistory();
      if (path === '/files/folder' && request.method === 'POST') return this.createFolder(await readJson<{ id: string; name: string; parentId?: string | null; createdAt: number }>(request));
      if (path.startsWith('/files/') && path.endsWith('/trash') && request.method === 'POST') return this.trashFile(path.split('/')[2]);
      if (path.startsWith('/files/') && path.endsWith('/restore') && request.method === 'POST') return this.restoreFile(path.split('/')[2]);
      if (path.startsWith('/files/') && path.endsWith('/move-parent') && request.method === 'POST') return this.moveParent(path.split('/')[2], await readJson<{ parentId?: string | null }>(request));
      if (path.startsWith('/files/') && path.endsWith('/trash-tree') && request.method === 'GET') return this.getTrashTree(path.split('/')[2]);
      if (path.startsWith('/files/') && path.endsWith('/permanent-commit') && request.method === 'POST') return this.permanentDeleteCommit(path.split('/')[2]);
      if (path.startsWith('/files/') && path.endsWith('/migration-reserve') && request.method === 'POST') return this.reserveMigration(path.split('/')[2], await readJson<{ targetBucketId: string }>(request));
      if (path.startsWith('/files/') && path.endsWith('/migration-cancel') && request.method === 'POST') return this.cancelMigration(path.split('/')[2], await readJson<{ targetBucketId: string }>(request));
      if (path.startsWith('/files/') && path.endsWith('/migration-cleanup') && request.method === 'POST') return this.cleanupMigrationSource(path.split('/')[2], await readJson<{ cleanupId: string; sourceBucketId: string; sizeBytes: number }>(request));
      if (path.startsWith('/files/') && path.endsWith('/delete-reserve') && request.method === 'POST') return this.reserveDelete(path.split('/')[2]);
      if (path.startsWith('/files/') && path.endsWith('/delete-commit') && request.method === 'POST') return this.commitDelete(path.split('/')[2]);
      if (path.startsWith('/files/') && path.endsWith('/move') && request.method === 'POST') return this.commitMove(path.split('/')[2], await readJson<{ bucketId: string; objectKey: string; etag?: string | null }>(request));
      if (path.startsWith('/files/') && request.method === 'GET') return this.getFile(path.split('/')[2]);
      if (path.startsWith('/files/') && request.method === 'DELETE') return this.removeFolder(path.split('/')[2]);
      if (path === '/shares' && request.method === 'GET') return this.listShares();
      if (path === '/shares' && request.method === 'POST') return this.createShare(await readJson<Record<string, unknown>>(request));
      if (path.startsWith('/shares/') && path.endsWith('/revoke') && request.method === 'POST') return this.revokeShare(path.split('/')[2]);
      if (path.startsWith('/shares/public/') && path.endsWith('/auth') && request.method === 'GET') return this.getPublicShareAuth(path.split('/')[3]);
      if (path.startsWith('/shares/public/') && path.endsWith('/entries') && request.method === 'POST') return this.getPublicShareEntries(path.split('/')[3], await readJson<{ parentId?: string | null }>(request));
      if (path.startsWith('/shares/public/') && path.endsWith('/record') && request.method === 'GET') return this.getPublicShareRecord(path.split('/')[3], url.searchParams.get('fileId'));
      if (path.startsWith('/shares/public/') && path.endsWith('/ticket') && request.method === 'POST') return this.createShareTicket(path.split('/')[3], await readJson<{ ticketHash: string; ttlSeconds?: number; fileId?: string | null }>(request));
      if (path.startsWith('/shares/public/') && path.endsWith('/redeem') && request.method === 'POST') return this.redeemShareTicket(path.split('/')[3], await readJson<{ ticketHash: string }>(request));
      if (path.startsWith('/shares/public/') && request.method === 'GET') return this.getPublicShare(path.split('/')[3]);
      if (path.startsWith('/shares/public/') && path.endsWith('/consume') && request.method === 'POST') return this.consumeShare(path.split('/')[3], await readJson<{ fileId?: string | null }>(request).catch(() => ({})));
      if (path === '/jobs' && request.method === 'GET') return this.listJobs();
      if (path === '/jobs' && request.method === 'POST') return this.createJob(await readJson<Record<string, unknown>>(request));
      if (path === '/jobs/history' && request.method === 'DELETE') return this.clearJobHistory();
      if (path.startsWith('/jobs/') && request.method === 'GET') return this.getJob(path.split('/')[2]);
      if (path.startsWith('/jobs/') && request.method === 'DELETE') return this.deleteJobHistory(path.split('/')[2]);
      if (path.startsWith('/jobs/') && path.endsWith('/state') && request.method === 'POST') return this.updateJob(path.split('/')[2], await readJson<Record<string, unknown>>(request));
      if (path === '/audit' && request.method === 'POST') return this.addAudit(await readJson<Record<string, unknown>>(request));
      if (path === '/audit' && request.method === 'GET') return this.listAudit();
      return json({ error: 'Internal catalog route not found.', code: 'NOT_FOUND' }, { status: 404 });
    } catch (error) {
      if (error instanceof HttpError) return json({ error: error.message, code: error.code, details: error.details }, { status: error.status });
      console.error('DriveCatalog error', error);
      return json({ error: 'Catalog operation failed.', code: 'CATALOG_ERROR' }, { status: 500 });
    }
  }

  private setting(key: string): string | undefined {
    return one(this.sql.exec<{ value: string }>('SELECT value FROM settings WHERE key = ?', key))?.value;
  }

  private putSetting(key: string, value: string): void {
    this.sql.exec('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, value);
  }

  private async setup(input: SetupInput): Promise<Response> {
    if (this.setting('admin_username')) throw new HttpError(409, 'Initial setup has already been completed.', 'ALREADY_CONFIGURED');
    if (!input.username || !/^[a-zA-Z0-9_.-]{3,64}$/.test(input.username)) throw new HttpError(400, 'Username must be 3–64 characters and use letters, digits, dot, underscore or dash.', 'VALIDATION_ERROR');
    if (!input.salt || !input.passwordHash) throw new HttpError(400, 'Password hash material is missing.', 'VALIDATION_ERROR');
    this.ctx.storage.transactionSync(() => {
      this.putSetting('admin_username', input.username);
      this.putSetting('admin_salt', input.salt);
      this.putSetting('admin_hash', input.passwordHash);
      this.putSetting('initialized_at', String(Date.now()));
    });
    return json({ configured: true }, { status: 201 });
  }

  private sessionVersion(): number {
    return Number(this.setting('admin_session_version') ?? 0);
  }

  private updateCredentials(input: CredentialsInput): Response {
    if (typeof input.username !== 'string' || !/^[a-zA-Z0-9_.-]{3,64}$/.test(input.username)) throw new HttpError(400, '用户名需为 3–64 位字母、数字、点、下划线或短横线。', 'VALIDATION_ERROR');
    const passwordChanged = input.salt !== undefined || input.passwordHash !== undefined;
    if (passwordChanged && (typeof input.salt !== 'string' || !input.salt || typeof input.passwordHash !== 'string' || !input.passwordHash)) throw new HttpError(400, 'Password hash material is missing.', 'VALIDATION_ERROR');
    const sessionVersion = this.ctx.storage.transactionSync(() => {
      const previousUsername = this.setting('admin_username');
      const version = this.sessionVersion();
      // The Worker verifies the current password before hashing a replacement. Reject stale
      // updates if another request changed credentials while that async work was in progress.
      if (!previousUsername || previousUsername !== input.expectedUsername || version !== input.expectedSessionVersion) throw new HttpError(409, '账号信息已被修改，请重新登录后再试。', 'CREDENTIALS_CHANGED');
      if (input.username === previousUsername && !passwordChanged) throw new HttpError(400, '请修改用户名或填写新密码。', 'NO_CHANGES');
      this.putSetting('admin_username', input.username);
      if (passwordChanged) {
        this.putSetting('admin_salt', input.salt!);
        this.putSetting('admin_hash', input.passwordHash!);
      }
      this.putSetting('admin_session_version', String(version + 1));
      this.addAudit({ eventType: 'auth.credentials_updated', actor: previousUsername, details: { previousUsername, username: input.username, passwordChanged } });
      return version + 1;
    });
    return json({ user: { username: input.username }, sessionVersion });
  }

  private checkLoginRate(input: { clientKey: string }): Response {
    const row = one(this.sql.exec<{ failures: number; window_start: number; blocked_until: number; in_flight: number }>(
      'SELECT failures,window_start,blocked_until,in_flight FROM auth_attempts WHERE client_key=?', input.clientKey,
    ));
    if (!row) return json({ allowed: true, retryAfterSeconds: 0 });
    const now = Date.now();
    // An active lockout always wins over the sliding failure-window expiry.
    if (Number(row.blocked_until) > now) return json({ allowed: false, retryAfterSeconds: Math.ceil((Number(row.blocked_until) - now) / 1000) });
    if (now - Number(row.window_start) > 15 * 60_000 && Number(row.in_flight ?? 0) === 0) {
      return json({ allowed: true, retryAfterSeconds: 0 });
    }
    // Pending password verifications count toward the same ceiling. This is a read-only
    // check used by credential changes; login uses reserveLoginAttempt for atomic admission.
    if (Number(row.failures) + Number(row.in_flight ?? 0) >= 8) {
      return json({ allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((Number(row.window_start) + 15 * 60_000 - now) / 1000)) });
    }
    return json({ allowed: true, retryAfterSeconds: 0 });
  }

  private reserveLoginAttempt(input: { clientKey: string }): Response {
    let result = { allowed: false, retryAfterSeconds: 1 };
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      let row = one(this.sql.exec<{ failures: number; window_start: number; blocked_until: number; in_flight: number }>(
        'SELECT failures,window_start,blocked_until,in_flight FROM auth_attempts WHERE client_key=?', input.clientKey,
      ));
      // Never expire a row before checking its explicit lockout; the lockout can outlive
      // the original failure window when the threshold is reached near the window end.
      if (row && Number(row.blocked_until) > now) {
        result = { allowed: false, retryAfterSeconds: Math.ceil((Number(row.blocked_until) - now) / 1000) };
        return;
      }
      if (!row || (now - Number(row.window_start) > 15 * 60_000 && Number(row.in_flight ?? 0) === 0)) {
        this.sql.exec(
          'INSERT INTO auth_attempts(client_key,failures,window_start,blocked_until,in_flight) VALUES(?,0,?,0,0) ON CONFLICT(client_key) DO UPDATE SET failures=0,window_start=excluded.window_start,blocked_until=0,in_flight=0',
          input.clientKey, now,
        );
        row = { failures: 0, window_start: now, blocked_until: 0, in_flight: 0 };
      }
      if (Number(row.failures) + Number(row.in_flight ?? 0) >= 8) {
        const blockedUntil = now + 15 * 60_000;
        this.sql.exec('UPDATE auth_attempts SET blocked_until=? WHERE client_key=?', blockedUntil, input.clientKey);
        result = { allowed: false, retryAfterSeconds: 15 * 60 };
        return;
      }
      this.sql.exec('UPDATE auth_attempts SET in_flight=in_flight+1 WHERE client_key=?', input.clientKey);
      result = { allowed: true, retryAfterSeconds: 0 };
    });
    return json(result);
  }

  private recordLoginFailure(input: { clientKey: string; reserved?: boolean }): Response {
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      const row = one(this.sql.exec<{ failures: number; window_start: number; in_flight: number }>(
        'SELECT failures,window_start,in_flight FROM auth_attempts WHERE client_key=?', input.clientKey,
      ));
      const isActiveWindow = row && now - Number(row.window_start) <= 15 * 60_000;
      const failures = isActiveWindow ? Number(row.failures) + 1 : 1;
      const inFlight = input.reserved ? Math.max(0, Number(row?.in_flight ?? 0) - 1) : Number(row?.in_flight ?? 0);
      const windowStart = isActiveWindow ? Number(row!.window_start) : now;
      const blockedUntil = failures >= 8 ? now + 15 * 60_000 : 0;
      this.sql.exec(
        'INSERT INTO auth_attempts(client_key,failures,window_start,blocked_until,in_flight) VALUES(?,?,?,?,?) ON CONFLICT(client_key) DO UPDATE SET failures=excluded.failures,window_start=excluded.window_start,blocked_until=MAX(auth_attempts.blocked_until,excluded.blocked_until),in_flight=excluded.in_flight',
        input.clientKey, failures, windowStart, blockedUntil, inFlight,
      );
    });
    return this.checkLoginRate(input);
  }

  private resetLoginRate(input: { clientKey: string; reserved?: boolean }): Response {
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      const row = one(this.sql.exec<{ in_flight: number }>('SELECT in_flight FROM auth_attempts WHERE client_key=?', input.clientKey));
      if (!row) return;
      const inFlight = input.reserved ? Math.max(0, Number(row.in_flight ?? 0) - 1) : Number(row.in_flight ?? 0);
      if (inFlight === 0) {
        this.sql.exec('DELETE FROM auth_attempts WHERE client_key=?', input.clientKey);
        return;
      }
      // Keep other concurrently verifying logins reserved while resetting prior failures.
      this.sql.exec('UPDATE auth_attempts SET failures=0,window_start=?,blocked_until=0,in_flight=? WHERE client_key=?', now, inFlight, input.clientKey);
    });
    return json({ ok: true });
  }

  private releaseLoginAttempt(input: { clientKey: string }): Response {
    this.ctx.storage.transactionSync(() => {
      this.sql.exec('UPDATE auth_attempts SET in_flight=MAX(0,in_flight-1) WHERE client_key=?', input.clientKey);
    });
    return json({ ok: true });
  }

  private listAccounts(): Response {
    const rows = this.sql.exec<AccountRow & { bucket_count: number }>(
      `SELECT a.id, a.name, a.account_id, a.credentials_ciphertext, a.analytics_token_ciphertext, a.usage_cycle_day, a.created_at, a.status,
        COUNT(b.id) AS bucket_count FROM accounts a LEFT JOIN buckets b ON b.account_id = a.id
       GROUP BY a.id ORDER BY a.created_at DESC`,
    ).toArray();
    return json(rows.map((row) => ({
      id: row.id, name: row.name, accountId: row.account_id, createdAt: row.created_at,
      status: row.status, bucketCount: row.bucket_count,
      usageTokenConfigured: Boolean(row.analytics_token_ciphertext), usageCycleDay: Number(row.usage_cycle_day ?? 1),
    })));
  }

  private createAccount(input: AccountInput): Response {
    if (this.sql.exec('SELECT id FROM accounts WHERE account_id = ?', input.accountId).toArray().length) throw new HttpError(409, 'This R2 account is already connected.', 'ACCOUNT_EXISTS');
    const tokenCiphertext = input.analyticsTokenCiphertext ?? null;
    const cycleDay = input.usageCycleDay ?? 1;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec('INSERT INTO accounts(id, name, account_id, credentials_ciphertext, created_at, status) VALUES(?, ?, ?, ?, ?, ?)', input.id, input.name, input.accountId, input.credentialsCiphertext, input.createdAt, 'healthy');
      this.setAccountUsageToken(input.id, { tokenCiphertext, cycleDay });
      if (tokenCiphertext && input.usageSnapshot) this.saveAccountUsageSnapshot(input.id, input.usageSnapshot);
    });
    return json({ id: input.id, name: input.name, accountId: input.accountId, createdAt: input.createdAt, status: 'healthy', bucketCount: 0, usageTokenConfigured: Boolean(tokenCiphertext), usageCycleDay: cycleDay }, { status: 201 });
  }

  private getAccount(id: string): Response {
    const row = one(this.sql.exec<AccountRow>('SELECT * FROM accounts WHERE id = ?', id));
    if (!row) throw new HttpError(404, 'Account not found.', 'ACCOUNT_NOT_FOUND');
    return json({ ...row, accountId: row.account_id });
  }

  private getAccountUsage(id: string): Response {
    const account = one(this.sql.exec<{ id: string; account_id: string; name: string; analytics_token_ciphertext: string | null; usage_cycle_day: number }>(
      'SELECT id, account_id, name, analytics_token_ciphertext, usage_cycle_day FROM accounts WHERE id = ?', id,
    ));
    if (!account) throw new HttpError(404, 'Account not found.', 'ACCOUNT_NOT_FOUND');
    const row = one(this.sql.exec<{ period_start: string; class_a_requests: number; class_b_requests: number; unclassified_requests: number; refreshed_at: number; last_error: string | null }>(
      'SELECT period_start, class_a_requests, class_b_requests, unclassified_requests, refreshed_at, last_error FROM r2_usage_snapshots WHERE account_id = ?', id,
    ));
    return json({
      accountId: account.account_id, accountName: account.name, tokenConfigured: Boolean(account.analytics_token_ciphertext), cycleDay: Number(account.usage_cycle_day ?? 1),
      snapshot: row ? { periodStart: row.period_start, classARequests: Number(row.class_a_requests), classBRequests: Number(row.class_b_requests), unclassifiedRequests: Number(row.unclassified_requests), refreshedAt: Number(row.refreshed_at), lastError: row.last_error } : null,
    });
  }

  private setAccountUsageToken(id: string, input: { tokenCiphertext: string | null; cycleDay: number }): Response {
    const exists = one(this.sql.exec<{ id: string }>('SELECT id FROM accounts WHERE id = ?', id));
    if (!exists) throw new HttpError(404, 'Account not found.', 'ACCOUNT_NOT_FOUND');
    if (!Number.isInteger(input.cycleDay) || input.cycleDay < 1 || input.cycleDay > 31) throw new HttpError(400, 'Usage cycle day must be between 1 and 31.', 'VALIDATION_ERROR');
    if (input.tokenCiphertext !== null && (typeof input.tokenCiphertext !== 'string' || input.tokenCiphertext.length < 20)) throw new HttpError(400, 'Encrypted analytics token is invalid.', 'VALIDATION_ERROR');
    this.sql.exec('UPDATE accounts SET analytics_token_ciphertext = ?, usage_cycle_day = ? WHERE id = ?', input.tokenCiphertext, input.cycleDay, id);
    if (input.tokenCiphertext === null) this.sql.exec('DELETE FROM r2_usage_snapshots WHERE account_id = ?', id);
    return json({ ok: true, tokenConfigured: Boolean(input.tokenCiphertext), cycleDay: input.cycleDay });
  }

  private saveAccountUsageSnapshot(id: string, input: { periodStart: string; classARequests: number; classBRequests: number; unclassifiedRequests: number; refreshedAt: number; lastError?: string | null }): Response {
    const exists = one(this.sql.exec<{ id: string }>('SELECT id FROM accounts WHERE id = ?', id));
    if (!exists) throw new HttpError(404, 'Account not found.', 'ACCOUNT_NOT_FOUND');
    const periodStart = String(input.periodStart ?? '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(periodStart)) throw new HttpError(400, 'Usage period start is invalid.', 'VALIDATION_ERROR');
    const counts = [input.classARequests, input.classBRequests, input.unclassifiedRequests, input.refreshedAt];
    if (counts.some((value) => !Number.isSafeInteger(value) || value < 0)) throw new HttpError(400, 'Usage counts must be non-negative integers.', 'VALIDATION_ERROR');
    this.sql.exec(
      `INSERT INTO r2_usage_snapshots(account_id, period_start, class_a_requests, class_b_requests, unclassified_requests, refreshed_at, last_error)
       VALUES(?, ?, ?, ?, ?, ?, ?) ON CONFLICT(account_id) DO UPDATE SET period_start=excluded.period_start,
       class_a_requests=excluded.class_a_requests, class_b_requests=excluded.class_b_requests,
       unclassified_requests=excluded.unclassified_requests, refreshed_at=excluded.refreshed_at, last_error=excluded.last_error`,
      id, periodStart, input.classARequests, input.classBRequests, input.unclassifiedRequests, input.refreshedAt, input.lastError ?? null,
    );
    return json({ ok: true });
  }

  private deleteAccount(id: string): Response {
    const count = one(this.sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM buckets WHERE account_id = ?', id))?.count ?? 0;
    if (count > 0) throw new HttpError(409, 'Remove or move all buckets before disconnecting this account.', 'ACCOUNT_HAS_BUCKETS');
    this.sql.exec('DELETE FROM r2_usage_snapshots WHERE account_id = ?', id);
    this.sql.exec('DELETE FROM accounts WHERE id = ?', id);
    return json({ ok: true });
  }

  private listBuckets(): Response {
    const rows = this.sql.exec<BucketRow & { account_name: string }>(
      `SELECT b.*, a.name AS account_name FROM buckets b JOIN accounts a ON a.id = b.account_id ORDER BY a.name, b.name`,
    ).toArray();
    return json(rows.map((row) => ({
      id: row.id, accountId: row.account_id, accountName: row.account_name, name: row.name,
      quotaBytes: Number(row.quota_bytes), usedBytes: Number(row.used_bytes), reservedBytes: Number(row.reserved_bytes),
      enabled: Boolean(row.enabled), availableBytes: Math.max(0, Number(row.quota_bytes) - Number(row.used_bytes) - Number(row.reserved_bytes)),
      scanStatus: row.scan_status ?? 'pending', lastScannedAt: row.last_scanned_at == null ? null : Number(row.last_scanned_at), createdAt: Number(row.created_at),
    })));
  }

  private createBucket(input: BucketInput): Response {
    if (!one(this.sql.exec('SELECT id FROM accounts WHERE id = ?', input.accountId))) throw new HttpError(404, 'Connected account not found.', 'ACCOUNT_NOT_FOUND');
    this.sql.exec('INSERT INTO buckets(id, account_id, name, quota_bytes, created_at) VALUES(?, ?, ?, ?, ?)', input.id, input.accountId, input.name, input.quotaBytes, input.createdAt);
    return json({ id: input.id, accountId: input.accountId, name: input.name, quotaBytes: input.quotaBytes, usedBytes: 0, reservedBytes: 0, enabled: true, availableBytes: input.quotaBytes, scanStatus: 'pending', lastScannedAt: null, createdAt: input.createdAt }, { status: 201 });
  }

  private getBucket(id: string): Response {
    const row = one(this.sql.exec<BucketRow & { account_name: string }>(
      'SELECT b.*, a.name AS account_name FROM buckets b JOIN accounts a ON a.id=b.account_id WHERE b.id=?', id,
    ));
    if (!row) throw new HttpError(404, 'Bucket not found.', 'BUCKET_NOT_FOUND');
    return json({ ...row, accountId: row.account_id, accountName: row.account_name, quotaBytes: Number(row.quota_bytes), usedBytes: Number(row.used_bytes), reservedBytes: Number(row.reserved_bytes), enabled: Boolean(row.enabled), scanStatus: row.scan_status ?? 'pending', lastScannedAt: row.last_scanned_at == null ? null : Number(row.last_scanned_at) });
  }

  private updateBucket(id: string, input: Record<string, unknown>): Response {
    const bucket = one(this.sql.exec<BucketRow>('SELECT * FROM buckets WHERE id = ?', id));
    if (!bucket) throw new HttpError(404, 'Bucket not found.', 'BUCKET_NOT_FOUND');
    if (input.quotaBytes !== undefined) {
      const quota = Number(input.quotaBytes);
      if (!Number.isSafeInteger(quota) || quota < Number(bucket.used_bytes) + Number(bucket.reserved_bytes)) throw new HttpError(409, 'Quota cannot be lower than used plus reserved capacity.', 'QUOTA_TOO_LOW');
      this.sql.exec('UPDATE buckets SET quota_bytes = ? WHERE id = ?', quota, id);
    }
    if (input.enabled !== undefined) this.sql.exec('UPDATE buckets SET enabled = ? WHERE id = ?', input.enabled ? 1 : 0, id);
    return json({ ok: true });
  }

  private deleteBucket(id: string): Response {
    const bucket = one(this.sql.exec<BucketRow>('SELECT * FROM buckets WHERE id = ?', id));
    if (!bucket) throw new HttpError(404, 'Bucket not found.', 'BUCKET_NOT_FOUND');
    if (['pending', 'scanning'].includes(bucket.scan_status ?? 'pending')) throw new HttpError(409, 'Bucket inventory scan is still running. Retry or wait for the scan before detaching it.', 'BUCKET_SCAN_ACTIVE');
    if (Number(bucket.used_bytes) > 0 || Number(bucket.reserved_bytes) > 0) throw new HttpError(409, 'Bucket has used or reserved capacity. Remove managed data and finish all jobs before detaching it.', 'BUCKET_HAS_DATA');
    const files = one(this.sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM files WHERE bucket_id = ?', id))?.count ?? 0;
    const active = one(this.sql.exec<{ count: number }>(`SELECT COUNT(*) AS count FROM upload_sessions WHERE bucket_id = ? AND status NOT IN ('complete', 'aborted')`, id))?.count ?? 0;
    if (files || active) throw new HttpError(409, 'Bucket still contains managed files or active uploads.', 'BUCKET_NOT_EMPTY');
    this.sql.exec('DELETE FROM buckets WHERE id = ?', id);
    return json({ ok: true });
  }

  private startBucketScan(id: string, input: { scanId: string }): Response {
    const bucket = one(this.sql.exec<BucketRow>('SELECT * FROM buckets WHERE id = ?', id));
    if (!bucket) throw new HttpError(404, 'Bucket not found.', 'BUCKET_NOT_FOUND');
    if (!input.scanId) throw new HttpError(400, 'Scan ID is required.', 'INVALID_SCAN_ID');
    if (bucket.active_scan_id && bucket.active_scan_id !== input.scanId) throw new HttpError(409, 'Another bucket scan is already running.', 'BUCKET_SCAN_ACTIVE');
    if (bucket.active_scan_id !== input.scanId) {
      this.sql.exec('DELETE FROM bucket_scan_seen WHERE bucket_id = ? AND scan_id = ?', id, input.scanId);
      this.sql.exec("UPDATE buckets SET scan_status = 'scanning', active_scan_id = ? WHERE id = ?", input.scanId, id);
    }
    return json({ ok: true, scanStatus: 'scanning' });
  }

  private finishBucketScan(id: string, input: { scanId: string; missing?: boolean }): Response {
    const bucket = one(this.sql.exec<BucketRow>('SELECT * FROM buckets WHERE id = ?', id));
    if (!bucket) throw new HttpError(404, 'Bucket not found.', 'BUCKET_NOT_FOUND');
    if (!input.scanId || bucket.active_scan_id !== input.scanId) throw new HttpError(409, 'Bucket scan was superseded; refusing to finalize a stale inventory.', 'BUCKET_SCAN_STALE');
    this.ctx.storage.transactionSync(() => {
      if (input.missing) this.sql.exec('DELETE FROM bucket_scan_seen WHERE bucket_id = ? AND scan_id = ?', id, input.scanId);
      const stale = this.sql.exec<{ id: string; size_bytes: number } & Record<string, SqlStorageValue>>(
        `SELECT f.id, f.size_bytes FROM files f WHERE f.bucket_id = ? AND f.object_key IS NOT NULL
         AND f.deleted_at IS NULL AND NOT EXISTS (
           SELECT 1 FROM bucket_scan_seen seen WHERE seen.bucket_id = f.bucket_id AND seen.scan_id = ? AND seen.object_key = f.object_key
         )`, id, input.scanId,
      ).toArray();
      for (const file of stale) {
        this.sql.exec('UPDATE buckets SET used_bytes = MAX(0, used_bytes - ?) WHERE id = ?', Number(file.size_bytes), id);
        this.sql.exec("UPDATE files SET deleted_at = ?, status = 'ready', updated_at = ? WHERE id = ?", Date.now(), Date.now(), file.id);
      }
      // Older scans created visible folders from internal managed/v1 object
      // keys before matching them to existing logical files. Remove only empty
      // scan-imported folders; user-created folders use inode/directory.
      while (one(this.sql.exec<{ count: number }>(
        `SELECT COUNT(*) AS count FROM files folder WHERE folder.is_folder = 1
         AND folder.content_type = 'application/x-directory' AND folder.deleted_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM files child WHERE child.parent_id = folder.id)
         AND NOT EXISTS (SELECT 1 FROM upload_sessions upload WHERE upload.parent_id = folder.id)
         AND NOT EXISTS (SELECT 1 FROM shares share WHERE share.file_id = folder.id)`,
      ))?.count) {
        this.sql.exec(
          `DELETE FROM files WHERE is_folder = 1 AND content_type = 'application/x-directory' AND deleted_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM files child WHERE child.parent_id = files.id)
           AND NOT EXISTS (SELECT 1 FROM upload_sessions upload WHERE upload.parent_id = files.id)
           AND NOT EXISTS (SELECT 1 FROM shares share WHERE share.file_id = files.id)`,
        );
      }
      this.sql.exec('DELETE FROM bucket_scan_seen WHERE bucket_id = ? AND scan_id = ?', id, input.scanId);
      this.sql.exec('UPDATE buckets SET scan_status = ?, active_scan_id = NULL, last_scanned_at = ? WHERE id = ?', input.missing ? 'missing' : 'ready', Date.now(), id);
    });
    return json({ ok: true, scanStatus: input.missing ? 'missing' : 'ready' });
  }

  private markBucketMissing(id: string): Response {
    const bucket = one(this.sql.exec<BucketRow>('SELECT * FROM buckets WHERE id = ?', id));
    if (!bucket) throw new HttpError(404, 'Bucket not found.', 'BUCKET_NOT_FOUND');
    this.sql.exec("UPDATE buckets SET scan_status = 'missing', active_scan_id = NULL WHERE id = ?", id);
    return json({ ok: true, scanStatus: 'missing' });
  }

  private failBucketScan(id: string, input: { scanId: string }): Response {
    if (!input.scanId) throw new HttpError(400, 'Scan ID is required.', 'INVALID_SCAN_ID');
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("UPDATE buckets SET scan_status = 'error', active_scan_id = NULL WHERE id = ? AND (active_scan_id = ? OR (active_scan_id IS NULL AND scan_status != 'ready'))", id, input.scanId);
      this.sql.exec('DELETE FROM bucket_scan_seen WHERE bucket_id = ? AND scan_id = ?', id, input.scanId);
    });
    return json({ ok: true });
  }

  private importObjects(input: Record<string, unknown>): Response {
    const bucketId = String(input.bucketId ?? '');
    const scanId = String(input.scanId ?? '');
    const objects = input.objects;
    if (!Array.isArray(objects) || objects.length > 1000) throw new HttpError(400, 'A scan batch must contain at most 1,000 objects.', 'INVALID_SCAN_BATCH');
    const bucket = one(this.sql.exec<BucketRow>('SELECT * FROM buckets WHERE id = ?', bucketId));
    if (!bucket) throw new HttpError(404, 'Bucket not found.', 'BUCKET_NOT_FOUND');
    if (!scanId || bucket.active_scan_id !== scanId) throw new HttpError(409, 'Bucket scan was superseded; refusing to import stale inventory.', 'BUCKET_SCAN_STALE');
    let imported = 0;
    let updated = 0;
    let bytesAdded = 0;
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      for (const raw of objects) {
        if (!raw || typeof raw !== 'object') throw new HttpError(400, 'Invalid object in scan batch.', 'INVALID_SCAN_OBJECT');
        const object = raw as { key?: unknown; size?: unknown; etag?: unknown; lastModified?: unknown };
        if (typeof object.key !== 'string' || !object.key.length || object.key.length > 2048) throw new HttpError(400, 'Invalid R2 object key in scan batch.', 'INVALID_SCAN_OBJECT');
        const size = Number(object.size);
        if (!Number.isSafeInteger(size) || size < 0) throw new HttpError(400, 'Invalid R2 object size in scan batch.', 'INVALID_SCAN_OBJECT');
        const key = object.key;
        this.sql.exec('INSERT OR IGNORE INTO bucket_scan_seen(bucket_id, scan_id, object_key) VALUES(?, ?, ?)', bucketId, scanId, key);
        const etag = typeof object.etag === 'string' ? object.etag : null;
        const lastModified = typeof object.lastModified === 'number' && Number.isSafeInteger(object.lastModified) ? object.lastModified : now;
        // Empty S3-style folder marker objects do not contain file bytes; folders are reconstructed from child keys.
        if (key.endsWith('/') && size === 0) continue;
        // Managed object keys are an internal storage detail. Match them to the
        // existing logical file before interpreting arbitrary R2 keys as paths.
        const existing = one(this.sql.exec<FileRow>('SELECT * FROM files WHERE bucket_id = ? AND object_key = ?', bucketId, key));
        if (existing) {
          const oldSize = Number(existing.size_bytes);
          if (existing.deleted_at != null) {
            this.sql.exec('UPDATE buckets SET used_bytes = used_bytes + ? WHERE id = ?', size, bucketId);
            this.sql.exec('UPDATE files SET size_bytes = ?, etag = ?, updated_at = ?, deleted_at = NULL, status = ? WHERE id = ?', size, etag, now, 'ready', existing.id);
            imported += 1;
            bytesAdded += size;
            continue;
          }
          if (oldSize !== size) {
            this.sql.exec('UPDATE buckets SET used_bytes = MAX(0, used_bytes + ?) WHERE id = ?', size - oldSize, bucketId);
            this.sql.exec('UPDATE files SET size_bytes = ?, etag = ?, updated_at = ? WHERE id = ?', size, etag, now, existing.id);
            updated += 1;
          } else if (existing.etag !== etag) {
            this.sql.exec('UPDATE files SET etag = ?, updated_at = ? WHERE id = ?', etag, now, existing.id);
          }
          continue;
        }
        // An unknown managed key cannot be reconstructed safely because the
        // original user-facing name and logical parent live only in the catalog.
        // Keep it out of the UI rather than exposing "managed/v1" internals.
        if (key.startsWith('managed/v1/')) continue;
        let parentId: string | null = null;
        const segments = key.split('/').filter((segment) => segment.length > 0);
        if (!segments.length) continue;
        const folderSegments = segments.slice(0, -1);
        for (const rawSegment of folderSegments) {
          const segment = this.safeImportedName(rawSegment);
          let folder: { id: string } | undefined = one(this.sql.exec<{ id: string }>('SELECT id FROM files WHERE is_folder = 1 AND parent_id IS ? AND name = ? LIMIT 1', parentId, segment));
          if (!folder) {
            const id = crypto.randomUUID();
            this.sql.exec("INSERT INTO files(id,name,parent_id,bucket_id,object_key,size_bytes,content_type,created_at,updated_at,is_folder,status) VALUES(?,?,?,NULL,NULL,0,'application/x-directory',?,?,1,'ready')", id, segment, parentId, now, now);
            folder = { id };
          }
          parentId = folder.id;
        }
        let name = this.safeImportedName(segments[segments.length - 1] ?? key);
        const sibling = one(this.sql.exec<{ id: string }>('SELECT id FROM files WHERE parent_id IS ? AND name = ? LIMIT 1', parentId, name));
        if (sibling) {
          const suffix = ` (${this.safeImportedName(bucket.name)})`;
          name = `${name.slice(0, Math.max(1, 255 - suffix.length))}${suffix}`;
          let serial = 2;
          while (one(this.sql.exec('SELECT id FROM files WHERE parent_id IS ? AND name = ? LIMIT 1', parentId, name))) {
            const serialSuffix = ` (${this.safeImportedName(bucket.name)} ${serial++})`;
            name = `${this.safeImportedName(segments[segments.length - 1] ?? key).slice(0, Math.max(1, 255 - serialSuffix.length))}${serialSuffix}`;
          }
        }
        this.sql.exec("INSERT INTO files(id,name,parent_id,bucket_id,object_key,size_bytes,content_type,etag,created_at,updated_at,is_folder,status) VALUES(?,?,?,?,?,?,'application/octet-stream',?,?,?,0,'ready')", crypto.randomUUID(), name, parentId, bucketId, key, size, etag, lastModified, now);
        this.sql.exec('UPDATE buckets SET used_bytes = used_bytes + ? WHERE id = ?', size, bucketId);
        imported += 1;
        bytesAdded += size;
      }
      this.sql.exec("UPDATE buckets SET scan_status = 'scanning' WHERE id = ? AND active_scan_id = ?", bucketId, scanId);
    });
    return json({ imported, updated, bytesAdded });
  }

  private safeImportedName(value: string): string {
    const sanitized = value.replace(/[\u0000-\u001f\u007f\\/]/g, '�').trim().slice(0, 255);
    if (!sanitized || sanitized === '.' || sanitized === '..') return '_';
    return sanitized;
  }

  private reserveUpload(input: UploadReservationInput): Response {
    const now = input.createdAt;
    let selected: BucketRow | undefined;
    this.ctx.storage.transactionSync(() => {
      if (input.parentId && !one(this.sql.exec('SELECT id FROM files WHERE id = ? AND is_folder = 1 AND status = ? AND deleted_at IS NULL', input.parentId, 'ready'))) throw new HttpError(404, 'Parent folder not found.', 'FOLDER_NOT_FOUND');
      if (one(this.sql.exec('SELECT id FROM files WHERE name = ? AND parent_id IS ? AND deleted_at IS NULL', input.name, input.parentId))) throw new HttpError(409, 'An item with this name already exists in the folder.', 'NAME_CONFLICT');
      if (one(this.sql.exec("SELECT id FROM upload_sessions WHERE name = ? AND parent_id IS ? AND status NOT IN ('complete','aborted')", input.name, input.parentId))) throw new HttpError(409, 'An upload with this name is already in progress in the folder.', 'NAME_CONFLICT');
      if (one(this.sql.exec('SELECT id FROM upload_sessions WHERE id = ?', input.id))) throw new HttpError(409, 'Upload session already exists.', 'UPLOAD_EXISTS');
      const allocationMode = input.allocationMode ?? 'balanced';
      if (!['balanced', 'mounted_order', 'selected'].includes(allocationMode)) throw new HttpError(400, 'Invalid bucket allocation mode.', 'INVALID_ALLOCATION_MODE');
      if (allocationMode === 'selected') {
        if (!input.selectedBucketId) throw new HttpError(400, 'Select a storage bucket for this upload.', 'BUCKET_REQUIRED');
        selected = one(this.sql.exec<BucketRow>(
          `SELECT * FROM buckets WHERE id = ? AND enabled = 1 AND scan_status = 'ready'
           AND (quota_bytes - used_bytes - reserved_bytes) >= ?`, input.selectedBucketId, input.sizeBytes,
        ));
        if (!selected) throw new HttpError(409, '指定存储桶不可用或剩余空间不足；未切换到其他桶。', 'SELECTED_BUCKET_UNAVAILABLE');
      } else if (allocationMode === 'mounted_order') {
        selected = one(this.sql.exec<BucketRow>(
          `SELECT * FROM buckets WHERE enabled = 1 AND scan_status = 'ready' AND (quota_bytes - used_bytes - reserved_bytes) >= ?
           ORDER BY created_at ASC, id ASC LIMIT 1`, input.sizeBytes,
        ));
      } else {
        selected = one(this.sql.exec<BucketRow>(
          `SELECT * FROM buckets WHERE enabled = 1 AND scan_status = 'ready' AND (quota_bytes - used_bytes - reserved_bytes) >= ?
           ORDER BY CASE WHEN quota_bytes = 0 THEN 1 ELSE (used_bytes + reserved_bytes) * 1.0 / quota_bytes END ASC, created_at ASC LIMIT 1`,
          input.sizeBytes,
        ));
      }
      if (!selected) throw new HttpError(409, '没有可用且剩余空间足够的存储桶。', 'INSUFFICIENT_CAPACITY');
      this.sql.exec('UPDATE buckets SET reserved_bytes = reserved_bytes + ? WHERE id = ?', input.sizeBytes, selected.id);
      this.sql.exec(
        `INSERT INTO upload_sessions(id, name, parent_id, bucket_id, object_key, size_bytes, content_type, status, strategy,
         multipart_upload_id, part_size, part_count, fingerprint, reservation_bytes, created_at, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, 'creating', ?, NULL, ?, ?, ?, ?, ?, ?)`,
        input.id, input.name, input.parentId, selected.id, input.objectKey, input.sizeBytes, input.contentType,
        input.strategy, input.partSize, input.partCount, input.fingerprint, input.sizeBytes, now, now,
      );
    });
    return json({ upload: { id: input.id, bucketId: selected!.id, bucketName: selected!.name, accountId: selected!.account_id, objectKey: input.objectKey } }, { status: 201 });
  }

  private listUploads(): Response {
    const rows = this.sql.exec<UploadRow>(`SELECT * FROM upload_sessions ORDER BY updated_at DESC LIMIT 300`).toArray();
    return json(rows.map(uploadDto));
  }

  private deleteUploadHistory(id: string): Response {
    const row = one(this.sql.exec<{ id: string; status: string; name: string; bucket_id: string; reservation_bytes: number; multipart_upload_id: string | null }>('SELECT id,status,name,bucket_id,reservation_bytes,multipart_upload_id FROM upload_sessions WHERE id = ?', id));
    if (!row) throw new HttpError(404, 'Upload record not found.', 'UPLOAD_NOT_FOUND');
    if (!['complete', 'aborted', 'failed'].includes(row.status)) {
      throw new HttpError(409, '正在进行的上传任务不能清理记录。请先完成或取消任务。', 'UPLOAD_HISTORY_ACTIVE');
    }
    if (row.status === 'failed' && row.multipart_upload_id) {
      throw new HttpError(409, '此失败记录仍关联分段上传会话。请先取消或清理分段上传，再删除历史记录。', 'UPLOAD_HISTORY_MULTIPART_ACTIVE');
    }
    this.ctx.storage.transactionSync(() => {
      // Only failed sessions may still have an outstanding reservation. Successful commits
      // already released their reservation, even on databases created by earlier versions.
      if (row.status === 'failed' && Number(row.reservation_bytes) > 0) this.sql.exec('UPDATE buckets SET reserved_bytes = MAX(0, reserved_bytes - ?) WHERE id = ?', Number(row.reservation_bytes), row.bucket_id);
      this.sql.exec('DELETE FROM upload_parts WHERE session_id = ?', id);
      this.sql.exec('DELETE FROM upload_sessions WHERE id = ?', id);
    });
    return json({ ok: true, deleted: 1, id, name: row.name, status: row.status });
  }

  private clearUploadHistory(): Response {
    const rows = this.sql.exec<{ id: string; status: string; bucket_id: string; reservation_bytes: number }>("SELECT id,status,bucket_id,reservation_bytes FROM upload_sessions WHERE status IN ('complete','aborted') OR (status='failed' AND multipart_upload_id IS NULL)").toArray();
    const protectedCount = one(this.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM upload_sessions WHERE status='failed' AND multipart_upload_id IS NOT NULL"))?.count ?? 0;
    this.ctx.storage.transactionSync(() => {
      for (const row of rows) {
        if (row.status === 'failed' && Number(row.reservation_bytes) > 0) this.sql.exec('UPDATE buckets SET reserved_bytes = MAX(0, reserved_bytes - ?) WHERE id = ?', Number(row.reservation_bytes), row.bucket_id);
        this.sql.exec('DELETE FROM upload_parts WHERE session_id = ?', row.id);
        this.sql.exec('DELETE FROM upload_sessions WHERE id = ?', row.id);
      }
    });
    return json({ ok: true, deleted: rows.length, retained: Number(protectedCount) });
  }

  private getUpload(id: string): Response {
    const row = one(this.sql.exec<UploadRow>('SELECT * FROM upload_sessions WHERE id = ?', id));
    if (!row) throw new HttpError(404, 'Upload session not found.', 'UPLOAD_NOT_FOUND');
    return json(uploadDto(row));
  }

  private startUpload(id: string): Response {
    const row = one(this.sql.exec<UploadRow>('SELECT * FROM upload_sessions WHERE id = ?', id));
    if (!row) throw new HttpError(404, 'Upload session not found.', 'UPLOAD_NOT_FOUND');
    if (row.status === 'complete') return json({ ok: true, status: 'complete' });
    if (row.status === 'uploading') return json({ ok: true, status: 'uploading' });
    if (row.status !== 'creating') throw new HttpError(409, 'Upload session is no longer accepting uploads.', 'UPLOAD_NOT_ACTIVE');
    this.sql.exec('UPDATE upload_sessions SET status = ?, updated_at = ?, error = NULL WHERE id = ?', 'uploading', Date.now(), id);
    return json({ ok: true });
  }

  private reserveUploadCompletion(id: string): Response {
    let status = '';
    this.ctx.storage.transactionSync(() => {
      const row = one(this.sql.exec<UploadRow>('SELECT * FROM upload_sessions WHERE id = ?', id));
      if (!row) throw new HttpError(404, 'Upload session not found.', 'UPLOAD_NOT_FOUND');
      if (row.status === 'complete') { status = 'complete'; return; }
      if (row.status !== 'uploading' && row.status !== 'verifying') throw new HttpError(409, 'Upload cannot enter verification from its current state.', 'UPLOAD_NOT_ACTIVE');
      this.sql.exec('UPDATE upload_sessions SET status = ?, updated_at = ? WHERE id = ?', 'verifying', Date.now(), id);
      status = 'verifying';
    });
    return json({ ok: true, status });
  }

  private reserveUploadAbort(id: string): Response {
    let status = '';
    this.ctx.storage.transactionSync(() => {
      const row = one(this.sql.exec<UploadRow>('SELECT * FROM upload_sessions WHERE id = ?', id));
      if (!row) throw new HttpError(404, 'Upload session not found.', 'UPLOAD_NOT_FOUND');
      if (row.status === 'complete') throw new HttpError(409, 'Completed uploads cannot be aborted.', 'UPLOAD_ALREADY_COMPLETE');
      if (row.status === 'aborted') { status = 'aborted'; return; }
      // This lock serializes cancellation against finalization. A remote operation may
      // still finish, but commitUpload will refuse to publish it after this state wins.
      this.sql.exec('UPDATE upload_sessions SET status = ?, updated_at = ? WHERE id = ?', 'aborting', Date.now(), id);
      status = 'aborting';
    });
    return json({ ok: true, status });
  }

  private setMultipart(id: string, input: { uploadId: string }): Response {
    const row = one(this.sql.exec<UploadRow>('SELECT * FROM upload_sessions WHERE id = ?', id));
    if (!row) throw new HttpError(404, 'Upload session not found.', 'UPLOAD_NOT_FOUND');
    if (row.status === 'complete') return json({ ok: true, status: 'complete' });
    if (row.status !== 'creating' && row.status !== 'uploading') throw new HttpError(409, 'Upload session is not accepting multipart initialization.', 'UPLOAD_NOT_ACTIVE');
    if (row.multipart_upload_id && row.multipart_upload_id !== input.uploadId) throw new HttpError(409, 'A different multipart upload is already attached to this session.', 'MULTIPART_ID_CONFLICT');
    this.sql.exec('UPDATE upload_sessions SET multipart_upload_id = ?, status = ?, updated_at = ? WHERE id = ?', input.uploadId, 'uploading', Date.now(), id);
    return json({ ok: true });
  }

  private recordPart(id: string, input: { partNumber: number; etag: string; sizeBytes: number }): Response {
    const row = one(this.sql.exec<UploadRow>('SELECT * FROM upload_sessions WHERE id = ?', id));
    if (!row) throw new HttpError(404, 'Upload session not found.', 'UPLOAD_NOT_FOUND');
    if (row.status !== 'uploading') throw new HttpError(409, 'Upload session is not accepting parts.', 'UPLOAD_NOT_ACTIVE');
    if (!Number.isInteger(input.partNumber) || input.partNumber < 1 || input.partNumber > Number(row.part_count)) throw new HttpError(400, 'Invalid part number.', 'INVALID_PART');
    this.sql.exec(
      `INSERT INTO upload_parts(session_id, part_number, etag, size_bytes) VALUES(?, ?, ?, ?)
       ON CONFLICT(session_id, part_number) DO UPDATE SET etag=excluded.etag, size_bytes=excluded.size_bytes`,
      id, input.partNumber, input.etag, input.sizeBytes,
    );
    this.sql.exec('UPDATE upload_sessions SET updated_at = ? WHERE id = ?', Date.now(), id);
    return json({ ok: true });
  }

  private failUpload(id: string, input: { error: string }): Response {
    // Keep the session in uploading state so a transient completion/verification error can be retried.
    this.sql.exec("UPDATE upload_sessions SET error = ?, updated_at = ? WHERE id = ? AND status IN ('uploading','verifying')", input.error.slice(0, 1000), Date.now(), id);
    return json({ ok: true });
  }

  private commitUpload(id: string, input: { etag?: string | null; checksum?: string | null }): Response {
    let result: FileDto | undefined;
    this.ctx.storage.transactionSync(() => {
      const session = one(this.sql.exec<UploadRow>('SELECT * FROM upload_sessions WHERE id = ?', id));
      if (!session) throw new HttpError(404, 'Upload session not found.', 'UPLOAD_NOT_FOUND');
      if (session.status === 'complete') {
        const existing = one(this.sql.exec<FileRow>('SELECT * FROM files WHERE id = ?', id));
        if (existing) result = fileDto(existing);
        return;
      }
      if (session.status !== 'uploading' && session.status !== 'verifying') throw new HttpError(409, 'Upload cannot be committed from its current state.', 'UPLOAD_NOT_ACTIVE');
      if (one(this.sql.exec('SELECT id FROM files WHERE name = ? AND parent_id IS ? AND deleted_at IS NULL', session.name, session.parent_id))) throw new HttpError(409, 'An item with this name already exists in the folder.', 'NAME_CONFLICT');
      const now = Date.now();
      this.sql.exec(
        `INSERT INTO files(id, name, parent_id, bucket_id, object_key, size_bytes, content_type, etag, checksum, created_at, updated_at, is_folder, status)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'ready')`,
        id, session.name, session.parent_id, session.bucket_id, session.object_key, session.size_bytes,
        session.content_type, input.etag ?? null, input.checksum ?? null, session.created_at, now,
      );
      this.sql.exec('UPDATE buckets SET reserved_bytes = MAX(0, reserved_bytes - ?), used_bytes = used_bytes + ? WHERE id = ?', session.reservation_bytes, session.size_bytes, session.bucket_id);
      this.sql.exec('UPDATE upload_sessions SET status = ?, reservation_bytes = 0, updated_at = ?, error = NULL WHERE id = ?', 'complete', now, id);
      const inserted = one(this.sql.exec<FileRow>('SELECT * FROM files WHERE id = ?', id));
      if (inserted) result = fileDto(inserted);
    });
    return json({ file: result });
  }

  private abortUpload(id: string): Response {
    this.ctx.storage.transactionSync(() => {
      const session = one(this.sql.exec<UploadRow>('SELECT * FROM upload_sessions WHERE id = ?', id));
      if (!session || session.status === 'aborted') return;
      if (session.status === 'complete') throw new HttpError(409, 'Completed uploads cannot be aborted.', 'UPLOAD_ALREADY_COMPLETE');
      if (session.status !== 'aborting') throw new HttpError(409, 'Upload cancellation was not reserved.', 'ABORT_NOT_RESERVED');
      this.sql.exec('UPDATE buckets SET reserved_bytes = MAX(0, reserved_bytes - ?) WHERE id = ?', session.reservation_bytes, session.bucket_id);
      this.sql.exec('DELETE FROM upload_parts WHERE session_id = ?', id);
      this.sql.exec('UPDATE upload_sessions SET status = ?, reservation_bytes = 0, updated_at = ?, error = NULL WHERE id = ?', 'aborted', Date.now(), id);
    });
    return json({ ok: true });
  }

  private listFolders(): Response {
    const rows = this.sql.exec<FileRow>("SELECT * FROM files WHERE is_folder = 1 AND deleted_at IS NULL AND status = 'ready' ORDER BY parent_id, name COLLATE NOCASE").toArray();
    return json(this.fileDtos(rows));
  }

  private listFiles(parentId: string | null, bucketId: string | null): Response {
    const parent: string | null = parentId === null || parentId === '' || parentId === 'root' ? null : parentId;
    if (bucketId && !one(this.sql.exec('SELECT id FROM buckets WHERE id = ?', bucketId))) throw new HttpError(404, 'Bucket not found.', 'BUCKET_NOT_FOUND');
    if (parent && !one(this.sql.exec('SELECT id FROM files WHERE id = ? AND is_folder = 1 AND deleted_at IS NULL', parent))) throw new HttpError(404, 'Folder not found.', 'FOLDER_NOT_FOUND');
    // Keep in-flight items visible. Hiding them would make a long migration/deletion look like data loss.
    const rows = bucketId
      ? this.sql.exec<FileRow>(
        `WITH RECURSIVE scoped(id, parent_id) AS (
           SELECT id, parent_id FROM files WHERE bucket_id = ? AND deleted_at IS NULL
           UNION SELECT parent.id, parent.parent_id FROM files parent JOIN scoped child ON child.parent_id = parent.id WHERE parent.deleted_at IS NULL
         )
         SELECT * FROM files WHERE parent_id IS ? AND deleted_at IS NULL AND status IN ('ready','migrating','deleting')
           AND (bucket_id = ? OR id IN (SELECT id FROM scoped))
         ORDER BY is_folder DESC, name COLLATE NOCASE ASC`, bucketId, parent, bucketId,
      ).toArray()
      : parent === null
      ? this.sql.exec<FileRow>("SELECT * FROM files WHERE parent_id IS NULL AND deleted_at IS NULL AND status IN ('ready','migrating','deleting') ORDER BY is_folder DESC, name COLLATE NOCASE ASC").toArray()
      : this.sql.exec<FileRow>("SELECT * FROM files WHERE parent_id = ? AND deleted_at IS NULL AND status IN ('ready','migrating','deleting') ORDER BY is_folder DESC, name COLLATE NOCASE ASC", parent).toArray();
    return json(this.fileDtos(rows, bucketId));
  }

  private listFilesByCategory(type: string | null, bucketId: string | null): Response {
    // "All files" type cards list the whole drive instead of the current directory,
    // so the card count and the resulting list always describe the same set.
    if (!isRecursiveFileCategory(type)) throw new HttpError(400, 'Unknown file category.', 'VALIDATION_ERROR');
    if (bucketId && !one(this.sql.exec('SELECT id FROM buckets WHERE id = ?', bucketId))) throw new HttpError(404, 'Bucket not found.', 'BUCKET_NOT_FOUND');
    const rows = bucketId
      ? this.sql.exec<FileRow>("SELECT * FROM files WHERE is_folder = 0 AND bucket_id = ? AND deleted_at IS NULL AND status IN ('ready','migrating','deleting') ORDER BY updated_at DESC, name COLLATE NOCASE ASC", bucketId).toArray()
      : this.sql.exec<FileRow>("SELECT * FROM files WHERE is_folder = 0 AND deleted_at IS NULL AND status IN ('ready','migrating','deleting') ORDER BY updated_at DESC, name COLLATE NOCASE ASC").toArray();
    return json(this.fileDtos(rows.filter((row) => fileCategoryOf({ name: row.name, contentType: row.content_type, isFolder: false }) === type)));
  }

  private categoryCounts(parentId: string | null, bucketId: string | null): Response {
    // The root scope covers every live item in the drive; a folder scope only covers
    // that folder's direct items, matching what the list shows for the folder.
    if (bucketId && !one(this.sql.exec('SELECT id FROM buckets WHERE id = ?', bucketId))) throw new HttpError(404, 'Bucket not found.', 'BUCKET_NOT_FOUND');
    const rows = bucketId
      ? this.sql.exec<CategoryCountRow>(
        `WITH RECURSIVE scoped(id, parent_id) AS (
           SELECT id, parent_id FROM files WHERE bucket_id = ? AND deleted_at IS NULL
           UNION SELECT parent.id, parent.parent_id FROM files parent JOIN scoped child ON child.parent_id = parent.id WHERE parent.deleted_at IS NULL
         )
         SELECT name, content_type, is_folder FROM files WHERE deleted_at IS NULL AND status IN ('ready','migrating','deleting')
           AND (bucket_id = ? OR id IN (SELECT id FROM scoped))${parentId ? ' AND parent_id = ?' : ''}`,
        bucketId, bucketId, ...(parentId ? [parentId] : []),
      ).toArray()
      : parentId
      ? this.sql.exec<CategoryCountRow>("SELECT name, content_type, is_folder FROM files WHERE parent_id = ? AND deleted_at IS NULL AND status IN ('ready','migrating','deleting')", parentId).toArray()
      : this.sql.exec<CategoryCountRow>("SELECT name, content_type, is_folder FROM files WHERE deleted_at IS NULL AND status IN ('ready','migrating','deleting')").toArray();
    const counts = emptyFileCategoryCounts();
    for (const row of rows) {
      counts.all += 1;
      counts[fileCategoryOf({ name: row.name, contentType: row.content_type, isFolder: Boolean(row.is_folder) })] += 1;
    }
    return json(counts);
  }

  private listTrash(): Response {
    const rows = this.sql.exec<FileRow>(
      `SELECT f.* FROM files f WHERE f.deleted_at IS NOT NULL
       AND (f.parent_id IS NULL OR NOT EXISTS (SELECT 1 FROM files p WHERE p.id=f.parent_id AND p.deleted_at IS NOT NULL))
       ORDER BY f.deleted_at DESC LIMIT 300`,
    ).toArray();
    return json(this.fileDtos(rows));
  }

  private fileDtos(rows: FileRow[], bucketId: string | null = null): FileDto[] {
    const folderIds = rows.filter((row) => Boolean(row.is_folder)).map((row) => row.id);
    if (!folderIds.length) return rows.map((row) => fileDto(row));
    const placeholders = folderIds.map(() => '?').join(',');
    const bucketFilter = bucketId ? ' AND bucket_id = ?' : '';
    const summaries = this.sql.exec<FolderSummaryRow>(
      `WITH RECURSIVE tree(root_id,id,is_folder,bucket_id,size_bytes,root_deleted_at) AS (
         SELECT id,id,is_folder,bucket_id,size_bytes,deleted_at FROM files WHERE id IN (${placeholders})
         UNION ALL
         SELECT tree.root_id,f.id,f.is_folder,f.bucket_id,f.size_bytes,tree.root_deleted_at
         FROM files f JOIN tree ON f.parent_id=tree.id
         WHERE (tree.root_deleted_at IS NULL AND f.deleted_at IS NULL)
            OR (tree.root_deleted_at IS NOT NULL AND f.deleted_at IS NOT NULL)
       )
       SELECT root_id,
          COALESCE(SUM(CASE WHEN is_folder=0${bucketFilter} THEN size_bytes ELSE 0 END),0) AS size_bytes,
          COUNT(DISTINCT CASE WHEN is_folder=0${bucketFilter} THEN bucket_id END) AS bucket_count,
          MIN(CASE WHEN is_folder=0${bucketFilter} THEN bucket_id END) AS bucket_id
        FROM tree GROUP BY root_id`,
      ...folderIds, ...Array(bucketId ? 3 : 0).fill(bucketId),
    ).toArray();
    const byId = new Map(summaries.map((summary) => [summary.root_id, summary]));
    return rows.map((row) => fileDto(row, byId.get(row.id)));
  }

  private trashFile(id: string): Response {
    const row = one(this.sql.exec<FileRow>('SELECT * FROM files WHERE id = ? AND deleted_at IS NULL', id));
    if (!row) throw new HttpError(404, '文件不存在或已经在回收站。', 'FILE_NOT_FOUND');
    const now = Date.now();
    const busyItems = one(this.sql.exec<{ count: number }>(
      `WITH RECURSIVE tree(id) AS (SELECT id FROM files WHERE id = ? UNION ALL SELECT f.id FROM files f JOIN tree t ON f.parent_id = t.id)
       SELECT COUNT(*) AS count FROM files WHERE id IN (SELECT id FROM tree) AND status != 'ready'`, id,
    ))?.count ?? 0;
    const activeUploads = one(this.sql.exec<{ count: number }>(
      `WITH RECURSIVE tree(id) AS (SELECT id FROM files WHERE id = ? UNION ALL SELECT f.id FROM files f JOIN tree t ON f.parent_id = t.id)
       SELECT COUNT(*) AS count FROM upload_sessions WHERE parent_id IN (SELECT id FROM tree) AND status NOT IN ('complete','aborted')`, id,
    ))?.count ?? 0;
    if (busyItems || activeUploads) throw new HttpError(409, '此项目或其子项目正在上传、迁移或删除，请等待相关任务完成后再移入回收站。', 'FILE_BUSY');
    this.sql.exec(
      `WITH RECURSIVE tree(id) AS (SELECT id FROM files WHERE id = ? UNION ALL SELECT f.id FROM files f JOIN tree t ON f.parent_id = t.id)
       UPDATE files SET deleted_at = ?, updated_at = ? WHERE id IN (SELECT id FROM tree)`, id, now, now,
    );
    return json({ ok: true, deletedAt: now });
  }

  private restoreFile(id: string): Response {
    const row = one(this.sql.exec<FileRow>('SELECT * FROM files WHERE id = ? AND deleted_at IS NOT NULL', id));
    if (!row) throw new HttpError(404, '回收站项目不存在。', 'TRASH_ITEM_NOT_FOUND');
    if (row.parent_id && !one(this.sql.exec('SELECT id FROM files WHERE id = ? AND deleted_at IS NULL AND is_folder = 1', row.parent_id))) {
      throw new HttpError(409, '原文件夹已不存在或仍在回收站，请先恢复原文件夹。', 'PARENT_FOLDER_UNAVAILABLE');
    }
    if (one(this.sql.exec('SELECT id FROM files WHERE parent_id IS ? AND name = ? AND deleted_at IS NULL', row.parent_id, row.name))) {
      throw new HttpError(409, '原位置已有同名项目，请先重命名现有项目后再恢复。', 'NAME_CONFLICT');
    }
    const now = Date.now();
    this.sql.exec(
      `WITH RECURSIVE tree(id) AS (SELECT id FROM files WHERE id = ? UNION ALL SELECT f.id FROM files f JOIN tree t ON f.parent_id = t.id)
       UPDATE files SET deleted_at = NULL, updated_at = ? WHERE id IN (SELECT id FROM tree)`, id, now,
    );
    return json({ ok: true });
  }

  private moveParent(id: string, input: { parentId?: string | null }): Response {
    const row = one(this.sql.exec<FileRow>('SELECT * FROM files WHERE id = ? AND deleted_at IS NULL', id));
    if (!row) throw new HttpError(404, 'File not found.', 'FILE_NOT_FOUND');
    if (row.status !== 'ready') throw new HttpError(409, 'Only idle files can be moved.', 'FILE_BUSY');
    const parentId = input.parentId || null;
    if (parentId) {
      const parent = one(this.sql.exec<FileRow>('SELECT * FROM files WHERE id = ? AND is_folder = 1 AND deleted_at IS NULL', parentId));
      if (!parent) throw new HttpError(404, 'Target folder not found.', 'FOLDER_NOT_FOUND');
      if (parentId === id) throw new HttpError(400, 'Cannot move a folder into itself.', 'FOLDER_CYCLE');
      if (row.is_folder) {
        const descendant = one(this.sql.exec<{ id: string }>(
          `WITH RECURSIVE descendants(id) AS (SELECT id FROM files WHERE parent_id = ? AND deleted_at IS NULL UNION ALL SELECT f.id FROM files f JOIN descendants d ON f.parent_id = d.id WHERE f.deleted_at IS NULL) SELECT id FROM descendants WHERE id = ? LIMIT 1`, id, parentId,
        ));
        if (descendant) throw new HttpError(400, 'Cannot move a folder into one of its descendants.', 'FOLDER_CYCLE');
      }
    }
    if (one(this.sql.exec('SELECT id FROM files WHERE parent_id IS ? AND name = ? AND deleted_at IS NULL AND id != ?', parentId, row.name, id))) throw new HttpError(409, '目标文件夹中已有同名项目。', 'NAME_CONFLICT');
    this.sql.exec('UPDATE files SET parent_id = ?, updated_at = ? WHERE id = ?', parentId, Date.now(), id);
    return json({ ok: true, parentId });
  }

  private getTrashTree(id: string): Response {
    const root = one(this.sql.exec<FileRow>('SELECT * FROM files WHERE id = ? AND deleted_at IS NOT NULL', id));
    if (!root) throw new HttpError(404, '回收站项目不存在。', 'TRASH_ITEM_NOT_FOUND');
    const rows = this.sql.exec<FileRow & { depth: number }>(
      `WITH RECURSIVE tree(id, depth) AS (
         SELECT id, 0 FROM files WHERE id = ?
         UNION ALL SELECT f.id, tree.depth + 1 FROM files f JOIN tree ON f.parent_id = tree.id
       ) SELECT f.*, tree.depth FROM tree JOIN files f ON f.id = tree.id ORDER BY tree.depth DESC`, id,
    ).toArray();
    if (rows.some((item) => item.deleted_at == null)) throw new HttpError(409, '该文件夹包含未移入回收站的项目，拒绝递归删除。', 'TRASH_TREE_INCONSISTENT');
    return json(rows.map((row) => fileDto(row)));
  }

  private permanentDeleteCommit(id: string): Response {
    const root = one(this.sql.exec<FileRow>('SELECT * FROM files WHERE id = ? AND deleted_at IS NOT NULL', id));
    if (!root) throw new HttpError(404, '回收站项目不存在。', 'TRASH_ITEM_NOT_FOUND');
    this.ctx.storage.transactionSync(() => {
      const rows = this.sql.exec<FileRow & { depth: number }>(
        `WITH RECURSIVE tree(id, depth) AS (
           SELECT id, 0 FROM files WHERE id = ?
           UNION ALL SELECT f.id, tree.depth + 1 FROM files f JOIN tree ON f.parent_id = tree.id
         ) SELECT f.*, tree.depth FROM tree JOIN files f ON f.id = tree.id ORDER BY tree.depth DESC`, id,
      ).toArray();
      if (rows.some((item) => item.deleted_at == null)) throw new HttpError(409, '该文件夹包含未移入回收站的项目，拒绝递归删除。', 'TRASH_TREE_INCONSISTENT');
      this.sql.exec(
        `WITH RECURSIVE tree(id) AS (SELECT id FROM files WHERE id = ? UNION ALL SELECT f.id FROM files f JOIN tree t ON f.parent_id = t.id)
         UPDATE upload_sessions SET parent_id = NULL WHERE parent_id IN (SELECT id FROM tree)`, id,
      );
      for (const item of rows) {
        this.sql.exec('DELETE FROM shares WHERE file_id = ?', item.id);
        if (item.bucket_id && !item.is_folder) this.sql.exec('UPDATE buckets SET used_bytes = MAX(0, used_bytes - ?) WHERE id = ?', item.size_bytes, item.bucket_id);
        this.sql.exec('DELETE FROM files WHERE id = ?', item.id);
      }
    });
    return json({ ok: true });
  }

  private listTransferEvents(): Response {
    return json(this.sql.exec('SELECT * FROM transfer_events ORDER BY created_at DESC LIMIT 300').toArray());
  }

  private deleteTransferEvent(id: string): Response {
    const row = one(this.sql.exec<{ id: string; file_name: string; type: string }>('SELECT id,file_name,type FROM transfer_events WHERE id = ?', id));
    if (!row) throw new HttpError(404, 'Transfer record not found.', 'TRANSFER_RECORD_NOT_FOUND');
    this.sql.exec('DELETE FROM transfer_events WHERE id = ?', id);
    return json({ ok: true, deleted: 1, id, fileName: row.file_name, type: row.type });
  }

  private clearTransferEvents(): Response {
    const deleted = one(this.sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM transfer_events'))?.count ?? 0;
    this.sql.exec('DELETE FROM transfer_events');
    return json({ ok: true, deleted: Number(deleted) });
  }

  private deleteJobHistory(id: string): Response {
    const row = one(this.sql.exec<{ id: string; status: string }>('SELECT id,status FROM jobs WHERE id = ?', id));
    if (!row) throw new HttpError(404, 'Job history not found.', 'JOB_NOT_FOUND');
    if (!['completed', 'failed'].includes(row.status)) {
      throw new HttpError(409, '正在运行、等待重试或待清理的后台任务不能清除。', 'JOB_HISTORY_ACTIVE');
    }
    this.sql.exec('DELETE FROM jobs WHERE id = ?', id);
    return json({ ok: true, deleted: 1, id });
  }

  private clearJobHistory(): Response {
    const rows = this.sql.exec<{ id: string }>("SELECT id FROM jobs WHERE status IN ('completed','failed')").toArray();
    this.ctx.storage.transactionSync(() => {
      for (const row of rows) this.sql.exec('DELETE FROM jobs WHERE id = ?', row.id);
    });
    return json({ ok: true, deleted: rows.length, ids: rows.map((row) => row.id) });
  }

  private addTransferEvent(input: Record<string, unknown>): Response {
    this.sql.exec('INSERT INTO transfer_events(id,type,file_id,file_name,status,size_bytes,created_at,completed_at,error) VALUES(?,?,?,?,?,?,?,?,?)',
      String(input.id), String(input.type), String(input.fileId), String(input.fileName), String(input.status ?? 'started'),
      Math.max(0, Number(input.sizeBytes ?? 0)), Number(input.createdAt ?? Date.now()), input.completedAt == null ? null : Number(input.completedAt), input.error == null ? null : String(input.error).slice(0, 1000));
    this.sql.exec('DELETE FROM transfer_events WHERE id NOT IN (SELECT id FROM transfer_events ORDER BY created_at DESC LIMIT 300)');
    return json({ ok: true }, { status: 201 });
  }

  private clearShareHistory(): Response {
    const count = one(this.sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM shares'))?.count ?? 0;
    // Clearing history intentionally removes every share record and invalidates active links too.
    this.sql.exec('DELETE FROM shares');
    return json({ ok: true, deleted: Number(count) });
  }

  private createFolder(input: { id: string; name: string; parentId?: string | null; createdAt: number }): Response {
    const parentId = input.parentId || null;
    if (parentId && !one(this.sql.exec('SELECT id FROM files WHERE id = ? AND is_folder = 1 AND status = ? AND deleted_at IS NULL', parentId, 'ready'))) throw new HttpError(404, 'Parent folder not found.', 'FOLDER_NOT_FOUND');
    if (one(this.sql.exec('SELECT id FROM files WHERE name = ? AND parent_id IS ? AND deleted_at IS NULL', input.name, parentId))) throw new HttpError(409, 'An item with this name already exists in the folder.', 'NAME_CONFLICT');
    if (one(this.sql.exec("SELECT id FROM upload_sessions WHERE name = ? AND parent_id IS ? AND status NOT IN ('complete','aborted')", input.name, parentId))) throw new HttpError(409, 'An upload with this name is already in progress in the folder.', 'NAME_CONFLICT');
    this.sql.exec(
      `INSERT INTO files(id, name, parent_id, bucket_id, object_key, size_bytes, content_type, created_at, updated_at, is_folder, status)
       VALUES(?, ?, ?, NULL, NULL, 0, 'inode/directory', ?, ?, 1, 'ready')`,
      input.id, input.name, parentId, input.createdAt, input.createdAt,
    );
    const row = one(this.sql.exec<FileRow>('SELECT * FROM files WHERE id = ?', input.id));
    return json({ file: row ? fileDto(row) : null }, { status: 201 });
  }

  private getFile(id: string): Response {
    const row = one(this.sql.exec<FileRow>('SELECT * FROM files WHERE id = ?', id));
    if (!row) throw new HttpError(404, 'File not found.', 'FILE_NOT_FOUND');
    return json(this.fileDtos([row])[0]);
  }

  private removeFolder(id: string): Response {
    const folder = one(this.sql.exec<FileRow>('SELECT * FROM files WHERE id = ? AND is_folder = 1', id));
    if (!folder) throw new HttpError(404, 'Folder not found.', 'FOLDER_NOT_FOUND');
    const count = one(this.sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM files WHERE parent_id = ?', id))?.count ?? 0;
    const uploads = one(this.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM upload_sessions WHERE parent_id = ? AND status NOT IN ('complete','aborted')", id))?.count ?? 0;
    if (count || uploads) throw new HttpError(409, 'Folder has files or active uploads and cannot be deleted.', 'FOLDER_NOT_EMPTY');
    this.sql.exec('DELETE FROM files WHERE id = ?', id);
    return json({ ok: true });
  }

  private reserveMigration(id: string, input: { targetBucketId: string }): Response {
    let result: { sourceBucketId: string; targetBucketId: string; sizeBytes: number } | null = null;
    this.ctx.storage.transactionSync(() => {
      const file = one(this.sql.exec<FileRow>('SELECT * FROM files WHERE id = ? AND is_folder = 0', id));
      if (!file) throw new HttpError(404, 'File not found.', 'FILE_NOT_FOUND');
      if (file.status !== 'ready') throw new HttpError(409, 'File is already involved in another operation.', 'FILE_BUSY');
      const target = one(this.sql.exec<BucketRow>('SELECT * FROM buckets WHERE id = ? AND enabled = 1', input.targetBucketId));
      if (!target) throw new HttpError(404, 'Target bucket not found or disabled.', 'BUCKET_NOT_FOUND');
      if (file.bucket_id === input.targetBucketId) throw new HttpError(400, 'Source and target buckets are the same.', 'SAME_BUCKET');
      if (target.scan_status !== 'ready') throw new HttpError(409, 'Target bucket inventory is not ready yet.', 'BUCKET_NOT_READY');
      if (Number(target.quota_bytes) - Number(target.used_bytes) - Number(target.reserved_bytes) < Number(file.size_bytes)) throw new HttpError(409, 'Target bucket has insufficient available capacity.', 'INSUFFICIENT_CAPACITY');
      this.sql.exec('UPDATE buckets SET reserved_bytes=reserved_bytes+? WHERE id=?', file.size_bytes, input.targetBucketId);
      this.sql.exec('UPDATE files SET status = ?, updated_at = ? WHERE id = ?', 'migrating', Date.now(), id);
      result = { sourceBucketId: String(file.bucket_id), targetBucketId: input.targetBucketId, sizeBytes: Number(file.size_bytes) };
    });
    return json(result);
  }

  private cancelMigration(id: string, input: { targetBucketId: string }): Response {
    this.ctx.storage.transactionSync(() => {
      const file = one(this.sql.exec<FileRow>('SELECT * FROM files WHERE id = ?', id));
      if (!file || file.status !== 'migrating') return;
      this.sql.exec('UPDATE buckets SET reserved_bytes=MAX(0,reserved_bytes-?) WHERE id=?', file.size_bytes, input.targetBucketId);
      this.sql.exec('UPDATE files SET status = ?, updated_at = ? WHERE id = ?', 'ready', Date.now(), id);
    });
    return json({ ok: true });
  }

  private reserveDelete(id: string): Response {
    let result: FileDto | undefined;
    this.ctx.storage.transactionSync(() => {
      const row = one(this.sql.exec<FileRow>('SELECT * FROM files WHERE id = ?', id));
      if (!row) throw new HttpError(404, 'File not found.', 'FILE_NOT_FOUND');
      if (row.is_folder) throw new HttpError(400, 'Use folder deletion for directories.', 'IS_FOLDER');
      if (row.status !== 'ready' && row.status !== 'deleting') throw new HttpError(409, 'File is involved in another operation.', 'FILE_BUSY');
      if (row.status === 'ready') this.sql.exec("UPDATE files SET status = 'deleting', updated_at = ? WHERE id = ?", Date.now(), id);
      const updated = one(this.sql.exec<FileRow>('SELECT * FROM files WHERE id = ?', id));
      if (updated) result = fileDto(updated);
    });
    return json({ file: result });
  }

  private commitDelete(id: string): Response {
    let bucketId: string | null = null;
    this.ctx.storage.transactionSync(() => {
      const row = one(this.sql.exec<FileRow>('SELECT * FROM files WHERE id = ?', id));
      if (!row) return;
      if (row.is_folder) throw new HttpError(400, 'Use folder deletion for directories.', 'IS_FOLDER');
      if (row.status !== 'deleting') throw new HttpError(409, 'File deletion was not reserved.', 'DELETE_NOT_RESERVED');
      bucketId = row.bucket_id;
      this.sql.exec('DELETE FROM shares WHERE file_id = ?', id);
      this.sql.exec('DELETE FROM files WHERE id = ?', id);
      if (bucketId) this.sql.exec('UPDATE buckets SET used_bytes = MAX(0, used_bytes - ?) WHERE id = ?', row.size_bytes, bucketId);
    });
    return json({ ok: true });
  }

  private commitMove(id: string, input: { bucketId: string; objectKey: string; etag?: string | null }): Response {
    const row = one(this.sql.exec<FileRow>('SELECT * FROM files WHERE id = ? AND is_folder = 0', id));
    if (!row) throw new HttpError(404, 'File not found.', 'FILE_NOT_FOUND');
    const target = one(this.sql.exec<BucketRow>('SELECT * FROM buckets WHERE id = ? AND enabled = 1', input.bucketId));
    if (!target) throw new HttpError(404, 'Target bucket not found or disabled.', 'BUCKET_NOT_FOUND');
    if (Number(target.reserved_bytes) < Number(row.size_bytes)) throw new HttpError(409, 'Target bucket migration reservation is missing.', 'RESERVATION_MISSING');
    if (row.bucket_id === input.bucketId) throw new HttpError(400, 'Source and target buckets are the same.', 'SAME_BUCKET');
    this.ctx.storage.transactionSync(() => {
      // Keep source usage counted until remote source deletion succeeds. A failed cleanup
      // therefore cannot make the capacity ledger under-report physical storage.
      this.sql.exec('UPDATE buckets SET reserved_bytes = MAX(0, reserved_bytes - ?), used_bytes = used_bytes + ? WHERE id = ?', row.size_bytes, row.size_bytes, input.bucketId);
      this.sql.exec('UPDATE files SET bucket_id = ?, object_key = ?, etag = ?, status = ?, updated_at = ? WHERE id = ?', input.bucketId, input.objectKey, input.etag ?? null, 'ready', Date.now(), id);
    });
    return json({ ok: true });
  }

  private cleanupMigrationSource(_fileId: string, input: { cleanupId: string; sourceBucketId: string; sizeBytes: number }): Response {
    this.ctx.storage.transactionSync(() => {
      const prior = one(this.sql.exec('SELECT cleanup_id FROM migration_cleanup WHERE cleanup_id = ?', input.cleanupId));
      if (prior) return;
      this.sql.exec('UPDATE buckets SET used_bytes = MAX(0, used_bytes - ?) WHERE id = ?', input.sizeBytes, input.sourceBucketId);
      this.sql.exec('INSERT INTO migration_cleanup(cleanup_id,file_id,source_bucket_id,size_bytes,completed_at) VALUES(?,?,?,?,?)', input.cleanupId, _fileId, input.sourceBucketId, input.sizeBytes, Date.now());
    });
    return json({ ok: true });
  }

  private listShares(): Response {
    const rows = this.sql.exec(`SELECT s.id, s.file_id, s.token_ciphertext, f.name AS file_name, f.is_folder, s.expires_at, s.max_downloads, s.downloads, s.created_at, s.revoked_at, (s.password_hash IS NOT NULL) AS password_protected FROM shares s JOIN files f ON f.id = s.file_id ORDER BY s.created_at DESC LIMIT 300`).toArray();
    return json(rows.map((row) => ({ ...row, password_protected: Boolean(row.password_protected) })));
  }

  private createShare(input: Record<string, unknown>): Response {
    const fileId = String(input.fileId ?? '');
    // Folders can be shared too; visitors browse the folder tree and download files inside it.
    const file = one(this.sql.exec<FileRow>('SELECT * FROM files WHERE id = ? AND status = ? AND deleted_at IS NULL', fileId, 'ready'));
    if (!file) throw new HttpError(404, 'File not found.', 'FILE_NOT_FOUND');
    const expiresAt = input.expiresAt === null || input.expiresAt === undefined ? null : Number(input.expiresAt);
    const maxDownloads = input.maxDownloads === null || input.maxDownloads === undefined ? null : Number(input.maxDownloads);
    if (expiresAt !== null && (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now())) throw new HttpError(400, 'Share expiry must be in the future.', 'VALIDATION_ERROR');
    if (maxDownloads !== null && (!Number.isSafeInteger(maxDownloads) || maxDownloads < 1 || maxDownloads > 1_000_000)) throw new HttpError(400, 'Maximum downloads must be a positive integer.', 'VALIDATION_ERROR');
    this.sql.exec('INSERT INTO shares(id, file_id, token_hash, token_ciphertext, password_salt, password_hash, expires_at, max_downloads, downloads, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, 0, ?)',
      String(input.id), fileId, String(input.tokenHash), input.tokenCiphertext ? String(input.tokenCiphertext) : null, input.passwordSalt ? String(input.passwordSalt) : null,
      input.passwordHash ? String(input.passwordHash) : null, expiresAt, maxDownloads, Date.now());
    return json({ id: input.id, fileId, fileName: file.name, isFolder: Boolean(file.is_folder), expiresAt, maxDownloads }, { status: 201 });
  }

  private revokeShare(id: string): Response {
    this.sql.exec('UPDATE shares SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL', Date.now(), id);
    return json({ ok: true });
  }

  private shareUnavailable(row: ShareRootRow | undefined): boolean {
    return !row || row.revoked_at != null || (row.expires_at !== null && Number(row.expires_at) <= Date.now())
      || (row.max_downloads !== null && Number(row.downloads) >= Number(row.max_downloads))
      || row.deleted_at != null || row.file_status !== 'ready';
  }

  private getShareRoot(tokenHash: string): ShareRootRow | undefined {
    return one(this.sql.exec<ShareRootRow>(SHARE_ROOT_SQL, tokenHash));
  }

  /** Resolve an item, ensuring every ancestor up to the shared root is still live. */
  private shareEntryWithin(rootId: string, entryId: string): FileRow | undefined {
    const entry = one(this.sql.exec<FileRow>('SELECT * FROM files WHERE id = ?', entryId));
    let node = entry;
    for (let depth = 0; node && depth < 128; depth++) {
      if (node.deleted_at != null) return undefined;
      if (node.id === rootId) return entry;
      node = node.parent_id ? one(this.sql.exec<FileRow>('SELECT * FROM files WHERE id = ?', node.parent_id)) : undefined;
    }
    return undefined;
  }

  private getPublicShare(tokenHash: string): Response {
    const row = this.getShareRoot(tokenHash);
    if (this.shareUnavailable(row) || !row) throw new HttpError(404, 'Share link is unavailable.', 'SHARE_UNAVAILABLE');
    return json({
      id: row.id, fileName: row.file_name, sizeBytes: Number(row.size_bytes), contentType: row.content_type,
      isFolder: Boolean(row.is_folder), passwordRequired: Boolean(row.password_hash), expiresAt: row.expires_at,
      remainingDownloads: row.max_downloads === null ? null : Number(row.max_downloads) - Number(row.downloads),
    });
  }

  private getPublicShareAuth(tokenHash: string): Response {
    const row = this.getShareRoot(tokenHash);
    if (this.shareUnavailable(row) || !row) throw new HttpError(404, 'Share link is unavailable.', 'SHARE_UNAVAILABLE');
    return json({ id: row.id, password_salt: row.password_salt, password_hash: row.password_hash });
  }

  private getPublicShareEntries(tokenHash: string, input: { parentId?: string | null }): Response {
    const share = this.getShareRoot(tokenHash);
    if (this.shareUnavailable(share) || !share) throw new HttpError(404, 'Share link is unavailable.', 'SHARE_UNAVAILABLE');
    if (!share.is_folder) throw new HttpError(400, 'This share is not a folder.', 'SHARE_NOT_FOLDER');
    const folderId = input.parentId ? String(input.parentId) : share.file_id;
    const folder = this.shareEntryWithin(share.file_id, folderId);
    if (!folder || !folder.is_folder || folder.status !== 'ready') throw new HttpError(404, 'Folder not found.', 'FOLDER_NOT_FOUND');
    const rows = this.sql.exec<FileRow>(
      "SELECT * FROM files WHERE parent_id = ? AND deleted_at IS NULL AND status = 'ready' ORDER BY is_folder DESC, name COLLATE NOCASE ASC", folder.id,
    ).toArray();
    const isRoot = folder.id === share.file_id;
    return json({
      folder: { id: folder.id, name: isRoot ? share.file_name : folder.name, parentId: isRoot ? null : folder.parent_id, isRoot },
      entries: rows.map((row) => ({ id: row.id, name: row.name, isFolder: Boolean(row.is_folder), sizeBytes: Number(row.size_bytes), contentType: row.content_type, updatedAt: Number(row.updated_at) })),
    });
  }

  private getPublicShareRecord(tokenHash: string, fileId?: string | null): Response {
    const share = this.getShareRoot(tokenHash);
    if (this.shareUnavailable(share) || !share) throw new HttpError(404, 'Share link is unavailable.', 'SHARE_UNAVAILABLE');
    if (!share.is_folder) {
      if (fileId && fileId !== share.file_id) throw new HttpError(404, 'File not found in this share.', 'FILE_NOT_FOUND');
      return json(share);
    }
    if (!fileId) throw new HttpError(400, 'A fileId is required for folder shares.', 'VALIDATION_ERROR');
    const file = this.shareEntryWithin(share.file_id, fileId);
    if (!file || file.is_folder || file.status !== 'ready') throw new HttpError(404, 'File not found in this share.', 'FILE_NOT_FOUND');
    return json({
      ...share, file_id: file.id, file_name: file.name, bucket_id: file.bucket_id, object_key: file.object_key,
      size_bytes: Number(file.size_bytes), content_type: file.content_type, is_folder: 0,
    });
  }

  private createShareTicket(tokenHash: string, input: { ticketHash: string; ttlSeconds?: number; fileId?: string | null }): Response {
    if (!/^[A-Za-z0-9_-]{32,128}$/.test(input.ticketHash)) throw new HttpError(400, 'Invalid download ticket.', 'INVALID_TICKET');
    const ttl = Number.isSafeInteger(input.ttlSeconds) ? Math.min(300, Math.max(30, Number(input.ttlSeconds))) : 120;
    let ticketId = '';
    this.ctx.storage.transactionSync(() => {
      const share = this.getShareRoot(tokenHash);
      if (this.shareUnavailable(share) || !share || share.max_downloads === null) throw new HttpError(404, 'Share link is unavailable.', 'SHARE_UNAVAILABLE');
      let targetFileId = share.file_id;
      if (share.is_folder) {
        const file = input.fileId ? this.shareEntryWithin(share.file_id, String(input.fileId)) : undefined;
        if (!file || file.is_folder || file.status !== 'ready') throw new HttpError(404, 'File not found in this share.', 'FILE_NOT_FOUND');
        targetFileId = file.id;
      }
      const now = Date.now();
      this.sql.exec('DELETE FROM share_tickets WHERE expires_at <= ? OR (used_at IS NOT NULL AND used_at < ?)', now, now - 10 * 60_000);
      this.sql.exec('INSERT INTO share_tickets(token_hash,share_id,file_id,expires_at,used_at,created_at) VALUES(?,?,?,?,NULL,?)', input.ticketHash, share.id, targetFileId, now + ttl * 1000, now);
      ticketId = share.id;
    });
    return json({ ok: true, shareId: ticketId, expiresIn: ttl }, { status: 201 });
  }

  private redeemShareTicket(tokenHash: string, input: { ticketHash: string; isRange?: boolean }): Response {
    let result: Record<string, unknown> | undefined;
    this.ctx.storage.transactionSync(() => {
      const row = one(this.sql.exec<Record<string, SqlStorageValue> & {
        ticket_expires_at: number; used_at: number | null; share_id: string; expires_at: number | null;
        revoked_at: number | null; max_downloads: number | null; downloads: number; file_status: string;
        is_folder: number; deleted_at: number | null; bucket_id: string | null; object_key: string | null; size_bytes: number; content_type: string; file_name: string;
        share_root_id: string; ticket_file_id: string | null;
      }>(
        `SELECT t.token_hash AS ticket_hash,t.expires_at AS ticket_expires_at,t.used_at,t.share_id,
          s.expires_at,s.revoked_at,s.max_downloads,s.downloads,s.token_hash AS share_token_hash,s.file_id AS share_root_id,
          t.file_id AS ticket_file_id,
          f.status AS file_status,f.is_folder,f.deleted_at,f.bucket_id,f.object_key,f.size_bytes,f.content_type,f.name AS file_name
         FROM share_tickets t JOIN shares s ON s.id=t.share_id JOIN files f ON f.id=COALESCE(t.file_id, s.file_id)
         WHERE t.token_hash=? AND s.token_hash=?`, input.ticketHash, tokenHash,
      ));
      if (!row || Number(row.ticket_expires_at) <= Date.now() || row.revoked_at ||
          (row.expires_at && Number(row.expires_at) <= Date.now()) || (row.file_status !== 'ready' && !(row.file_status === 'migrating' && row.used_at !== null)) || (row.used_at !== null && !input.isRange) || row.is_folder || row.deleted_at != null ||
          row.max_downloads === null || (row.used_at === null && Number(row.downloads) >= Number(row.max_downloads)) || !row.bucket_id || !row.object_key) {
        throw new HttpError(404, 'Download ticket is invalid, expired, already used, or no longer available.', 'TICKET_UNAVAILABLE');
      }
      // The shared folder may have been trashed or the file moved out after the ticket was issued.
      if (row.ticket_file_id && !this.shareEntryWithin(row.share_root_id, row.ticket_file_id)) {
        throw new HttpError(404, 'Download ticket is invalid, expired, already used, or no longer available.', 'TICKET_UNAVAILABLE');
      }
      // Reuse is allowed for Range requests belonging to the same short-lived download session;
      // the configured cap counts admitted sessions, not individual HTTP range requests.
      if (row.used_at === null) {
        this.sql.exec('UPDATE share_tickets SET used_at=? WHERE token_hash=? AND used_at IS NULL', Date.now(), input.ticketHash);
        this.sql.exec('UPDATE shares SET downloads=downloads+1 WHERE id=?', row.share_id);
      }
      result = {
        fileName: row.file_name, bucket_id: row.bucket_id, object_key: row.object_key,
        size_bytes: Number(row.size_bytes), content_type: row.content_type,
      };
    });
    return json(result ?? {});
  }

  private consumeShare(tokenHash: string, input: { fileId?: string | null }): Response {
    let fileId = '';
    this.ctx.storage.transactionSync(() => {
      const share = this.getShareRoot(tokenHash);
      if (this.shareUnavailable(share) || !share) throw new HttpError(404, 'Share link is unavailable.', 'SHARE_UNAVAILABLE');
      if (share.is_folder) {
        const file = input.fileId ? this.shareEntryWithin(share.file_id, String(input.fileId)) : undefined;
        if (!file || file.is_folder || file.status !== 'ready') throw new HttpError(404, 'File not found in this share.', 'FILE_NOT_FOUND');
        fileId = file.id;
      } else {
        if (input.fileId && String(input.fileId) !== share.file_id) throw new HttpError(404, 'File not found in this share.', 'FILE_NOT_FOUND');
        fileId = share.file_id;
      }
      this.sql.exec('UPDATE shares SET downloads = downloads + 1 WHERE token_hash = ?', tokenHash);
    });
    return json({ fileId });
  }

  private createJob(input: Record<string, unknown>): Response {
    const now = Date.now();
    this.sql.exec('INSERT INTO jobs(id, type, status, payload, progress, total, attempt, next_run_at, created_at, updated_at) VALUES(?, ?, ?, ?, 0, ?, 0, ?, ?, ?)',
      String(input.id), String(input.type), 'queued', JSON.stringify(input.payload ?? {}), Number(input.total ?? 0), now, now, now);
    return json({ id: input.id, type: input.type, status: 'queued', progress: 0, total: Number(input.total ?? 0), createdAt: now, updatedAt: now }, { status: 201 });
  }

  private listJobs(): Response {
    const rows = this.sql.exec('SELECT id,type,status,progress,total,attempt,next_run_at,created_at,updated_at,error FROM jobs ORDER BY created_at DESC LIMIT 200').toArray();
    return json(rows);
  }

  private getJob(id: string): Response {
    const row = one(this.sql.exec('SELECT id,type,status,payload,progress,total,attempt,next_run_at,created_at,updated_at,error FROM jobs WHERE id = ?', id));
    if (!row) throw new HttpError(404, 'Job not found.', 'JOB_NOT_FOUND');
    return json(row);
  }

  private updateJob(id: string, input: Record<string, unknown>): Response {
    const allowed = new Set(['queued', 'running', 'verifying', 'committing', 'cleaning', 'completed', 'failed', 'cleanup_pending', 'cancel_cleanup_pending', 'retryable']);
    const status = String(input.status ?? '');
    if (!allowed.has(status)) throw new HttpError(400, 'Invalid job status.', 'VALIDATION_ERROR');
    const row = one(this.sql.exec('SELECT id FROM jobs WHERE id = ?', id));
    if (!row) throw new HttpError(404, 'Job not found.', 'JOB_NOT_FOUND');
    this.sql.exec('UPDATE jobs SET status=?, progress=?, total=?, attempt=COALESCE(?,attempt), next_run_at=COALESCE(?,next_run_at), updated_at=?, error=? WHERE id=?',
      status, Number(input.progress ?? 0), Number(input.total ?? 0), input.attempt === undefined ? null : Number(input.attempt), input.nextRunAt === undefined ? null : Number(input.nextRunAt), Date.now(), input.error === undefined ? null : String(input.error).slice(0, 1000), id);
    return json({ ok: true });
  }

  private addAudit(input: Record<string, unknown>): Response {
    this.sql.exec('INSERT INTO audit_events(event_type, actor, target_id, details, created_at) VALUES(?, ?, ?, ?, ?)',
      String(input.eventType), String(input.actor ?? 'admin'), input.targetId ? String(input.targetId) : null,
      JSON.stringify(input.details ?? {}), Number(input.createdAt ?? Date.now()));
    return json({ ok: true }, { status: 201 });
  }

  private listAudit(): Response {
    return json(this.sql.exec('SELECT id,event_type,actor,target_id,details,created_at FROM audit_events ORDER BY id DESC LIMIT 200').toArray());
  }
}
