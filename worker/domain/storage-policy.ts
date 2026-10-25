/** R2 object/multipart limits and deterministic planning helpers. Pure code is tested separately from Cloudflare bindings. */
export const R2_LIMITS = Object.freeze({
  maxObjectBytes: 5 * 1024 ** 4,
  maxParts: 10_000,
  minMultipartPartBytes: 5 * 1024 ** 2,
  maxMultipartPartBytes: 5 * 1024 ** 3,
  defaultPartBytes: 32 * 1024 ** 2,
  defaultMultipartThresholdBytes: 64 * 1024 ** 2,
  mebibyte: 1024 ** 2,
});

export const MAX_MIGRATION_BYTES = R2_LIMITS.defaultPartBytes * R2_LIMITS.maxParts;

export interface UploadPlan {
  strategy: 'single' | 'multipart';
  partSize: number;
  partCount: number;
  sizeBytes: number;
}

export function planUpload(
  sizeBytes: number,
  configuredPartBytes = R2_LIMITS.defaultPartBytes,
  multipartThresholdBytes = R2_LIMITS.defaultMultipartThresholdBytes,
): UploadPlan {
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0 || sizeBytes > R2_LIMITS.maxObjectBytes) {
    throw new RangeError(`File size must be between 0 and ${R2_LIMITS.maxObjectBytes} bytes.`);
  }
  if (!Number.isSafeInteger(configuredPartBytes) || configuredPartBytes <= 0) {
    throw new RangeError('Configured part size must be a positive safe integer.');
  }
  if (!Number.isSafeInteger(multipartThresholdBytes) || multipartThresholdBytes < 0) {
    throw new RangeError('Multipart threshold must be a non-negative safe integer.');
  }
  if (sizeBytes === 0 || sizeBytes < multipartThresholdBytes) {
    return { strategy: 'single', partSize: 0, partCount: 1, sizeBytes };
  }
  const configured = Math.min(R2_LIMITS.maxMultipartPartBytes, Math.max(R2_LIMITS.minMultipartPartBytes, Math.floor(configuredPartBytes)));
  const minimumForLimit = Math.ceil(sizeBytes / R2_LIMITS.maxParts / R2_LIMITS.mebibyte) * R2_LIMITS.mebibyte;
  const partSize = Math.max(configured, minimumForLimit);
  if (partSize > R2_LIMITS.maxMultipartPartBytes) throw new RangeError('The object cannot be represented within R2 multipart limits.');
  const partCount = Math.ceil(sizeBytes / partSize);
  if (partCount > R2_LIMITS.maxParts) throw new RangeError('The object exceeds R2 multipart part limits.');
  return { strategy: 'multipart', partSize, partCount, sizeBytes };
}

/**
 * Current cross-account migrations buffer one bounded R2 range in a Worker. Keep
 * each range at a predictable size instead of growing it to fit a 5 TiB object:
 * Cloudflare Workers have a 128 MiB isolate memory limit. Large migrations are
 * rejected explicitly until a streaming/copy-based implementation is verified.
 */
export function planMigration(sizeBytes: number, preferredPartBytes = R2_LIMITS.defaultPartBytes): UploadPlan {
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0 || sizeBytes > R2_LIMITS.maxObjectBytes) {
    throw new RangeError(`File size must be between 0 and ${R2_LIMITS.maxObjectBytes} bytes.`);
  }
  if (!Number.isSafeInteger(preferredPartBytes) || preferredPartBytes < R2_LIMITS.minMultipartPartBytes || preferredPartBytes > R2_LIMITS.defaultPartBytes) {
    throw new RangeError(`Migration part size must be between ${R2_LIMITS.minMultipartPartBytes} and ${R2_LIMITS.defaultPartBytes} bytes in this version.`);
  }
  const partSize = preferredPartBytes;
  const partCount = Math.max(1, Math.ceil(sizeBytes / partSize));
  if (partCount > R2_LIMITS.maxParts) {
    throw new RangeError(`Cross-account migration is limited to ${R2_LIMITS.maxParts} parts of at most ${partSize} bytes (about ${Math.floor(partSize * R2_LIMITS.maxParts / 1024 ** 3)} GiB) in this version.`);
  }
  return { strategy: sizeBytes === 0 ? 'single' : 'multipart', partSize: sizeBytes === 0 ? 0 : partSize, partCount, sizeBytes };
}

export function availableCapacity(quotaBytes: number, usedBytes: number, reservedBytes: number): number {
  for (const [name, value] of Object.entries({ quotaBytes, usedBytes, reservedBytes })) {
    if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${name} must be a non-negative safe integer.`);
  }
  return Math.max(0, quotaBytes - usedBytes - reservedBytes);
}

export function canReserveCapacity(quotaBytes: number, usedBytes: number, reservedBytes: number, requestedBytes: number): boolean {
  if (!Number.isSafeInteger(requestedBytes) || requestedBytes < 0) return false;
  return requestedBytes <= availableCapacity(quotaBytes, usedBytes, reservedBytes);
}

export function expectedPartSize(plan: UploadPlan, partNumber: number): number {
  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > plan.partCount) throw new RangeError('Part number is outside the upload plan.');
  if (plan.strategy === 'single') return plan.sizeBytes;
  return partNumber === plan.partCount ? plan.sizeBytes - plan.partSize * (plan.partCount - 1) : plan.partSize;
}
