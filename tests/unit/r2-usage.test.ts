import { afterEach, describe, expect, it, vi } from 'vitest';
import { effectiveR2Usage, fetchR2MonthlyUsage, getR2UsagePeriod, R2_FREE_LIMITS } from '../../worker/services/r2-usage';

afterEach(() => vi.unstubAllGlobals());

describe('R2 monthly request usage', () => {
  it('uses a configurable UTC cycle day and rolls into the previous month before the cycle starts', () => {
    const current = getR2UsagePeriod(Date.parse('2026-10-25T18:00:00.000Z'), 8);
    expect(current.key).toBe('2026-10-08');
    expect(current.start.toISOString()).toBe('2026-10-08T00:00:00.000Z');

    const beforeCycle = getR2UsagePeriod(Date.parse('2026-10-07T23:59:59.000Z'), 8);
    expect(beforeCycle.key).toBe('2026-09-08');
  });

  it('clamps the cycle day to the final day of shorter months', () => {
    const period = getR2UsagePeriod(Date.parse('2026-03-01T12:00:00.000Z'), 31);
    expect(period.key).toBe('2026-02-28');
    expect(period.start.toISOString()).toBe('2026-02-28T00:00:00.000Z');
  });

  it('counts known operations, excludes free operations and conservatively counts unknown actions in both guards', async () => {
    const payload = {
      data: {
        viewer: {
          accounts: [{ r2OperationsAdaptiveGroups: [
            { sum: { requests: 12 }, dimensions: { actionType: 'PutObject' } },
            { sum: { requests: 42 }, dimensions: { actionType: 'GetObject' } },
            { sum: { requests: 9 }, dimensions: { actionType: 'DeleteObject' } },
            { sum: { requests: 3 }, dimensions: { actionType: 'NewOperationType' } },
          ] }],
        },
      },
    };
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(payload), {
      status: 200, headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    const usage = await fetchR2MonthlyUsage('0123456789abcdef0123456789abcdef', 'analytics-token', 1, Date.parse('2026-10-25T12:00:00.000Z'));
    expect(usage.classARequests).toBe(12);
    expect(usage.classBRequests).toBe(42);
    expect(usage.unclassifiedRequests).toBe(3);
    const effective = effectiveR2Usage(usage);
    expect(effective.classA).toBe(15);
    expect(effective.classB).toBe(45);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('defines Cloudflare Standard free request limits', () => {
    expect(R2_FREE_LIMITS).toEqual({ classA: 1_000_000, classB: 10_000_000 });
  });
});
