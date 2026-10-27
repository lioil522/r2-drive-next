import type { S3Client } from '@aws-sdk/client-s3';

export interface Env {
  ASSETS: Fetcher;
  CATALOG: DurableObjectNamespace;
  JOBS: DurableObjectNamespace;
  ENCRYPTION_KEY: string;
  SESSION_SECRET: string;
  SETUP_TOKEN: string;
  APP_ORIGIN?: string;
  // 'development' | 'production'. Only an explicit 'development' value relaxes the
  // trusted-client-IP requirement for local Wrangler dev. Missing or any other value is
  // treated as production (fail-closed).
  APP_RUNTIME_ENV?: string;
  SESSION_TTL_SECONDS?: string;
  UPLOAD_URL_TTL_SECONDS?: string;
  DOWNLOAD_URL_TTL_SECONDS?: string;
  MAX_UPLOAD_PART_SIZE_BYTES?: string;
  MIN_MULTIPART_SIZE_BYTES?: string;
}

export interface AccountRow extends Record<string, SqlStorageValue> {
  id: string;
  name: string;
  account_id: string;
  credentials_ciphertext: string;
  analytics_token_ciphertext: string | null;
  usage_cycle_day: number;
  created_at: number;
  status: string;
}

export interface BucketRow extends Record<string, SqlStorageValue> {
  id: string;
  account_id: string;
  name: string;
  quota_bytes: number;
  used_bytes: number;
  reserved_bytes: number;
  enabled: number;
  scan_status: string;
  last_scanned_at: number | null;
  created_at: number;
}

export interface FileRow extends Record<string, SqlStorageValue> {
  id: string;
  name: string;
  parent_id: string | null;
  bucket_id: string | null;
  object_key: string | null;
  size_bytes: number;
  content_type: string;
  etag: string | null;
  checksum: string | null;
  created_at: number;
  updated_at: number;
  is_folder: number;
  status: string;
  deleted_at: number | null;
}

export interface UploadRow extends Record<string, SqlStorageValue> {
  id: string;
  name: string;
  parent_id: string | null;
  bucket_id: string;
  object_key: string;
  size_bytes: number;
  content_type: string;
  status: string;
  strategy: string;
  multipart_upload_id: string | null;
  part_size: number;
  part_count: number;
  fingerprint: string;
  reservation_bytes: number;
  created_at: number;
  updated_at: number;
  error: string | null;
}

export interface AccountCredentials {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export interface R2Context {
  account: AccountRow;
  bucket: BucketRow;
  client: S3Client;
}
