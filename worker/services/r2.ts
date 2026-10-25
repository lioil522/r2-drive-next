import {
  S3Client,
  ListBucketsCommand,
  CreateBucketCommand,
  GetBucketCorsCommand,
  PutBucketCorsCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  GetObjectCommand,
  PutObjectCommand,
  DeleteObjectCommand,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
  ListPartsCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { CORSRule } from '@aws-sdk/client-s3';
import type { AccountCredentials, AccountRow, BucketRow, Env } from '../types';
import { decryptJson } from '../crypto';
import { HttpError } from '../http';

export function createR2Client(credentials: AccountCredentials): S3Client {
  if (!/^[a-f0-9]{32}$/i.test(credentials.accountId)) throw new HttpError(400, 'Cloudflare account ID must be a 32-character hexadecimal value.', 'INVALID_ACCOUNT_ID');
  return new S3Client({
    region: 'auto',
    endpoint: `https://${credentials.accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: credentials.accessKeyId, secretAccessKey: credentials.secretAccessKey },
  });
}

export async function decryptCredentials(account: AccountRow, env: Env): Promise<AccountCredentials> {
  const credentials = await decryptJson<AccountCredentials>(account.credentials_ciphertext, env.ENCRYPTION_KEY);
  if (credentials.accountId !== account.account_id) throw new Error('Stored credential account ID does not match account record.');
  return credentials;
}

export async function clientForAccount(account: AccountRow, env: Env): Promise<S3Client> {
  return createR2Client(await decryptCredentials(account, env));
}

export async function presignPut(client: S3Client, bucket: string, key: string, expiresIn: number, contentType: string): Promise<string> {
  return getSignedUrl(client, new PutObjectCommand({ Bucket: bucket, Key: key, ContentType: contentType }), { expiresIn });
}

export async function presignGet(client: S3Client, bucket: string, key: string, expiresIn: number, responseContentDisposition?: string): Promise<string> {
  return getSignedUrl(client, new GetObjectCommand({ Bucket: bucket, Key: key, ...(responseContentDisposition ? { ResponseContentDisposition: responseContentDisposition } : {}) }), { expiresIn });
}

export async function createRemoteBucket(client: S3Client, bucketName: string): Promise<void> {
  await client.send(new CreateBucketCommand({ Bucket: bucketName }));
}

/**
 * Ensure browser uploads from the R2 Drive origin are permitted by this bucket's
 * CORS policy. Existing rules are retained; a dedicated exact-origin rule is
 * placed first so a broader or older rule cannot shadow the required headers.
 */
export async function ensureBucketCors(client: S3Client, bucketName: string, originInput: string): Promise<{ changed: boolean }> {
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(originInput);
  } catch {
    throw new Error('应用来源不是有效的 URL。请检查 APP_ORIGIN 配置。');
  }
  if (!['http:', 'https:'].includes(parsedOrigin.protocol) || parsedOrigin.origin === 'null') {
    throw new Error('CORS 来源只允许 HTTP 或 HTTPS 网站地址。');
  }
  const origin = parsedOrigin.origin;
  const autoRuleId = 'r2-drive-next-auto';
  // Use the SDK's actual rule type so retained rules satisfy PutBucketCorsCommand's
  // required AllowedMethods and AllowedOrigins fields during TypeScript checks.
  let rules: CORSRule[] = [];
  // A bucket without a CORS policy returns NoSuchCORSConfiguration; this is a
  // normal first-run state rather than a fatal error.
  try {
    const current = await client.send(new GetBucketCorsCommand({ Bucket: bucketName }));
    rules = current.CORSRules ?? [];
  } catch (error) {
    const failure = error as { name?: string; Code?: string; code?: string; $metadata?: { httpStatusCode?: number } };
    const code = failure.name ?? failure.Code ?? failure.code;
    if (code !== 'NoSuchCORSConfiguration') throw error;
  }
  const currentAutoRule = rules[0];
  const includes = (values: string[] | undefined, expected: string) => Boolean(values?.some((value) => value.toLowerCase() === expected.toLowerCase()));
  if (
    currentAutoRule?.ID === autoRuleId && currentAutoRule.AllowedOrigins?.includes(origin) &&
    ['GET', 'HEAD', 'PUT'].every((method) => includes(currentAutoRule.AllowedMethods, method)) &&
    (includes(currentAutoRule.AllowedHeaders, 'Content-Type') || includes(currentAutoRule.AllowedHeaders, '*')) &&
    includes(currentAutoRule.ExposeHeaders, 'ETag') && (currentAutoRule.MaxAgeSeconds ?? 0) >= 3600
  ) return { changed: false };

  const methods = new Set<string>(['GET', 'HEAD', 'PUT']);
  const headers = new Set<string>(['Content-Type']);
  const exposed = new Set<string>(['ETag']);
  let maxAgeSeconds = 3600;
  for (const rule of rules) {
    const origins = rule.AllowedOrigins ?? [];
    // Include wildcard rules' capabilities in the dedicated rule for this origin.
    // That retains behavior this origin already had without expanding access for
    // any other origin; the existing wildcard rule itself remains unchanged.
    if (origins.includes(origin) || origins.includes('*')) {
      for (const method of rule.AllowedMethods ?? []) methods.add(method);
      for (const header of rule.AllowedHeaders ?? []) headers.add(header);
      for (const header of rule.ExposeHeaders ?? []) exposed.add(header);
      if (typeof rule.MaxAgeSeconds === 'number') maxAgeSeconds = Math.max(maxAgeSeconds, rule.MaxAgeSeconds);
    }
  }

  const retainedRules = rules.flatMap((rule) => {
    const origins = rule.AllowedOrigins ?? [];
    if (!origins.includes(origin)) return [rule];
    const remainingOrigins = origins.filter((value) => value !== origin);
    // Keep a rule intact for any other origins it was serving.
    return remainingOrigins.length > 0 ? [{ ...rule, AllowedOrigins: remainingOrigins }] : [];
  });
  const corsRule = {
    ID: autoRuleId,
    AllowedOrigins: [origin],
    AllowedMethods: [...methods],
    AllowedHeaders: [...headers],
    ExposeHeaders: [...exposed],
    MaxAgeSeconds: maxAgeSeconds,
  };
  await client.send(new PutBucketCorsCommand({
    Bucket: bucketName,
    CORSConfiguration: { CORSRules: [corsRule, ...retainedRules] },
  }));
  return { changed: true };
}

export async function validateR2Credentials(credentials: AccountCredentials): Promise<{ buckets: Array<{ name: string; createdAt: number | null }> }> {
  const client = createR2Client(credentials);
  const output = await client.send(new ListBucketsCommand({}));
  return {
    buckets: (output.Buckets ?? []).filter((bucket): bucket is typeof bucket & { Name: string } => Boolean(bucket.Name)).map((bucket) => ({ name: bucket.Name, createdAt: bucket.CreationDate?.getTime() ?? null })),
  };
}

export async function validateBucket(client: S3Client, bucket: string): Promise<void> {
  await client.send(new HeadBucketCommand({ Bucket: bucket }));
}

export async function headObject(client: S3Client, bucket: string, key: string): Promise<{ size: number; etag: string | null; checksum: string | null; contentType: string | null }> {
  const object = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key, ChecksumMode: 'ENABLED' }));
  return { size: Number(object.ContentLength ?? 0), etag: object.ETag ?? null, checksum: object.ChecksumSHA256 ?? null, contentType: object.ContentType ?? null };
}

export async function listBucketPage(client: S3Client, bucket: string, continuationToken?: string): Promise<{ objects: Array<{ key: string; size: number; etag: string | null; lastModified: number | null }>; nextToken?: string }> {
  const output = await client.send(new ListObjectsV2Command({ Bucket: bucket, ContinuationToken: continuationToken, MaxKeys: 1000 }));
  return {
    objects: (output.Contents ?? []).flatMap((object) => object.Key ? [{ key: object.Key, size: Number(object.Size ?? 0), etag: object.ETag ?? null, lastModified: object.LastModified?.getTime() ?? null }] : []),
    nextToken: output.IsTruncated ? output.NextContinuationToken : undefined,
  };
}

export async function deleteObject(client: S3Client, bucket: string, key: string): Promise<void> {
  await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
}

export async function createMultipart(client: S3Client, bucket: string, key: string, contentType: string): Promise<string> {
  const output = await client.send(new CreateMultipartUploadCommand({ Bucket: bucket, Key: key, ContentType: contentType }));
  if (!output.UploadId) throw new Error('R2 did not return a multipart upload ID.');
  return output.UploadId;
}

export async function signUploadPart(client: S3Client, bucket: string, key: string, uploadId: string, partNumber: number, expiresIn: number): Promise<string> {
  return getSignedUrl(client, new UploadPartCommand({ Bucket: bucket, Key: key, UploadId: uploadId, PartNumber: partNumber }), { expiresIn });
}

export async function completeMultipart(client: S3Client, bucket: string, key: string, uploadId: string, parts: Array<{ PartNumber: number; ETag: string }>): Promise<string | null> {
  const output = await client.send(new CompleteMultipartUploadCommand({
    Bucket: bucket, Key: key, UploadId: uploadId,
    MultipartUpload: { Parts: parts.sort((a, b) => a.PartNumber - b.PartNumber) },
  }));
  return output.ETag ?? null;
}

export async function abortMultipart(client: S3Client, bucket: string, key: string, uploadId: string): Promise<void> {
  await client.send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId }));
}

export async function listUploadedParts(client: S3Client, bucket: string, key: string, uploadId: string): Promise<Array<{ partNumber: number; etag: string; size: number }>> {
  const parts: Array<{ partNumber: number; etag: string; size: number }> = [];
  let marker: string | undefined;
  do {
    const response = await client.send(new ListPartsCommand({ Bucket: bucket, Key: key, UploadId: uploadId, PartNumberMarker: marker }));
    for (const part of response.Parts ?? []) {
      if (part.PartNumber && part.ETag) parts.push({ partNumber: part.PartNumber, etag: part.ETag, size: Number(part.Size ?? 0) });
    }
    marker = response.IsTruncated ? response.NextPartNumberMarker : undefined;
  } while (marker !== undefined);
  return parts;
}

export type BucketWithAccount = BucketRow & { account_name?: string };
export type AccountRecord = AccountRow;
