import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  UploadPartCommand,
  PutObjectCommand,
  type CompletedPart,
  type S3Client,
} from '@aws-sdk/client-s3';
import type { Env, AccountRow, BucketRow } from '../types';
import { decryptJson, randomId } from '../crypto';
import { createR2Client, listBucketPage } from '../services/r2';
import { assertAccountR2UsageAllowed } from '../services/r2-usage-guard';
import { planMigration } from '../domain/storage-policy';
import { HttpError, json, readJson } from '../http';

interface JobRecord extends Record<string, SqlStorageValue> {
  id: string; type: string; status: string; payload: string; progress: number; total: number;
  attempt: number; next_run_at: number; created_at: number; updated_at: number; error: string | null;
}
interface ManagedFile {
  id: string; name: string; parentId: string | null; bucketId: string | null; objectKey: string | null;
  sizeBytes: number; contentType: string; etag: string | null; checksum: string | null;
  createdAt: number; updatedAt: number; isFolder: boolean; status: string;
}
interface ScanPayload { bucketId: string; continuationToken?: string; scannedCount?: number; importedCount?: number; bytesSeen?: number }
interface MovePayload {
  fileId: string; targetBucketId: string; sourceBucketId?: string; sourceKey?: string;
  targetKey?: string; multipartUploadId?: string; parts?: Array<{ PartNumber: number; ETag: string }>;
  stage?: 'copying' | 'committing' | 'cleaning' | 'discarding'; sizeBytes?: number; contentType?: string; partSize?: number;
}
const PART_SIZE = 32 * 1024 * 1024;
const MAX_ATTEMPTS = 12;

export class JobCoordinator {
  private readonly sql: SqlStorage;

  constructor(private readonly ctx: DurableObjectState, private readonly env: Env) {
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS queue_jobs (
      id TEXT PRIMARY KEY, type TEXT NOT NULL, status TEXT NOT NULL, payload TEXT NOT NULL,
      progress INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL DEFAULT 0, attempt INTEGER NOT NULL DEFAULT 0,
      next_run_at INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, error TEXT
    )`);
    this.sql.exec('CREATE INDEX IF NOT EXISTS idx_queue_jobs_ready ON queue_jobs(status, next_run_at)');
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/internal/, '');
    if (path === '/enqueue' && request.method === 'POST') return this.enqueue(await readJson<Record<string, unknown>>(request));
    if (path === '/jobs' && request.method === 'GET') return this.list();
    if (path === '/jobs/history' && request.method === 'DELETE') return this.clearHistory();
    if (path.startsWith('/jobs/') && request.method === 'GET') return this.get(path.split('/')[2]);
    if (path.startsWith('/jobs/') && request.method === 'DELETE') return this.deleteHistory(path.split('/')[2]);
    if (path.startsWith('/jobs/') && path.endsWith('/retry') && request.method === 'POST') return this.retry(path.split('/')[2]);
    if (path.startsWith('/jobs/') && path.endsWith('/cancel') && request.method === 'POST') return this.cancel(path.split('/')[2]);
    return json({ error: 'Job coordinator route not found.' }, { status: 404 });
  }

  private async enqueue(input: Record<string, unknown>): Promise<Response> {
    const id = String(input.id ?? '');
    const type = String(input.type ?? '');
    if (!id || !['move_file', 'scan_bucket'].includes(type)) return json({ error: 'Unsupported or invalid job.' }, { status: 400 });
    const now = Date.now();
    const payload = JSON.stringify(input.payload ?? {});
    const exists = this.sql.exec('SELECT id FROM queue_jobs WHERE id = ?', id).toArray().length > 0;
    if (!exists) this.sql.exec(
      'INSERT INTO queue_jobs(id,type,status,payload,progress,total,attempt,next_run_at,created_at,updated_at) VALUES(?,?,?,?,0,?,0,?,?,?)',
      id, type, 'queued', payload, Number(input.total ?? 0), now, now, now,
    );
    await this.ctx.storage.setAlarm(now + 100);
    return json({ id, status: exists ? 'already_queued' : 'queued' }, { status: exists ? 200 : 201 });
  }

  private list(): Response {
    return json(this.sql.exec<JobRecord>('SELECT id,type,status,payload,progress,total,attempt,next_run_at,created_at,updated_at,error FROM queue_jobs ORDER BY created_at DESC LIMIT 200').toArray().map((row) => this.publicJob(row)));
  }

  private get(id: string): Response {
    const row = this.one<JobRecord>(this.sql.exec<JobRecord>('SELECT * FROM queue_jobs WHERE id = ?', id).toArray());
    if (!row) return json({ error: 'Job not found.' }, { status: 404 });
    return json(this.publicJob(row));
  }

  private deleteHistory(id: string): Response {
    const row = this.one<JobRecord>(this.sql.exec<JobRecord>('SELECT * FROM queue_jobs WHERE id = ?', id).toArray());
    if (!row) return json({ error: 'Job history not found.' }, { status: 404 });
    if (!this.canClearHistory(row)) {
      return json({ error: 'Only completed or failed jobs can be cleared. Active and cleanup-pending jobs are protected.' }, { status: 409 });
    }
    this.sql.exec('DELETE FROM queue_jobs WHERE id = ?', id);
    return json({ ok: true, deleted: 1, id });
  }

  private clearHistory(): Response {
    const rows = this.sql.exec<JobRecord>("SELECT * FROM queue_jobs WHERE status IN ('completed','failed')").toArray().filter((row) => this.canClearHistory(row));
    this.ctx.storage.transactionSync(() => {
      for (const row of rows) this.sql.exec('DELETE FROM queue_jobs WHERE id = ?', row.id);
    });
    return json({ ok: true, deleted: rows.length, ids: rows.map((row) => row.id) });
  }

  private canClearHistory(row: JobRecord): boolean {
    if (row.status === 'completed') return true;
    if (row.status !== 'failed') return false;
    // A move job transitions briefly to failed before target cleanup finishes. Its payload
    // must already be in the discarding stage, which only remains after cleanup succeeded.
    if (row.type === 'move_file') {
      try { return this.parsePayload(row.payload).stage === 'discarding'; }
      catch { return false; }
    }
    return true;
  }

  private async retry(id: string): Promise<Response> {
    const row = this.one<JobRecord>(this.sql.exec<JobRecord>('SELECT * FROM queue_jobs WHERE id = ?', id).toArray());
    if (!row) return json({ error: 'Job not found.' }, { status: 404 });
    if (!['failed', 'retryable', 'cleanup_pending', 'cancel_cleanup_pending'].includes(row.status)) return json({ error: 'Job is not in a retryable state.' }, { status: 409 });
    this.sql.exec('UPDATE queue_jobs SET status=?,attempt=0,next_run_at=?,updated_at=?,error=NULL WHERE id=?', ['cleanup_pending', 'cancel_cleanup_pending'].includes(row.status) ? row.status : 'queued', Date.now(), Date.now(), id);
    await this.ctx.storage.setAlarm(Date.now() + 100);
    return json({ ok: true });
  }

  private async cancel(id: string): Promise<Response> {
    const row = this.one<JobRecord>(this.sql.exec<JobRecord>('SELECT * FROM queue_jobs WHERE id = ?', id).toArray());
    if (!row) return json({ error: 'Job not found.' }, { status: 404 });
    if (['completed', 'cleaning', 'cleanup_pending', 'cancel_cleanup_pending'].includes(row.status)) return json({ error: 'A committed migration cannot be cancelled; retry cleanup instead.' }, { status: 409 });
    this.sql.exec('UPDATE queue_jobs SET status=?,next_run_at=?,updated_at=? WHERE id=?', 'cancel_requested', Date.now(), Date.now(), id);
    await this.ctx.storage.setAlarm(Date.now() + 100);
    return json({ ok: true });
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    const row = this.one<JobRecord>(this.sql.exec<JobRecord>(
      `SELECT * FROM queue_jobs WHERE status IN ('queued','running','retryable','cleanup_pending','cancel_requested','cancel_cleanup_pending') AND next_run_at <= ? ORDER BY created_at ASC LIMIT 1`, now,
    ).toArray());
    if (!row) { await this.scheduleNext(); return; }
    if (row.status === 'cancel_requested') {
      try {
        await this.cancelBeforeCommit(row);
      } catch (error) {
        const message = `Cancellation is waiting for a safe state check: ${error instanceof Error ? error.message : String(error)}`;
        const nextRunAt = Date.now() + 5_000;
        this.updateQueue(row.id, { status: 'cancel_requested', error: message, nextRunAt });
        await this.syncCatalog(row.id, { status: 'cancel_cleanup_pending', error: message, progress: row.progress, total: row.total });
      }
      await this.scheduleNext();
      return;
    }
    try {
      await this.runJob(row);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const updated = this.one<JobRecord>(this.sql.exec<JobRecord>('SELECT * FROM queue_jobs WHERE id = ?', row.id).toArray()) ?? row;
      // Usage throttling is an intentional pause, not a failed migration. Keep the task and
      // reservations intact and retry periodically; cleanup paths bypass the guard so that
      // already-committed or cancelled migrations can still reconcile their source objects.
      if (error instanceof HttpError && ['R2_FREE_QUOTA_GUARD', 'R2_USAGE_CHECK_FAILED'].includes(error.code)) {
        const nextRunAt = Date.now() + 5 * 60_000;
        this.updateQueue(updated.id, { status: 'retryable', attempt: updated.attempt, error: message, nextRunAt });
        await this.syncCatalog(updated.id, { status: 'retryable', progress: updated.progress, total: updated.total, attempt: updated.attempt, error: message });
      } else {
        if (updated.type === 'scan_bucket') {
          const attempt = updated.attempt + 1;
          const status = attempt >= MAX_ATTEMPTS ? 'failed' : 'retryable';
          this.updateQueue(updated.id, { status, attempt, error: message, nextRunAt: status === 'failed' ? Number.MAX_SAFE_INTEGER : Date.now() + Math.min(60_000, 1000 * 2 ** Math.min(attempt, 6)) });
          await this.syncCatalog(updated.id, { status, progress: updated.progress, total: updated.total, attempt, error: message });
          if (status === 'failed') await this.cancelBeforeCommit({ ...updated, status, error: message });
          await this.scheduleNext();
          return;
        }
        const payload = this.parsePayload(updated.payload);
        const attempt = updated.attempt + 1;
        const committed = payload.stage === 'cleaning' || updated.status === 'cleanup_pending';
        const cancelling = payload.stage === 'discarding' || updated.status === 'cancel_cleanup_pending';
        const status = cancelling ? 'cancel_cleanup_pending' : committed ? 'cleanup_pending' : (attempt >= MAX_ATTEMPTS ? 'failed' : 'retryable');
        this.updateQueue(updated.id, { status, attempt, error: message, nextRunAt: status === 'failed' ? Number.MAX_SAFE_INTEGER : Date.now() + Math.min(60_000, 1000 * 2 ** Math.min(attempt, 6)) });
        await this.syncCatalog(updated.id, { status, progress: updated.progress, total: updated.total, attempt, error: message });
        // Exhausted migration retries must not leave the catalog file permanently migrating or
        // its target reservation pinned. Before commit, compensate by removing the target; after
        // commit, cancelBeforeCommit converts the task to cleanup_pending instead.
        if (status === 'failed') await this.cancelBeforeCommit({ ...updated, status, error: message });
      }
    }
    await this.scheduleNext();
  }

  private async runJob(record: JobRecord): Promise<void> {
    const payload = this.parsePayload(record.payload);
    if (record.type === 'move_file' && (payload.stage === 'discarding' || record.status === 'cancel_cleanup_pending')) {
      await this.discardTarget(record.id, payload);
      return;
    }
    this.updateQueue(record.id, { status: 'running', attempt: record.attempt, error: null, nextRunAt: Date.now() });
    if (record.type === 'scan_bucket') { await this.runScanJob(record); return; }
    if (record.type !== 'move_file') throw new Error(`Unsupported job type: ${record.type}`);
    if (payload.stage === 'cleaning' || record.status === 'cleanup_pending') {
      await this.cleanSource(record.id, payload);
      return;
    }

    const file = await this.catalogJson<ManagedFile>(`/files/${payload.fileId}`);
    const sourceBucket = await this.catalogJson<BucketRow>(`/buckets/${payload.sourceBucketId ?? String(file.bucketId)}`);
    const targetBucket = await this.catalogJson<BucketRow>(`/buckets/${payload.targetBucketId}`);
    // A crash may happen after the catalog commit but before this queue row advances to cleaning.
    // Detect that exact state before attempting to complete an already-completed multipart upload.
    if (file.status === 'ready' && file.bucketId === targetBucket.id && file.objectKey === payload.targetKey && payload.sourceKey) {
      const resumed: MovePayload = { ...payload, stage: 'cleaning' };
      this.updatePayload(record.id, resumed, record.progress, record.total);
      this.updateQueue(record.id, { status: 'cleaning', error: null });
      await this.syncCatalog(record.id, { status: 'cleaning', progress: record.progress, total: record.total });
      await this.cleanSource(record.id, resumed);
      return;
    }
    const sourceAccount = await this.catalogJson<AccountRow>(`/accounts/${sourceBucket.account_id}`);
    const targetAccount = await this.catalogJson<AccountRow>(`/accounts/${targetBucket.account_id}`);
    const sourceClient = await this.clientFor(sourceAccount);
    const targetClient = await this.clientFor(targetAccount);
    const size = Number(file.sizeBytes);
    const sourceKey = payload.sourceKey ?? String(file.objectKey);
    const targetKey = payload.targetKey ?? `managed/${randomId()}`;
    const partSize = payload.partSize ?? (size === 0 ? PART_SIZE : planMigration(size).partSize);
    const partCount = Math.max(1, Math.ceil(size / partSize));
    if (partCount > 10_000) throw new Error('Cross-account migration exceeds the current safe 10,000-part limit.');
    const nextPayload: MovePayload = {
      ...payload, sourceBucketId: sourceBucket.id, sourceKey, targetKey, partSize,
      sizeBytes: size, contentType: file.contentType || 'application/octet-stream',
      parts: payload.parts ?? [], stage: 'copying',
    };

    // Persist the destination key before any remote side effect. Otherwise, a crash after a
    // zero-byte PutObject (or CreateMultipartUpload) could make the retry invent a new key.
    if (!payload.targetKey || !payload.partSize) {
      this.updatePayload(record.id, nextPayload, Number(nextPayload.parts?.length ?? 0), partCount);
      await this.syncCatalog(record.id, { status: 'running', progress: Number(nextPayload.parts?.length ?? 0), total: partCount });
      await this.scheduleSoon();
      return;
    }

    // CompleteMultipartUpload may succeed just before the DO restarts. The job payload can
    // still contain the multipart upload ID while the object already exists. Detect this
    // durable remote fact before trying to complete an upload ID that no longer exists.
    try {
      const completedHead = await targetClient.send(new HeadObjectCommand({ Bucket: targetBucket.name, Key: targetKey }));
      if (Number(completedHead.ContentLength ?? -1) !== size) throw new Error('Existing migration target has an unexpected size.');
      nextPayload.stage = 'committing';
      this.updatePayload(record.id, nextPayload, partCount, partCount);
      await this.commitMove(record.id, nextPayload, file, targetBucket, targetClient, completedHead.ETag ?? null);
      await this.cleanSource(record.id, nextPayload);
      return;
    } catch (error) {
      const status = Number((error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode ?? 0);
      const name = String((error as { name?: string })?.name ?? '');
      if (status !== 404 && name !== 'NotFound' && name !== 'NoSuchKey') throw error;
    }

    if (size === 0) {
      await targetClient.send(new PutObjectCommand({ Bucket: targetBucket.name, Key: targetKey, Body: new Uint8Array(), ContentType: nextPayload.contentType }));
      nextPayload.stage = 'committing';
      this.updatePayload(record.id, nextPayload, 1, 1);
      await this.commitMove(record.id, nextPayload, file, targetBucket, targetClient);
      await this.cleanSource(record.id, nextPayload);
      return;
    }

    if (!nextPayload.multipartUploadId) {
      // Persist the target key before the remote call so a retry can identify any orphan target object.
      this.updatePayload(record.id, nextPayload, nextPayload.parts!.length, partCount);
      const created = await targetClient.send(new CreateMultipartUploadCommand({ Bucket: targetBucket.name, Key: targetKey, ContentType: nextPayload.contentType }));
      if (!created.UploadId) throw new Error('Target R2 did not return a multipart upload ID.');
      nextPayload.multipartUploadId = created.UploadId;
      this.updatePayload(record.id, nextPayload, nextPayload.parts!.length, partCount);
      await this.syncCatalog(record.id, { status: 'running', progress: nextPayload.parts!.length, total: partCount });
      await this.scheduleSoon();
      return;
    }

    const existing = new Set((nextPayload.parts ?? []).map((part) => part.PartNumber));
    const nextPart = Array.from({ length: partCount }, (_, i) => i + 1).find((number) => !existing.has(number));
    if (nextPart !== undefined) {
      const start = (nextPart - 1) * partSize;
      const end = Math.min(size - 1, start + partSize - 1);
      const sourceObject = await sourceClient.send(new GetObjectCommand({ Bucket: sourceBucket.name, Key: sourceKey, Range: `bytes=${start}-${end}` }));
      if (!sourceObject.Body) throw new Error(`Source R2 returned an empty response for migration part ${nextPart}.`);
      const bytes = await sourceObject.Body.transformToByteArray();
      if (bytes.byteLength !== end - start + 1) throw new Error(`Source range length mismatch for part ${nextPart}.`);
      const uploaded = await targetClient.send(new UploadPartCommand({
        Bucket: targetBucket.name, Key: targetKey, UploadId: nextPayload.multipartUploadId,
        PartNumber: nextPart, Body: bytes, ContentLength: bytes.byteLength,
      }));
      if (!uploaded.ETag) throw new Error(`Target R2 did not return an ETag for migration part ${nextPart}.`);
      nextPayload.parts = [...(nextPayload.parts ?? []), { PartNumber: nextPart, ETag: uploaded.ETag }].sort((a, b) => a.PartNumber - b.PartNumber);
      this.updatePayload(record.id, nextPayload, nextPayload.parts.length, partCount);
      await this.syncCatalog(record.id, { status: 'running', progress: nextPayload.parts.length, total: partCount });
      await this.scheduleSoon();
      return;
    }

    await targetClient.send(new CompleteMultipartUploadCommand({
      Bucket: targetBucket.name, Key: targetKey, UploadId: nextPayload.multipartUploadId,
      MultipartUpload: { Parts: (nextPayload.parts ?? []).map((part): CompletedPart => ({ PartNumber: part.PartNumber, ETag: part.ETag })) },
    }));
    const head = await targetClient.send(new HeadObjectCommand({ Bucket: targetBucket.name, Key: targetKey }));
    if (Number(head.ContentLength ?? -1) !== size) throw new Error('Target object length did not match the source after migration.');
    nextPayload.stage = 'committing';
    this.updatePayload(record.id, nextPayload, partCount, partCount);
    await this.commitMove(record.id, nextPayload, file, targetBucket, targetClient, head.ETag ?? null);
    await this.cleanSource(record.id, nextPayload);
  }

  private async runScanJob(record: JobRecord): Promise<void> {
    const payload = this.parseScanPayload(record.payload);
    const bucket = await this.catalogJson<BucketRow>(`/buckets/${payload.bucketId}`);
    const start = await this.catalogFetch(`/buckets/${bucket.id}/scan-start`, { method: 'POST', body: JSON.stringify({ scanId: record.id }) });
    if (!start.ok) throw new Error(`Could not start bucket scan: ${await start.text()}`);
    const account = await this.catalogJson<AccountRow>(`/accounts/${bucket.account_id}`);
    const client = await this.clientFor(account);
    let page: Awaited<ReturnType<typeof listBucketPage>>;
    let missingBucket = false;
    try {
      page = await listBucketPage(client, bucket.name, payload.continuationToken);
    } catch (error) {
      // A definitive NoSuchBucket response is an authoritative empty inventory:
      // the bucket was explicitly removed. Do not apply this to access, network,
      // or other listing errors, which must leave the existing index untouched.
      const failure = error as { name?: string; Code?: string; code?: string; $metadata?: { httpStatusCode?: number } };
      const code = failure.name ?? failure.Code ?? failure.code;
      missingBucket = code === 'NoSuchBucket' || code === 'NoSuchBucketException' || (code === 'NotFound' && failure.$metadata?.httpStatusCode === 404);
      if (!missingBucket) throw error;
      page = { objects: [] };
    }
    const importedResponse = await this.catalogFetch('/scan/import', {
      method: 'POST',
      body: JSON.stringify({ bucketId: bucket.id, scanId: record.id, objects: page.objects }),
    });
    if (!importedResponse.ok) throw new Error(`Could not import scan page: ${await importedResponse.text()}`);
    const imported = await importedResponse.json() as { imported: number; updated: number; bytesAdded: number };
    const scannedCount = Number(payload.scannedCount ?? 0) + page.objects.length;
    const importedCount = Number(payload.importedCount ?? 0) + Number(imported.imported ?? 0);
    const bytesSeen = Number(payload.bytesSeen ?? 0) + page.objects.reduce((total, object) => total + object.size, 0);
    const nextPayload: ScanPayload = { ...payload, continuationToken: page.nextToken, scannedCount, importedCount, bytesSeen };
    this.updatePayload(record.id, nextPayload as unknown as MovePayload, scannedCount, 0);
    await this.syncCatalog(record.id, { status: page.nextToken ? 'running' : 'verifying', progress: scannedCount, total: 0, error: null });
    if (page.nextToken) {
      await this.scheduleSoon();
      return;
    }
    const finish = await this.catalogFetch(`/buckets/${bucket.id}/scan-finish`, { method: 'POST', body: JSON.stringify({ scanId: record.id, missing: missingBucket }) });
    if (!finish.ok) throw new Error(`Could not finish bucket scan: ${await finish.text()}`);
    this.updateQueue(record.id, { status: 'completed', progress: scannedCount, total: scannedCount, error: null });
    await this.syncCatalog(record.id, { status: 'completed', progress: scannedCount, total: scannedCount, error: null });
  }

  private parseScanPayload(value: string): ScanPayload {
    const payload = JSON.parse(value) as Partial<ScanPayload>;
    if (typeof payload.bucketId !== 'string' || !payload.bucketId) throw new Error('Bucket scan payload is missing bucketId.');
    return payload as ScanPayload;
  }

  private async commitMove(jobId: string, payload: MovePayload, file: ManagedFile, targetBucket: BucketRow, targetClient: S3Client, etag?: string | null): Promise<void> {
    const head = await targetClient.send(new HeadObjectCommand({ Bucket: targetBucket.name, Key: String(payload.targetKey) }));
    if (Number(head.ContentLength ?? -1) !== Number(file.sizeBytes)) throw new Error('Target object failed final size verification.');
    const response = await this.catalogFetch(`/files/${payload.fileId}/move`, {
      method: 'POST', body: JSON.stringify({ bucketId: payload.targetBucketId, objectKey: payload.targetKey, etag: etag ?? head.ETag ?? null }),
    });
    if (!response.ok) throw new Error(`Could not commit new file layout: ${await response.text()}`);
    const updatedPayload = { ...payload, stage: 'cleaning' as const };
    this.updatePayload(jobId, updatedPayload, Number(payload.parts?.length ?? 1), Number(payload.parts?.length ?? 1));
    this.updateQueue(jobId, { status: 'cleaning', error: null });
    await this.syncCatalog(jobId, { status: 'cleaning', progress: Number(payload.parts?.length ?? 1), total: Number(payload.parts?.length ?? 1) });
  }

  private async cleanSource(jobId: string, payload: MovePayload): Promise<void> {
    const sourceBucket = await this.catalogJson<BucketRow>(`/buckets/${payload.sourceBucketId}`);
    const sourceAccount = await this.catalogJson<AccountRow>(`/accounts/${sourceBucket.account_id}`);
    const sourceClient = await this.clientFor(sourceAccount, true);
    try {
      await sourceClient.send(new DeleteObjectCommand({ Bucket: sourceBucket.name, Key: String(payload.sourceKey) }));
    } catch (error) {
      // Keep source usage counted and leave the durable task in cleanup_pending.
      throw new Error(`New layout is committed, but source cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    const cleanup = await this.catalogFetch(`/files/${payload.fileId}/migration-cleanup`, {
      method: 'POST', body: JSON.stringify({ cleanupId: jobId, sourceBucketId: payload.sourceBucketId, sizeBytes: payload.sizeBytes }),
    });
    if (!cleanup.ok) throw new Error(`Source object was deleted but capacity reconciliation failed: ${await cleanup.text()}`);
    this.updateQueue(jobId, { status: 'completed', progress: Number(payload.parts?.length ?? 1), total: Number(payload.parts?.length ?? 1), error: null });
    await this.syncCatalog(jobId, { status: 'completed', progress: Number(payload.parts?.length ?? 1), total: Number(payload.parts?.length ?? 1), error: null });
  }

  private async cancelBeforeCommit(row: JobRecord): Promise<void> {
    if (row.type === 'scan_bucket') {
      const scanPayload = this.parseScanPayload(row.payload);
      await this.catalogFetch(`/buckets/${scanPayload.bucketId}/scan-fail`, { method: 'POST', body: JSON.stringify({ scanId: row.id }) }).catch(() => undefined);
      this.updateQueue(row.id, { status: 'failed', error: row.error ?? 'Bucket inventory scan was cancelled or exhausted retries.' });
      await this.syncCatalog(row.id, { status: 'failed', error: row.error ?? 'Bucket inventory scan was cancelled or exhausted retries.' });
      return;
    }
    const payload = this.parsePayload(row.payload);
    if (payload.stage === 'cleaning') {
      const message = row.error ?? 'Cleanup pending after committed migration.';
      this.updateQueue(row.id, { status: 'cleanup_pending', error: message, nextRunAt: Date.now() });
      await this.syncCatalog(row.id, { status: 'cleanup_pending', error: message, progress: row.progress, total: row.total });
      return;
    }
    const discarding: MovePayload = { ...payload, stage: 'discarding' };
    this.updatePayload(row.id, discarding, row.progress, row.total);
    try {
      await this.discardTarget(row.id, discarding);
    } catch (error) {
      const message = `Cancellation requested, but target cleanup is pending: ${error instanceof Error ? error.message : String(error)}`;
      const nextRunAt = Date.now() + 5_000;
      this.updateQueue(row.id, { status: 'cancel_cleanup_pending', error: message, nextRunAt });
      await this.syncCatalog(row.id, { status: 'cancel_cleanup_pending', error: message, progress: row.progress, total: row.total });
      await this.ctx.storage.setAlarm(nextRunAt);
    }
  }


  private async discardTarget(jobId: string, payload: MovePayload): Promise<void> {
    if (payload.fileId && payload.targetBucketId && payload.targetKey && payload.sourceKey) {
      const file = await this.catalogJson<ManagedFile>(`/files/${payload.fileId}`);
      if (file.status === 'ready' && file.bucketId === payload.targetBucketId && file.objectKey === payload.targetKey) {
        const cleaning: MovePayload = { ...payload, stage: 'cleaning' };
        this.updatePayload(jobId, cleaning, 1, 1);
        this.updateQueue(jobId, { status: 'cleanup_pending', error: null, nextRunAt: Date.now() });
        await this.syncCatalog(jobId, { status: 'cleanup_pending', progress: 1, total: 1 });
        await this.cleanSource(jobId, cleaning);
        return;
      }
    }
    if (payload.targetBucketId && payload.targetKey) {
      const target = await this.catalogJson<BucketRow>(`/buckets/${payload.targetBucketId}`);
      const account = await this.catalogJson<AccountRow>(`/accounts/${target.account_id}`);
      const client = await this.clientFor(account, true);
      if (payload.multipartUploadId) {
        try {
          await client.send(new AbortMultipartUploadCommand({ Bucket: target.name, Key: payload.targetKey, UploadId: payload.multipartUploadId }));
        } catch (error) {
          const record = error as { name?: string; $metadata?: { httpStatusCode?: number } };
          const alreadyGone = record.name === 'NoSuchUpload' || record.$metadata?.httpStatusCode === 404;
          if (!alreadyGone) throw error;
        }
      }
      // DeleteObject is idempotent; if it fails, keep the reservation until a retry succeeds.
      await client.send(new DeleteObjectCommand({ Bucket: target.name, Key: payload.targetKey }));
    }
    if (payload.fileId && payload.targetBucketId) {
      const response = await this.catalogFetch(`/files/${payload.fileId}/migration-cancel`, {
        method: 'POST', body: JSON.stringify({ targetBucketId: payload.targetBucketId }),
      });
      if (!response.ok) throw new Error(`Could not release migration reservation: ${await response.text()}`);
    }
    this.updateQueue(jobId, { status: 'failed', error: 'Migration cancelled before commit.' });
    await this.syncCatalog(jobId, { status: 'failed', error: 'Migration cancelled before commit.' });
  }

  private async clientFor(account: AccountRow, bypassUsageGuard = false): Promise<S3Client> {
    if (!bypassUsageGuard) await assertAccountR2UsageAllowed(this.env, account);
    const creds = await decryptJson<{ accountId: string; accessKeyId: string; secretAccessKey: string }>(account.credentials_ciphertext, this.env.ENCRYPTION_KEY);
    return createR2Client(creds);
  }

  private async catalogFetch(path: string, init: RequestInit = {}): Promise<Response> {
    const id = this.env.CATALOG.idFromName('catalog');
    const stub = this.env.CATALOG.get(id);
    return stub.fetch(new Request(`https://catalog.internal${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
    }));
  }

  private async catalogJson<T>(path: string): Promise<T> {
    const response = await this.catalogFetch(path);
    if (!response.ok) throw new Error(`Catalog request ${path} failed: ${await response.text()}`);
    return await response.json() as T;
  }

  private updateQueue(id: string, input: { status?: string; progress?: number; total?: number; attempt?: number; nextRunAt?: number; error?: string | null }): void {
    this.sql.exec('UPDATE queue_jobs SET status=COALESCE(?,status),progress=COALESCE(?,progress),total=COALESCE(?,total),attempt=COALESCE(?,attempt),next_run_at=COALESCE(?,next_run_at),updated_at=?,error=? WHERE id=?',
      input.status ?? null, input.progress ?? null, input.total ?? null, input.attempt ?? null, input.nextRunAt ?? null, Date.now(), input.error === undefined ? null : input.error, id);
  }

  private updatePayload(id: string, payload: MovePayload, progress: number, total: number): void {
    this.sql.exec('UPDATE queue_jobs SET payload=?,progress=?,total=?,updated_at=?,next_run_at=? WHERE id=?', JSON.stringify(payload), progress, total, Date.now(), Date.now() + 500, id);
  }

  private async syncCatalog(id: string, input: { status: string; progress?: number; total?: number; attempt?: number; error?: string | null }): Promise<void> {
    const response = await this.catalogFetch(`/jobs/${id}/state`, {
      method: 'POST', body: JSON.stringify({ status: input.status, progress: input.progress ?? 0, total: input.total ?? 0, attempt: input.attempt, error: input.error }),
    });
    if (!response.ok) console.error('Could not mirror job state into catalog', id, response.status);
  }

  private async scheduleNext(): Promise<void> {
    const row = this.one<{ next_run_at: number }>(this.sql.exec<{ next_run_at: number }>(`SELECT next_run_at FROM queue_jobs WHERE status IN ('queued','running','retryable','cleanup_pending','cancel_requested','cancel_cleanup_pending') ORDER BY next_run_at ASC LIMIT 1`).toArray());
    if (row) await this.ctx.storage.setAlarm(Math.max(Date.now() + 250, Number(row.next_run_at)));
  }

  private async scheduleSoon(): Promise<void> {
    await this.ctx.storage.setAlarm(Date.now() + 500);
  }

  private parsePayload(value: string): MovePayload {
    return JSON.parse(value) as MovePayload;
  }

  private publicJob(row: JobRecord) {
    return { id: row.id, type: row.type, status: row.status, progress: row.progress, total: row.total, attempt: row.attempt, nextRunAt: row.next_run_at, createdAt: row.created_at, updatedAt: row.updated_at, error: row.error };
  }

  private one<T>(rows: T[]): T | undefined { return rows[0]; }
}
