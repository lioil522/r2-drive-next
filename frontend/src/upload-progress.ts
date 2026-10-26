import type { UploadSession } from '../../packages/contracts/api';

export type UploadProgress = { name: string; loaded: number; total: number; status: string; strategy?: UploadSession['strategy'] };

/** Aggregate progress for a multi-file upload, so the bar never restarts per file. */
export type UploadBatch = { count: number; index: number; totalBytes: number; completedBytes: number };

/**
 * Bytes shown on the upload bar. Finished files live in `completedBytes`, while
 * `progress.loaded` belongs to the file in flight, which keeps the percentage
 * continuous when the batch hands over from one file to the next.
 */
export function uploadProgressView(progress: { loaded: number; total: number }, batch: UploadBatch | null): { loaded: number; total: number } {
  if (!batch || batch.count <= 1) return { loaded: progress.loaded, total: progress.total };
  return {
    loaded: Math.min(batch.totalBytes, batch.completedBytes + progress.loaded),
    total: batch.totalBytes,
  };
}
