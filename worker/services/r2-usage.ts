export const R2_FREE_LIMITS = {
  classA: 1_000_000,
  classB: 10_000_000,
} as const;

export interface R2UsageCounts {
  periodStart: string;
  classARequests: number;
  classBRequests: number;
  unclassifiedRequests: number;
  refreshedAt: number;
}

export interface R2UsagePeriod {
  start: Date;
  end: Date;
  key: string;
}

const GRAPHQL_ENDPOINT = 'https://api.cloudflare.com/client/v4/graphql';
const QUERY = `query R2DriveUsage($accountTag: string!, $startDate: Time, $endDate: Time) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      r2OperationsAdaptiveGroups(
        limit: 10000
        filter: { datetime_geq: $startDate, datetime_leq: $endDate }
      ) {
        sum { requests }
        dimensions { actionType }
      }
    }
  }
}`;
const DAY_MS = 24 * 60 * 60 * 1000;

function daysInUtcMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
}
function clampedUtcDate(year: number, month: number, day: number): Date {
  return new Date(Date.UTC(year, month, Math.min(Math.max(1, day), daysInUtcMonth(year, month)), 0, 0, 0, 0));
}

/** Build the current monthly usage window using a configurable UTC cycle day. */
export function getR2UsagePeriod(now = Date.now(), cycleDay = 1): R2UsagePeriod {
  const current = new Date(now);
  const safeDay = Math.min(31, Math.max(1, Math.trunc(cycleDay || 1)));
  const thisMonth = clampedUtcDate(current.getUTCFullYear(), current.getUTCMonth(), safeDay);
  const start = now >= thisMonth.getTime()
    ? thisMonth
    : clampedUtcDate(current.getUTCFullYear(), current.getUTCMonth() - 1, safeDay);
  return { start, end: new Date(now), key: start.toISOString().slice(0, 10) };
}

function actionClass(actionType: string): 'A' | 'B' | 'free' | 'unknown' {
  const name = actionType.replace(/[^a-z0-9]/gi, '').toLowerCase();
  const classA = new Set([
    'listbuckets', 'putbucket', 'createbucket', 'listobjects', 'listobjectsv2', 'listobjectversions',
    'putobject', 'copyobject', 'completemultipartupload', 'createmultipartupload', 'lifecyclestoragetiertransition',
    'listmultipartuploads', 'listmultipartuploadsforbucket', 'uploadpart', 'uploadpartcopy', 'listparts',
    'putbucketencryption', 'putbucketcors', 'putbucketlifecycleconfiguration', 'putbucketlockconfiguration',
    'putbuckettagging', 'putbucketnotificationconfiguration', 'putbucketversioning', 'putbucketpolicy',
  ]);
  const classB = new Set([
    'headbucket', 'headobject', 'getobject', 'getobjectattributes', 'usagesummary', 'getbucketencryption',
    'getbucketlocation', 'getbucketcors', 'getbucketlifecycleconfiguration', 'getbuckettagging',
    'getbucketversioning', 'getbucketpolicy', 'getbucketnotificationconfiguration', 'getbucketacl',
  ]);
  const free = new Set(['deleteobject', 'deleteobjects', 'deletebucket', 'abortmultipartupload']);
  if (classA.has(name)) return 'A';
  if (classB.has(name)) return 'B';
  if (free.has(name)) return 'free';
  return 'unknown';
}

interface GraphQLResponse {
  errors?: Array<{ message?: string }>;
  data?: {
    viewer?: {
      accounts?: Array<{
        r2OperationsAdaptiveGroups?: Array<{
          sum?: { requests?: number | string | null } | null;
          dimensions?: { actionType?: string | null } | null;
        }>;
      }>;
    };
  };
}

async function queryWindow(accountId: string, token: string, start: Date, end: Date): Promise<Array<{ actionType: string; requests: number }>> {
  const response = await fetch(GRAPHQL_ENDPOINT, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      query: QUERY,
      variables: { accountTag: accountId, startDate: start.toISOString(), endDate: end.toISOString() },
    }),
  });
  const body = await response.json().catch(() => null) as GraphQLResponse | null;
  if (!response.ok) throw new Error(`Cloudflare Analytics API 请求失败（HTTP ${response.status}）。`);
  if (!body) throw new Error('Cloudflare Analytics API 返回了无效 JSON。');
  if (body.errors?.length) throw new Error(`Cloudflare Analytics API：${body.errors.map((item) => item.message || '未知错误').join('；')}`);
  const accounts = body.data?.viewer?.accounts;
  if (!accounts?.length) throw new Error('Analytics Token 无法访问该 Cloudflare Account ID，请检查 Account Analytics: Read 权限和资源范围。');
  return (accounts[0].r2OperationsAdaptiveGroups ?? []).map((item) => ({
    actionType: item.dimensions?.actionType ?? '',
    requests: Math.max(0, Math.trunc(Number(item.sum?.requests ?? 0) || 0)),
  }));
}

/** Fetch account-wide R2 operation counts over the current billing-like cycle window. */
export async function fetchR2MonthlyUsage(accountId: string, token: string, cycleDay = 1, now = Date.now()): Promise<R2UsageCounts> {
  if (!/^[a-f0-9]{32}$/i.test(accountId)) throw new Error('Cloudflare Account ID 格式无效。');
  if (!token.trim()) throw new Error('请先配置 Cloudflare Analytics API Token。');
  const period = getR2UsagePeriod(now, cycleDay);
  // The R2 analytics dataset supports at most 31 days per query. Query in 29-day
  // windows so accounts with long billing cycles near month-end remain supported.
  const totals = new Map<string, number>();
  let cursor = period.start.getTime();
  const endMs = now;
  while (cursor <= endMs) {
    const chunkEnd = Math.min(cursor + 29 * DAY_MS, endMs);
    const rows = await queryWindow(accountId, token, new Date(cursor), new Date(chunkEnd));
    for (const row of rows) totals.set(row.actionType, (totals.get(row.actionType) ?? 0) + row.requests);
    if (chunkEnd >= endMs) break;
    cursor = chunkEnd + 1;
  }
  let classARequests = 0;
  let classBRequests = 0;
  let unclassifiedRequests = 0;
  for (const [actionType, requests] of totals) {
    switch (actionClass(actionType)) {
      case 'A': classARequests += requests; break;
      case 'B': classBRequests += requests; break;
      case 'free': break;
      case 'unknown': unclassifiedRequests += requests; break;
    }
  }
  return { periodStart: period.key, classARequests, classBRequests, unclassifiedRequests, refreshedAt: now };
}

export function effectiveR2Usage(counts: Pick<R2UsageCounts, 'classARequests' | 'classBRequests' | 'unclassifiedRequests'>) {
  // Unknown action types are conservatively counted against both limits to avoid
  // silently understating possible billable use.
  return {
    classA: counts.classARequests + counts.unclassifiedRequests,
    classB: counts.classBRequests + counts.unclassifiedRequests,
  };
}
