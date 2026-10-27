import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import OverviewAccountUsage, { AccountUsageCard } from '../../frontend/src/OverviewAccountUsage';
import { r2GuardStatus, r2UsageMetrics, type PlatformUsageView, type R2UsageView } from '../../frontend/src/account-usage';
import type { AccountSummary, BucketSummary } from '../../packages/contracts/api';

const account: AccountSummary = {
  id: 'account-1', name: '主账号', accountId: '0123456789abcdef0123456789abcdef',
  createdAt: 1, status: 'healthy', bucketCount: 2, usageTokenConfigured: true, usageCycleDay: 8,
};
const r2: R2UsageView = {
  accountId: account.accountId, accountName: account.name, tokenConfigured: true, cycleDay: 8, guardEnabled: true, locked: false,
  effectiveClassARequests: 1234, effectiveClassBRequests: 5678, guardRatio: 0.95,
  limits: { classA: 1_000_000, classB: 10_000_000 },
  snapshot: { periodStart: '2026-10-08', classARequests: 1231, classBRequests: 5675, unclassifiedRequests: 3, refreshedAt: 1_792_980_000_000 },
};
const platform: PlatformUsageView = {
  accountId: account.accountId, accountName: account.name, tokenConfigured: true, dayKey: '2026-10-26', monthKey: '2026-10', refreshedAt: 1_792_980_000_000,
  limits: { dailyRequests: 100_000, dailyObservabilityEvents: 200_000, monthlyBuildMinutes: 3_000 },
  requests: { value: 9876, error: null }, observabilityEvents: { value: 5432, error: null }, buildMinutes: { value: 12.5, error: null },
};

function renderCard(overrides: Partial<Parameters<typeof AccountUsageCard>[0]> = {}) {
  return renderToStaticMarkup(createElement(MemoryRouter, null,
    createElement(AccountUsageCard, { account, r2, platform, onRefresh: () => {}, ...overrides })));
}

describe('overview account usage card', () => {
  it('shows all five metrics in one account card with separate reporting periods', () => {
    const markup = renderCard();
    expect(markup.match(/<article /g)).toHaveLength(1);
    expect(markup.match(/class="usage-row"/g)).toHaveLength(5);
    expect(markup).not.toContain('class="bucket-block"');
    for (const label of ['A 类请求', 'B 类请求', '今日请求数', '今日日志事件', '本月构建分钟']) expect(markup).toContain(label);
    expect(markup).toContain('1,234');
    expect(markup).toContain('5,678');
    expect(markup).toContain('9,876');
    expect(markup).toContain('12.5');
    expect(markup).toContain('周期自 2026-10-08 起');
    expect(markup).toContain('UTC 日 2026-10-26 · 月 2026-10');
    expect(markup).toContain('aria-label="R2 保护说明：含 3 次未识别操作');
    expect(markup).toContain('R2 保护说明：含 3 次未识别操作');
    expect(markup).toContain('R2 保护已启用');
    expect(markup).toContain('只读参考');
    expect(markup).not.toContain('保护设置请在账号连接时配置');
    expect(markup).toContain('aria-label="刷新 主账号 用量"');
    expect(markup).toContain('<h3>主账号</h3>');
    expect(markup).not.toContain(account.accountId);
  });



  it('keeps the other metrics visible when observability lacks permission', () => {
    const markup = renderCard({ platform: { ...platform, observabilityEvents: { value: null, error: '需要 Workers Observability → Write 权限' } } });
    expect(markup).toContain('Workers Observability');
    expect(markup).toContain('aria-label="今日日志事件：需要 Workers Observability → Write 权限"');
    expect(markup).toContain('1,234');
    expect(markup).toContain('9,876');
    expect(markup).toContain('12.5');
    expect(markup.match(/class="usage-row"/g)).toHaveLength(5);
  });

  it('does not display artificial zero counts for an unsuccessful R2 snapshot', () => {
    const failed = { ...r2, effectiveClassARequests: 0, effectiveClassBRequests: 0, error: 'Analytics 权限不足', snapshot: { ...r2.snapshot!, refreshedAt: 0, lastError: 'Analytics 权限不足' } };
    const markup = renderCard({ r2: failed });
    expect(r2UsageMetrics(failed).classA.value).toBeNull();
    expect(markup).toContain('R2 用量未知（已阻止）');
    expect(markup).toContain('Analytics 权限不足');
    expect(markup).toContain('9,876');
  });

  it('labels retained counts as the last successful reading after refresh fails', () => {
    const failed = { ...r2, error: '网络错误' };
    expect(r2UsageMetrics(failed).classA.value).toBe(1234);
    const markup = renderCard({ r2: failed });
    expect(markup).toContain('上次成功统计；刷新失败：网络错误');
    expect(markup).toContain('1,234');
    expect(markup).toContain('R2 用量未知（已阻止）');
  });

  it('shows configuration guidance and never suggests protection is enabled without a token', () => {
    const markup = renderCard({
      account: { ...account, usageTokenConfigured: false }, r2: { ...r2, tokenConfigured: false, guardEnabled: false, snapshot: null }, platform: undefined,
    });
    expect(markup).toContain('尚未配置 Analytics Token');
    expect(markup).toContain('未启用 R2 保护');
    expect(markup).not.toContain('R2 保护已启用');
    expect(markup.match(/class="usage-row"/g)).toHaveLength(5);
    expect(r2UsageMetrics(undefined).classA.value).toBeNull();
  });

  it('distinguishes loading, unknown and quota-locked states', () => {
    expect(renderCard({ r2: undefined, r2Loading: true })).toContain('正在读取 R2 状态…');
    expect(r2GuardStatus(undefined).label).toBe('R2 状态未知');
    expect(renderCard({ r2: { ...r2, locked: true } })).toContain('已触发 R2 保护');
  });
});

describe('overview account usage list', () => {
  it('renders a separate card for every account and isolates account query failures', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    const second = { ...account, id: 'account-2', name: '备份账号', accountId: 'fedcba9876543210fedcba9876543210' };
    client.setQueryData(['accounts'], [account, second]);
    client.setQueryData(['account-usage', account.id], r2);
    client.setQueryData(['platform-usage', account.id], platform);
    client.setQueryData(['account-usage', second.id], { ...r2, accountName: second.name, error: '备份账号权限不足' });
    client.setQueryData(['platform-usage', second.id], { ...platform, requests: { value: null, error: '请求权限不足' } });
    const bucket: BucketSummary = {
      id: 'bucket-1', accountId: account.id, accountName: account.name, name: 'photos-bucket', quotaBytes: 10 * 1024 ** 3,
      usedBytes: 1024 ** 3, reservedBytes: 0, enabled: true, availableBytes: 9 * 1024 ** 3, scanStatus: 'ready', lastScannedAt: null, createdAt: 1,
    };
    client.setQueryData(['buckets'], [bucket]);
    const markup = renderToStaticMarkup(createElement(QueryClientProvider, { client },
      createElement(MemoryRouter, null, createElement(OverviewAccountUsage))));
    expect(markup.match(/<article /g)).toHaveLength(2);
    expect(markup.match(/class="usage-row"/g)).toHaveLength(10);
    expect(markup).toContain('主账号 用量');
    expect(markup).toContain('备份账号 用量');
    expect(markup).toContain('备份账号权限不足');
    expect(markup).toContain('9,876');
    expect(markup).toContain('R2 保护已启用');
    expect(markup).toContain('<h2>账号用量</h2>');
    expect(markup).toContain('用量统计、权限与保护范围');
    expect(markup).toContain('连接 R2 账号');
    expect(markup).not.toContain('href="/accounts"');
    expect(markup.match(/class="bucket-block"/g)).toHaveLength(2);
    expect(markup.match(/class="bucket-row"/g)).toHaveLength(1);
    expect(markup).toContain('photos-bucket');
    expect(markup).toContain('该账号还没有挂载存储桶');
    for (const label of ['存储桶', '容量使用', '状态', '操作']) expect(markup).toContain(`<span>${label}</span>`);
    for (const title of ['自动配置 / 修复 CORS', '修改配额', '停用桶', '解除挂载']) expect(markup).toContain(`title="${title}"`);
    expect(markup).not.toContain('每个账号一张卡片');
    expect(markup).not.toContain('count-chip');
    expect(markup).not.toContain(account.accountId);
    expect(markup).not.toContain(second.accountId);
    client.clear();
  });
});
