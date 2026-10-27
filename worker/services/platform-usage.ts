/**
 * Read-only Workers & Pages usage probe.
 *
 * Everything here is advisory: it must never block storage operations the way
 * the R2 quota guard does. Each metric is queried independently so a token that
 * only has partial scopes can still show the values it is allowed to read.
 */

export const PLATFORM_FREE_LIMITS = {
  dailyRequests: 100_000,
  dailyObservabilityEvents: 200_000,
  monthlyBuildMinutes: 3_000,
} as const;

export interface PlatformUsageMetric {
  value: number | null;
  error: string | null;
}

export interface PlatformUsageResult {
  dayKey: string;
  monthKey: string;
  refreshedAt: number;
  requests: PlatformUsageMetric;
  observabilityEvents: PlatformUsageMetric;
  buildMinutes: PlatformUsageMetric;
}

export interface PlatformUsageWindow {
  start: Date;
  end: Date;
  /** UTC day (`YYYY-MM-DD`) or UTC month (`YYYY-MM`). */
  key: string;
}

const GRAPHQL_ENDPOINT = 'https://api.cloudflare.com/client/v4/graphql';
const API_BASE = 'https://api.cloudflare.com/client/v4';

const REQUESTS_QUERY = `query R2DrivePlatformRequests($accountTag: string!, $startDate: Time, $endDate: Time) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      workersInvocationsAdaptive(
        limit: 10000
        filter: { datetime_geq: $startDate, datetime_leq: $endDate }
      ) {
        sum { requests }
      }
      pagesFunctionsInvocationsAdaptiveGroups(
        limit: 10000
        filter: { datetime_geq: $startDate, datetime_leq: $endDate }
      ) {
        sum { requests }
      }
    }
  }
}`;

const BUILD_MINUTES_QUERY = `query R2DrivePlatformBuildMinutes($accountTag: string!, $startDate: Date, $endDate: Date) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      workersBuildsBuildMinutesAdaptiveGroups(
        limit: 10000
        filter: { date_geq: $startDate, date_leq: $endDate }
      ) {
        sum { buildMinutes }
      }
    }
  }
}`;

const REQUESTS_HINT = ' 请确认 Token 具有 Account Analytics → Read 权限，且资源范围包含该账号。';
const BUILD_MINUTES_HINT = ' Workers Builds 构建分钟数据集可能暂未对该账号开放，请以 Cloudflare 控制台为准。';
const OBSERVABILITY_HINT = ' 请确认 Token 具备 Workers Observability → Write 权限，且资源范围包含该账号。';

/** Current UTC day, used for the per-day free allowances. */
export function getUtcDayWindow(now = Date.now()): PlatformUsageWindow {
  const current = new Date(now);
  const start = new Date(Date.UTC(current.getUTCFullYear(), current.getUTCMonth(), current.getUTCDate()));
  return { start, end: new Date(now), key: start.toISOString().slice(0, 10) };
}

/** Current UTC calendar month, used for the monthly build-minute allowance. */
export function getUtcMonthWindow(now = Date.now()): PlatformUsageWindow {
  const current = new Date(now);
  const start = new Date(Date.UTC(current.getUTCFullYear(), current.getUTCMonth(), 1));
  const end = new Date(Date.UTC(current.getUTCFullYear(), current.getUTCMonth() + 1, 0, 23, 59, 59, 999));
  return { start, end, key: start.toISOString().slice(0, 7) };
}

interface GraphQLAccountNode {
  workersInvocationsAdaptive?: Array<{ sum?: { requests?: number | string | null } | null }> | null;
  pagesFunctionsInvocationsAdaptiveGroups?: Array<{ sum?: { requests?: number | string | null } | null }> | null;
  workersBuildsBuildMinutesAdaptiveGroups?: Array<{ sum?: { buildMinutes?: number | string | null } | null }> | null;
}

interface GraphQLResponse {
  errors?: Array<{ message?: string }>;
  data?: { viewer?: { accounts?: GraphQLAccountNode[] } };
}

interface CloudflareEnvelope {
  success?: boolean;
  errors?: Array<{ message?: string }>;
  result?: unknown;
}

function numeric(value: unknown): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
}

function sumRequests(rows: GraphQLAccountNode['workersInvocationsAdaptive']): number {
  return (rows ?? []).reduce((total, row) => total + numeric(row?.sum?.requests), 0);
}

function sumBuildMinutes(rows: GraphQLAccountNode['workersBuildsBuildMinutesAdaptiveGroups']): number {
  return (rows ?? []).reduce((total, row) => total + numeric(row?.sum?.buildMinutes), 0);
}

/** Sum Workers invocations and Pages Functions requests from a GraphQL response. */
export function parseRequestCount(body: GraphQLResponse | null | undefined): number {
  const account = body?.data?.viewer?.accounts?.[0];
  if (!account) return 0;
  return Math.round(sumRequests(account.workersInvocationsAdaptive) + sumRequests(account.pagesFunctionsInvocationsAdaptiveGroups));
}

/** Sum build minutes from a Workers Builds GraphQL response. */
export function parseBuildMinutes(body: GraphQLResponse | null | undefined): number {
  const account = body?.data?.viewer?.accounts?.[0];
  if (!account) return 0;
  return sumBuildMinutes(account.workersBuildsBuildMinutesAdaptiveGroups);
}

/** Read the estimated event count from a telemetry `calculations` response. */
export function parseObservabilityEventCount(body: CloudflareEnvelope | null | undefined): number {
  const result = body?.result as { calculations?: Array<{ aggregates?: Array<{ count?: number | string | null }> }> } | undefined;
  const count = result?.calculations?.[0]?.aggregates?.[0]?.count;
  return Math.round(numeric(count));
}

function graphQLErrorMessage(body: GraphQLResponse | null): string | null {
  if (!body?.errors?.length) return null;
  return body.errors.map((item) => item.message || '未知错误').join('；');
}

async function queryGraphQL(token: string, query: string, variables: Record<string, unknown>): Promise<GraphQLResponse> {
  const response = await fetch(GRAPHQL_ENDPOINT, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ query, variables }),
  });
  const body = await response.json().catch(() => null) as GraphQLResponse | null;
  if (!response.ok) {
    const detail = graphQLErrorMessage(body);
    throw new Error(`Cloudflare Analytics API 请求失败（HTTP ${response.status}）${detail ? `：${detail}` : '。'}`);
  }
  if (!body) throw new Error('Cloudflare Analytics API 返回了无效 JSON。');
  const errors = graphQLErrorMessage(body);
  if (errors) throw new Error(`Cloudflare Analytics API：${errors}`);
  const accounts = body.data?.viewer?.accounts;
  if (!accounts?.length) throw new Error('Analytics Token 无法访问该 Cloudflare Account ID，请检查权限和资源范围。');
  return body;
}

async function fetchDailyRequests(accountId: string, token: string, window: PlatformUsageWindow): Promise<number> {
  const body = await queryGraphQL(token, REQUESTS_QUERY, {
    accountTag: accountId,
    startDate: window.start.toISOString(),
    endDate: window.end.toISOString(),
  });
  return parseRequestCount(body);
}

async function fetchMonthlyBuildMinutes(accountId: string, token: string, startKey: string, endKey: string): Promise<number> {
  const body = await queryGraphQL(token, BUILD_MINUTES_QUERY, {
    accountTag: accountId,
    startDate: startKey,
    endDate: endKey,
  });
  return parseBuildMinutes(body);
}

async function fetchDailyObservabilityEvents(accountId: string, token: string, window: PlatformUsageWindow, now: number): Promise<number> {
  const from = window.start.getTime();
  const to = Math.max(now, from + 1);
  const response = await fetch(`${API_BASE}/accounts/${encodeURIComponent(accountId)}/workers/observability/telemetry/query`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      // Cloudflare's ad-hoc telemetry query API requires a queryId even when
      // parameters are supplied inline (the ID is not persisted for this call).
      queryId: 'r2-drive-daily-observability-events',
      timeframe: { from, to },
      view: 'calculations',
      chartType: 'aggregate',
      ignoreSeries: true,
      parameters: { calculations: [{ operator: 'count', alias: 'events' }], limit: 1 },
    }),
  });
  const body = await response.json().catch(() => null) as CloudflareEnvelope | null;
  if (!response.ok || body?.success === false) {
    const detail = body?.errors?.map((item) => item.message).filter(Boolean).join('；');
    throw new Error(`Workers Observability 查询失败（HTTP ${response.status}）${detail ? `：${detail}` : '。'}`);
  }
  if (!body) throw new Error('Workers Observability 返回了无效 JSON。');
  return parseObservabilityEventCount(body);
}

async function settleMetric(task: () => Promise<number>, hint: string): Promise<PlatformUsageMetric> {
  try {
    return { value: await task(), error: null };
  } catch (error) {
    const message = error instanceof Error ? error.message : '查询失败。';
    return { value: null, error: `${message}${hint}` };
  }
}

/**
 * Query every platform metric for one account. Individual failures are reported
 * per metric; the whole call only rejects for invalid input.
 */
export async function fetchPlatformUsage(accountId: string, token: string, now = Date.now()): Promise<PlatformUsageResult> {
  if (!/^[a-f0-9]{32}$/i.test(accountId)) throw new Error('Cloudflare Account ID 格式无效。');
  if (!token.trim()) throw new Error('请先配置 Cloudflare Analytics API Token。');
  const day = getUtcDayWindow(now);
  const month = getUtcMonthWindow(now);
  const [requests, observabilityEvents, buildMinutes] = await Promise.all([
    settleMetric(() => fetchDailyRequests(accountId, token, day), REQUESTS_HINT),
    settleMetric(() => fetchDailyObservabilityEvents(accountId, token, day, now), OBSERVABILITY_HINT),
    settleMetric(
      () => fetchMonthlyBuildMinutes(accountId, token, month.start.toISOString().slice(0, 10), day.key),
      BUILD_MINUTES_HINT,
    ),
  ]);
  return { dayKey: day.key, monthKey: month.key, refreshedAt: now, requests, observabilityEvents, buildMinutes };
}
