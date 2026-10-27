import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, Cloud, HelpCircle, KeyRound, LoaderCircle, RefreshCw, ShieldCheck, X } from 'lucide-react';
import type { AccountSummary } from '../../packages/contracts/api';
import { api } from './api';
import AccountBucketRows, { type AccountBucketRowsHandle } from './AccountBucketRows';
import HelpDetails from './HelpDetails';
import { r2GuardStatus, r2UsageMetrics, type PlatformUsageView, type R2UsageView, type UsageMetricView } from './account-usage';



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

function UsageHelpHint({ text, label }: { text: string; label: string }) {
  const [visible, setVisible] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (!visible || !buttonRef.current || !popoverRef.current) return;
    const button = buttonRef.current.getBoundingClientRect();
    const popover = popoverRef.current.getBoundingClientRect();
    const margin = 8;
    const left = Math.max(margin, Math.min(button.left + button.width / 2 - popover.width / 2, window.innerWidth - popover.width - margin));
    const top = button.top - popover.height - margin >= margin ? button.top - popover.height - margin : button.bottom + margin;
    popoverRef.current.style.left = `${left}px`;
    popoverRef.current.style.top = `${top}px`;
  }, [visible]);
  return <span className="usage-help-hint" onMouseEnter={() => setVisible(true)} onMouseLeave={() => setVisible(false)} onFocus={() => setVisible(true)} onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setVisible(false); }}>
    <button ref={buttonRef} type="button" className="usage-help-icon" aria-label={label}><HelpCircle size={13} /></button>
    <span ref={popoverRef} className={`usage-help-popover${visible ? ' visible' : ''}`} role="tooltip">{text}</span>
  </span>;
}



function UsageRow({ label, note, metric, limit, unit = '次', loading = false }: {
  label: string; note: string; metric: UsageMetricView; limit: number; unit?: string; loading?: boolean;
}) {
  const ratio = usageRatio(metric, limit);
  const hint = metric.error ?? (loading ? '正在读取…' : metric.value === null ? '暂无用量数据' : '');
  return <div className="usage-row">
    <div className="usage-row-label">
      <div className="usage-row-label-title"><span title={note}>{label}</span>
        {hint && <span className={metric.error ? 'usage-row-error' : ''}><UsageHelpHint text={hint} label={`${label}：${hint}`} /></span>}
      </div>
    </div>
    <div className="usage-row-track"><span className={ratio >= 80 ? 'near-limit' : ''} style={{ width: `${ratio}%` }} /></div>
    <div className="usage-row-value"><strong>{usageValue(metric, unit)}</strong><span> {unit} / {limit.toLocaleString()}</span></div>
  </div>;
}

function UsageGroup({ title, meta, status, help }: { title: string; meta: string; status: { label: string; tone: 'success' | 'warning' | 'danger' | 'neutral' }; help?: string }) {
  return <div className="usage-group-row">
    <div className="usage-group-title"><h4>{title}</h4><span className={`pill ${status.tone}`}><span className="pill-dot" />{status.label}</span>{help && <UsageHelpHint text={help} label={`R2 保护说明：${help}`} />}</div>
    <p>{meta}</p>
  </div>;
}



export function AccountUsageCard({ account, r2, platform, bucketSection, onMountBucket, r2Error, platformError, r2Loading, platformLoading, refreshing, refreshError, onRefresh }: {
  account: AccountSummary; r2?: R2UsageView; platform?: PlatformUsageView;
  /** 已挂载存储桶区域，与用量行共用同一表格网格 */
  bucketSection?: ReactNode;
  onMountBucket?: () => void;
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
  const r2Help = [
    unclassifiedRequests > 0 ? `含 ${unclassifiedRequests.toLocaleString()} 次未识别操作，已保守计入 A/B 两类保护值。` : '',
    `R2 保护线 ${Math.round((r2?.guardRatio ?? 0.95) * 100)}%，仅拦截本应用的 R2 操作。`,
  ].filter(Boolean).join(' ');
  return <article className="panel overview-account-usage-card" aria-label={`${account.name} 用量`}>
    <div className="panel-heading overview-account-usage-heading">
      <div className="overview-account-identity"><Cloud size={21} /><div><h3>{account.name}</h3></div></div>
      <div className="overview-account-actions">
        <button className="button secondary small" type="button" onClick={onRefresh} disabled={refreshing || r2Loading || platformLoading} aria-label={`刷新 ${account.name} 用量`}>
          {refreshing ? <LoaderCircle className="spin" size={15} /> : <RefreshCw size={15} />}{refreshing ? '正在刷新…' : '刷新用量'}
        </button>
        {onMountBucket && <button className="button secondary small" type="button" onClick={onMountBucket}><Cloud size={14} />挂载桶</button>}
      </div>
    </div>
    <div className="overview-account-usage-body">
      {refreshError && <div className="error-banner" role="alert"><AlertCircle size={16} /><span>{refreshError}</span></div>}
      {missingToken && <div className="platform-token-missing"><KeyRound size={15} /><span>尚未配置 Analytics Token，用量暂不可用。配置入口沿用账号的 R2 用量保护设置。</span></div>}
      <div className="usage-table">
        {bucketSection}
        <UsageGroup title="R2 月度请求" meta={r2Meta} status={r2Status} help={r2Help} />
        <UsageRow label="A 类请求" note="月度保护计数" metric={metrics.classA} limit={r2?.limits.classA ?? 1_000_000} loading={r2Loading} />
        <UsageRow label="B 类请求" note="月度保护计数" metric={metrics.classB} limit={r2?.limits.classB ?? 10_000_000} loading={r2Loading} />
        <UsageGroup title="Workers & Pages 用量" meta={platformMeta} status={{ label: '只读参考', tone: 'neutral' }} />
        <UsageRow label="今日请求数" note="Workers + Pages Functions" metric={requests} limit={platform?.limits.dailyRequests ?? 100_000} loading={platformLoading} />
        <UsageRow label="今日日志事件" note="Workers Logs 观测事件" metric={observability} limit={platform?.limits.dailyObservabilityEvents ?? 200_000} unit="条" loading={platformLoading} />
        <UsageRow label="本月构建分钟" note="Workers Builds" metric={buildMinutes} limit={platform?.limits.monthlyBuildMinutes ?? 3_000} unit="分钟" loading={platformLoading} />
      </div>
    </div>
  </article>;
}

function ConnectedAccountUsage({ account }: { account: AccountSummary }) {
  const queryClient = useQueryClient();
  const [refreshError, setRefreshError] = useState('');
  const bucketRowsRef = useRef<AccountBucketRowsHandle>(null);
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
        (async () => {
          const result = await api<{ checked: number; missing: Array<{ name: string }>; errors: Array<{ name: string; error: string }> }>(`/accounts/${account.id}/buckets/verify`, { method: 'POST', body: '{}' });
          await queryClient.invalidateQueries({ queryKey: ['buckets'] });
          if (result.errors.length) throw new Error(`存储桶检查失败：${result.errors.map((item) => `${item.name}（${item.error}）`).join('；')}`);
        })(),
      ]);
      const failed = results.find((result) => result.status === 'rejected');
      if (failed?.status === 'rejected') throw failed.reason;
    },
    onError: (error) => setRefreshError(`刷新用量失败：${messageOf(error)}`),
  });
  return <AccountUsageCard account={account} r2={r2.data} platform={platform.data}
    bucketSection={<AccountBucketRows ref={bucketRowsRef} accountId={account.id} />} onMountBucket={() => bucketRowsRef.current?.openMountPicker()}
    r2Error={r2.isError ? messageOf(r2.error) : undefined} platformError={platform.isError ? messageOf(platform.error) : undefined}
    r2Loading={r2.isPending} platformLoading={platform.isPending} refreshing={refresh.isPending || r2.isFetching || platform.isFetching}
    refreshError={refreshError} onRefresh={() => refresh.mutate()} />;
}

/**
 * 轻量弹窗：复用全局 modal-backdrop / modal-card CSS，无需从 App.tsx 导出 Modal
 */
function UsageHelpModal({ onClose }: { onClose: () => void }) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    dialogRef.current?.focus();
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); onClose(); } };
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('keydown', onKey); document.body.style.overflow = previousOverflow; };
  }, [onClose]);
  return <div className="modal-backdrop" role="presentation" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
    <div ref={dialogRef} tabIndex={-1} className="modal-card" role="dialog" aria-modal="true" aria-label="用量统计、权限与保护范围">
      <div className="modal-header"><h2>用量统计、权限与保护范围</h2><button className="icon-button" onClick={onClose} aria-label="关闭弹窗"><X size={18} /></button></div>
      <div className="modal-body">
        <p>复用各账号已保存的 Analytics Token。R2 用量保护保持原有行为，Workers &amp; Pages 指标仅供查看，不参与拦截。账号和指标分别读取，部分失败不会隐藏其余用量。</p>
        <ul>
          <li>R2 A/B 类与 Workers / Pages Functions 请求：Account Analytics → Read。R2 按配置的月度周期统计，Workers 请求按 UTC 日统计。</li>
          <li>日志事件：需要 Workers Observability → Write；与请求数不是同一指标。</li>
          <li>构建分钟：Workers Builds 分析数据集，按 UTC 自然月统计；数据集可能暂未对该账号开放。</li>
          <li>免费额度仅作参考，统计存在延迟，请以 Cloudflare 控制台和账单为准；R2 保护不覆盖其他客户端、控制台操作或已签发的短期下载链接。</li>
        </ul>
      </div>
    </div>
  </div>;
}

export default function OverviewAccountUsage() {
  const [showHelp, setShowHelp] = useState(false);
  const [showConnect, setShowConnect] = useState(false);
  const [connectError, setConnectError] = useState('');
  const [connectValues, setConnectValues] = useState({ name: '', accountId: '', accessKeyId: '', secretAccessKey: '', analyticsToken: '' });
  const [connectUsageCycleDay, setConnectUsageCycleDay] = useState('1');
  const queryClient = useQueryClient();
  const accounts = useQuery({ queryKey: ['accounts'], queryFn: () => api<AccountSummary[]>('/accounts') });
  const connect = useMutation({
    mutationFn: () => api('/accounts', { method: 'POST', body: JSON.stringify({
      name: connectValues.name, accountId: connectValues.accountId, accessKeyId: connectValues.accessKeyId,
      secretAccessKey: connectValues.secretAccessKey, analyticsToken: connectValues.analyticsToken.trim() || undefined, usageCycleDay: Number(connectUsageCycleDay),
    }) }),
    onSuccess: () => {
      setShowConnect(false);
      setConnectError('');
      setConnectValues({ name: '', accountId: '', accessKeyId: '', secretAccessKey: '', analyticsToken: '' });
      setConnectUsageCycleDay('1');
      void queryClient.invalidateQueries({ queryKey: ['accounts'] });
      void queryClient.invalidateQueries({ queryKey: ['dashboard'] });
    },
    onError: (error) => setConnectError(messageOf(error)),
  });
  return <>
    <div className="section-title-row overview-usage-title">
      <div className="overview-usage-heading"><h2>账号用量</h2><button type="button" className="usage-help-icon overview-usage-info" aria-label="用量统计、权限与保护范围" onClick={() => setShowHelp(true)}><HelpCircle size={16} /></button></div>
      <button type="button" className="button primary small" onClick={() => { setConnectError(''); setShowConnect(true); }}><Cloud size={14} />连接 R2 账号</button>
    </div>
    {showHelp && <UsageHelpModal onClose={() => setShowHelp(false)} />}
    {showConnect && <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setShowConnect(false); }}>
      <div className="modal-card wide" role="dialog" aria-modal="true" aria-label="连接 Cloudflare R2 账号">
        <div className="modal-header"><h2>连接 Cloudflare R2 账号</h2><button className="icon-button" type="button" onClick={() => setShowConnect(false)} aria-label="关闭弹窗"><X size={18} /></button></div>
        <div className="modal-body">
          <div className="notice info-notice"><KeyRound size={17} /><span>填写 R2 API Token 的两项密钥。凭据需具备列出存储桶的权限。</span></div>
          <form className="stack-form" onSubmit={(event) => { event.preventDefault(); connect.mutate(); }}>
            <div className="form-grid">
              <label>账号显示名称<input value={connectValues.name} onChange={(e) => setConnectValues({ ...connectValues, name: e.target.value })} placeholder="例如：主账号 / 备份账号" required /></label>
              <label>Cloudflare Account ID<input value={connectValues.accountId} onChange={(e) => setConnectValues({ ...connectValues, accountId: e.target.value.trim() })} placeholder="32 位十六进制 ID" pattern="[a-fA-F0-9]{32}" required /></label>
              <label>Access Key ID<input value={connectValues.accessKeyId} onChange={(e) => setConnectValues({ ...connectValues, accessKeyId: e.target.value })} autoComplete="off" required /></label>
              <label>Secret Access Key<input type="password" value={connectValues.secretAccessKey} onChange={(e) => setConnectValues({ ...connectValues, secretAccessKey: e.target.value })} autoComplete="new-password" required /></label>
            </div>
            <fieldset className="connect-usage-protection" disabled={connect.isPending}>
              <legend><ShieldCheck size={15} />用量保护（可选）</legend>
              <div className="form-grid">
                <label>Cloudflare Analytics API Token<input type="password" value={connectValues.analyticsToken} onChange={(e) => setConnectValues({ ...connectValues, analyticsToken: e.target.value })} placeholder="留空暂不启用用量保护" autoComplete="new-password" maxLength={4096} /><small>需当前账号的 Account Analytics → Read 权限，不能用 R2 密钥代替。 <a href="https://dash.cloudflare.com/profile/api-tokens" target="_blank" rel="noreferrer">创建只读 Token</a></small></label>
                <label>每月周期起始日（UTC）<input type="number" value={connectUsageCycleDay} onChange={(e) => setConnectUsageCycleDay(e.target.value)} min={1} max={31} step={1} required /><small>填写账单周期起始日，1–31，默认 1。</small></label>
              </div>
              <small>填写 Token 后随连接启用；默认在 95% 处拦截，仅限本应用。</small>
              <HelpDetails title="保护范围与限制"><p>Token 会加密保存。用量保护仅拦截本应用的操作，不是 Cloudflare 全局限额。</p><ul><li>其他客户端、外部 S3 请求及控制台操作不受影响。</li><li>已签发的短期下载链接可能在过期前继续有效。</li><li>Analytics 统计存在延迟；未识别操作会同时计入 A、B 类保护计数。</li><li>Standard 免费额度不适用于所有存储类型，请以 Cloudflare 账单为准。</li></ul></HelpDetails>
            </fieldset>
            {connectError && <div className="error-banner" role="alert"><AlertCircle size={16} />{connectError}</div>}
            <div className="modal-actions"><button type="button" className="button secondary" onClick={() => setShowConnect(false)}>关闭</button><button className="button primary" disabled={connect.isPending}>{connect.isPending ? <LoaderCircle className="spin" size={16} /> : <ShieldCheck size={16} />}{connect.isPending ? '验证并保存…' : connectValues.analyticsToken.trim() ? '连接并启用保护' : '验证并连接账号'}</button></div>
          </form>
        </div>
      </div>
    </div>}
    {accounts.isPending ? <div className="loading-line"><LoaderCircle className="spin" size={17} />正在加载账号…</div> : accounts.isError ? <div className="error-banner" role="alert"><AlertCircle size={16} /><span>{messageOf(accounts.error)}</span></div> : !accounts.data.length ? <div className="panel"><div className="empty-state"><div className="empty-icon"><Cloud size={26} /></div><strong>还没有连接 R2 账号</strong><p>连接账号并配置 Analytics Token 后即可查看用量。</p><button type="button" className="button primary" onClick={() => { setConnectError(''); setShowConnect(true); }}>连接账号</button></div></div> : <div className="overview-account-usage-grid">{accounts.data.map((account) => <ConnectedAccountUsage key={account.id} account={account} />)}</div>}
  </>;
}
