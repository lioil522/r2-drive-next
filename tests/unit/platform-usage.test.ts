import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  fetchPlatformUsage,
  getUtcDayWindow,
  getUtcMonthWindow,
  parseBuildMinutes,
  parseObservabilityEventCount,
  parseRequestCount,
  PLATFORM_FREE_LIMITS,
} from '../../worker/services/platform-usage';

afterEach(() => vi.unstubAllGlobals());

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
const NOW = Date.parse('2026-10-25T12:34:56.000Z');

describe('Workers & Pages usage windows', () => {
  it('uses UTC day and month boundaries', () => {
    const day = getUtcDayWindow(NOW);
    expect(day.key).toBe('2026-10-25');
    expect(day.start.toISOString()).toBe('2026-10-25T00:00:00.000Z');
    expect(day.end.toISOString()).toBe('2026-10-25T12:34:56.000Z');

    const month = getUtcMonthWindow(NOW);
    expect(month.key).toBe('2026-10');
    expect(month.start.toISOString()).toBe('2026-10-01T00:00:00.000Z');
  });

  it('exposes the free-plan reference limits', () => {
    expect(PLATFORM_FREE_LIMITS).toEqual({
      dailyRequests: 100_000,
      dailyObservabilityEvents: 200_000,
      monthlyBuildMinutes: 3_000,
    });
  });
});

describe('platform usage parsers', () => {
  it('sums Workers and Pages Functions requests', () => {
    const body = {
      data: {
        viewer: {
          accounts: [{
            workersInvocationsAdaptive: [{ sum: { requests: 10 } }, { sum: { requests: '5' } }],
            pagesFunctionsInvocationsAdaptiveGroups: [{ sum: { requests: 7 } }],
          }],
        },
      },
    };
    expect(parseRequestCount(body)).toBe(22);
  });

  it('returns zero when the account is missing', () => {
    expect(parseRequestCount({ data: { viewer: { accounts: [] } } })).toBe(0);
    expect(parseBuildMinutes(null)).toBe(0);
  });

  it('sums fractional build minutes', () => {
    const body = {
      data: {
        viewer: {
          accounts: [{
            workersBuildsBuildMinutesAdaptiveGroups: [
              { sum: { buildMinutes: 12.5 } },
              { sum: { buildMinutes: '2.25' } },
            ],
          }],
        },
      },
    };
    expect(parseBuildMinutes(body)).toBeCloseTo(14.75, 5);
  });

  it('reads the estimated event count from a calculations response', () => {
    expect(parseObservabilityEventCount({
      success: true,
      result: { calculations: [{ aggregates: [{ count: 1234 }] }] },
    })).toBe(1234);
    expect(parseObservabilityEventCount({ success: true, result: { calculations: [] } })).toBe(0);
  });
});

describe('fetchPlatformUsage', () => {
  it('queries requests, observability events and build minutes independently', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/graphql')) {
        const request = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, string> };
        if (request.query.includes('workersBuildsBuildMinutesAdaptiveGroups')) {
          expect(request.variables).toMatchObject({ accountTag: ACCOUNT_ID, startDate: '2026-10-01', endDate: '2026-10-25' });
          return jsonResponse({ data: { viewer: { accounts: [{ workersBuildsBuildMinutesAdaptiveGroups: [{ sum: { buildMinutes: 33.5 } }] }] } } });
        }
        expect(request.variables).toMatchObject({
          accountTag: ACCOUNT_ID,
          startDate: '2026-10-25T00:00:00.000Z',
          endDate: '2026-10-25T12:34:56.000Z',
        });
        return jsonResponse({ data: { viewer: { accounts: [{
          workersInvocationsAdaptive: [{ sum: { requests: 100 } }],
          pagesFunctionsInvocationsAdaptiveGroups: [{ sum: { requests: 25 } }],
        }] } } });
      }
      if (url.includes(`/accounts/${ACCOUNT_ID}/workers/observability/telemetry/query`)) {
        const request = JSON.parse(String(init?.body)) as { queryId: string; timeframe: { from: number; to: number }; view: string; chartType: string; ignoreSeries: boolean };
        expect(request.view).toBe('calculations');
        expect(request.queryId).toBe('r2-drive-daily-observability-events');
        expect(request.chartType).toBe('aggregate');
        expect(request.ignoreSeries).toBe(true);
        expect(request.timeframe).toEqual({ from: Date.parse('2026-10-25T00:00:00.000Z'), to: NOW });
        return jsonResponse({ success: true, result: { calculations: [{ aggregates: [{ count: 456 }] }] } });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const usage = await fetchPlatformUsage(ACCOUNT_ID, 'analytics-token', NOW);
    expect(usage.dayKey).toBe('2026-10-25');
    expect(usage.monthKey).toBe('2026-10');
    expect(usage.requests).toEqual({ value: 125, error: null });
    expect(usage.observabilityEvents).toEqual({ value: 456, error: null });
    expect(usage.buildMinutes).toEqual({ value: 33.5, error: null });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('keeps available metrics when another metric lacks permission', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/graphql')) {
        return jsonResponse({ data: { viewer: { accounts: [{
          workersInvocationsAdaptive: [{ sum: { requests: 10 } }],
          workersBuildsBuildMinutesAdaptiveGroups: [{ sum: { buildMinutes: 1.5 } }],
        }] } } });
      }
      return jsonResponse({ success: false, errors: [{ message: 'Unauthorized' }] }, 403);
    });
    vi.stubGlobal('fetch', fetchMock);

    const usage = await fetchPlatformUsage(ACCOUNT_ID, 'analytics-token', NOW);
    expect(usage.requests.value).toBe(10);
    expect(usage.buildMinutes.value).toBe(1.5);
    expect(usage.observabilityEvents.value).toBeNull();
    expect(usage.observabilityEvents.error).toContain('Workers Observability 查询失败');
    expect(usage.observabilityEvents.error).toContain('Workers Observability → Write');
  });

  it('rejects invalid account IDs before making requests', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(fetchPlatformUsage('not-an-account', 'token', NOW)).rejects.toThrow('Cloudflare Account ID 格式无效');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
