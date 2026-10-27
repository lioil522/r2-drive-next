export type ApiError = { error: string; code?: string; details?: unknown };

export interface AccountSummary {
  id: string;
  name: string;
  accountId: string;
  createdAt: number;
  status: 'healthy' | 'degraded' | 'unknown';
  bucketCount: number;
  usageTokenConfigured?: boolean;
  usageCycleDay?: number;
}

export interface BucketSummary {
  id: string;
  accountId: string;
  accountName: string;
  name: string;
  quotaBytes: number;
  usedBytes: number;
  reservedBytes: number;
  enabled: boolean;
  availableBytes: number;
  scanStatus: 'pending' | 'scanning' | 'ready' | 'error' | 'missing';
  lastScannedAt: number | null;
  createdAt: number;
}

export interface FileItem {
  id: string;
  name: string;
  parentId: string | null;
  bucketId: string | null;
  /** Number of R2 buckets represented by this item. Folders aggregate descendant files. */
  bucketCount?: number;
  sizeBytes: number;
  contentType: string;
  createdAt: number;
  updatedAt: number;
  etag?: string | null;
  checksum?: string | null;
  deletedAt?: number | null;
  isFolder: boolean;
  status: string;
}

export interface UploadSession {
  id: string;
  name: string;
  sizeBytes: number;
  contentType: string;
  parentId: string | null;
  bucketId: string;
  status: string;
  strategy: 'single' | 'multipart';
  partSize: number;
  partCount: number;
  createdAt: number;
  updatedAt: number;
  fingerprint: string;
  error?: string | null;
}

export interface JobSummary {
  id: string;
  type: string;
  status: string;
  progress: number;
  total: number;
  createdAt: number;
  updatedAt: number;
  error?: string | null;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let value = bytes;
  let i = -1;
  do { value /= 1024; i += 1; } while (value >= 1024 && i < units.length - 1);
  return `${value.toFixed(value >= 100 ? 0 : value >= 10 ? 1 : 2)} ${units[i]}`;
}
