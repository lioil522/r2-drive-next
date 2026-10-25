import { describe, expect, it } from 'vitest';
import { availableCapacity, canReserveCapacity, expectedPartSize, planMigration, planUpload, R2_LIMITS, MAX_MIGRATION_BYTES } from '../../worker/domain/storage-policy';

describe('upload planning', () => {
  it('uses a single object for zero-byte and below-threshold files', () => {
    expect(planUpload(0)).toMatchObject({ strategy: 'single', partSize: 0, partCount: 1 });
    expect(planUpload(1024)).toMatchObject({ strategy: 'single', partCount: 1, sizeBytes: 1024 });
  });

  it('uses multipart at the configured threshold', () => {
    const plan = planUpload(64 * 1024 ** 2);
    expect(plan.strategy).toBe('multipart');
    expect(plan.partCount).toBe(2);
    expect(expectedPartSize(plan, 1)).toBe(32 * 1024 ** 2);
    expect(expectedPartSize(plan, 2)).toBe(32 * 1024 ** 2);
  });

  it('plans bounded cross-account migrations without growing buffers past the Worker-safe range size', () => {
    const plan = planMigration(MAX_MIGRATION_BYTES);
    expect(plan.strategy).toBe('multipart');
    expect(plan.partCount).toBe(R2_LIMITS.maxParts);
    expect(plan.partSize).toBe(R2_LIMITS.defaultPartBytes);
    expect(expectedPartSize(plan, plan.partCount)).toBe(R2_LIMITS.defaultPartBytes);
  });

  it('rejects cross-account migrations whose part count would exceed R2 multipart limits', () => {
    expect(() => planMigration(MAX_MIGRATION_BYTES + 1)).toThrow(RangeError);
    expect(() => planMigration(R2_LIMITS.maxObjectBytes)).toThrow(RangeError);
  });

  it('rejects files above the R2 object limit and invalid part numbers', () => {
    expect(() => planUpload(R2_LIMITS.maxObjectBytes + 1)).toThrow(RangeError);
    const plan = planUpload(64 * 1024 ** 2);
    expect(() => expectedPartSize(plan, 0)).toThrow(RangeError);
    expect(() => expectedPartSize(plan, plan.partCount + 1)).toThrow(RangeError);
  });
});

describe('capacity arithmetic', () => {
  it('subtracts committed use and reservations without returning a negative capacity', () => {
    expect(availableCapacity(100, 20, 30)).toBe(50);
    expect(availableCapacity(100, 110, 10)).toBe(0);
  });

  it('refuses a reservation that cannot fit', () => {
    expect(canReserveCapacity(100, 20, 30, 50)).toBe(true);
    expect(canReserveCapacity(100, 20, 30, 51)).toBe(false);
    expect(canReserveCapacity(100, 20, 30, -1)).toBe(false);
  });

  it('throws on invalid stored values instead of silently hiding corrupted accounting', () => {
    expect(() => availableCapacity(-1, 0, 0)).toThrow(RangeError);
    expect(() => availableCapacity(1, Number.NaN, 0)).toThrow(RangeError);
  });
});
