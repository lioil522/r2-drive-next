import type { AccountRow, Env } from '../types';
import { decryptJson } from '../crypto';
import { HttpError } from '../http';
import {
  effectiveR2Usage,
  fetchR2MonthlyUsage,
  getR2UsagePeriod,
  R2_FREE_LIMITS,
  type R2UsageCounts,
} from './r2-usage';

export const R2_USAGE_CACHE_TTL_MS = 3 * 60_000;
/** Cloudflare analytics is aggregated, so stop early to leave a safety buffer. */
export const R2_USAGE_GUARD_RATIO = 0.95;

export interface InternalR2UsageSnapshot extends R2UsageCounts {
  lastError?: string | null;
}

export interface InternalR2UsageStatus {
  accountId: string;
  accountName: string;
  tokenConfigured: boolean;
  cycleDay: number;
  snapshot: InternalR2UsageSnapshot | null;
}

async function catalogRequest(env: Env, path: string, init: RequestInit = {}): Promise<Response> {
  const stub = env.CATALOG.get(env.CATALOG.idFromName('catalog'));
  return stub.fetch(new Request(`https://catalog.internal/internal${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
  }));
}

async function catalogJson<T>(env: Env, path: string, init: RequestInit = {}): Promise<T> {
  const response = await catalogRequest(env, path, init);
  const body = await response.json().catch(() => ({})) as { error?: string } & T;
  if (!response.ok) throw new Error(body.error || `Catalog request failed (${response.status}).`);
  return body;
}

async function readStatus(env: Env, accountId: string): Promise<InternalR2UsageStatus> {
  return catalogJson(env, `/accounts/${encodeURIComponent(accountId)}/usage`);
}

async function saveSnapshot(env: Env, accountId: string, snapshot: InternalR2UsageSnapshot): Promise<void> {
  await catalogJson(env, `/accounts/${encodeURIComponent(accountId)}/usage-snapshot`, {
    method: 'PUT', body: JSON.stringify(snapshot),
  });
}

/**
 * Shared quota guard for both request handlers and Durable Object background jobs.
 * Analytics cannot be perfectly real-time; fail closed when enabled but usage is unknown.
 */
export async function assertAccountR2UsageAllowed(env: Env, account: AccountRow): Promise<void> {
  let state: InternalR2UsageStatus;
  try {
    state = await readStatus(env, account.id);
  } catch (error) {
    throw new HttpError(503, `无法读取 R2 用量保护状态，为避免超额，已暂停该账号的新存储操作。详情：${error instanceof Error ? error.message : String(error)}`, 'R2_USAGE_CHECK_FAILED');
  }
  // Existing accounts continue working until the owner explicitly enables this feature.
  if (!state.tokenConfigured) return;
  if (!account.analytics_token_ciphertext) {
    throw new HttpError(503, '该账号已启用 R2 用量保护，但 Analytics Token 缺失。请在账号卡片中重新配置。', 'R2_USAGE_CHECK_FAILED');
  }

  const now = Date.now();
  const period = getR2UsagePeriod(now, state.cycleDay);
  const cached = state.snapshot;
  const isFresh = Boolean(cached && cached.periodStart === period.key && !cached.lastError && now - cached.refreshedAt < R2_USAGE_CACHE_TTL_MS);
  let snapshot = cached;
  if (!isFresh) {
    try {
      const token = await decryptJson<string>(account.analytics_token_ciphertext, env.ENCRYPTION_KEY);
      const fresh = await fetchR2MonthlyUsage(account.account_id, token, state.cycleDay, now);
      snapshot = { ...fresh, lastError: null };
      await saveSnapshot(env, account.id, snapshot);
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'Cloudflare Analytics 查询失败。';
      if (cached && cached.periodStart === period.key) {
        await saveSnapshot(env, account.id, { ...cached, lastError: reason }).catch(() => undefined);
      } else {
        await saveSnapshot(env, account.id, {
          periodStart: period.key, classARequests: 0, classBRequests: 0,
          unclassifiedRequests: 0, refreshedAt: 0, lastError: reason,
        }).catch(() => undefined);
      }
      throw new HttpError(503, `无法确认账号“${account.name}”的 R2 月度请求用量，为避免超额，已暂时阻止该账号的存储操作。请检查 Analytics Token 的 Account Analytics: Read 权限。详情：${reason}`, 'R2_USAGE_CHECK_FAILED');
    }
  }

  if (!snapshot || snapshot.periodStart !== period.key || snapshot.lastError) {
    throw new HttpError(503, `无法确认账号“${account.name}”当前计费周期的 R2 用量，已暂时阻止存储操作。请刷新用量或重新配置 Analytics Token。`, 'R2_USAGE_CHECK_FAILED');
  }
  const counts = effectiveR2Usage(snapshot);
  const classALock = Math.floor(R2_FREE_LIMITS.classA * R2_USAGE_GUARD_RATIO);
  const classBLock = Math.floor(R2_FREE_LIMITS.classB * R2_USAGE_GUARD_RATIO);
  if (counts.classA >= classALock || counts.classB >= classBLock) {
    const exceeded = counts.classA >= classALock
      ? `A 类请求约 ${counts.classA.toLocaleString()} / ${R2_FREE_LIMITS.classA.toLocaleString()}`
      : `B 类请求约 ${counts.classB.toLocaleString()} / ${R2_FREE_LIMITS.classB.toLocaleString()}`;
    throw new HttpError(429, `账号“${account.name}”已触发 R2 月度用量保护（默认保护线 95%）：${exceeded}。本系统已暂停此账号发起新的 R2 存储操作；请等待计费周期重置或在“用量保护”中检查配置。`, 'R2_FREE_QUOTA_GUARD');
  }
}
