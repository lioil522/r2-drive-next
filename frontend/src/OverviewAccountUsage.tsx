import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, ChevronRight, Cloud, KeyRound, LoaderCircle, RefreshCw, ShieldCheck } from 'lucide-react';
import type { AccountSummary } from '../../packages/contracts/api';
import { api } from './api';
import HelpDetails from './HelpDetails';
import { r2GuardStatus, r2UsageMetrics, type PlatformUsageView, type R2UsageView, type UsageMetricView } from './account-usage';

export type UsageView = 'icon' | 'account';

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : '读取失败，请稍后重试。';
}

function usageValue(metric: UsageMetricView, unit: string) {
  if (metric.value === null) return '—';
  return metric.value.toLocaleString(undefined, { maximumFractionDigits: unit === '分钟' ? 1 : 0 });
}

function usageRatio(metric: UsageMetricView, limit: number) {
  const value = metric.value;
  return value === null || limit <= 0 ? 0 : Math.min(100, Math.max(0, value / limit * 100));
}

function MetricTile({ label, note, metric, limit, unit = '次', loading = false }: {
  label: string; note: string; metric: UsageMetricView; limit: number; unit?: string; loading?: boolean;
}) {
  const ratio = usageRatio(metric, limit);
  return <div className="platform-metric">
    <div className="platform-metric-head"><span>{label}</span><strong>{usageValue(metric, unit)}<small> {unit}</small><em> / {limit.toLocaleString()}</em></strong></div>
    <div className="platform-metric-track"><span className={ratio >= 80 ? 'near-limit' : ''} style={{ width: `${ratio}%` }} /></div>
    <small className={metric.error ? 'platform-metric-error' : ''}>{metric.error ?? (loading ? '正在读取…' : metric.value === null ? '暂无用量数据' : note)}</small>
  </div>;
}

function UsageRow({ label, note, metric, limit, unit = '次', loading = false }: {
  label: string; note: string; metric: UsageMetricView; limit: number; unit?: string; loading?: boolean;
}) {
  const ratio = usageRatio(metric, limit);
  const hint = metric.error ?? (loading ? '正在读取…' : metric.value === null ? '暂无用量数据' : '');
  return <div className="usage-row">
    <div className="usage-row-label">
      <span title={note}>{label}</span>
      {hint && <small className={metric.error ? 'usage-row-error' : ''}>{hint}</small>}
    </div>
    <div className="usage-row-track"><span className={ratio >= 80 ? 'near-limit' : ''} style={{ width: `${ratio}%` }} /></div>
    <div className="usage-row-value"><strong>{usageValue(metric, unit)}</strong><span> {unit} / {limit.toLocaleString()}</span></div>
  </div>;
}

function UsageGroup({ title, meta, status }: { title: string; meta: string; status: { label: string; tone: 'success' | 'warning' | 'danger' | 'neutral' } }) {
  return <div className="usage-group-row">
    <div className="usage-group-title"><h4>{title}</h4><span className={`pill ${status.tone}`}><span className="pill-dot" />{status.label}</span></div>
    <p>{meta}</p>
  </div>;
}

export function AccountUsageCard({ account, r2, platform, view = 'account', r2Error, platformError, r2Loading, platformLoading, refreshing, refreshError, onRefresh }: {
  account: AccountSummary; r2?: R2UsageView; platform?: PlatformUsageView; view?: UsageView;
  r2Error?: string; platformError?: string; r2Loading?: boolean; platformLoading?: boolean;
  refreshing?: boolean; refreshError?: string; onRefresh: () => void;
}) {
  const status = r2GuardStatus(r2, r2Error);
  const metrics = r2UsageMetrics(r2, r2Error);
  const unclassifiedRequests = r2?.snapshot?.unclassifiedRequests ?? 0;
  const missingToken = !(r2?.tokenConfigured ?? platform?.tokenConfigured ?? account.usageTokenConfigured);
  const missingMetric = { value: null, error: platformError ?? null };
  const platformMetric = (metric?: UsageMetricView) => platformError ? { value: metric?.value ?? null, error: `刷新失败：${platformError}` } : metric ?? missingMetric;
  const r2Meta = `${r2?.snapshot ? `周期自 ${r2.snapshot.periodStart} 起` : `每月 ${r2?.cycleDay ?? account.usageCycleDay ?? 1} 日 UTC 起`}${r2?.snapshot?.refreshedAt ? ` · 更新于 ${new Date(r2.snapshot.refreshedAt).toLocaleString()}` : ''}`;
  const platformMeta = `${platform ? `UTC 日 ${platform.dayKey} · 月 ${platform.monthKey}` : '按 UTC 日 / 自然月统计'}${platform?.refreshedAt ? ` · 更新于 ${new Date(platform.refreshedAt).toLocaleString()}` : ''}`;
  const r2Status = { label: r2Loading ? '正在读取 R2 状态…' : status.label, tone: r2Loading ? 'neutral' : status.tone } as const;
  const requests = platformMetric(platform?.requests);
  const observability = platformMetric(platform?.observabilityEvents);
  const buildMinutes = platformMetric(platform?.buildMinutes);
  const notes = <>
    {unclassifiedRequests > 0 && <p className="overview-usage-note">含 {unclassifiedRequests.toLocaleString()} 次未识别操作，已保守计入 A/B 两类保护值。</p>}
    <p className="overview-usage-note">R2 保护线 {Math.round((r2?.guardRatio ?? 0.95) * 100)}%，仅拦截本应用的 R2 操作。</p>
  </>;
  return <article className="panel overview-account-usage-card" aria-label={`${account.name} 用量`}>
    <div className="panel-heading overview-account-usage-heading">
      <div className="overview-account-identity"><Cloud size={21} /><div><h3>{account.name}</h3></div></div>
      <div className="overview-account-actions">
        <button className="button secondary small" type="button" onClick={onRefresh} disabled={refreshing || r2Loading || platformLoading} aria-label={`刷新 ${account.name} 用量`}>
          {refreshing ? <LoaderCircle className="spin" size={15} /> : <RefreshCw size={15} />}{refreshing ? '正在刷新…' : '刷新用量'}
        </button>
        <Link className="text-link" to="/accounts" state={{ openUsageAccountId: account.id }}><ShieldCheck size={14} />用量保护设置<ChevronRight size={14} /></Link>
      </div>
    </div>
    <div className="overview-account-usage-body">
      {refreshError && <div className="error-banner" role="alert"><AlertCircle size={16} /><span>{refreshError}</span></div>}
      {missingToken && <div className="platform-token-missing"><KeyRound size={15} /><span>尚未配置 Analytics Token，用量暂不可用。配置入口沿用账号的 R2 用量保护设置。</span></div>}
      {view === 'account' ? <div className="usage-table">
        <div className="usage-table-head"><span>指标</span><span>用量进度</span><span>已用 / 免费额度</span></div>
        <UsageGroup title="R2 月度请求" meta={r2Meta} status={r2Status} />
        <UsageRow label="A 类请求" note="月度保护计数" metric={metrics.classA} limit={r2?.limits.classA ?? 1_000_000} loading={r2Loading} />
        <UsageRow label="B 类请求" note="月度保护计数" metric={metrics.classB} limit={r2?.limits.classB ?? 10_000_000} loading={r2Loading} />
        {notes}
        <UsageGroup title="Workers & Pages 用量" meta={platformMeta} status={{ label: '只读参考', tone: 'neutral' }} />
        <UsageRow label="今日请求数" note="Workers + Pages Functions" metric={requests} limit={platform?.limits.dailyRequests ?? 100_000} loading={platformLoading} />
        <UsageRow label="今日日志事件" note="Workers Logs 观测事件" metric={observability} limit={platform?.limits.dailyObservabilityEvents ?? 200_000} unit="条" loading={platformLoading} />
        <UsageRow label="本月构建分钟" note="Workers Builds" metric={buildMinutes} limit={platform?.limits.monthlyBuildMinutes ?? 3_000} unit="分钟" loading={platformLoading} />
      </div> : <>
        <div className="overview-usage-group-heading">
          <div><h4>R2 月度请求</h4><p>{r2Meta}</p></div>
          <span className={`pill ${r2Status.tone}`}><span className="pill-dot" />{r2Status.label}</span>
        </div>
        <div className="platform-metric-grid r2-metric-grid">
          <MetricTile label="A 类请求" note="月度保护计数 · 免费额度参考" metric={metrics.classA} limit={r2?.limits.classA ?? 1_000_000} loading={r2Loading} />
          <MetricTile label="B 类请求" note="月度保护计数 · 免费额度参考" metric={metrics.classB} limit={r2?.limits.classB ?? 10_000_000} loading={r2Loading} />
        </div>
        {notes}
        <div className="overview-usage-group-heading">
          <div><h4>Workers &amp; Pages 用量</h4><p>{platformMeta}</p></div>
          <span className="pill neutral"><span className="pill-dot" />只读参考</span>
        </div>
        <div className="platform-metric-grid">
          <MetricTile label="今日请求数" note="Workers + Pages Functions · 免费额度参考" metric={requests} limit={platform?.limits.dailyRequests ?? 100_000} loading={platformLoading} />
          <MetricTile label="今日日志事件" note="Workers Logs 观测事件 · 免费额度参考" metric={observability} limit={platform?.limits.dailyObservabilityEvents ?? 200_000} unit="条" loading={platformLoading} />
          <MetricTile label="本月构建分钟" note="Workers Builds · 免费额度参考" metric={buildMinutes} limit={platform?.limits.monthlyBuildMinutes ?? 3_000} unit="分钟" loading={platformLoading} />
        </div>
      </>}
    </div>
  </article>;
}

function ConnectedAccountUsage({ account, view }: { account: AccountSummary; view: UsageView }) {
  const queryClient = useQueryClient();
  const [refreshError, setRefreshError] = useState('');
  const r2 = useQuery({
    queryKey: ['account-usage', account.id], queryFn: () => api<R2UsageView>(`/accounts/${account.id}/usage`),
    staleTime: 2 * 60_000, refetchInterval: 5 * 60_000,
  });
  const platform = useQuery({
    queryKey: ['platform-usage', account.id], queryFn: () => api<PlatformUsageView>(`/accounts/${account.id}/platform-usage`),
    staleTime: 2 * 60_000, refetchInterval: 10 * 60_000,
  });
  const refresh = useMutation({
    mutationFn: async () => {
      setRefreshError('');
      const results = await Promise.allSettled([
        (async () => {
          const configured = r2.data?.tokenConfigured ?? account.usageTokenConfigured;
          const data = await api<R2UsageView>(`/accounts/${account.id}/usage${configured ? '/refresh' : ''}`, configured ? { method: 'POST', body: '{}' } : undefined);
          queryClient.setQueryData(['account-usage', account.id], data);
        })(),
        platform.refetch({ throwOnError: true }),
      ]);
      const failed = results.find((result) => result.status === 'rejected');
      if (failed?.status === 'rejected') throw failed.reason;
    },
    onError: (error) => setRefreshError(`刷新用量失败：${messageOf(error)}`),
  });
  return <AccountUsageCard account={account} r2={r2.data} platform={platform.data} view={view}
    r2Error={r2.isError ? messageOf(r2.error) : undefined} platformError={platform.isError ? messageOf(platform.error) : undefined}
    r2Loading={r2.isPending} platformLoading={platform.isPending} refreshing={refresh.isPending || r2.isFetching || platform.isFetching}
    refreshError={refreshError} onRefresh={() => refresh.mutate()} />;
}

export default function OverviewAccountUsage() {
  const [view, setView] = useState<UsageView>('account');
  const accounts = useQuery({ queryKey: ['accounts'], queryFn: () => api<AccountSummary[]>('/accounts') });
  return <>
    <div className="section-title-row overview-usage-title">
      <h2>账号用量</h2>
      <div className="overview-usage-help"><HelpDetails title="用量统计、权限与保护范围">
        <p>复用各账号已保存的 Analytics Token。R2 用量保护保持原有行为，Workers &amp; Pages 指标仅供查看，不参与拦截。账号和指标分别读取，部分失败不会隐藏其余用量。</p>
        <ul>
          <li>R2 A/B 类与 Workers / Pages Functions 请求：Account Analytics → Read。R2 按配置的月度周期统计，Workers 请求按 UTC 日统计。</li>
          <li>日志事件：需要 Workers Observability → Write；与请求数不是同一指标。</li>
          <li>构建分钟：Workers Builds 分析数据集，按 UTC 自然月统计；数据集可能暂未对该账号开放。</li>
          <li>免费额度仅作参考，统计存在延迟，请以 Cloudflare 控制台和账单为准；R2 保护不覆盖其他客户端、控制台操作或已签发的短期下载链接。</li>
        </ul>
      </HelpDetails></div>
    </div>
    {Boolean(accounts.data?.length) && <div className="overview-usage-toolbar">
      <div className="view-switch usage-view-switch" role="group" aria-label="账号用量视图">
        <button type="button" className={view === 'icon' ? 'active' : ''} aria-pressed={view === 'icon'} onClick={() => setView('icon')}>图标</button>
        <button type="button" className={view === 'account' ? 'active' : ''} aria-pressed={view === 'account'} onClick={() => setView('account')}>账号</button>
      </div>
    </div>}
    {accounts.isPending ? <div className="loading-line"><LoaderCircle className="spin" size={17} />正在加载账号…</div> : accounts.isError ? <div className="error-banner" role="alert"><AlertCircle size={16} /><span>{messageOf(accounts.error)}</span></div> : !accounts.data.length ? <div className="panel"><div className="empty-state"><div className="empty-icon"><Cloud size={26} /></div><strong>还没有连接 R2 账号</strong><p>连接账号并配置 Analytics Token 后即可查看用量。</p><Link to="/accounts" className="button primary">连接账号</Link></div></div> : <div className="overview-account-usage-grid">{accounts.data.map((account) => <ConnectedAccountUsage key={account.id} account={account} view={view} />)}</div>}
  </>;
}
