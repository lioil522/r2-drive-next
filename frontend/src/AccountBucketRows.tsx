import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { AlertCircle, Database, LoaderCircle, LockKeyhole, RefreshCw, Settings2, ShieldCheck, X, Zap } from 'lucide-react';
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
      {bucket.scanStatus === 'error' && <button type="button" className="icon-button" title="重试初始清单扫描" onClick={() => actions.retryScan(bucket)} disabled={busy}><RefreshCw size={15} /></button>}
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

/**
 * 账号卡片内的已挂载存储桶列表，与用量行共用同一套网格列
 * @param accountId 系统内部账号 ID（与 BucketSummary.accountId 对应）
 */
export default function AccountBucketRows({ accountId }: AccountBucketRowsProps) {
  // NOTE: 复用全局 ['buckets'] 缓存，多个账号卡片只会发起一次请求
  const buckets = useQuery({ queryKey: ['buckets'], queryFn: () => api<BucketSummary[]>('/buckets') });
  const actions = useBucketActions();
  const accountBuckets = useMemo(() => (buckets.data ?? []).filter((bucket) => bucket.accountId === accountId), [buckets.data, accountId]);
  return <div className="bucket-block">
    <div className="usage-table-head"><span>存储桶</span><span>容量使用</span><span>状态</span><span>操作</span></div>
    {actions.error && <div className="error-banner" role="alert"><AlertCircle size={16} /><span>{actions.error}</span></div>}
    {buckets.isPending ? <div className="bucket-row-empty"><LoaderCircle className="spin" size={15} />正在加载存储桶…</div>
      : buckets.isError ? <div className="error-banner" role="alert"><AlertCircle size={16} /><span>{messageOf(buckets.error)}</span></div>
        : !accountBuckets.length ? <div className="bucket-row-empty">该账号还没有挂载存储桶。<Link className="text-link" to="/accounts">去挂载</Link></div>
          : accountBuckets.map((bucket) => <BucketRow key={bucket.id} bucket={bucket} actions={actions} />)}
  </div>;
}
