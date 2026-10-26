export interface R2UsageSnapshotView {
  periodStart: string;
  classARequests: number;
  classBRequests: number;
  unclassifiedRequests: number;
  refreshedAt: number;
  lastError?: string | null;
}

export interface R2UsageView {
  accountId: string; accountName: string; tokenConfigured: boolean; cycleDay: number; guardEnabled: boolean; locked: boolean;
  effectiveClassARequests: number; effectiveClassBRequests: number; guardRatio: number;
  limits: { classA: number; classB: number }; snapshot: R2UsageSnapshotView | null; error?: string | null;
}

export interface UsageMetricView { value: number | null; error: string | null }

export interface PlatformUsageView {
  accountId: string; accountName: string; tokenConfigured: boolean; dayKey: string; monthKey: string; refreshedAt: number;
  limits: { dailyRequests: number; dailyObservabilityEvents: number; monthlyBuildMinutes: number };
  requests: UsageMetricView; observabilityEvents: UsageMetricView; buildMinutes: UsageMetricView;
}

export function r2UsageMetrics(usage?: R2UsageView, queryError?: string) {
  const hasSnapshot = Boolean(usage?.tokenConfigured && usage.snapshot?.refreshedAt);
  const error = queryError || usage?.error || usage?.snapshot?.lastError || null;
  const metric = (value?: number): UsageMetricView => ({
    value: hasSnapshot ? value ?? null : null,
    error: error ? `${hasSnapshot ? '上次成功统计；刷新失败：' : '读取失败：'}${error}` : null,
  });
  return { classA: metric(usage?.effectiveClassARequests), classB: metric(usage?.effectiveClassBRequests) };
}

export function r2GuardStatus(usage?: R2UsageView, queryError?: string) {
  if (!usage) return { label: 'R2 状态未知', tone: 'warning' } as const;
  if (!usage.tokenConfigured) return { label: '未启用 R2 保护', tone: 'neutral' } as const;
  if (queryError || usage.error || usage.snapshot?.lastError || !usage.snapshot?.refreshedAt) {
    return { label: 'R2 用量未知（已阻止）', tone: 'danger' } as const;
  }
  if (usage.locked) return { label: '已触发 R2 保护', tone: 'danger' } as const;
  return { label: 'R2 保护已启用', tone: 'success' } as const;
}
