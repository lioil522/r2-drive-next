import { forwardRef, useImperativeHandle, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, CheckCircle2, Database, LoaderCircle, LockKeyhole, RefreshCw, Settings2, ShieldCheck, X, Zap } from 'lucide-react';
import { formatBytes, type BucketSummary } from '../../packages/contracts/api';
import { api } from './api';
import { useBucketActions, type BucketActions } from './use-bucket-actions';

type PillTone = 'success' | 'warning' | 'danger' | 'neutral';

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : '读取失败，请稍后重试。';
}

function usedPercent(bucket: BucketSummary): number {
  return bucket.quotaBytes <= 0 ? 0 : Math.min(100, Math.max(0, bucket.usedBytes / bucket.quotaBytes * 100));
}

/**
 * 计算桶的状态标签；可用状态直接展示剩余容量，减少一列信息
 */
function bucketStatus(bucket: BucketSummary): { label: string; tone: PillTone } {
  if (!bucket.enabled) return { label: '已停用', tone: 'neutral' };
  if (bucket.scanStatus === 'missing') return { label: '远端桶不存在', tone: 'danger' };
  if (bucket.scanStatus === 'ready') return { label: `${formatBytes(bucket.availableBytes)} 可用`, tone: 'success' };
  if (bucket.scanStatus === 'error') return { label: '扫描失败', tone: 'danger' };
  return { label: bucket.scanStatus === 'pending' ? '等待扫描' : '正在扫描', tone: 'warning' };
}

interface BucketRowProps {
  bucket: BucketSummary;
  actions: BucketActions;
}

function BucketRow({ bucket, actions }: BucketRowProps) {
  const ratio = usedPercent(bucket);
  const status = bucketStatus(bucket);
  const busy = actions.busyBucketId === bucket.id;
  const usageText = `已用 ${formatBytes(bucket.usedBytes)} / ${formatBytes(bucket.quotaBytes)}`;
  return <div className="bucket-row">
    <div className="bucket-row-name">
      <div className="bucket-small-icon"><Database size={15} /></div>
      <div><strong title={bucket.name}>{bucket.name}</strong><small>{usageText}</small></div>
    </div>
    <div className="usage-row-track" title={`${usageText}（${ratio.toFixed(1)}%）`}>
      <span className={ratio >= 80 ? 'near-limit' : ''} style={{ width: `${ratio}%` }} />
    </div>
    <div className="bucket-row-status">
      <span className={`pill ${status.tone}`}><span className="pill-dot" />{status.label}</span>
    </div>
    <div className="row-actions">
      {['error', 'missing'].includes(bucket.scanStatus) && <button type="button" className="icon-button" title="重新检查并扫描存储桶" onClick={() => actions.retryScan(bucket)} disabled={busy}><RefreshCw size={15} /></button>}
      <button type="button" className="icon-button" title="自动配置 / 修复 CORS" onClick={() => actions.configureCors(bucket)} disabled={busy}><ShieldCheck size={16} /></button>
      <button type="button" className="icon-button" title="修改配额" onClick={() => actions.editQuota(bucket)} disabled={busy}><Settings2 size={16} /></button>
      <button type="button" className="icon-button" title={bucket.enabled ? '停用桶' : '启用桶'} onClick={() => actions.toggleEnabled(bucket)} disabled={busy}>{bucket.enabled ? <LockKeyhole size={16} /> : <Zap size={16} />}</button>
      <button type="button" className="icon-button danger-hover" title="解除挂载" onClick={() => actions.detach(bucket)} disabled={busy}><X size={16} /></button>
    </div>
  </div>;
}

interface AccountBucketRowsProps {
  accountId: string;
}

export interface AccountBucketRowsHandle { openMountPicker: () => void }

/**
 * 账号卡片内的已挂载存储桶列表，与用量行共用同一套网格列
 * @param accountId 系统内部账号 ID（与 BucketSummary.accountId 对应）
 */
const AccountBucketRows = forwardRef<AccountBucketRowsHandle, AccountBucketRowsProps>(function AccountBucketRows({ accountId }, ref) {
  // NOTE: 复用全局 ['buckets'] 缓存，多个账号卡片只会发起一次请求
  const buckets = useQuery({ queryKey: ['buckets'], queryFn: () => api<BucketSummary[]>('/buckets') });
  const actions = useBucketActions();
  const queryClient = useQueryClient();
  const [showPicker, setShowPicker] = useState(false);
  const [providerBuckets, setProviderBuckets] = useState<Array<{ name: string; createdAt: number | null }>>([]);
  const [selectedName, setSelectedName] = useState('');
  const [quotaGb, setQuotaGb] = useState('9.8');
  const [newBucketName, setNewBucketName] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const accountBuckets = useMemo(() => (buckets.data ?? []).filter((bucket) => bucket.accountId === accountId), [buckets.data, accountId]);
  const remote = useMutation({ mutationFn: () => api<{ buckets: Array<{ name: string; createdAt: number | null }> }>(`/accounts/${accountId}/remote-buckets`), onSuccess: ({ buckets: items }) => { setProviderBuckets(items); setSelectedName(''); setError(''); setNotice(''); setShowPicker(true); }, onError: (e) => setError(messageOf(e)) });
  const attach = useMutation({ mutationFn: () => api<{ corsConfigured?: boolean; corsOrigin?: string; corsError?: string }>('/buckets', { method: 'POST', body: JSON.stringify({ accountId, name: selectedName, quotaBytes: Math.round(Number(quotaGb) * 1024 ** 3) }) }), onSuccess: (result) => { setNotice(result.corsConfigured ? `已挂载，并自动配置 CORS（${result.corsOrigin}）。` : `已挂载；CORS 配置未完成：${result.corsError ?? '可稍后重试'}。`); setSelectedName(''); void queryClient.invalidateQueries({ queryKey: ['buckets'] }); void queryClient.invalidateQueries({ queryKey: ['dashboard'] }); void queryClient.invalidateQueries({ queryKey: ['accounts'] }); }, onError: (e) => setError(messageOf(e)) });
  const create = useMutation({ mutationFn: () => api<{ bucket: { name: string }; buckets: Array<{ name: string; createdAt: number | null }> }>(`/accounts/${accountId}/remote-buckets`, { method: 'POST', body: JSON.stringify({ name: newBucketName.trim() }) }), onSuccess: ({ buckets: items, bucket }) => { setProviderBuckets(items); setSelectedName(bucket.name); setNewBucketName(''); setNotice(`已创建并选中存储桶“${bucket.name}”，设置配额后即可挂载。`); setError(''); }, onError: (e) => setError(messageOf(e)) });
  useImperativeHandle(ref, () => ({ openMountPicker: () => { setError(''); setNotice(''); remote.mutate(); } }), [remote]);
  return <div className="bucket-block">
    <div className="usage-table-head"><span>存储桶</span><span>容量使用</span><span>状态</span><span>操作</span></div>
    {actions.error && <div className="error-banner" role="alert"><AlertCircle size={16} /><span>{actions.error}</span></div>}
    {buckets.isPending ? <div className="bucket-row-empty"><LoaderCircle className="spin" size={15} />正在加载存储桶…</div>
      : buckets.isError ? <div className="error-banner" role="alert"><AlertCircle size={16} /><span>{messageOf(buckets.error)}</span></div>
        : !accountBuckets.length ? <div className="bucket-row-empty">该账号还没有挂载存储桶。</div>
          : accountBuckets.map((bucket) => <BucketRow key={bucket.id} bucket={bucket} actions={actions} />)}
    {showPicker && <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setShowPicker(false); }}>
      <div className="modal-card wide" role="dialog" aria-modal="true" aria-label="挂载 R2 存储桶">
        <div className="modal-header"><h2>选择 / 创建 R2 存储桶</h2><button type="button" className="icon-button" aria-label="关闭挂载弹窗" onClick={() => setShowPicker(false)}><X size={18} /></button></div>
        <div className="modal-body">
      {remote.isPending ? <div className="bucket-row-empty"><LoaderCircle className="spin" size={14} />正在读取可访问的桶…</div> : <>
        {!providerBuckets.length && <p className="muted">未找到可访问的桶，可以在下方新建。</p>}
        <form className="create-bucket-form" onSubmit={(e) => { e.preventDefault(); create.mutate(); }}>
          <label>新建 R2 存储桶<input value={newBucketName} onChange={(e) => setNewBucketName(e.target.value)} placeholder="例如：my-new-bucket" minLength={3} maxLength={63} pattern="[a-z0-9][a-z0-9-]{1,61}[a-z0-9]" required /></label>
          <button className="button secondary" disabled={create.isPending || !newBucketName.trim()}>{create.isPending ? '创建中…' : '创建桶'}</button>
        </form>
        <form className="attach-form" onSubmit={(e) => { e.preventDefault(); attach.mutate(); }}>
          <label>选择存储桶<select value={selectedName} onChange={(e) => setSelectedName(e.target.value)} required><option value="">请选择…</option>{providerBuckets.map((item) => <option key={item.name} value={item.name}>{item.name}</option>)}</select></label>
          <label>管理配额（GiB）<input type="number" value={quotaGb} onChange={(e) => setQuotaGb(e.target.value)} min="0.001" step="0.001" required /></label>
          <button className="button primary" disabled={attach.isPending || !selectedName}>{attach.isPending ? '挂载中…' : '挂载所选桶'}</button>
        </form>
      </>}
      {error && <div className="error-banner" role="alert"><AlertCircle size={15} />{error}</div>}
      {notice && <div className="success-inline"><CheckCircle2 size={15} />{notice}</div>}
        <div className="modal-actions"><button type="button" className="button secondary" onClick={() => setShowPicker(false)}>关闭</button></div>
        </div>
      </div>
    </div>}
  </div>;
});

export default AccountBucketRows;
