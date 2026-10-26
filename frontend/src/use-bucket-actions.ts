import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { BucketSummary } from '../../packages/contracts/api';
import { api } from './api';

interface CorsResult { ok: boolean; bucketName: string; origin: string; changed: boolean }

export interface BucketActions {
  /** 当前正在执行操作的桶 ID，用于只禁用对应行的按钮 */
  busyBucketId: string | null;
  error: string;
  retryScan: (bucket: BucketSummary) => void;
  configureCors: (bucket: BucketSummary) => void;
  editQuota: (bucket: BucketSummary) => void;
  toggleEnabled: (bucket: BucketSummary) => void;
  detach: (bucket: BucketSummary) => void;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : '操作失败，请稍后重试。';
}

/**
 * 已挂载存储桶的行级操作（重扫、CORS、配额、启停、解除挂载）
 * @returns 操作方法与执行状态
 */
export function useBucketActions(): BucketActions {
  const queryClient = useQueryClient();
  const [error, setError] = useState('');
  // NOTE: 桶的变更会影响总览指标和账号的已挂载桶数量，因此统一按 key 失效相关查询
  const invalidate = (...keys: string[]) => { for (const key of keys) void queryClient.invalidateQueries({ queryKey: [key] }); };
  const onError = (e: unknown) => setError(messageOf(e));

  const scanMutation = useMutation({
    mutationFn: (id: string) => api(`/buckets/${id}/scan`, { method: 'POST', body: '{}' }),
    onSuccess: () => { setError(''); invalidate('buckets', 'jobs', 'dashboard'); }, onError,
  });
  const corsMutation = useMutation({
    mutationFn: (id: string) => api<CorsResult>(`/buckets/${id}/cors`, { method: 'POST', body: '{}' }),
    onSuccess: (result) => {
      setError('');
      window.alert(result.changed ? `已为存储桶“${result.bucketName}”自动配置 CORS。\n允许来源：${result.origin}` : `存储桶“${result.bucketName}”的 CORS 已符合要求，无需修改。\n允许来源：${result.origin}`);
    },
    onError,
  });
  const quotaMutation = useMutation({
    mutationFn: ({ id, quotaBytes }: { id: string; quotaBytes: number }) => api(`/buckets/${id}`, { method: 'PATCH', body: JSON.stringify({ quotaBytes }) }),
    onSuccess: () => { setError(''); invalidate('buckets', 'dashboard'); }, onError,
  });
  const enableMutation = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) => api(`/buckets/${id}`, { method: 'PATCH', body: JSON.stringify({ enabled }) }),
    onSuccess: () => { setError(''); invalidate('buckets'); }, onError,
  });
  const detachMutation = useMutation({
    mutationFn: (id: string) => api(`/buckets/${id}`, { method: 'DELETE' }),
    onSuccess: () => { setError(''); invalidate('buckets', 'dashboard', 'accounts'); }, onError,
  });

  const busyBucketId = (scanMutation.isPending ? scanMutation.variables
    : corsMutation.isPending ? corsMutation.variables
      : quotaMutation.isPending ? quotaMutation.variables?.id
        : enableMutation.isPending ? enableMutation.variables?.id
          : detachMutation.isPending ? detachMutation.variables
            : null) ?? null;

  return {
    busyBucketId,
    error,
    retryScan: (bucket) => scanMutation.mutate(bucket.id),
    configureCors: (bucket) => corsMutation.mutate(bucket.id),
    editQuota: (bucket) => {
      const input = window.prompt('设置配额（GiB）', (bucket.quotaBytes / 1024 ** 3).toFixed(2));
      if (input === null) return;
      const gib = Number(input);
      if (!Number.isFinite(gib) || gib <= 0) { setError('配额必须是大于 0 的数字。'); return; }
      quotaMutation.mutate({ id: bucket.id, quotaBytes: Math.round(gib * 1024 ** 3) });
    },
    toggleEnabled: (bucket) => enableMutation.mutate({ id: bucket.id, enabled: !bucket.enabled }),
    detach: (bucket) => {
      if (window.confirm(`解除挂载 ${bucket.name}？只能解除没有受管理文件或活动上传的桶。不会删除 R2 桶本身。`)) detachMutation.mutate(bucket.id);
    },
  };
}
