import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, NavLink, Route, Routes, useLocation, useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity, AlertCircle, ArrowDownToLine, ArrowRight, ArrowRightLeft, BarChart3,
  CheckCircle2, ChevronLeft, ChevronRight, CircleHelp, Cloud, Database, File, FileArchive,
  FileAudio, FileImage, FileText, FileVideo, Folder, FolderPlus, HardDrive, KeyRound, LoaderCircle, LogOut,
  LockKeyhole, LayoutGrid, List, Menu, Network, RefreshCw, Search, Settings2, ShieldCheck, Share2,
  Trash2, UploadCloud, X, Zap, Eye, Copy, ExternalLink, Move, RotateCcw, Trash,
} from 'lucide-react';
import type { AccountSummary, BucketSummary, FileItem, JobSummary, UploadSession } from '../../packages/contracts/api';
import { formatBytes } from '../../packages/contracts/api';
import { api, jsonBody, xhrPut } from './api';
import FilePreview from './preview/FilePreview';
import { getPreviewKind, previewContentType } from './preview/utils';
import ThemeToggle from './ThemeToggle';

interface User { username: string }
interface Dashboard { accounts: number; buckets: number; files: number; quotaBytes: number; usedBytes: number; reservedBytes: number; activeJobs: number }
interface ProviderBucket { name: string; createdAt: number | null }
interface ShareRow { id: string; file_id: string; file_name: string; expires_at: number | null; max_downloads: number | null; downloads: number; created_at: number; revoked_at: number | null; password_protected: boolean; url: string | null }
interface TransferEvent { id: string; type: string; file_id: string; file_name: string; status: string; size_bytes: number; created_at: number; completed_at: number | null; error: string | null }
interface R2UsageSnapshotView { periodStart: string; classARequests: number; classBRequests: number; unclassifiedRequests: number; refreshedAt: number; lastError?: string | null }
interface R2UsageView {
  accountId: string; accountName: string; tokenConfigured: boolean; cycleDay: number; guardEnabled: boolean; locked: boolean;
  effectiveClassARequests: number; effectiveClassBRequests: number; guardRatio: number;
  limits: { classA: number; classB: number }; snapshot: R2UsageSnapshotView | null; error?: string | null;
}
function countText(value: number): string { return Math.max(0, Math.trunc(value || 0)).toLocaleString(); }
function requestPercent(value: number, limit: number): number { return limit <= 0 ? 0 : Math.min(100, Math.max(0, value / limit * 100)); }
interface Breadcrumb { id: string | null; name: string }

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : '操作失败，请稍后重试。';
}
function dateTime(value: number | null | undefined): string {
  if (!value) return '永不过期';
  return new Date(value).toLocaleString();
}
function percent(used: number, total: number): number {
  return total <= 0 ? 0 : Math.min(100, Math.max(0, used / total * 100));
}

function App() {
  const location = useLocation();
  const [boot, setBoot] = useState<'loading' | 'setup' | 'login' | 'ready'>('loading');
  const [user, setUser] = useState<User | null>(null);
  const [bootError, setBootError] = useState('');

  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (location.pathname.startsWith('/share/')) { if (!cancelled) setBoot('ready'); return; }
      try {
        const status = await api<{ configured: boolean }>('/setup/status');
        if (!status.configured) { if (!cancelled) setBoot('setup'); return; }
        try {
          const session = await api<{ user: User }>('/auth/me');
          if (!cancelled) { setUser(session.user); setBoot('ready'); }
        } catch {
          if (!cancelled) setBoot('login');
        }
      } catch (error) {
        if (!cancelled) { setBootError(messageOf(error)); setBoot('login'); }
      }
    })();
    return () => { cancelled = true; };
  }, [location.pathname]);

  if (location.pathname.startsWith('/share/')) return <Routes><Route path="/share/:token" element={<PublicSharePage />} /></Routes>;
  if (boot === 'loading') return <FullScreen><LoaderCircle className="spin" size={26} />正在初始化控制台…</FullScreen>;
  if (boot === 'setup') return <SetupPage onReady={(nextUser) => { setUser(nextUser); setBoot('ready'); }} />;
  if (boot === 'login' || !user) return <LoginPage bootError={bootError} onLogin={(nextUser) => { setUser(nextUser); setBoot('ready'); }} />;
  return <Shell user={user} onUserChange={setUser} onLogout={() => { setUser(null); setBoot('login'); }} />;
}

function FullScreen({ children }: { children: ReactNode }) {
  return <div className="screen-center"><div className="loading-brand"><div className="brand-mark"><Cloud size={22} /></div><div><strong>R2 Drive</strong><span>Reliable cloud storage</span></div></div><div className="center-content">{children}</div></div>;
}

function StorageIllustration() {
  return <div className="storage-illustration" aria-hidden="true">
    <div className="orbit orbit-one" /><div className="orbit orbit-two" />
    <div className="illustration-file illustration-image"><FileImage size={28} /><span>每一份灵感</span></div>
    <div className="illustration-file illustration-document"><FileText size={25} /><span>每一份珍藏</span></div>
    <div className="illustration-cloud"><Cloud size={64} strokeWidth={1.25} /><span>R2 DRIVE</span></div>
    <div className="illustration-badge"><ShieldCheck size={15} />自由存储，安心掌控</div>
    <span className="orbit-dot dot-one" /><span className="orbit-dot dot-two" />
  </div>;
}

function AuthStory() {
  return <div className="auth-story">
    <Link to="/" className="auth-brand"><div className="brand-mark"><Cloud size={23} /></div><strong>R2 Drive</strong></Link>
    <div className="auth-story-copy"><div className="eyebrow">A LITTLE SPACE. ENDLESS POSSIBILITIES.</div><h1>让重要的，<br /><em>都有安放之处。</em></h1><p>把分散的存储，整理成一个自在的空间。<br />你的文件、灵感与珍藏，随时触手可及。</p></div>
    <StorageIllustration />
    <div className="auth-points"><span><Database size={16} />多账号统一管理</span><span><UploadCloud size={16} />大文件断点续传</span><span><Share2 size={16} />轻松分享</span></div>
    <div className="auth-story-footer">YOUR FILES. YOUR SPACE. YOUR CONTROL.<span>Powered by Cloudflare R2</span></div>
  </div>;
}

function SetupPage({ onReady }: { onReady: (user: User) => void }) {
  const [token, setToken] = useState('');
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const mutation = useMutation({
    mutationFn: () => api<{ user: User }>('/setup', jsonBody({ token, username, password })),
    onSuccess: (data) => onReady(data.user), onError: (e) => setError(messageOf(e)),
  });
  return <div className="auth-layout">
    <AuthStory />
    <div className="auth-panel"><div className="panel-kicker">FIRST-TIME SETUP</div><h2>初始化管理员</h2><p className="muted">只在首次部署时执行。请先通过 Wrangler 配置一次性 SETUP_TOKEN。</p>
      {error && <ErrorBanner message={error} />}
      <form className="stack-form" onSubmit={(e) => { e.preventDefault(); setError(''); if (password !== confirm) { setError('两次输入的密码不一致。'); return; } mutation.mutate(); }}>
        <label>一次性初始化令牌<input type="password" value={token} onChange={(e) => setToken(e.target.value)} autoComplete="off" required /></label>
        <label>管理员用户名<input value={username} onChange={(e) => setUsername(e.target.value)} minLength={3} maxLength={64} required /></label>
        <label>管理员密码<input type="password" value={password} onChange={(e) => setPassword(e.target.value)} minLength={12} autoComplete="new-password" required /><small>至少 12 个字符。密码使用 PBKDF2-SHA-256 派生后保存。</small></label>
        <label>确认密码<input type="password" value={confirm} onChange={(e) => setConfirm(e.target.value)} minLength={12} autoComplete="new-password" required /></label>
        <button className="button primary full" disabled={mutation.isPending}>{mutation.isPending ? <LoaderCircle className="spin" size={17} /> : <ShieldCheck size={17} />}创建管理员并进入</button>
      </form>
      <p className="auth-footnote"><LockKeyhole size={14} /> 初始化令牌只用于创建管理员，不会替代登录密码。</p>
    </div>
  </div>;
}

function LoginPage({ bootError, onLogin }: { bootError: string; onLogin: (user: User) => void }) {
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const [error, setError] = useState(bootError);
  const mutation = useMutation({ mutationFn: () => api<{ user: User }>('/auth/login', jsonBody({ username, password })), onSuccess: (data) => onLogin(data.user), onError: (e) => setError(messageOf(e)) });
  return <div className="auth-layout">
    <AuthStory />
    <div className="auth-panel"><div className="auth-panel-icon"><KeyRound size={23} /></div><div className="panel-kicker">WELCOME BACK</div><h2>欢迎回到你的空间</h2><p className="muted">登录 R2 Drive，让一切井然有序。</p>
      {error && <ErrorBanner message={error} />}
      <form className="stack-form" onSubmit={(e) => { e.preventDefault(); setError(''); mutation.mutate(); }}>
        <label>管理员用户名<input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" placeholder="输入你的用户名" required /></label>
        <label>密码<input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" placeholder="输入你的登录密码" required /></label>
        <button className="button primary full" disabled={mutation.isPending}>{mutation.isPending ? <LoaderCircle className="spin" size={17} /> : null}{mutation.isPending ? '正在登录…' : '进入我的空间'}<ArrowRight size={17} /></button>
      </form>
      <p className="auth-footnote"><ShieldCheck size={14} /> 私有部署 · 安全会话 · 数据由你掌控</p>
    </div>
  </div>;
}

const navGroups = [
  { label: '工作空间', items: [
    { to: '/', label: '总览', icon: BarChart3, end: true },
    { to: '/files', label: '文件管理', icon: Folder },
    { to: '/trash', label: '回收站', icon: Trash },
    { to: '/accounts', label: '账号与存储桶', icon: Database },
  ] },
  { label: '传输与共享', items: [
    { to: '/transfers', label: '传输任务', icon: ArrowRightLeft },
    { to: '/shares', label: '分享链接', icon: Share2 },
  ] },
  { label: '系统', items: [
    { to: '/settings', label: '账号设置', icon: Settings2 },
    { to: '/audit', label: '安全审计', icon: ShieldCheck },
  ] },
];

function Shell({ user, onUserChange, onLogout }: { user: User; onUserChange: (user: User) => void; onLogout: () => void }) {
  const location = useLocation();
  const navigate = useNavigate();
  const [mobileNav, setMobileNav] = useState(false);
  const [logoutError, setLogoutError] = useState('');
  const queryClient = useQueryClient();
  const dashboard = useQuery({ queryKey: ['dashboard'], queryFn: () => api<Dashboard>('/dashboard') });
  const storage = dashboard.data;
  useEffect(() => {
    const closeNav = (event: KeyboardEvent) => { if (event.key === 'Escape') setMobileNav(false); };
    window.addEventListener('keydown', closeNav);
    return () => window.removeEventListener('keydown', closeNav);
  }, []);
  const logoutMutation = useMutation({ mutationFn: () => api('/auth/logout', { method: 'POST' }), onSuccess: () => { queryClient.clear(); onLogout(); navigate('/'); }, onError: (e) => setLogoutError(messageOf(e)) });
  const title = navGroups.flatMap((group) => group.items).find((item) => item.to === location.pathname)?.label ?? (location.pathname === '/' ? '总览' : '工作空间');
  return <div className={`app-shell ${mobileNav ? 'nav-open' : ''}`}>
    <aside className="sidebar">
      <div className="sidebar-brand"><div className="brand-mark"><Cloud size={23} /></div><div><strong>R2 Drive</strong><small>你的私人云端空间</small></div><button className="icon-button sidebar-close" onClick={() => setMobileNav(false)} aria-label="关闭导航"><X size={18} /></button></div>
      <button type="button" className="workspace-selector" onClick={() => { navigate('/files'); setMobileNav(false); }} title="打开统一文件空间"><div className="workspace-icon"><Network size={18} /></div><div><strong>个人工作空间</strong><span>Personal workspace</span></div><ChevronRight size={15} /></button>
      <nav className="side-nav" aria-label="主导航">
        {navGroups.map((group) => <div className="nav-group" key={group.label}><div className="nav-label">{group.label}</div>{group.items.map(({ to, label, icon: Icon, end }) => <NavLink key={to} to={to} end={end} onClick={() => setMobileNav(false)} className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}><Icon size={19} strokeWidth={1.8} /><span>{label}</span>{to === '/transfers' && Boolean(storage?.activeJobs) && <span className="nav-count">{storage?.activeJobs}</span>}</NavLink>)}</div>)}
      </nav>
      <div className="sidebar-bottom">
        <div className="sidebar-storage"><div className="sidebar-storage-title"><Cloud size={17} /><strong>我的存储空间</strong><span>{storage ? `${percent(storage.usedBytes, storage.quotaBytes).toFixed(0)}%` : '—'}</span></div><div className="progress-track"><span style={{ width: `${storage ? percent(storage.usedBytes, storage.quotaBytes) : 0}%` }} /></div><p>{storage ? <><strong>{formatBytes(storage.usedBytes)}</strong> / {formatBytes(storage.quotaBytes)} 已使用</> : '正在获取容量…'}</p><Link to="/accounts" onClick={() => setMobileNav(false)}>管理存储空间<ArrowRight size={14} /></Link></div>
        <div className="sidebar-user"><div className="avatar">{user.username.slice(0, 1).toUpperCase()}</div><div className="user-meta"><strong>{user.username}</strong><span>空间管理员</span></div><button title="退出登录" aria-label="退出登录" className="icon-button" onClick={() => logoutMutation.mutate()} disabled={logoutMutation.isPending}><LogOut size={17} /></button></div>{logoutError && <small className="error-text">{logoutError}</small>}
      </div>
    </aside>
    <div className="sidebar-scrim" onClick={() => setMobileNav(false)} />
    <main className="main-area"><header className="topbar"><div className="topbar-left"><button className="icon-button mobile-menu" onClick={() => setMobileNav(true)} aria-label="打开导航" aria-expanded={mobileNav}><Menu size={21} /></button><div className="breadcrumbs"><Cloud size={16} /><span>我的空间</span><ChevronRight size={13} /><strong>{title}</strong></div></div><div className="topbar-right"><span className="environment-pill"><ShieldCheck size={14} />私有存储空间</span><RefreshButton label="刷新数据" compact onRefresh={() => queryClient.invalidateQueries({}, { throwOnError: true })} /><ThemeToggle /></div></header>
      <div className="page-content"><Routes><Route path="/" element={<OverviewPage user={user} />} /><Route path="/files" element={<FilesPage />} /><Route path="/trash" element={<TrashPage />} /><Route path="/accounts" element={<AccountsPage />} /><Route path="/transfers" element={<TransfersPage />} /><Route path="/shares" element={<SharesPage />} /><Route path="/settings" element={<AccountSettingsPage user={user} onUserChange={onUserChange} />} /><Route path="/audit" element={<AuditPage />} /><Route path="*" element={<NotFoundPage />} /></Routes><footer className="page-footer"><span>R2 Drive <span className="footer-dot">/</span> 让文件井然有序</span><span><Cloud size={13} /> Powered by Cloudflare R2</span></footer></div>
    </main>
  </div>;
}

function PageHeading({ eyebrow, title, subtitle, actions }: { eyebrow?: string; title: string; subtitle?: string; actions?: ReactNode }) {
  return <div className="page-heading"><div>{eyebrow && <div className="eyebrow">{eyebrow}</div>}<h1>{title}</h1>{subtitle && <p>{subtitle}</p>}</div>{actions && <div className="heading-actions">{actions}</div>}</div>;
}
function ErrorBanner({ message }: { message: string }) { return <div className="error-banner" role="alert"><AlertCircle size={16} /><span>{message}</span></div>; }
function EmptyState({ icon: Icon = Folder, title, description, action }: { icon?: typeof Folder; title: string; description: string; action?: ReactNode }) { return <div className="empty-state"><div className="empty-icon"><Icon size={26} /></div><strong>{title}</strong><p>{description}</p>{action}</div>; }
async function ensureQueriesRefreshed(promises: Array<Promise<{ isError: boolean; error: unknown }>>): Promise<void> {
  const results = await Promise.all(promises);
  const failed = results.find((result) => result.isError);
  if (failed) throw (failed.error instanceof Error ? failed.error : new Error('刷新失败，请检查连接。'));
}
function RefreshButton({ label, onRefresh, compact = false }: { label: string; onRefresh: () => Promise<unknown> | unknown; compact?: boolean }) {
  const [state, setState] = useState<'idle' | 'busy' | 'done' | 'error'>('idle');
  useEffect(() => { if (state !== 'done' && state !== 'error') return; const timer = window.setTimeout(() => setState('idle'), 1800); return () => window.clearTimeout(timer); }, [state]);
  const run = async () => { if (state === 'busy') return; setState('busy'); try { await onRefresh(); setState('done'); } catch { setState('error'); } };
  return <button type="button" className={`button secondary refresh-button ${compact ? 'small compact-refresh' : ''}`} onClick={() => void run()} disabled={state === 'busy'} title={state === 'done' ? '数据已重新获取' : state === 'error' ? '刷新失败，请检查连接' : label}><RefreshCw size={compact ? 15 : 16} className={state === 'busy' ? 'spin' : ''} />{state === 'busy' ? '刷新中…' : state === 'done' ? '已刷新' : state === 'error' ? '刷新失败' : compact ? '' : label}</button>;
}

function LoadingLine() { return <div className="loading-line"><LoaderCircle className="spin" size={17} />正在加载…</div>; }
function Pill({ tone = 'neutral', children }: { tone?: 'success' | 'warning' | 'danger' | 'neutral' | 'info'; children: ReactNode }) { return <span className={`pill ${tone}`}><span className="pill-dot" />{children}</span>; }

function OverviewPage({ user }: { user: User }) {
  const queryClient = useQueryClient();
  const dashboard = useQuery({ queryKey: ['dashboard'], queryFn: () => api<Dashboard>('/dashboard') });
  const buckets = useQuery({ queryKey: ['buckets'], queryFn: () => api<BucketSummary[]>('/buckets') });
  const jobs = useQuery({ queryKey: ['jobs'], queryFn: () => api<JobSummary[]>('/jobs') });
  const recentJobs = (jobs.data ?? []).slice(0, 5);
  const data = dashboard.data;
  return <>
    <PageHeading eyebrow="YOUR WORKSPACE, AT A GLANCE" title={`你好，${user.username}`} subtitle="一切井然有序，从这里开启高效的一天。" actions={<><RefreshButton label="刷新数据" onRefresh={() => queryClient.invalidateQueries({}, { throwOnError: true })} /><Link to="/files" className="button primary"><Folder size={16} />打开我的文件</Link></>} />
    {dashboard.isError && <ErrorBanner message={messageOf(dashboard.error)} />}
    <div className="metric-grid">
      <MetricCard icon={Database} label="已连接账号" value={data?.accounts ?? '—'} note={`${data?.buckets ?? '—'} 个已挂载存储桶`} accent="blue" />
      <MetricCard icon={HardDrive} label="已管理文件" value={data ? data.files.toLocaleString() : '—'} note="所有已纳入索引的文件" accent="violet" />
      <MetricCard icon={Cloud} label="已用容量" value={data ? formatBytes(data.usedBytes) : '—'} note={data ? `总配额 ${formatBytes(data.quotaBytes)}` : '等待容量数据'} accent="green" />
      <MetricCard icon={Activity} label="运行中任务" value={data?.activeJobs ?? '—'} note={data ? `当前预占 ${formatBytes(data.reservedBytes)}` : '等待任务数据'} accent="amber" />
    </div>
    <div className="section-title-row overview-section-title"><div><h2>空间动态</h2><p>容量与任务进度，随时掌握。</p></div><span className="section-caption">STORAGE & ACTIVITY</span></div>
    <div className="overview-grid">
      <section className="panel capacity-panel"><div className="panel-heading"><div><div className="panel-title">存储池容量</div><div className="panel-subtitle">按挂载的 R2 桶汇总</div></div><Link to="/accounts" className="text-link">管理存储桶 <ChevronRight size={15} /></Link></div>
        {buckets.isLoading ? <LoadingLine /> : buckets.isError ? <ErrorBanner message={messageOf(buckets.error)} /> : !buckets.data?.length ? <EmptyState icon={Database} title="为你的空间接入第一个存储桶" description="连接 R2 账号，即可开始收藏你的文件。" action={<Link className="button primary small" to="/accounts">连接账号<ArrowRight size={14} /></Link>} /> : <div className="capacity-list">{buckets.data.slice(0, 4).map((bucket) => <BucketCapacity key={bucket.id} bucket={bucket} />)}</div>}
      </section>
      <section className="panel tasks-panel"><div className="panel-heading"><div><div className="panel-title">最近任务</div><div className="panel-subtitle">上传、迁移与清理进度</div></div><Link to="/transfers" className="text-link">全部任务 <ChevronRight size={15} /></Link></div>
        {jobs.isLoading ? <LoadingLine /> : jobs.isError ? <ErrorBanner message={messageOf(jobs.error)} /> : !recentJobs.length ? <EmptyState icon={CheckCircle2} title="此刻，一切从容" description="暂无后台任务。开始迁移文件后，可在这里查看进度。" /> : <div className="recent-jobs">{recentJobs.map((job) => <JobRow key={job.id} job={job} compact />)}</div>}
      </section>
    </div>
    <section className="insight-strip"><div className="insight-icon"><ShieldCheck size={21} /></div><div><strong>你的数据，始终由你掌控</strong><p>凭据加密保存，关键操作全程留痕。每一次跨桶迁移，都会先校验目标再清理源文件。</p></div><Link to="/audit" className="text-link">查看安全审计 <ArrowRight size={15} /></Link></section>
  </>;
}
function MetricCard({ icon: Icon, label, value, note, accent }: { icon: typeof Database; label: string; value: string | number; note: string; accent: string }) {
  return <div className="metric-card"><div className={`metric-icon ${accent}`}><Icon size={19} /></div><div className="metric-label">{label}</div><div className="metric-value">{value}</div><div className="metric-note">{note}</div></div>;
}
function BucketCapacity({ bucket }: { bucket: BucketSummary }) {
  const usedPercent = percent(bucket.usedBytes, bucket.quotaBytes);
  const reservedPercent = percent(bucket.reservedBytes, bucket.quotaBytes);
  return <div className="bucket-capacity"><div className="bucket-capacity-top"><div className="bucket-small-icon"><Database size={16} /></div><div className="bucket-title"><strong>{bucket.name}</strong><span>{bucket.accountName}</span></div><div className="bucket-size"><strong>{formatBytes(bucket.usedBytes)}</strong><span>of {formatBytes(bucket.quotaBytes)}</span></div></div><div className="capacity-bar"><span style={{ width: `${usedPercent}%` }} /><i style={{ left: `${Math.min(100, usedPercent + reservedPercent)}%` }} /></div><div className="capacity-meta"><span>{usedPercent.toFixed(1)}% 已用</span><span>{formatBytes(bucket.availableBytes)} 可用</span></div></div>;
}
function JobRow({ job, compact = false }: { job: JobSummary; compact?: boolean }) {
  const statusMap: Record<string, { label: string; tone: 'success' | 'warning' | 'danger' | 'neutral' | 'info' }> = {
    queued: { label: '排队中', tone: 'neutral' }, running: { label: '执行中', tone: 'info' }, copying: { label: '复制中', tone: 'info' },
    verifying: { label: '校验中', tone: 'info' }, committing: { label: '提交中', tone: 'warning' }, cleaning: { label: '清理中', tone: 'warning' },
    cleanup_pending: { label: '待清理', tone: 'warning' }, cancel_cleanup_pending: { label: '取消清理中', tone: 'warning' }, retryable: { label: '等待重试', tone: 'warning' }, completed: { label: '已完成', tone: 'success' }, failed: { label: '失败', tone: 'danger' },
  };
  const status = statusMap[job.status] ?? { label: job.status, tone: 'neutral' as const };
  const pct = job.total > 0 ? Math.round(Math.min(100, job.progress / job.total * 100)) : (job.status === 'completed' ? 100 : 0);
  return <div className={`job-row ${compact ? 'compact' : ''}`}><div className="job-type-icon">{job.type === 'move_file' ? <ArrowRightLeft size={17} /> : <Activity size={17} />}</div><div className="job-main"><div className="job-top"><strong>{job.type === 'move_file' ? '跨账号文件迁移' : job.type}</strong><Pill tone={status.tone}>{status.label}</Pill></div><div className="job-meta"><span>{new Date(job.createdAt).toLocaleString()}</span><span>{job.progress}/{job.total} 分段</span></div>{!compact && <div className="progress-track"><span style={{ width: `${pct}%` }} /></div>}{job.error && <div className="job-error">{job.error}</div>}</div></div>;
}

type FileCategory = 'all' | 'folder' | 'image' | 'document' | 'video' | 'audio' | 'archive' | 'other';
type FileView = 'list' | 'grid';
type FileSort = 'updated' | 'name' | 'size';
function savedFileView(): FileView {
  try { return localStorage.getItem('r2-drive:file-view') === 'grid' ? 'grid' : 'list'; } catch { return 'list'; }
}
const FILE_CATEGORIES: Array<{ id: FileCategory; label: string }> = [
  { id: 'all', label: '全部文件' }, { id: 'folder', label: '文件夹' }, { id: 'image', label: '图片' },
  { id: 'document', label: '文档' }, { id: 'video', label: '视频' }, { id: 'audio', label: '音频' },
  { id: 'archive', label: '压缩包' }, { id: 'other', label: '其他' },
];

function FilesPage() {
  const queryClient = useQueryClient();
  const [crumbs, setCrumbs] = useState<Breadcrumb[]>([{ id: null, name: '全部文件' }]);
  const parentId = crumbs[crumbs.length - 1]?.id ?? null;
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState<FileCategory>('all');
  const [view, setView] = useState<FileView>(savedFileView);
  const [sort, setSort] = useState<FileSort>('updated');
  const [uploadBusy, setUploadBusy] = useState(false);
  const uploadLock = useRef(false);
  const searchInput = useRef<HTMLInputElement>(null);
  useEffect(() => { try { localStorage.setItem('r2-drive:file-view', view); } catch { /* Storage can be disabled by the browser. */ } }, [view]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey || document.querySelector('[role="dialog"]')) return;
      if (event.target instanceof HTMLElement && (event.target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName))) return;
      event.preventDefault(); searchInput.current?.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const [folderName, setFolderName] = useState('');
  const [deletingItems, setDeletingItems] = useState<FileItem[] | null>(null);
  const [notice, setNotice] = useState('');
  const [folderDialog, setFolderDialog] = useState(false);
  const [movingFile, setMovingFile] = useState<FileItem | null>(null);
  const [movingToFolder, setMovingToFolder] = useState<FileItem[] | null>(null);
  const [sharingFile, setSharingFile] = useState<FileItem | null>(null);
  const [detailsFile, setDetailsFile] = useState<FileItem | null>(null);
  const [previewFile, setPreviewFile] = useState<FileItem | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  useEffect(() => { setSelectedIds([]); }, [parentId, search, category]);
  const [error, setError] = useState('');
  const [uploadProgress, setUploadProgress] = useState<{ name: string; loaded: number; total: number; status: string } | null>(null);
  const [resumeId, setResumeId] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const resumeInput = useRef<HTMLInputElement>(null);
  const files = useQuery({ queryKey: ['files', parentId], queryFn: () => api<FileItem[]>(`/files${parentId ? `?parentId=${encodeURIComponent(parentId)}` : ''}`) });
  const buckets = useQuery({ queryKey: ['buckets'], queryFn: () => api<BucketSummary[]>('/buckets') });
  const folders = useQuery({ queryKey: ['folders'], queryFn: () => api<FileItem[]>('/folders') });
  const uploads = useQuery({ queryKey: ['uploads'], queryFn: () => api<UploadSession[]>('/uploads'), refetchInterval: uploadProgress ? 2000 : false });
  const filtered = useMemo(() => (files.data ?? []).filter((file) =>
    file.name.toLowerCase().includes(search.toLowerCase()) && (category === 'all' || getFileCategory(file) === category)
  ).sort((a, b) => Number(b.isFolder) - Number(a.isFolder) || (sort === 'name' ? a.name.localeCompare(b.name, 'zh-CN', { numeric: true }) : sort === 'size' ? b.sizeBytes - a.sizeBytes : b.updatedAt - a.updatedAt)), [files.data, search, category, sort]);
  const categoryCounts = useMemo(() => {
    const counts: Record<FileCategory, number> = { all: 0, folder: 0, image: 0, document: 0, video: 0, audio: 0, archive: 0, other: 0 };
    for (const item of files.data ?? []) { counts.all += 1; counts[getFileCategory(item)] += 1; }
    return counts;
  }, [files.data]);
  const folderMutation = useMutation({ mutationFn: () => api<{ file: FileItem }>('/files/folders', jsonBody({ name: folderName.trim(), parentId })), onSuccess: () => { setFolderName(''); setFolderDialog(false); void queryClient.invalidateQueries({ queryKey: ['files', parentId] }); }, onError: (e) => setError(messageOf(e)) });
  const createShareMutation = useMutation({ mutationFn: ({ file, password, expiryHours, maxDownloads }: { file: FileItem; password: string; expiryHours: string; maxDownloads: string }) => api<{ url: string; token: string }>('/shares', jsonBody({ fileId: file.id, password: password || undefined, expiresAt: expiryHours ? Date.now() + Number(expiryHours) * 3600_000 : null, maxDownloads: maxDownloads ? Number(maxDownloads) : null })), onSuccess: (result) => { setSharingFile(null); void navigator.clipboard?.writeText(result.url).catch(() => undefined); void queryClient.invalidateQueries({ queryKey: ['shares'] }); window.alert(`分享链接已创建，并尝试复制到剪贴板：\n${result.url}`); }, onError: (e) => setError(messageOf(e)) });
  const migrationMutation = useMutation({ mutationFn: ({ fileId, targetBucketId }: { fileId: string; targetBucketId: string }) => api('/transfers', jsonBody({ fileId, targetBucketId })), onSuccess: () => { setMovingFile(null); void queryClient.invalidateQueries({ queryKey: ['files'] }); void queryClient.invalidateQueries({ queryKey: ['buckets'] }); void queryClient.invalidateQueries({ queryKey: ['jobs'] }); }, onError: (e) => setError(messageOf(e)) });
  const moveParentMutation = useMutation({ mutationFn: async ({ files: items, parentId: targetParentId }: { files: FileItem[]; parentId: string | null }) => { for (const item of items) await api(`/files/${item.id}/move-parent`, { method: 'POST', body: JSON.stringify({ parentId: targetParentId }) }); }, onSuccess: () => { setMovingToFolder(null); setSelectedIds([]); setError(''); }, onSettled: () => { void queryClient.invalidateQueries({ queryKey: ['files'] }); void queryClient.invalidateQueries({ queryKey: ['folders'] }); }, onError: (e) => setError(messageOf(e)) });
  const deleteChoiceMutation = useMutation({
    mutationFn: async ({ items, mode }: { items: FileItem[]; mode: 'trash' | 'permanent' }) => {
      for (const item of items) {
        if (mode === 'trash') {
          await api(`/files/${item.id}`, { method: 'DELETE' });
          continue;
        }
        // The server's permanent-delete endpoint deliberately only accepts Trash items.
        // Move to Trash first so its recursive object cleanup and retry semantics remain in effect.
        await api(`/files/${item.id}/trash`, { method: 'POST', body: '{}' });
        try {
          await api(`/files/${item.id}/permanent`, { method: 'DELETE' });
        } catch (cause) {
          throw new Error(`“${item.name}”已移入回收站，但永久删除未完成：${messageOf(cause)} 可前往回收站重试。`);
        }
      }
    },
    onMutate: () => { setError(''); setNotice(''); },
    onSuccess: (_result, variables) => {
      setDeletingItems(null); setSelectedIds([]); setError('');
      setNotice(variables.mode === 'trash' ? `已将 ${variables.items.length} 项移入回收站。` : `已永久删除 ${variables.items.length} 项。`);
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['files'] });
      void queryClient.invalidateQueries({ queryKey: ['trash'] });
      void queryClient.invalidateQueries({ queryKey: ['buckets'] });
      void queryClient.invalidateQueries({ queryKey: ['dashboard'] });
    },
    onError: (e) => { setError(messageOf(e)); setDeletingItems(null); },
  });
  const abortMutation = useMutation({ mutationFn: (id: string) => api(`/uploads/${id}/abort`, { method: 'POST', body: '{}' }), onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ['uploads'] }); void queryClient.invalidateQueries({ queryKey: ['buckets'] }); }, onError: (e) => setError(messageOf(e)) });

  async function runUpload(file: File, existingId?: string) {
    setError('');
    let session: UploadSession;
    let uploadUrl: string | null = null;
    if (existingId) {
      session = await api<UploadSession>(`/uploads/${existingId}`);
      if (session.fingerprint !== `${file.name}:${file.size}:${file.lastModified}`) throw new Error('所选文件与该上传会话不匹配，请选择名称、大小和修改时间相同的文件。');
      if (session.strategy !== 'multipart') throw new Error('普通上传不支持断点续传，请取消旧会话后重新上传。');
      if (session.status !== 'uploading' && session.status !== 'verifying') throw new Error(`当前上传状态为 ${session.status}，无法续传；可取消会话后重新上传。`);
      setUploadProgress({ name: file.name, loaded: 0, total: file.size, status: session.status === 'verifying' ? '正在恢复提交状态…' : '正在恢复上传…' });
      if (session.status === 'verifying') {
        // A previous request may have completed R2 multipart but died before the catalog
        // commit. Ask the Worker to reconcile the remote object before listing upload parts.
        await api(`/uploads/${session.id}/complete`, { method: 'POST', body: '{}' });
        setUploadProgress(null);
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: ['files'] }), queryClient.invalidateQueries({ queryKey: ['buckets'] }),
          queryClient.invalidateQueries({ queryKey: ['dashboard'] }), queryClient.invalidateQueries({ queryKey: ['uploads'] }),
        ]);
        return;
      }
    } else {
      const response = await api<{ session: UploadSession; uploadUrl: string | null }>('/uploads', jsonBody({ name: file.name, sizeBytes: file.size, contentType: file.type || 'application/octet-stream', parentId, fingerprint: `${file.name}:${file.size}:${file.lastModified}` }));
      session = response.session;
      uploadUrl = response.uploadUrl;
      setUploadProgress({ name: file.name, loaded: 0, total: file.size, status: '正在初始化上传…' });
    }
    if (session.strategy === 'single') {
      if (!uploadUrl) throw new Error('普通上传链接已过期或不存在，请重新上传。');
      setUploadProgress({ name: file.name, loaded: 0, total: file.size, status: '正在上传…' });
      await xhrPut(uploadUrl, file, (loaded) => setUploadProgress({ name: file.name, loaded, total: file.size, status: '正在上传…' }), file.type || 'application/octet-stream');
      setUploadProgress({ name: file.name, loaded: file.size, total: file.size, status: '正在校验并提交…' });
      await api(`/uploads/${session.id}/complete`, { method: 'POST', body: '{}' });
    } else {
      const remote = await api<{ parts: Array<{ partNumber: number; etag: string; size: number }> }>(`/uploads/${session.id}/parts`);
      const completed = new Set(remote.parts.map((part) => part.partNumber));
      let confirmedBytes = remote.parts.reduce((sum, part) => sum + part.size, 0);
      setUploadProgress({ name: file.name, loaded: confirmedBytes, total: file.size, status: `已恢复 ${completed.size}/${session.partCount} 个分段` });
      const todo = Array.from({ length: session.partCount }, (_, i) => i + 1).filter((part) => !completed.has(part));
      for (let offset = 0; offset < todo.length; offset += 3) {
        // Sign only the current concurrency window so URLs do not expire while queued locally.
        const batch = todo.slice(offset, offset + 3);
        const signed = await api<{ parts: Array<{ partNumber: number; url: string }> }>('/uploads/' + session.id + '/parts/sign', jsonBody({ partNumbers: batch }));
        const activeProgress = new Map<number, number>();
        let cursor = 0;
        const worker = async () => {
          while (true) {
            const index = cursor++;
            if (index >= signed.parts.length) return;
            const part = signed.parts[index];
            const start = (part.partNumber - 1) * session.partSize;
            const end = Math.min(file.size, start + session.partSize);
            const blob = file.slice(start, end);
            await xhrPut(part.url, blob, (loaded) => {
              activeProgress.set(part.partNumber, loaded);
              const active = Array.from(activeProgress.values()).reduce((sum, n) => sum + n, 0);
              setUploadProgress({ name: file.name, loaded: Math.min(file.size, confirmedBytes + active), total: file.size, status: `上传分段 ${completed.size + activeProgress.size}/${session.partCount}` });
            });
            activeProgress.delete(part.partNumber);
            completed.add(part.partNumber);
            confirmedBytes += blob.size;
            setUploadProgress({ name: file.name, loaded: Math.min(file.size, confirmedBytes), total: file.size, status: `已上传 ${completed.size}/${session.partCount} 个分段` });
          }
        };
        await Promise.all([worker(), worker(), worker()]);
      }
      setUploadProgress({ name: file.name, loaded: file.size, total: file.size, status: '正在校验并提交…' });
      await api(`/uploads/${session.id}/complete`, { method: 'POST', body: '{}' });
    }
    setUploadProgress(null);
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['files'] }), queryClient.invalidateQueries({ queryKey: ['buckets'] }),
      queryClient.invalidateQueries({ queryKey: ['dashboard'] }), queryClient.invalidateQueries({ queryKey: ['uploads'] }),
    ]);
  }

  async function onFilesSelected(filesSelected: FileList | null, existingId?: string) {
    if (!filesSelected?.length || uploadLock.current) return;
    const batch = Array.from(filesSelected);
    uploadLock.current = true; setUploadBusy(true); setNotice('');
    try {
      for (const file of batch) await runUpload(file, existingId);
      setNotice(`已上传 ${batch.length} 个文件。`);
    } catch (e) { setError(messageOf(e)); setUploadProgress(null); }
    finally {
      uploadLock.current = false; setUploadBusy(false); setResumeId(null);
      if (fileInput.current) fileInput.current.value = '';
      if (resumeInput.current) resumeInput.current.value = '';
    }
  }

  async function doDownload(file: FileItem) {
    try { const result = await api<{ url: string }>(`/files/${file.id}/download-url`, { method: 'POST', body: '{}' }); window.location.assign(result.url); }
    catch (e) { setError(messageOf(e)); }
  }

  function fileActions(file: FileItem) {
    return <div className="row-actions">{!file.isFolder && <><button className="icon-button" title="查看详情" aria-label={`查看 ${file.name} 的详情`} onClick={() => setDetailsFile(file)}><Eye size={16} /></button><button className="icon-button" title="下载" disabled={file.status !== 'ready'} onClick={() => void doDownload(file)}><ArrowDownToLine size={16} /></button><button className="icon-button" title="分享" disabled={file.status !== 'ready'} onClick={() => setSharingFile(file)}><Share2 size={16} /></button><button className="icon-button" title="跨账号迁移" disabled={file.status !== 'ready'} onClick={() => setMovingFile(file)}><ArrowRightLeft size={16} /></button></>}<button className="icon-button" title="移动到文件夹" disabled={file.status !== 'ready'} onClick={() => setMovingToFolder([file])}><Move size={16} /></button><button className="icon-button danger-hover" title="删除选项" aria-label={`删除 ${file.name}`} disabled={file.status !== 'ready'} onClick={() => setDeletingItems([file])}><Trash2 size={16} /></button></div>;
  }

  return <div className="files-workspace">
    <PageHeading eyebrow="A HOME FOR ALL YOUR FILES" title="我的文件" subtitle="收藏每一份重要，让查找与分享更简单。" actions={<><button className="button secondary" onClick={() => setFolderDialog(true)}><FolderPlus size={16} />新建文件夹</button><button className="button primary" disabled={uploadBusy} onClick={() => fileInput.current?.click()}>{uploadBusy ? <LoaderCircle className="spin" size={16} /> : <UploadCloud size={16} />}{uploadBusy ? '正在上传…' : '上传文件'}</button><input ref={fileInput} className="visually-hidden" aria-label="选择上传文件" type="file" multiple disabled={uploadBusy} onChange={(e) => void onFilesSelected(e.target.files)} /><input ref={resumeInput} className="visually-hidden" aria-label="选择续传文件" type="file" disabled={uploadBusy} onChange={(e) => void onFilesSelected(e.target.files, resumeId ?? undefined)} /></>} />
    {error && <ErrorBanner message={error} />}
    {notice && <div className="success-inline file-success-notice"><CheckCircle2 size={15} /><span>{notice}</span><button type="button" className="icon-button" title="关闭提示" onClick={() => setNotice('')}><X size={14} /></button></div>}
    <div className="file-type-grid">{([{ id: 'image', icon: FileImage, label: '图片', caption: '留住每一个瞬间' }, { id: 'document', icon: FileText, label: '文档', caption: '想法与记录的归处' }, { id: 'video', icon: FileVideo, label: '视频', caption: '让精彩随时重现' }, { id: 'audio', icon: FileAudio, label: '音频', caption: '收藏喜欢的声音' }] as const).map(({ id, icon: Icon, label, caption }) => <button key={id} className={`file-type-card ${id} ${category === id ? 'active' : ''}`} aria-pressed={category === id} onClick={() => setCategory(category === id ? 'all' : id)}><div className={`file-icon ${id}`}><Icon size={24} strokeWidth={1.6} /></div><div><strong>{label}<span>{files.data ? categoryCounts[id] : '—'}</span></strong><small>{caption}</small></div><ChevronRight size={16} /></button>)}</div>
    <div className="file-toolbar"><div className="breadcrumbs file-crumbs"><Folder size={17} /><button className="crumb-button" onClick={() => setCrumbs([{ id: null, name: '全部文件' }])}>全部文件</button>{crumbs.slice(1).map((crumb, i) => <span key={crumb.id ?? 'root'} className="crumb-piece"><ChevronRight size={14} /><button className="crumb-button" onClick={() => setCrumbs(crumbs.slice(0, i + 2))}>{crumb.name}</button></span>)}</div><div className="search-box"><Search size={17} /><input ref={searchInput} aria-label="搜索当前目录" placeholder="搜索当前目录…" value={search} onChange={(e) => setSearch(e.target.value)} />{search ? <button className="icon-button" aria-label="清空搜索" onClick={() => setSearch('')}><X size={14} /></button> : <kbd>/</kbd>}</div></div>
    <div className="file-category-bar" role="group" aria-label="按文件类型筛选">
      <div className="file-category-options">{FILE_CATEGORIES.map((item) => <button key={item.id} type="button" className={`file-category-chip ${category === item.id ? 'active' : ''}`} aria-pressed={category === item.id} onClick={() => setCategory(item.id)}><span>{item.label}</span><small>{categoryCounts[item.id]}</small></button>)}</div>
      <span className="file-category-hint">{filtered.length} 个项目</span>
    </div>
    {selectedIds.length > 0 && <div className="bulk-toolbar"><span>已选择 <strong>{selectedIds.length}</strong> 项</span><button className="button secondary small" onClick={() => { const chosen = filtered.filter((file) => selectedIds.includes(file.id)); setMovingToFolder(chosen); }}><Move size={14} />移动到文件夹</button><button className="button danger small" onClick={() => { const chosen = filtered.filter((file) => selectedIds.includes(file.id)); if (chosen.length) setDeletingItems(chosen); }} disabled={deleteChoiceMutation.isPending}><Trash2 size={14} />删除所选</button><button className="button ghost small" onClick={() => setSelectedIds([])}>取消选择</button></div>}
    {uploadProgress && <div className="upload-progress-panel"><div className="upload-progress-icon"><UploadCloud size={18} /></div><div className="upload-progress-body"><div className="upload-progress-top"><strong>{uploadProgress.name}</strong><span>{uploadProgress.status}</span></div><div className="progress-track"><span style={{ width: `${percent(uploadProgress.loaded, uploadProgress.total)}%` }} /></div><div className="upload-progress-bottom"><span>{formatBytes(uploadProgress.loaded)} / {formatBytes(uploadProgress.total)}</span><span>{Math.round(percent(uploadProgress.loaded, uploadProgress.total))}%</span></div></div></div>}
    {(uploads.data ?? []).filter((upload) => upload.parentId === parentId && !['complete', 'aborted'].includes(upload.status)).length > 0 && <div className="pending-upload-list">{(uploads.data ?? []).filter((upload) => upload.parentId === parentId && !['complete', 'aborted'].includes(upload.status)).map((upload) => <div className="pending-upload" key={upload.id}><div className="pending-upload-icon"><File size={16} /></div><div className="pending-upload-meta"><strong>{upload.name}</strong><span>{formatBytes(upload.sizeBytes)} · {upload.strategy === 'multipart' ? '支持断点续传' : '普通上传'} · {upload.status}</span></div><div className="pending-actions">{upload.strategy === 'multipart' && ['uploading', 'verifying'].includes(upload.status) && <button className="button secondary small" onClick={() => { setResumeId(upload.id); resumeInput.current?.click(); }}>{upload.status === 'verifying' ? '恢复提交' : '选择文件续传'}</button>}<button className="icon-button danger-hover" title="取消上传" onClick={() => abortMutation.mutate(upload.id)}><X size={16} /></button></div></div>)}</div>}
    <section className="panel file-panel">
      <div className="panel-heading"><div><div className="panel-title">{crumbs[crumbs.length - 1].name}<span className="count-chip">{filtered.length}</span></div><div className="panel-subtitle">让每一份文件，都有迹可循</div></div><div className="file-view-controls"><select aria-label="文件排序方式" value={sort} onChange={(event) => setSort(event.target.value as FileSort)}><option value="updated">最近更新</option><option value="name">名称 A–Z</option><option value="size">大小优先</option></select><div className="view-switch" role="group" aria-label="文件视图"><button className={view === 'list' ? 'active' : ''} aria-label="列表视图" aria-pressed={view === 'list'} onClick={() => setView('list')}><List size={17} /></button><button className={view === 'grid' ? 'active' : ''} aria-label="网格视图" aria-pressed={view === 'grid'} onClick={() => setView('grid')}><LayoutGrid size={16} /></button></div><RefreshButton label="刷新文件" compact onRefresh={() => ensureQueriesRefreshed([files.refetch(), uploads.refetch(), folders.refetch()])} /></div></div>
      {files.isLoading ? <LoadingLine /> : files.isError ? <ErrorBanner message={messageOf(files.error)} /> : !filtered.length ? <EmptyState icon={search ? Search : category === 'all' ? Folder : File} title={search ? '没有匹配的文件' : category !== 'all' ? `没有${FILE_CATEGORIES.find((item) => item.id === category)?.label ?? ''}项目` : '为这个空间，添加第一份珍藏'} description={search ? '换个关键词试试，或清空搜索条件。' : category !== 'all' ? '当前目录暂无此类文件，试试其他分类。' : '上传文件，或新建文件夹，开始整理你的云端空间。'} action={!search && category === 'all' ? <button className="button primary small" disabled={uploadBusy} onClick={() => fileInput.current?.click()}><UploadCloud size={15} />上传第一个文件</button> : <button className="button secondary small" onClick={() => { setSearch(''); setCategory('all'); }}>查看全部文件</button>} /> : <FileCollection files={filtered} buckets={buckets.data ?? []} view={view} selectedIds={selectedIds} onSelection={setSelectedIds} onOpen={(file) => file.isFolder ? setCrumbs([...crumbs, { id: file.id, name: file.name }]) : setPreviewFile(file)} renderActions={fileActions} />}
      {filtered.length > 0 && <div className="file-list-footer"><span>{selectedIds.length ? `已选择 ${selectedIds.length} 项` : `共 ${filtered.length} 个项目`}</span><span><ShieldCheck size={13} />文件存储于你的 R2 空间</span></div>}
    </section>
    {folderDialog && <Modal title="新建文件夹" onClose={() => setFolderDialog(false)}><form className="stack-form" onSubmit={(e) => { e.preventDefault(); folderMutation.mutate(); }}><label>文件夹名称<input autoFocus value={folderName} onChange={(e) => setFolderName(e.target.value)} maxLength={255} required /></label><div className="modal-actions"><button type="button" className="button secondary" onClick={() => setFolderDialog(false)}>取消</button><button className="button primary" disabled={folderMutation.isPending || !folderName.trim()}>{folderMutation.isPending ? '创建中…' : '创建文件夹'}</button></div>{folderMutation.error && <ErrorBanner message={messageOf(folderMutation.error)} />}</form></Modal>}
    {deletingItems && <Modal title={deletingItems.length === 1 ? '删除项目' : '删除所选项目'} onClose={() => { if (!deleteChoiceMutation.isPending) setDeletingItems(null); }}>
      <div className="delete-choice-dialog">
        <div className="delete-choice-summary"><div className="file-icon"><Trash2 size={18} /></div><div><strong>{deletingItems.length === 1 ? deletingItems[0].name : `已选择 ${deletingItems.length} 个项目`}</strong><span>{deletingItems.length === 1 && deletingItems[0].isFolder ? '删除文件夹时会同时处理其中的子项目。' : '请选择删除方式。'}</span></div></div>
        <div className="delete-choice-warning"><AlertCircle size={16} /><span><strong>永久删除不可撤销。</strong> 这会尝试删除 R2 中的实际对象；如果清理失败，项目会保留在回收站，可重试。</span></div>
        <div className="delete-choice-actions"><button type="button" className="button secondary" onClick={() => setDeletingItems(null)} disabled={deleteChoiceMutation.isPending}>取消</button><button type="button" className="button secondary" onClick={() => deleteChoiceMutation.mutate({ items: deletingItems, mode: 'trash' })} disabled={deleteChoiceMutation.isPending}><Trash2 size={14} />移入回收站</button><button type="button" className="button danger" onClick={() => deleteChoiceMutation.mutate({ items: deletingItems, mode: 'permanent' })} disabled={deleteChoiceMutation.isPending}>{deleteChoiceMutation.isPending ? <LoaderCircle className="spin" size={14} /> : <Trash size={14} />}{deleteChoiceMutation.isPending ? '处理中…' : '永久删除'}</button></div>
      </div>
    </Modal>}
    {movingToFolder && <MoveToFolderDialog files={movingToFolder} folders={folders.data ?? []} onClose={() => setMovingToFolder(null)} busy={moveParentMutation.isPending} error={moveParentMutation.error ? messageOf(moveParentMutation.error) : ''} onSubmit={(targetParentId) => moveParentMutation.mutate({ files: movingToFolder, parentId: targetParentId })} />}
    {detailsFile && <FileDetailsDialog file={detailsFile} buckets={buckets.data ?? []} onClose={() => setDetailsFile(null)} onMove={() => { setMovingToFolder([detailsFile]); setDetailsFile(null); }} onDownload={() => void doDownload(detailsFile)} />}
    {previewFile && <FilePreviewDialog file={previewFile} files={filtered} onNavigate={setPreviewFile} onClose={() => setPreviewFile(null)} onDownload={() => void doDownload(previewFile)} />}
    {movingFile && <MigrationDialog file={movingFile} buckets={buckets.data ?? []} onClose={() => setMovingFile(null)} onSubmit={(targetBucketId) => migrationMutation.mutate({ fileId: movingFile.id, targetBucketId })} busy={migrationMutation.isPending} error={migrationMutation.error ? messageOf(migrationMutation.error) : ''} />}
    {sharingFile && <ShareDialog file={sharingFile} onClose={() => setSharingFile(null)} onSubmit={(values) => createShareMutation.mutate({ file: sharingFile, ...values })} busy={createShareMutation.isPending} error={createShareMutation.error ? messageOf(createShareMutation.error) : ''} />}
  </div>;
}

function FileCollection({ files, buckets, view, selectedIds, onSelection, onOpen, renderActions }: {
  files: FileItem[]; buckets: BucketSummary[]; view: FileView; selectedIds: string[];
  onSelection: (ids: string[]) => void; onOpen: (file: FileItem) => void; renderActions: (file: FileItem) => ReactNode;
}) {
  const allSelected = files.every((file) => selectedIds.includes(file.id));
  const allCheckbox = useRef<HTMLInputElement>(null);
  useEffect(() => { if (allCheckbox.current) allCheckbox.current.indeterminate = !allSelected && files.some((file) => selectedIds.includes(file.id)); }, [allSelected, files, selectedIds, view]);
  const selectAll = <input ref={allCheckbox} type="checkbox" aria-label="选择当前筛选的全部文件" checked={allSelected} onChange={(event) => onSelection(event.target.checked ? Array.from(new Set([...selectedIds, ...files.map((file) => file.id)])) : selectedIds.filter((id) => !files.some((file) => file.id === id)))} />;
  const selectFile = (file: FileItem) => <input type="checkbox" aria-label={`选择 ${file.name}`} checked={selectedIds.includes(file.id)} onChange={(event) => onSelection(event.target.checked ? [...selectedIds, file.id] : selectedIds.filter((id) => id !== file.id))} />;
  const icon = (file: FileItem) => <div className={`file-icon ${file.isFolder ? 'folder' : getFileKind(file.name)}`}>{file.isFolder ? <Folder size={20} /> : getFileIcon(file.name)}</div>;

  if (view === 'grid') return <><div className="grid-selection"><label>{selectAll}选择全部</label><span>点击文件预览，点击文件夹进入</span></div><div className="file-card-grid">{files.map((file) => <article className={`file-card ${selectedIds.includes(file.id) ? 'selected' : ''}`} key={file.id}>
    <div className="file-card-top">{selectFile(file)}{file.status !== 'ready' && <Pill tone="warning">{file.status}</Pill>}</div>
    <button className="file-card-open" title={file.name} onClick={() => onOpen(file)}>{icon(file)}<strong>{file.name}</strong><span>{file.isFolder ? '文件夹' : formatBytes(file.sizeBytes)}<i>·</i>{new Date(file.updatedAt).toLocaleDateString()}</span></button>
    <div className="file-card-location">{file.isFolder ? <span className="muted">统一文件空间</span> : <BucketName bucketId={file.bucketId} buckets={buckets} />}</div>
    {renderActions(file)}
  </article>)}</div></>;

  return <div className="table-scroll"><table className="data-table files-table"><thead><tr><th className="select-col">{selectAll}</th><th>文件名称</th><th>存储位置</th><th>文件大小</th><th>最近更新</th><th className="actions-col">操作</th></tr></thead><tbody>{files.map((file) => <tr key={file.id} className={selectedIds.includes(file.id) ? 'selected-row' : ''}><td className="select-col">{selectFile(file)}</td><td><div className="file-name-cell">{icon(file)}<button className={`file-name ${file.isFolder ? 'folder-name' : ''}`} title={file.name} onClick={() => onOpen(file)}>{file.name}</button>{file.status !== 'ready' && <Pill tone="warning">{file.status}</Pill>}</div></td><td>{file.isFolder ? <span className="muted">—</span> : <BucketName bucketId={file.bucketId} buckets={buckets} />}</td><td className="tabular">{file.isFolder ? '—' : formatBytes(file.sizeBytes)}</td><td className="muted">{new Date(file.updatedAt).toLocaleDateString()}</td><td>{renderActions(file)}</td></tr>)}</tbody></table></div>;
}
function getFileKind(name: string): string {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'avif', 'bmp', 'tif', 'tiff', 'heic'].includes(ext)) return 'image';
  if (['mp4', 'm4v', 'mov', 'webm', 'ogv', 'mkv', 'avi', 'mpeg', 'mpg', '3gp'].includes(ext)) return 'video';
  if (['mp3', 'wav', 'ogg', 'oga', 'm4a', 'aac', 'flac', 'opus', 'wma'].includes(ext)) return 'audio';
  if (['zip', '7z', 'rar', 'gz', 'tar', 'bz2', 'xz', 'tgz'].includes(ext)) return 'archive';
  if (['txt', 'md', 'pdf', 'doc', 'docx', 'odt', 'rtf', 'csv', 'tsv', 'json', 'xml', 'yaml', 'yml', 'log', 'xls', 'xlsx', 'ods', 'ppt', 'pptx', 'odp'].includes(ext)) return 'document';
  return 'file';
}
function getFileCategory(file: FileItem): Exclude<FileCategory, 'all'> {
  if (file.isFolder) return 'folder';
  const contentType = (file.contentType ?? '').toLowerCase();
  if (contentType.startsWith('image/')) return 'image';
  if (contentType.startsWith('video/')) return 'video';
  if (contentType.startsWith('audio/')) return 'audio';
  if (contentType.startsWith('text/') || contentType === 'application/pdf' || /spreadsheet|wordprocessing|presentation|msword|ms-excel|ms-powerpoint|json|xml/.test(contentType)) return 'document';
  const kind = getFileKind(file.name);
  return kind === 'file' ? 'other' : kind as Exclude<FileCategory, 'all' | 'folder'>;
}
function getFileIcon(name: string) {
  const kind = getFileKind(name);
  if (kind === 'image') return <FileImage size={17} />;
  if (kind === 'video') return <FileVideo size={17} />;
  if (kind === 'audio') return <FileAudio size={17} />;
  if (kind === 'archive') return <FileArchive size={17} />;
  if (kind === 'document') return <FileText size={17} />;
  return <File size={17} />;
}
function BucketName({ bucketId, buckets }: { bucketId: string | null; buckets: BucketSummary[] }) {
  const bucket = buckets.find((item) => item.id === bucketId);
  return bucket ? <span className="storage-location"><Database size={13} />{bucket.name}</span> : <span className="muted">未知桶</span>;
}

function folderPath(folder: FileItem, allFolders: FileItem[]): string {
  const names = [folder.name];
  let parentId = folder.parentId;
  let guard = 0;
  while (parentId && guard++ < 30) {
    const parent = allFolders.find((item) => item.id === parentId);
    if (!parent) break;
    names.unshift(parent.name); parentId = parent.parentId;
  }
  return `/${names.join('/')}`;
}

function MoveToFolderDialog({ files, folders, onClose, onSubmit, busy, error }: { files: FileItem[]; folders: FileItem[]; onClose: () => void; onSubmit: (parentId: string | null) => void; busy: boolean; error: string }) {
  const [parentId, setParentId] = useState('');
  return <Modal title={files.length > 1 ? `移动 ${files.length} 个项目` : '移动到文件夹'} onClose={onClose}>
    <div className="migration-summary"><div className="file-icon folder"><Move size={18} /></div><div><strong>{files.length === 1 ? files[0].name : `${files.length} 个已选项目`}</strong><span>只调整云盘目录位置，不会移动 R2 中的实际对象。</span></div></div>
    <label className="field-label">目标文件夹<select value={parentId} onChange={(e) => setParentId(e.target.value)}><option value="">根目录（全部文件）</option>{folders.map((folder) => <option key={folder.id} value={folder.id}>{folderPath(folder, folders)}</option>)}</select></label>
    {error && <ErrorBanner message={error} />}
    <div className="modal-actions"><button className="button secondary" onClick={onClose}>取消</button><button className="button primary" disabled={busy} onClick={() => onSubmit(parentId || null)}>{busy ? '移动中…' : '确认移动'}</button></div>
  </Modal>;
}

function FilePreviewDialog({ file, files, onNavigate, onClose, onDownload }: { file: FileItem; files: FileItem[]; onNavigate: (file: FileItem) => void; onClose: () => void; onDownload: () => void }) {
  const kind = getPreviewKind(file);
  const isMedia = kind === 'image' || kind === 'video' || kind === 'audio';
  // Keep the current folder's search, category and sort order when browsing media.
  const sequence = useMemo(() => isMedia ? files.filter((item) => !item.isFolder && item.status === 'ready' && getPreviewKind(item) === kind) : [], [files, kind, isMedia]);
  const index = sequence.findIndex((item) => item.id === file.id);
  const previous = index > 0 ? sequence[index - 1] : undefined;
  const next = index >= 0 ? sequence[index + 1] : undefined;

  return <Modal title={file.name} onClose={onClose} className="file-preview-modal">
    <FilePreview key={`${file.id}:${file.updatedAt}`} file={file} onDownload={onDownload} />
    {isMedia && index >= 0 && <div className="media-navigation" role="group" aria-label="切换预览文件">
      <button type="button" className="button secondary small" disabled={!previous} title={previous?.name ?? '已经是第一个'} onClick={() => { if (previous) onNavigate(previous); }}><ChevronLeft size={17} />上一个</button>
      <span className="media-position" role="status">{index + 1} / {sequence.length}</span>
      <button type="button" className="button secondary small" disabled={!next} title={next?.name ?? '已经是最后一个'} onClick={() => { if (next) onNavigate(next); }}>下一个<ChevronRight size={17} /></button>
    </div>}
  </Modal>;
}

function FileDetailsDialog({ file, buckets, onClose, onMove, onDownload }: { file: FileItem; buckets: BucketSummary[]; onClose: () => void; onMove: () => void; onDownload: () => void }) {
  const category = getFileCategory(file);
  const typeLabel = FILE_CATEGORIES.find((item) => item.id === category)?.label ?? '其他';
  const contentType = previewContentType(file);
  return <Modal title="文件详细信息" onClose={onClose} wide>
    <div className="file-details-heading"><div className={`file-icon ${file.isFolder ? 'folder' : getFileKind(file.name)}`}>{file.isFolder ? <Folder size={21} /> : getFileIcon(file.name)}</div><div><h3>{file.name}</h3><p>{file.isFolder ? '文件夹' : contentType} · {file.isFolder ? '—' : formatBytes(file.sizeBytes)}</p></div></div>
    <dl className="file-detail-grid"><div><dt>项目类型</dt><dd>{typeLabel}</dd></div><div><dt>大小</dt><dd>{file.isFolder ? '—' : formatBytes(file.sizeBytes)}</dd></div><div><dt>存储桶</dt><dd>{file.isFolder ? '—' : buckets.find((bucket) => bucket.id === file.bucketId)?.name ?? '未知桶'}</dd></div><div><dt>创建时间</dt><dd>{dateTime(file.createdAt)}</dd></div><div><dt>修改时间</dt><dd>{dateTime(file.updatedAt)}</dd></div><div><dt>ETag</dt><dd>{file.etag || '无'}</dd></div><div className="detail-wide"><dt>校验值</dt><dd>{file.checksum || '无'}</dd></div><div className="detail-wide"><dt>项目 ID</dt><dd><code>{file.id}</code></dd></div></dl>
    <div className="modal-actions"><button className="button secondary" onClick={onClose}>关闭</button>{!file.isFolder && <button className="button secondary" onClick={onDownload}><ArrowDownToLine size={15} />下载</button>}<button className="button primary" onClick={onMove}><Move size={15} />移动到文件夹</button></div>
  </Modal>;
}

function MigrationDialog({ file, buckets, onClose, onSubmit, busy, error }: { file: FileItem; buckets: BucketSummary[]; onClose: () => void; onSubmit: (bucketId: string) => void; busy: boolean; error: string }) {
  const [targetId, setTargetId] = useState(buckets.find((bucket) => bucket.id !== file.bucketId && bucket.enabled && bucket.availableBytes >= file.sizeBytes)?.id ?? '');
  const targets = buckets.filter((bucket) => bucket.id !== file.bucketId && bucket.enabled && bucket.availableBytes >= file.sizeBytes);
  return <Modal title="跨账号迁移" onClose={onClose}><div className="migration-summary"><div className="file-icon file"><File size={18} /></div><div><strong>{file.name}</strong><span>{formatBytes(file.sizeBytes)} · 源位置：{buckets.find((b) => b.id === file.bucketId)?.name ?? '未知桶'}</span></div></div><div className="notice warning-notice"><ShieldCheck size={17} /><span>迁移会先复制并校验目标对象，再切换文件索引，最后清理源对象。大文件会通过持久化任务分批执行。</span></div>{!targets.length ? <ErrorBanner message="没有其他启用且容量足够的目标桶。请先连接账号或调整目标桶配额。" /> : <label className="field-label">目标存储桶<select value={targetId} onChange={(e) => setTargetId(e.target.value)}>{targets.map((bucket) => <option value={bucket.id} key={bucket.id}>{bucket.accountName} / {bucket.name}（可用 {formatBytes(bucket.availableBytes)}）</option>)}</select></label>}{error && <ErrorBanner message={error} />}<div className="modal-actions"><button className="button secondary" onClick={onClose}>取消</button><button className="button primary" disabled={busy || !targetId || !targets.length} onClick={() => onSubmit(targetId)}>{busy ? '正在创建任务…' : '开始迁移'}</button></div></Modal>;
}
function ShareDialog({ file, onClose, onSubmit, busy, error }: { file: FileItem; onClose: () => void; onSubmit: (value: { password: string; expiryHours: string; maxDownloads: string }) => void; busy: boolean; error: string }) {
  const [password, setPassword] = useState('');
  const [expiryHours, setExpiryHours] = useState('168');
  const [maxDownloads, setMaxDownloads] = useState('');
  return <Modal title="创建分享链接" onClose={onClose}><div className="migration-summary"><div className="file-icon file"><Share2 size={18} /></div><div><strong>{file.name}</strong><span>{formatBytes(file.sizeBytes)}</span></div></div><form className="stack-form" onSubmit={(e) => { e.preventDefault(); onSubmit({ password, expiryHours, maxDownloads }); }}><label>提取密码（可选）<input value={password} onChange={(e) => setPassword(e.target.value)} placeholder="留空表示无需密码" maxLength={128} /></label><label>有效期<select value={expiryHours} onChange={(e) => setExpiryHours(e.target.value)}><option value="24">24 小时</option><option value="168">7 天</option><option value="720">30 天</option><option value="">永不过期</option></select></label><label>最大下载次数（可选）<input type="number" value={maxDownloads} onChange={(e) => setMaxDownloads(e.target.value)} min={1} max={1000000} placeholder="不限制" /></label>{error && <ErrorBanner message={error} />}<div className="modal-actions"><button type="button" className="button secondary" onClick={onClose}>取消</button><button className="button primary" disabled={busy}>{busy ? '创建中…' : '创建并复制链接'}</button></div></form></Modal>;
}

function AccountsPage() {
  const queryClient = useQueryClient();
  const accounts = useQuery({ queryKey: ['accounts'], queryFn: () => api<AccountSummary[]>('/accounts') });
  const buckets = useQuery({ queryKey: ['buckets'], queryFn: () => api<BucketSummary[]>('/buckets') });
  const accountIdsKey = (accounts.data ?? []).map((account) => account.id).join(',');
  const accountUsages = useQuery({
    queryKey: ['account-usage', accountIdsKey],
    queryFn: async () => Object.fromEntries(await Promise.all((accounts.data ?? []).map(async (account) => [account.id, await api<R2UsageView>(`/accounts/${account.id}/usage`)] as const))),
    enabled: accounts.data !== undefined && (accounts.data?.length ?? 0) > 0,
    refetchInterval: 5 * 60_000,
  });
  const [usageAccountId, setUsageAccountId] = useState('');
  const [analyticsToken, setAnalyticsToken] = useState('');
  const [usageCycleDay, setUsageCycleDay] = useState('1');
  const usageAccount = accounts.data?.find((account) => account.id === usageAccountId) ?? null;
  const selectedUsage = accountUsages.data?.[usageAccountId];
  const usageProtectionMutation = useMutation({
    mutationFn: () => api<{ ok: boolean; tokenConfigured: boolean; cycleDay: number; locked?: boolean; snapshot?: R2UsageSnapshotView }>(`/accounts/${usageAccountId}/usage-protection`, jsonBody({ token: analyticsToken.trim() || undefined, cycleDay: Number(usageCycleDay) })),
    onSuccess: (result) => { setAnalyticsToken(''); setUsageCycleDay(String(result.cycleDay)); void queryClient.invalidateQueries({ queryKey: ['accounts'] }); void queryClient.invalidateQueries({ queryKey: ['account-usage'] }); window.alert(result.tokenConfigured ? `用量保护已启用。周期起始日：每月 ${result.cycleDay} 日 UTC；${result.locked ? '当前用量已达到保护线，R2 操作将被拦截。' : '已获取当前周期用量。'}` : '用量保护未启用，因为没有配置 Analytics Token。'); },
    onError: (e) => window.alert(`保存用量保护失败：${messageOf(e)}`),
  });
  const usageRefreshMutation = useMutation({
    mutationFn: (id: string) => api<R2UsageView>(`/accounts/${id}/usage/refresh`, { method: 'POST', body: '{}' }),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ['account-usage'] }); },
    onError: (e) => window.alert(`刷新 R2 用量失败：${messageOf(e)}`),
  });
  const disableUsageProtectionMutation = useMutation({
    mutationFn: () => api(`/accounts/${usageAccountId}/usage-protection`, jsonBody({ enabled: false, cycleDay: Number(usageCycleDay) })),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ['accounts'] }); void queryClient.invalidateQueries({ queryKey: ['account-usage'] }); setAnalyticsToken(''); window.alert('用量保护已关闭。该账号不会再根据本系统的月度用量自动拦截操作。'); },
    onError: (e) => window.alert(`关闭用量保护失败：${messageOf(e)}`),
  });
  const [showConnect, setShowConnect] = useState(false);
  const [bucketPickerOnly, setBucketPickerOnly] = useState(false);
  const [accountId, setAccountId] = useState('');
  const [accountName, setAccountName] = useState('');
  const [accessKeyId, setAccessKeyId] = useState('');
  const [secretAccessKey, setSecretAccessKey] = useState('');
  const [connectAnalyticsToken, setConnectAnalyticsToken] = useState('');
  const [connectUsageCycleDay, setConnectUsageCycleDay] = useState('1');
  const [providerBuckets, setProviderBuckets] = useState<ProviderBucket[]>([]);
  const [attachedAccountId, setAttachedAccountId] = useState('');
  const [bucketName, setBucketName] = useState('');
  const [newBucketName, setNewBucketName] = useState('');
  const [bucketCreatedNotice, setBucketCreatedNotice] = useState('');
  const [attachNotice, setAttachNotice] = useState('');
  const [quotaGb, setQuotaGb] = useState('10');
  const [error, setError] = useState('');
  const connectMutation = useMutation({ mutationFn: () => api<{ account: AccountSummary; providerBuckets: ProviderBucket[] }>('/accounts', jsonBody({ name: accountName, accountId, accessKeyId, secretAccessKey, analyticsToken: connectAnalyticsToken.trim() || undefined, usageCycleDay: Number(connectUsageCycleDay) })), onSuccess: (response) => { setAttachedAccountId(response.account.id); setProviderBuckets(response.providerBuckets); setBucketName(''); setBucketPickerOnly(true); setAccountId(''); setAccessKeyId(''); setSecretAccessKey(''); setConnectAnalyticsToken(''); setConnectUsageCycleDay('1'); setAccountName(response.account.name); setError(''); void queryClient.invalidateQueries({ queryKey: ['accounts'] }); void queryClient.invalidateQueries({ queryKey: ['account-usage'] }); }, onError: (e) => setError(messageOf(e)) });
  const remoteBucketsMutation = useMutation({ mutationFn: async (id: string) => ({ id, ...(await api<{ buckets: ProviderBucket[] }>(`/accounts/${id}/remote-buckets`)) }), onSuccess: (response) => { setAttachedAccountId(response.id); setProviderBuckets(response.buckets); setBucketName(''); setNewBucketName(''); setBucketCreatedNotice(''); setBucketPickerOnly(true); setAttachNotice(''); setError(''); setShowConnect(true); }, onError: (e) => { setError(messageOf(e)); window.alert(`读取 R2 存储桶失败：${messageOf(e)}`); } });
  const attachMutation = useMutation({ mutationFn: () => api<{ corsConfigured?: boolean; corsOrigin?: string; corsError?: string }>('/buckets', jsonBody({ accountId: attachedAccountId, name: bucketName, quotaBytes: Math.round(Number(quotaGb) * 1024 ** 3) })), onSuccess: (response) => { setBucketName(''); setBucketCreatedNotice(''); setAttachNotice(response.corsConfigured ? `桶已挂载，并已自动配置 CORS（${response.corsOrigin}）。` : `桶已挂载，但自动配置 CORS 未成功：${response.corsError ?? '未知错误'}。挂载完成后可在“已挂载存储桶”列表点击盾牌图标重试。`); setError(''); void queryClient.invalidateQueries({ queryKey: ['buckets'] }); void queryClient.invalidateQueries({ queryKey: ['dashboard'] }); void queryClient.invalidateQueries({ queryKey: ['accounts'] }); }, onError: (e) => setError(messageOf(e)) });
  const createRemoteBucketMutation = useMutation({ mutationFn: ({ accountId, name }: { accountId: string; name: string }) => api<{ bucket: ProviderBucket; buckets: ProviderBucket[]; corsConfigured?: boolean; corsOrigin?: string; corsError?: string }>(`/accounts/${accountId}/remote-buckets`, { method: 'POST', body: JSON.stringify({ name }) }), onSuccess: (response) => { setProviderBuckets(response.buckets); setBucketName(response.bucket.name); setNewBucketName(''); const corsNotice = response.corsConfigured ? `已自动配置 CORS（${response.corsOrigin}）。` : `自动配置 CORS 未成功：${response.corsError ?? '未知错误'}。挂载后可在桶列表点击盾牌图标重试。`; setBucketCreatedNotice(`已创建桶“${response.bucket.name}”，${corsNotice}已自动选中；设置管理配额后，点击“挂载所选桶”。`); setAttachNotice(''); setError(''); }, onError: (e) => setError(messageOf(e)) });
  const corsMutation = useMutation({ mutationFn: (bucket: BucketSummary) => api<{ ok: boolean; bucketName: string; origin: string; changed: boolean }>(`/buckets/${bucket.id}/cors`, { method: 'POST', body: '{}' }), onSuccess: (result) => { setError(''); window.alert(result.changed ? `已为存储桶“${result.bucketName}”自动配置 CORS。\n允许来源：${result.origin}` : `存储桶“${result.bucketName}”的 CORS 已符合要求，无需修改。\n允许来源：${result.origin}`); }, onError: (e) => { setError(messageOf(e)); window.alert(`自动配置 CORS 失败：${messageOf(e)}`); } });
  const testMutation = useMutation({ mutationFn: (id: string) => api(`/accounts/${id}/test`, { method: 'POST', body: '{}' }), onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ['accounts'] }); window.alert('R2 API 连接测试成功，账号状态已刷新。'); }, onError: (e) => setError(messageOf(e)) });
  const deleteAccountMutation = useMutation({ mutationFn: (id: string) => api(`/accounts/${id}`, { method: 'DELETE' }), onSuccess: () => { setError(''); void queryClient.invalidateQueries({ queryKey: ['accounts'] }); void queryClient.invalidateQueries({ queryKey: ['dashboard'] }); }, onError: (e) => { setError(messageOf(e)); window.alert(`删除账号失败：${messageOf(e)}`); } });
  const detachMutation = useMutation({ mutationFn: (id: string) => api(`/buckets/${id}`, { method: 'DELETE' }), onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ['buckets'] }); void queryClient.invalidateQueries({ queryKey: ['dashboard'] }); }, onError: (e) => setError(messageOf(e)) });
  const quotaMutation = useMutation({ mutationFn: ({ id, quotaBytes }: { id: string; quotaBytes: number }) => api(`/buckets/${id}`, { method: 'PATCH', body: JSON.stringify({ quotaBytes }) }), onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['buckets'] }), onError: (e) => setError(messageOf(e)) });
  const scanRetryMutation = useMutation({ mutationFn: (id: string) => api(`/buckets/${id}/scan`, { method: 'POST', body: '{}' }), onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ['buckets'] }); void queryClient.invalidateQueries({ queryKey: ['jobs'] }); void queryClient.invalidateQueries({ queryKey: ['dashboard'] }); }, onError: (e) => setError(messageOf(e)) });
  const enableMutation = useMutation({ mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) => api(`/buckets/${id}`, { method: 'PATCH', body: JSON.stringify({ enabled }) }), onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['buckets'] }), onError: (e) => setError(messageOf(e)) });

  return <>
    <PageHeading eyebrow="STORAGE CONNECTIONS" title="账号与存储桶" subtitle="连接不同 Cloudflare 账号中的 R2，并把需要管理的桶挂载到统一存储池。" actions={<button className="button primary" onClick={() => { setBucketPickerOnly(false); setProviderBuckets([]); setAttachedAccountId(''); setNewBucketName(''); setBucketCreatedNotice(''); setAttachNotice(''); setShowConnect(true); setError(''); }}><Cloud size={16} />连接 R2 账号</button>} />
    {error && <ErrorBanner message={error} />}
    <div className="section-title-row"><div><h2>已连接账号</h2><p>凭据使用 AES-GCM 加密后保存在 Durable Objects SQLite 中。</p></div><span className="count-chip">{accounts.data?.length ?? 0} 个账号</span></div>
    {accounts.isLoading ? <LoadingLine /> : !accounts.data?.length ? <div className="panel"><EmptyState icon={Cloud} title="还没有连接 R2 账号" description="使用具有目标桶读写权限的 R2 API Token 连接账号。Secret Access Key 只在连接时提交一次。" action={<button className="button primary" onClick={() => setShowConnect(true)}>连接第一个账号</button>} /></div> : <div className="account-grid">{accounts.data.map((account) => <div className="account-card" key={account.id}><div className="account-card-top"><div className="account-icon"><Cloud size={21} /></div><Pill tone={account.status === 'healthy' ? 'success' : 'warning'}>{account.status === 'healthy' ? '已连接' : '需检查'}</Pill><button className="icon-button" title="测试连接" onClick={() => testMutation.mutate(account.id)} disabled={testMutation.isPending}><RefreshCw size={15} className={testMutation.isPending ? 'spin' : ''} /></button><button className="icon-button danger-hover" title={account.bucketCount ? '请先解除该账号下所有桶的挂载' : '删除账号'} onClick={() => { if (account.bucketCount > 0) { window.alert('该账号仍挂载了存储桶。请先解除该账号下所有桶的挂载，再删除账号。'); return; } if (window.confirm(`确定删除 R2 账号“${account.name}”？此操作只删除本系统保存的账号配置，不会删除 Cloudflare 账号、API Token 或 R2 桶。`)) deleteAccountMutation.mutate(account.id); }} disabled={deleteAccountMutation.isPending}><Trash2 size={15} /></button></div><h3>{account.name}</h3><div className="account-id"><span>Account ID</span><code>{account.accountId}</code></div>{(() => { const usage = accountUsages.data?.[account.id]; const limitA = usage?.limits.classA ?? 1_000_000; const limitB = usage?.limits.classB ?? 10_000_000; const valueA = usage?.effectiveClassARequests ?? 0; const valueB = usage?.effectiveClassBRequests ?? 0; return <div className="account-usage-meter"><div className="account-usage-head"><strong>月度请求用量</strong><span className={usage?.locked || (usage?.tokenConfigured && Boolean(usage?.error || usage?.snapshot?.lastError)) ? 'usage-state locked' : usage?.tokenConfigured ? 'usage-state enabled' : 'usage-state disabled'}>{usage?.locked ? '已触发保护' : usage?.tokenConfigured && (usage?.error || usage?.snapshot?.lastError) ? '用量未知（已阻止）' : usage?.tokenConfigured ? '自动保护已启用' : '未配置'}</span></div>{usage?.tokenConfigured && usage.snapshot ? <><div className="usage-meter-line"><div><span>A 类请求</span><strong>{countText(valueA)} / {countText(limitA)}</strong></div><div className="usage-meter-track"><span className={requestPercent(valueA, limitA) >= 95 ? 'near-limit' : ''} style={{ width: `${requestPercent(valueA, limitA)}%` }} /></div></div><div className="usage-meter-line"><div><span>B 类请求</span><strong>{countText(valueB)} / {countText(limitB)}</strong></div><div className="usage-meter-track"><span className={requestPercent(valueB, limitB) >= 95 ? 'near-limit' : ''} style={{ width: `${requestPercent(valueB, limitB)}%` }} /></div></div><div className="usage-meter-foot">周期自 {usage.snapshot.periodStart} 起 · 更新于 {usage.snapshot.refreshedAt ? new Date(usage.snapshot.refreshedAt).toLocaleTimeString() : '尚无成功记录'}</div>{(usage.error || usage.snapshot.lastError) && <div className="usage-meter-error">用量刷新失败：{usage.error || usage.snapshot.lastError}</div>}{usage.snapshot.unclassifiedRequests > 0 && <div className="usage-meter-foot">含 {countText(usage.snapshot.unclassifiedRequests)} 次未识别操作，已保守计入 A/B 两类保护值</div>}</> : <div className="usage-meter-foot">{usage?.error ? `读取失败：${usage.error}` : '配置只读 Analytics Token 后显示实际操作统计。'}</div>}<button type="button" className="text-link usage-config-link" onClick={() => { setUsageAccountId(account.id); setUsageCycleDay(String(account.usageCycleDay ?? usage?.cycleDay ?? 1)); setAnalyticsToken(''); }}>{usage?.tokenConfigured ? '用量设置 / 刷新' : '配置用量保护'} <ChevronRight size={14} /></button></div>; })()}<div className="account-card-footer"><span><Database size={14} />{account.bucketCount} 个已挂载桶</span><div className="account-bucket-actions"><button className="text-link" onClick={() => remoteBucketsMutation.mutate(account.id)} disabled={remoteBucketsMutation.isPending}>{remoteBucketsMutation.isPending ? '读取中…' : '挂载桶'} <ChevronRight size={14} /></button></div></div></div>)}</div>}

    <div className="section-title-row buckets-title"><div><h2>已挂载存储桶</h2><p>容量是本系统管理账本中的配额，不会自动等同于 Cloudflare 账单用量。</p></div><span className="count-chip">{buckets.data?.length ?? 0} 个桶</span></div>
    <section className="panel bucket-table-panel">{buckets.isLoading ? <LoadingLine /> : !buckets.data?.length ? <EmptyState icon={Database} title="没有挂载存储桶" description="连接账号后，从该账号可访问的存储桶中选择需要纳入统一管理的桶。" /> : <div className="table-scroll"><table className="data-table"><thead><tr><th>存储桶</th><th>账号</th><th>容量使用</th><th>预占</th><th>状态</th><th className="actions-col">操作</th></tr></thead><tbody>{buckets.data.map((bucket) => <tr key={bucket.id}><td><div className="bucket-table-name"><div className="bucket-small-icon"><Database size={16} /></div><div><strong>{bucket.name}</strong><span>创建于 {new Date(bucket.createdAt).toLocaleDateString()}</span></div></div></td><td>{bucket.accountName}</td><td><div className="table-capacity"><div className="capacity-numbers"><strong>{formatBytes(bucket.usedBytes)}</strong><span>{formatBytes(bucket.quotaBytes)}</span></div><div className="capacity-bar"><span style={{ width: `${percent(bucket.usedBytes, bucket.quotaBytes)}%` }} /></div><small>{percent(bucket.usedBytes, bucket.quotaBytes).toFixed(1)}% 已用 · {formatBytes(bucket.availableBytes)} 可用</small></div></td><td className="tabular">{formatBytes(bucket.reservedBytes)}</td><td>{!bucket.enabled ? <Pill tone="neutral">已停用</Pill> : bucket.scanStatus === 'ready' ? <Pill tone="success">可用</Pill> : bucket.scanStatus === 'error' ? <Pill tone="danger">扫描失败</Pill> : <Pill tone="warning">{bucket.scanStatus === 'pending' ? '等待扫描' : '正在扫描'}</Pill>}{bucket.lastScannedAt ? <small className="muted">{new Date(bucket.lastScannedAt).toLocaleString()}</small> : null}</td><td><div className="row-actions">{bucket.scanStatus === 'error' && <button className="icon-button" title="重试初始清单扫描" onClick={() => scanRetryMutation.mutate(bucket.id)} disabled={scanRetryMutation.isPending}><RefreshCw size={15} /></button>}<button className="icon-button" title="自动配置 / 修复 CORS" onClick={() => corsMutation.mutate(bucket)} disabled={corsMutation.isPending}><ShieldCheck size={16} /></button><button className="icon-button" title="修改配额" onClick={() => { const gb = window.prompt('设置配额（GiB）', String((bucket.quotaBytes / 1024 ** 3).toFixed(2))); if (gb !== null && Number(gb) > 0) quotaMutation.mutate({ id: bucket.id, quotaBytes: Math.round(Number(gb) * 1024 ** 3) }); }}><Settings2 size={16} /></button><button className="icon-button" title={bucket.enabled ? '停用桶' : '启用桶'} onClick={() => enableMutation.mutate({ id: bucket.id, enabled: !bucket.enabled })}>{bucket.enabled ? <LockKeyhole size={16} /> : <Zap size={16} />}</button><button className="icon-button danger-hover" title="解除挂载" onClick={() => { if (window.confirm(`解除挂载 ${bucket.name}？只能解除没有受管理文件或活动上传的桶。不会删除 R2 桶本身。`)) detachMutation.mutate(bucket.id); }}><X size={16} /></button></div></td></tr>)}</tbody></table></div>}</section>

    {showConnect && <Modal title={bucketPickerOnly ? '选择 / 挂载 R2 存储桶' : '连接 Cloudflare R2 账号'} onClose={() => { setShowConnect(false); setBucketPickerOnly(false); setProviderBuckets([]); setAttachedAccountId(''); setNewBucketName(''); setBucketCreatedNotice(''); setConnectAnalyticsToken(''); setConnectUsageCycleDay('1'); setError(''); }} wide>{!bucketPickerOnly && <><div className="notice info-notice"><KeyRound size={17} /><span>请使用 Cloudflare R2 API Token 的 Access Key ID 和 Secret Access Key。建议仅授予需要管理的桶所需权限；连接过程会调用 ListBuckets 验证凭据。</span></div>
      <form className="stack-form" onSubmit={(e) => { e.preventDefault(); connectMutation.mutate(); }}>
        <div className="form-grid"><label>账号显示名称<input value={accountName} onChange={(e) => setAccountName(e.target.value)} placeholder="例如：主账号 / 备份账号" required /></label><label>Cloudflare Account ID<input value={accountId} onChange={(e) => setAccountId(e.target.value.trim())} placeholder="32 位十六进制 ID" pattern="[a-fA-F0-9]{32}" required /></label><label>Access Key ID<input value={accessKeyId} onChange={(e) => setAccessKeyId(e.target.value)} autoComplete="off" required /></label><label>Secret Access Key<input type="password" value={secretAccessKey} onChange={(e) => setSecretAccessKey(e.target.value)} autoComplete="new-password" required /></label></div>
        <fieldset className="connect-usage-protection" disabled={connectMutation.isPending}>
          <legend><ShieldCheck size={15} />用量保护（可选）</legend>
          <div className="form-grid">
            <label>Cloudflare Analytics API Token<input type="password" value={connectAnalyticsToken} onChange={(e) => setConnectAnalyticsToken(e.target.value)} placeholder="留空暂不启用用量保护" autoComplete="new-password" maxLength={4096} /><small>需单独创建只读令牌，权限为 Account → Account Analytics → Read，资源范围选择当前账号。<a href="https://dash.cloudflare.com/profile/api-tokens" target="_blank" rel="noreferrer">创建 API Token</a>；请勿使用 R2 密钥代替。</small></label>
            <label>每月周期起始日（UTC）<input type="number" value={connectUsageCycleDay} onChange={(e) => setConnectUsageCycleDay(e.target.value)} min={1} max={31} step={1} required /><small>按账号的用量周期填写 1–31，默认每月 1 日。例如每月 8 日开始，就填 8。</small></label>
          </div>
          <small>填写令牌后，连接时会验证并启用保护，令牌加密保存；请求用量达到保护线（默认 95%）时拦截本应用的 R2 操作，不影响其他客户端。留空也可连接，稍后可在账号卡片中配置。</small>
        </fieldset>
        <div className="modal-actions"><button type="button" className="button secondary" onClick={() => { setShowConnect(false); setConnectAnalyticsToken(''); setConnectUsageCycleDay('1'); }}>关闭</button><button className="button primary" disabled={connectMutation.isPending}>{connectMutation.isPending ? <LoaderCircle className="spin" size={16} /> : <ShieldCheck size={16} />}{connectMutation.isPending ? '验证并保存…' : connectAnalyticsToken.trim() ? '连接并启用保护' : '验证并连接账号'}</button></div>
      </form></>}
      {(providerBuckets.length > 0 || bucketPickerOnly || Boolean(attachedAccountId)) && <div className="provider-bucket-picker"><div className="provider-picker-title"><div><strong>{remoteBucketsMutation.isPending ? '正在读取可访问的桶…' : `发现 ${providerBuckets.length} 个可访问的桶`}</strong><span>选择一个桶挂载到统一存储池；可重复挂载多个桶。</span></div><Pill tone={remoteBucketsMutation.isPending ? 'warning' : 'success'}>{remoteBucketsMutation.isPending ? '读取中' : '可选择'}</Pill></div>{!remoteBucketsMutation.isPending && providerBuckets.length === 0 ? <div className="empty-inline">该账号当前没有可访问的桶，或 Token 没有列出桶的权限。你可以在下方新建桶；创建和列桶需要 R2 API Token 的 Admin Read & Write 权限。</div> : null}<form className="create-bucket-form" onSubmit={(e) => { e.preventDefault(); createRemoteBucketMutation.mutate({ accountId: attachedAccountId, name: newBucketName.trim() }); }}><label>新建 R2 存储桶<input value={newBucketName} onChange={(e) => { setNewBucketName(e.target.value); setBucketCreatedNotice(''); }} placeholder="例如：my-new-bucket" minLength={3} maxLength={63} pattern="[a-z0-9][a-z0-9-]{1,61}[a-z0-9]" autoComplete="off" spellCheck={false} required /><small>仅支持 3–63 位小写字母、数字和连字符。创建/修改 CORS 需要相应的 R2 桶管理权限；自动规则只允许当前云盘站点来源，不会公开桶内容。</small></label><button className="button secondary" disabled={createRemoteBucketMutation.isPending || !attachedAccountId || !newBucketName.trim()}>{createRemoteBucketMutation.isPending ? <LoaderCircle className="spin" size={15} /> : <Database size={15} />}{createRemoteBucketMutation.isPending ? '创建中…' : '创建桶'}</button></form>{bucketCreatedNotice && <div className={bucketCreatedNotice.includes('自动配置 CORS 未成功') ? 'warning-inline' : 'success-inline'}><CheckCircle2 size={15} />{bucketCreatedNotice}</div>}{providerBuckets.length > 0 && <form className="attach-form" onSubmit={(e) => { e.preventDefault(); setAttachNotice(''); attachMutation.mutate(); }}><label>选择存储桶<select value={bucketName} onChange={(e) => setBucketName(e.target.value)} required><option value="">请选择…</option>{providerBuckets.map((bucket) => <option key={bucket.name} value={bucket.name}>{bucket.name}</option>)}</select></label><label>管理配额（GiB）<input type="number" value={quotaGb} onChange={(e) => setQuotaGb(e.target.value)} min="0.001" step="0.001" required /></label><button className="button primary" disabled={attachMutation.isPending || !bucketName}>{attachMutation.isPending ? '挂载中…' : '挂载所选桶'}</button></form>}{attachNotice && <div className={attachNotice.includes('但自动配置 CORS') ? 'warning-inline' : 'success-inline'}><CheckCircle2 size={15} />{attachNotice}</div>}</div>}
      {error && <ErrorBanner message={error} />}
    </Modal>}
    {usageAccount && <Modal title={`R2 月度请求用量 · ${usageAccount.name}`} onClose={() => { setUsageAccountId(''); setAnalyticsToken(''); }} wide>
      <div className="notice info-notice"><ShieldCheck size={17} /><span>为读取 Cloudflare 实际 R2 操作统计，请配置单独的 Cloudflare API Token。权限只需要 <strong>Account → Account Analytics → Read</strong>，资源范围选择当前账号。令牌会使用 AES-GCM 加密保存在本地 Durable Objects 中，不会返回给前端。自动保护默认在 95% 处提前拦截，以预留 Analytics 统计延迟的余量。</span></div>
      <form className="stack-form" onSubmit={(e) => { e.preventDefault(); usageProtectionMutation.mutate(); }}>
        <label>Cloudflare Analytics API Token<input type="password" value={analyticsToken} onChange={(e) => setAnalyticsToken(e.target.value)} placeholder={selectedUsage?.tokenConfigured ? '已保存令牌；留空则继续使用当前令牌' : '粘贴只读 Analytics API Token'} autoComplete="new-password" required={!selectedUsage?.tokenConfigured} /></label>
        <small>创建地址：<a href="https://dash.cloudflare.com/profile/api-tokens" target="_blank" rel="noreferrer">Cloudflare API Tokens</a>。请勿使用 R2 的 Access Key ID 或 Secret Access Key 代替。</small>
        <label>每月周期起始日（UTC）<input type="number" value={usageCycleDay} onChange={(e) => setUsageCycleDay(e.target.value)} min={1} max={31} step={1} required /><small>按 Cloudflare 账号的用量周期设置，例如账单周期每月 8 日开始，就填 8；系统会将该日作为月度统计起点。</small></label>
        {selectedUsage?.snapshot && <div className="usage-detail-summary"><div><span>A 类（保护计数）</span><strong>{countText(selectedUsage.effectiveClassARequests)} / 1,000,000</strong></div><div><span>B 类（保护计数）</span><strong>{countText(selectedUsage.effectiveClassBRequests)} / 10,000,000</strong></div><div><span>统计周期</span><strong>{selectedUsage.snapshot.periodStart} 起</strong></div><div><span>最后刷新</span><strong>{selectedUsage.snapshot.refreshedAt ? new Date(selectedUsage.snapshot.refreshedAt).toLocaleString() : '无成功记录'}</strong></div></div>}
        {(selectedUsage?.error || selectedUsage?.snapshot?.lastError) && <ErrorBanner message={`无法刷新当前用量：${selectedUsage.error || selectedUsage.snapshot?.lastError}`} />}
        <div className="modal-actions usage-modal-actions"><button type="button" className="button secondary" onClick={() => usageRefreshMutation.mutate(usageAccount.id)} disabled={!selectedUsage?.tokenConfigured || usageRefreshMutation.isPending}>{usageRefreshMutation.isPending ? <LoaderCircle className="spin" size={15} /> : <RefreshCw size={15} />}立即刷新</button>{selectedUsage?.tokenConfigured && <button type="button" className="button danger" onClick={() => { if (window.confirm('关闭该账号的自动用量保护？关闭后应用将不再按月度请求量阻止 R2 操作。')) disableUsageProtectionMutation.mutate(); }} disabled={disableUsageProtectionMutation.isPending}>关闭保护</button>}<button type="button" className="button secondary" onClick={() => { setUsageAccountId(''); setAnalyticsToken(''); }}>取消</button><button className="button primary" disabled={usageProtectionMutation.isPending}>{usageProtectionMutation.isPending ? <LoaderCircle className="spin" size={15} /> : <ShieldCheck size={15} />}{usageProtectionMutation.isPending ? '验证并保存…' : '验证并启用保护'}</button></div>
      </form>
      <div className="notice warning-notice usage-limit-note"><CircleHelp size={16} /><span>这是应用级保护，不是 Cloudflare 服务端全局限额。已有短期预签名 URL 在过期前可能仍可使用；其他客户端、外部 S3 请求和 Cloudflare 控制台操作不会被此应用拦截。Analytics 指标有延迟，A/B 分类统计也会将未识别操作保守计入两类保护计数。Standard 免费额度不等同于所有存储类型的计费规则。</span></div>
    </Modal>}
  </>;
}

function TrashPage() {
  const queryClient = useQueryClient();
  const trash = useQuery({ queryKey: ['trash'], queryFn: () => api<FileItem[]>('/trash') });
  const buckets = useQuery({ queryKey: ['buckets'], queryFn: () => api<BucketSummary[]>('/buckets') });
  const restore = useMutation({ mutationFn: (file: FileItem) => api(`/files/${file.id}/restore`, { method: 'POST', body: '{}' }), onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ['trash'] }); void queryClient.invalidateQueries({ queryKey: ['files'] }); void queryClient.invalidateQueries({ queryKey: ['folders'] }); void queryClient.invalidateQueries({ queryKey: ['dashboard'] }); }, onError: (e) => window.alert(`恢复失败：${messageOf(e)}`) });
  const purge = useMutation({ mutationFn: (file: FileItem) => api(`/files/${file.id}/permanent`, { method: 'DELETE' }), onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ['trash'] }); void queryClient.invalidateQueries({ queryKey: ['buckets'] }); void queryClient.invalidateQueries({ queryKey: ['dashboard'] }); }, onError: (e) => window.alert(`永久删除失败：${messageOf(e)}`) });
  return <><PageHeading eyebrow="RECYCLE BIN" title="回收站" subtitle="移入回收站不会立即删除 R2 对象；恢复可回到原位置，永久删除才会删除实际对象。" actions={<RefreshButton label="刷新回收站" onRefresh={() => ensureQueriesRefreshed([trash.refetch(), buckets.refetch()])} />} />
    <div className="notice warning-notice"><ShieldCheck size={17} /><span>回收站项目仍占用存储桶容量。文件夹会连同子项目一起暂存；永久删除会删除整个目录树中的实际 R2 对象，无法撤销。</span></div>
    {trash.isLoading ? <LoadingLine /> : trash.isError ? <ErrorBanner message={messageOf(trash.error)} /> : !trash.data?.length ? <div className="panel"><EmptyState icon={Trash} title="回收站是空的" description="在文件管理中删除的项目会暂存在这里，恢复前不会从 R2 中移除。" action={<Link to="/files" className="button primary">返回文件管理</Link>} /></div> : <section className="panel"><div className="panel-heading"><div><div className="panel-title">已删除项目</div><div className="panel-subtitle">{trash.data.length} 个项目</div></div></div><div className="table-scroll"><table className="data-table"><thead><tr><th>名称</th><th>原存储桶</th><th>大小</th><th>删除时间</th><th className="actions-col">操作</th></tr></thead><tbody>{trash.data.map((file) => <tr key={file.id}><td><div className="file-name-cell"><div className={`file-icon ${file.isFolder ? 'folder' : getFileKind(file.name)}`}>{file.isFolder ? <Folder size={17} /> : getFileIcon(file.name)}</div><strong>{file.name}</strong></div></td><td>{file.isFolder ? '—' : buckets.data?.find((b) => b.id === file.bucketId)?.name ?? '未知桶'}</td><td>{file.isFolder ? '—' : formatBytes(file.sizeBytes)}</td><td>{dateTime(file.deletedAt)}</td><td><div className="row-actions"><button className="button secondary small" disabled={restore.isPending} onClick={() => restore.mutate(file)}><RotateCcw size={14} />恢复</button><button className="button danger small" disabled={purge.isPending} onClick={() => { if (window.confirm(`永久删除“${file.name}”？这会删除 R2 中的实际对象，无法恢复。`)) purge.mutate(file); }}><Trash2 size={14} />永久删除</button></div></td></tr>)}</tbody></table></div></section>}
  </>;
}

function uploadStatusLabel(status: string): string {
  const labels: Record<string, string> = {
    creating: '准备上传', uploading: '上传中 / 可续传', verifying: '校验中', complete: '上传完成',
    aborted: '已取消', aborting: '取消中', failed: '失败', queued: '排队中',
  };
  return labels[status] ?? status;
}

function TransfersPage() {
  const jobs = useQuery({ queryKey: ['jobs'], queryFn: () => api<JobSummary[]>('/jobs'), refetchInterval: 4_000 });
  const uploads = useQuery({ queryKey: ['uploads'], queryFn: () => api<UploadSession[]>('/uploads'), refetchInterval: 4_000 });
  const downloads = useQuery({ queryKey: ['transfer-events'], queryFn: () => api<TransferEvent[]>('/transfer-events'), refetchInterval: 4_000 });
  const queryClient = useQueryClient();
  const [notice, setNotice] = useState('');
  const retry = useMutation({ mutationFn: (id: string) => api(`/jobs/${id}/retry`, { method: 'POST', body: '{}' }), onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['jobs'] }), onError: (e) => window.alert(messageOf(e)) });
  const cancel = useMutation({ mutationFn: (id: string) => api(`/jobs/${id}/cancel`, { method: 'POST', body: '{}' }), onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['jobs'] }), onError: (e) => window.alert(messageOf(e)) });

  const refreshHistory = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['uploads'] }),
      queryClient.invalidateQueries({ queryKey: ['transfer-events'] }),
      queryClient.invalidateQueries({ queryKey: ['jobs'] }),
    ]);
  };
  const afterClean = (message: string) => {
    setNotice(message);
    void refreshHistory();
  };
  const deleteUploadRecord = useMutation({
    mutationFn: (id: string) => api<{ deleted: number; name: string }>(`/uploads/${id}/history`, { method: 'DELETE', body: '{}' }),
    onSuccess: (result) => afterClean(`已清理上传记录：${result.name ?? '记录'}。云端文件未被删除。`),
    onError: (e) => window.alert(messageOf(e)),
  });
  const clearUploadHistory = useMutation({
    mutationFn: () => api<{ deleted: number; retained?: number }>('/uploads/history', { method: 'DELETE', body: '{}' }),
    onSuccess: (result) => afterClean(`已清理 ${result.deleted} 条已结束的上传记录；正在进行的上传已保留。${result.retained ? `另有 ${result.retained} 条仍关联分段上传的失败会话未清理。` : ''}`),
    onError: (e) => window.alert(messageOf(e)),
  });
  const deleteDownloadRecord = useMutation({
    mutationFn: (id: string) => api<{ deleted: number }>('/transfer-events/' + id, { method: 'DELETE', body: '{}' }),
    onSuccess: () => afterClean('下载记录已清理，R2 中的文件不受影响。'),
    onError: (e) => window.alert(messageOf(e)),
  });
  const clearDownloadHistory = useMutation({
    mutationFn: () => api<{ deleted: number }>('/transfer-events', { method: 'DELETE', body: '{}' }),
    onSuccess: (result) => afterClean(`已清理 ${result.deleted} 条下载记录；云端文件未被删除。`),
    onError: (e) => window.alert(messageOf(e)),
  });
  const deleteJobRecord = useMutation({
    mutationFn: (id: string) => api<{ deleted: number }>('/jobs/' + id, { method: 'DELETE', body: '{}' }),
    onSuccess: () => afterClean('后台任务记录已清理。'),
    onError: (e) => window.alert(messageOf(e)),
  });
  const clearJobHistory = useMutation({
    mutationFn: () => api<{ deleted: number }>('/jobs/history', { method: 'DELETE', body: '{}' }),
    onSuccess: (result) => afterClean(`已清理 ${result.deleted} 条已结束的后台任务；活动及待清理任务已保留。`),
    onError: (e) => window.alert(messageOf(e)),
  });

  const all = jobs.data ?? [];
  const active = all.filter((job) => !['completed', 'failed'].includes(job.status));
  const terminalUploads = (uploads.data ?? []).filter((item) => ['complete', 'aborted', 'failed'].includes(item.status));
  const terminalJobs = all.filter((job) => ['completed', 'failed'].includes(job.status));
  const recordBusy = deleteUploadRecord.isPending || clearUploadHistory.isPending || deleteDownloadRecord.isPending || clearDownloadHistory.isPending || deleteJobRecord.isPending || clearJobHistory.isPending;
  return <><PageHeading eyebrow="TRANSFER CENTER" title="传输任务" subtitle="这里汇总上传会话、已发起的下载以及跨桶迁移任务。页面每 4 秒自动刷新。" actions={<RefreshButton label="刷新任务" onRefresh={() => ensureQueriesRefreshed([jobs.refetch(), uploads.refetch(), downloads.refetch()])} />} />
    {notice && <div className="success-inline file-success-notice transfer-feedback"><CheckCircle2 size={15} /><span>{notice}</span><button type="button" className="icon-button" title="关闭提示" onClick={() => setNotice('')}><X size={14} /></button></div>}
    <div className="metric-grid compact-metrics"><MetricCard icon={Activity} label="活动迁移" value={active.length} note="排队、运行或待清理" accent="blue" /><MetricCard icon={CheckCircle2} label="已完成上传" value={(uploads.data ?? []).filter((item) => item.status === 'complete').length} note="保留最近 300 条上传会话" accent="green" /><MetricCard icon={ArrowDownToLine} label="下载记录" value={downloads.data?.length ?? 0} note="记录已发起的下载操作" accent="amber" /></div>
    <section className="panel task-list-panel"><div className="panel-heading"><div><div className="panel-title">上传记录</div><div className="panel-subtitle">只清理历史会话，不会删除已上传到 R2 的文件</div></div><div className="task-record-heading-actions"><span className="count-chip">{uploads.data?.length ?? 0} 条</span><button className="button ghost small" disabled={!terminalUploads.length || recordBusy} onClick={() => { if (window.confirm(`清理 ${terminalUploads.length} 条已完成、已取消或失败的上传记录？正在进行的任务会保留，云端文件不会删除。`)) clearUploadHistory.mutate(); }}><Trash2 size={14} />清理已结束记录</button></div></div>
      {uploads.isLoading ? <LoadingLine /> : !uploads.data?.length ? <EmptyState icon={UploadCloud} title="还没有上传记录" description="上传文件后，这里会保留上传状态。" action={<Link to="/files" className="button primary">前往文件管理</Link>} /> : <div className="table-scroll"><table className="data-table"><thead><tr><th>文件</th><th>大小</th><th>上传方式</th><th>状态</th><th>开始时间</th><th>最后更新</th><th>操作</th></tr></thead><tbody>{uploads.data.map((upload) => {
        const terminal = ['complete', 'aborted', 'failed'].includes(upload.status);
        return <tr key={upload.id}><td><strong>{upload.name}</strong>{upload.error && <div className="job-error">{upload.error}</div>}</td><td>{formatBytes(upload.sizeBytes)}</td><td>{upload.strategy === 'multipart' ? '分段 / 可续传' : '普通上传'}</td><td><Pill tone={upload.status === 'complete' ? 'success' : ['aborted', 'failed'].includes(upload.status) ? 'danger' : 'info'}>{uploadStatusLabel(upload.status)}</Pill></td><td>{dateTime(upload.createdAt)}</td><td>{dateTime(upload.updatedAt)}</td><td><button type="button" className="icon-button danger-hover" title={terminal ? '清理上传记录' : '上传进行中，暂不能清理'} aria-label={`清理上传记录 ${upload.name}`} disabled={!terminal || recordBusy} onClick={() => { if (window.confirm(`清理“${upload.name}”的上传历史记录？云端文件不会被删除。`)) deleteUploadRecord.mutate(upload.id); }}><Trash2 size={15} /></button></td></tr>;
      })}</tbody></table></div>}
    </section>
    <section className="panel task-list-panel"><div className="panel-heading"><div><div className="panel-title">下载记录</div><div className="panel-subtitle">直连 R2 的签名 URL 不会回传浏览器最终收件结果；清理这里只删除记录，不影响 R2 文件。</div></div><div className="task-record-heading-actions"><span className="count-chip">{downloads.data?.length ?? 0} 条</span><button className="button ghost small" disabled={!downloads.data?.length || recordBusy} onClick={() => { if (window.confirm(`清理全部 ${downloads.data?.length ?? 0} 条下载记录？此操作不会删除 R2 文件。`)) clearDownloadHistory.mutate(); }}><Trash2 size={14} />清理全部记录</button></div></div>
      {downloads.isLoading ? <LoadingLine /> : !downloads.data?.length ? <EmptyState icon={ArrowDownToLine} title="还没有下载记录" description="在文件管理点击下载后，记录会显示在这里。" /> : <div className="table-scroll"><table className="data-table"><thead><tr><th>文件</th><th>大小</th><th>状态</th><th>发起时间</th><th>操作</th></tr></thead><tbody>{downloads.data.map((event) => <tr key={event.id}><td><strong>{event.file_name}</strong></td><td>{formatBytes(event.size_bytes)}</td><td><Pill tone="info">{event.status === 'started' ? '已发起（结果未确认）' : event.status}</Pill></td><td>{dateTime(event.created_at)}</td><td><button type="button" className="icon-button danger-hover" title="清理下载记录" aria-label={`清理下载记录 ${event.file_name}`} disabled={recordBusy} onClick={() => { if (window.confirm(`清理“${event.file_name}”的下载记录？不会删除 R2 中的文件。`)) deleteDownloadRecord.mutate(event.id); }}><Trash2 size={15} /></button></td></tr>)}</tbody></table></div>}
    </section>
    <section className="panel task-list-panel"><div className="panel-heading"><div><div className="panel-title">跨桶迁移与后台任务</div><div className="panel-subtitle">运行中、等待重试和待清理任务不可清除；只清理已结束的任务历史。</div></div><div className="task-record-heading-actions"><span className="count-chip">{all.length} 个任务</span><button className="button ghost small" disabled={!terminalJobs.length || recordBusy} onClick={() => { if (window.confirm(`清理 ${terminalJobs.length} 条已完成或失败的后台任务记录？活动及待清理任务会保留。`)) clearJobHistory.mutate(); }}><Trash2 size={14} />清理已结束任务</button></div></div>
      {jobs.isLoading ? <LoadingLine /> : !all.length ? <EmptyState icon={ArrowRightLeft} title="暂无后台任务" description="在文件管理中选择文件，然后点击跨账号迁移。" /> : <div className="full-task-list">{all.map((job) => {
        const terminal = ['completed', 'failed'].includes(job.status);
        return <div className="full-task-item" key={job.id}><JobRow job={job} /><div className="task-item-actions">{['failed', 'retryable', 'cleanup_pending', 'cancel_cleanup_pending'].includes(job.status) && <button className="button secondary small" onClick={() => retry.mutate(job.id)} disabled={retry.isPending}><RefreshCw size={14} />重试 / 继续清理</button>}{(['queued', 'running', 'retryable'].includes(job.status) || (job.type === 'move_file' && job.status === 'failed')) && <button className="button ghost small" onClick={() => cancel.mutate(job.id)} disabled={cancel.isPending}>取消</button>}{terminal && <button className="icon-button danger-hover" title="清理任务记录" aria-label="清理任务记录" disabled={recordBusy} onClick={() => { if (window.confirm(`清理任务 ${job.id.slice(0, 8)} 的历史记录？不会影响已经完成的存储操作。`)) deleteJobRecord.mutate(job.id); }}><Trash2 size={15} /></button>}<code title={job.id}>{job.id.slice(0, 8)}</code></div></div>;
      })}</div>}
    </section>
    <div className="notice warning-notice"><CircleHelp size={17} /><span>清理记录只清除任务历史，不删除已上传或已迁移的文件。活动任务、可重试任务和待清理任务会被保护；上传历史只允许清理已完成、已取消或失败的会话。下载记录说明“已发起 / 已生成下载链接”，不代表浏览器最终下载完成。</span></div>
  </>;
}

function SharesPage() {
  const queryClient = useQueryClient();
  const [notice, setNotice] = useState('');
  const shares = useQuery({ queryKey: ['shares'], queryFn: () => api<ShareRow[]>('/shares') });
  const revoke = useMutation({ mutationFn: (id: string) => api(`/shares/${id}/revoke`, { method: 'POST', body: '{}' }), onSuccess: () => { setNotice('分享已撤销。'); void queryClient.invalidateQueries({ queryKey: ['shares'] }); }, onError: (e) => window.alert(messageOf(e)) });
  const clearHistory = useMutation({ mutationFn: () => api<{ deleted: number }>('/shares/history', { method: 'DELETE' }), onSuccess: (result) => { setNotice(`已清空 ${result.deleted} 条分享记录；所有现有分享链接均已失效。`); void queryClient.invalidateQueries({ queryKey: ['shares'] }); }, onError: (e) => window.alert(messageOf(e)) });
  const inactiveCount = (shares.data ?? []).filter((share) => share.revoked_at || (share.expires_at && share.expires_at <= Date.now()) || (share.max_downloads !== null && share.downloads >= share.max_downloads)).length;
  async function copyShare(url: string) {
    try { await navigator.clipboard.writeText(url); setNotice('分享链接已复制到剪贴板。'); }
    catch { window.prompt('浏览器不允许直接复制，请手动复制链接：', url); }
  }
  return <><PageHeading eyebrow="SHARING" title="分享链接" subtitle="新版本创建的分享链接会加密保存，可在历史列表再次查看、复制或打开。旧版本没有保存原始令牌的记录无法反向恢复。" actions={<><RefreshButton label="刷新分享" onRefresh={() => ensureQueriesRefreshed([shares.refetch()])} /><Link to="/files" className="button primary"><Share2 size={16} />从文件创建分享</Link></>} />
    {notice && <div className="success-inline page-feedback"><CheckCircle2 size={15} />{notice}</div>}
    {(shares.data?.length ?? 0) > 0 && <div className="bulk-toolbar share-cleanup-toolbar"><span>共 {shares.data?.length ?? 0} 条记录，其中 {inactiveCount} 条已失效。清空历史会同时撤销仍有效的分享链接。</span><button className="button danger small" disabled={clearHistory.isPending} onClick={() => { if (window.confirm(`确定清空全部 ${shares.data?.length ?? 0} 条分享记录？所有现有分享链接都将失效，且无法恢复。`)) clearHistory.mutate(); }}>{clearHistory.isPending ? '清空中…' : '清空分享历史'}</button></div>}
    {shares.isLoading ? <LoadingLine /> : !shares.data?.length ? <div className="panel"><EmptyState icon={Share2} title="暂无分享链接" description="从文件管理创建分享后，链接会保存在这里，可随时再次查看。" action={<Link to="/files" className="button primary">打开文件管理</Link>} /></div> : <section className="panel"><div className="table-scroll"><table className="data-table"><thead><tr><th>文件</th><th>保护方式</th><th>下载次数</th><th>有效期</th><th>创建时间</th><th>分享链接</th><th className="actions-col">操作</th></tr></thead><tbody>{shares.data.map((share) => { const inactive = Boolean(share.revoked_at || (share.expires_at && share.expires_at <= Date.now()) || (share.max_downloads !== null && share.downloads >= share.max_downloads)); return <tr key={share.id}><td><div className="file-name-cell"><div className="file-icon file"><Share2 size={16} /></div><strong>{share.file_name}</strong></div></td><td>{share.password_protected ? <Pill tone="success">密码保护</Pill> : <Pill tone="warning">公开访问</Pill>}</td><td className="tabular">{share.downloads}{share.max_downloads ? ` / ${share.max_downloads}` : ' / 不限'}</td><td>{share.expires_at ? <span className={share.expires_at <= Date.now() ? 'error-text' : ''}>{dateTime(share.expires_at)}</span> : '永不过期'}</td><td className="muted">{new Date(share.created_at).toLocaleString()}</td><td>{share.url ? <div className="share-url-actions"><button className="button secondary small" title="复制链接" onClick={() => void copyShare(share.url!)}><Copy size={13} />复制</button><button className="button ghost small" title="打开分享链接" onClick={() => window.open(share.url!, '_blank', 'noopener,noreferrer')}><ExternalLink size={13} />打开</button></div> : <span className="muted" title="旧版本只存令牌哈希，不能重新生成原链接">旧记录无法恢复链接</span>}</td><td><div className="row-actions">{share.revoked_at ? <Pill tone="neutral">已撤销</Pill> : !inactive ? <button className="button ghost small" onClick={() => { if (window.confirm('确定撤销此分享？已经签发的短期下载链接在到期前仍可能有效。')) revoke.mutate(share.id); }}><X size={14} />撤销</button> : <Pill tone="neutral">已失效</Pill>}</div></td></tr>; })}</tbody></table></div></section>}
  </>;
}

function AccountSettingsPage({ user, onUserChange }: { user: User; onUserChange: (user: User) => void }) {
  const queryClient = useQueryClient();
  const [username, setUsername] = useState(user.username);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const [success, setSuccess] = useState(false);
  const mutation = useMutation({
    mutationFn: () => api<{ user: User }>('/auth/credentials', { method: 'PATCH', body: JSON.stringify({ username: username.trim(), currentPassword, ...(newPassword ? { newPassword } : {}) }) }),
    onSuccess: (data) => {
      onUserChange(data.user);
      setUsername(data.user.username);
      setCurrentPassword(''); setNewPassword(''); setConfirm('');
      setError(''); setSuccess(true);
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
    onError: (cause) => { setSuccess(false); setError(messageOf(cause)); },
  });
  return <>
    <PageHeading eyebrow="ACCOUNT SETTINGS" title="账号设置" subtitle="修改管理员用户名和登录密码。" />
    <section className="panel account-settings-panel">
      <div className="panel-heading"><div><div className="panel-title">登录信息</div><div className="panel-subtitle">当前管理员：{user.username}</div></div><KeyRound size={20} /></div>
      <div className="account-settings-body">
        {success && <div className="success-inline page-feedback" role="status"><CheckCircle2 size={16} />账号信息已更新，当前窗口保持登录，其他设备需重新登录。</div>}
        {error && <ErrorBanner message={error} />}
        <form className="stack-form" onChange={() => { setSuccess(false); setError(''); }} onSubmit={(event) => {
          event.preventDefault();
          if (mutation.isPending) return;
          setError(''); setSuccess(false);
          if (!/^[a-zA-Z0-9_.-]{3,64}$/.test(username.trim())) { setError('用户名需为 3–64 位字母、数字、点、下划线或短横线。'); return; }
          if (newPassword !== confirm) { setError('两次输入的新密码不一致。'); return; }
          if (newPassword && (newPassword.trim().length < 12 || newPassword.length > 256)) { setError('新密码需为 12–256 个字符。'); return; }
          if (username.trim() === user.username && !newPassword) { setError('请修改用户名或填写新密码。'); return; }
          mutation.mutate();
        }}>
          <label>用户名<input value={username} onChange={(event) => setUsername(event.target.value)} autoComplete="username" minLength={3} maxLength={64} disabled={mutation.isPending} required /><small>3–64 位，可使用字母、数字、点、下划线和短横线。</small></label>
          <label>当前密码<input type="password" value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} autoComplete="current-password" maxLength={256} disabled={mutation.isPending} required /><small>保存修改前需要验证当前登录密码。</small></label>
          <label>新密码<input type="password" value={newPassword} onChange={(event) => setNewPassword(event.target.value)} autoComplete="new-password" minLength={12} maxLength={256} placeholder="留空则保留当前密码" disabled={mutation.isPending} /><small>12–256 个字符；只修改用户名时无需填写。</small></label>
          <label>确认新密码<input type="password" value={confirm} onChange={(event) => setConfirm(event.target.value)} autoComplete="new-password" minLength={12} maxLength={256} placeholder="再次输入新密码" disabled={mutation.isPending} required={Boolean(newPassword)} /></label>
          <div className="account-settings-actions"><button className="button primary" type="submit" disabled={mutation.isPending}>{mutation.isPending ? <LoaderCircle className="spin" size={16} /> : <CheckCircle2 size={16} />}{mutation.isPending ? '正在保存…' : '保存修改'}</button></div>
        </form>
      </div>
    </section>
  </>;
}

const AUDIT_EVENT_LABELS: Record<string, string> = {
  'setup.completed': '完成系统初始化', 'auth.login': '管理员登录', 'account.created': '连接 R2 账号',
  'auth.credentials_updated': '修改管理员登录信息',
  'account.bucket.created': '在 R2 创建存储桶', 'account.tested': '测试账号连接', 'account.deleted': '删除账号配置',
  'bucket.attached': '挂载存储桶', 'bucket.cors.configured': '配置存储桶 CORS', 'bucket.detached': '解除桶挂载',
  'bucket.scan_retried': '重试桶扫描', 'bucket.updated': '修改桶设置', 'folder.created': '新建文件夹',
  'folder.deleted': '删除文件夹', 'file.deleted': '永久删除文件', 'file.trashed': '文件移入回收站',
  'folder.trashed': '文件夹移入回收站', 'file.restored': '恢复文件', 'folder.restored': '恢复文件夹', 'file.moved': '移动文件位置',
  'file.permanently_deleted': '永久删除文件', 'folder.permanently_deleted': '永久删除文件夹',
  'download.started': '发起文件下载', 'upload.completed': '上传完成', 'upload.aborted': '取消上传',
  'share.created': '创建分享链接', 'share.revoked': '撤销分享链接', 'share.history.cleared': '清空分享历史',
  'migration.created': '创建跨桶迁移任务',
};
const AUDIT_DETAILS_LABELS: Record<string, string> = {
  previousUsername: '原用户名', username: '用户名', passwordChanged: '已修改密码',
  name: '名称', fileName: '文件名', bucketName: '存储桶', accountId: '账号 ID', quotaBytes: '配额字节',
  scanQueued: '扫描任务已排队', corsConfigured: 'CORS 已配置', corsOrigin: '允许来源', bucketCount: '可访问存储桶数',
  sizeBytes: '文件大小', strategy: '上传方式', recovered: '恢复提交', fileId: '文件 ID', targetBucketId: '目标桶 ID',
  expiresAt: '过期时间', maxDownloads: '最大下载次数', passwordProtected: '启用密码保护', deleted: '已清理记录数',
  parentId: '目标文件夹 ID', enabled: '已启用', tokenHash: '分享令牌摘要', status: '状态', error: '错误信息',
  objectKey: '对象路径', sourceBucketId: '源桶 ID', targetId: '目标 ID', targetBucketName: '目标桶名称', createdAt: '创建时间', updatedAt: '更新时间',
};
function auditTarget(entry: { target_id: string | null; details: string }): string {
  let detail: Record<string, unknown> = {};
  try { detail = JSON.parse(entry.details || '{}') as Record<string, unknown>; } catch { /* old malformed record */ }
  const named = detail.name ?? detail.fileName ?? detail.bucketName ?? detail.accountName;
  if (typeof named === 'string' && named.trim()) return named;
  return entry.target_id ? `对象 ID：${entry.target_id}` : '系统操作';
}
function auditDetails(eventType: string, raw: string): string {
  let detail: Record<string, unknown> = {};
  try { detail = JSON.parse(raw || '{}') as Record<string, unknown>; } catch { return raw || '未提供额外详情'; }
  const lines = Object.entries(detail).filter(([, value]) => value !== null && value !== undefined && value !== '').map(([key, value]) => {
    const label = AUDIT_DETAILS_LABELS[key] ?? key;
    let display = value;
    if (typeof value === 'boolean') display = value ? '是' : '否';
    else if (key === 'expiresAt' && typeof value === 'number') display = dateTime(value);
    else if (key === 'sizeBytes' && typeof value === 'number') display = formatBytes(value);
    else if (key === 'quotaBytes' && typeof value === 'number') display = formatBytes(value);
    else if (key === 'strategy' && typeof value === 'string') display = ({ single: '普通上传', multipart: '分段上传' } as Record<string, string>)[value] ?? value;
    else if (key === 'status' && typeof value === 'string') display = ({ ready: '就绪', queued: '排队中', running: '执行中', completed: '已完成', failed: '失败', uploading: '上传中', aborted: '已取消' } as Record<string, string>)[value] ?? value;
    return `${label}：${typeof display === 'object' ? JSON.stringify(display, null, 2) : String(display)}`;
  });
  if (lines.length) return lines.join('\n');
  const fallbacks: Record<string, string> = {
    'setup.completed': '已完成管理员初始化。', 'auth.login': '管理员成功登录。',
    'account.created': 'R2 账号已验证并加密保存。', 'account.deleted': '已删除本地账号配置；不会删除 Cloudflare 账号。',
    'bucket.attached': '存储桶已加入统一存储池。', 'bucket.detached': '已解除本地挂载，不会删除 R2 桶。',
    'bucket.cors.configured': '已检查并尝试配置浏览器跨域访问规则。', 'folder.created': '已在文件目录中创建文件夹。',
    'file.trashed': '文件已移入回收站，R2 对象暂未删除。', 'file.restored': '文件已恢复到原目录。',
    'file.permanently_deleted': '已从 R2 永久删除实际对象。', 'folder.trashed': '文件夹已移入回收站。', 'folder.restored': '文件夹及其子项目已恢复。',
    'share.created': '已创建带访问策略的分享链接。', 'share.revoked': '已撤销分享权限。',
    'share.history.cleared': '已清空分享历史；当前分享链接均已失效。', 'download.started': '已生成短期下载链接；无法确认浏览器最终接收完成。',
    'upload.completed': '上传对象已校验并提交到文件索引。', 'upload.aborted': '上传会话已取消。',
    'migration.created': '跨桶迁移后台任务已创建。', 'account.tested': 'R2 API 连接测试已完成。',
  };
  return fallbacks[eventType] ?? '该事件没有附加详情。';
}

function AuditPage() {
  const audit = useQuery({ queryKey: ['audit'], queryFn: () => api<Array<{ id: number; event_type: string; actor: string; target_id: string | null; details: string; created_at: number }>>('/audit') });
  return <><PageHeading eyebrow="SECURITY" title="安全审计" subtitle="关键操作记录。事件、目标和详情已转换为中文；密钥、Cookie 和完整分享令牌不会被展示。" actions={<RefreshButton label="刷新日志" onRefresh={() => ensureQueriesRefreshed([audit.refetch()])} />} />
    {audit.isLoading ? <LoadingLine /> : audit.isError ? <ErrorBanner message={messageOf(audit.error)} /> : !audit.data?.length ? <div className="panel"><EmptyState icon={ShieldCheck} title="还没有审计事件" description="账号连接、文件操作、分享和迁移操作完成后会写入审计记录。" /></div> : <section className="panel audit-panel"><table className="data-table audit-table" aria-label="安全审计记录"><thead><tr><th scope="col">事件</th><th scope="col">执行者</th><th scope="col">目标</th><th scope="col">详情</th><th scope="col">时间</th></tr></thead><tbody>{audit.data.map((entry) => <tr key={entry.id}><td data-label="事件"><span className="event-type">{AUDIT_EVENT_LABELS[entry.event_type] ?? entry.event_type}</span></td><td data-label="执行者">{entry.actor === 'admin' ? '管理员' : entry.actor}</td><td data-label="目标">{auditTarget(entry)}</td><td data-label="详情" className="audit-details">{auditDetails(entry.event_type, entry.details)}</td><td data-label="时间" className="muted">{new Date(entry.created_at).toLocaleString()}</td></tr>)}</tbody></table></section>}
  </>;
}

function Modal({ title, onClose, children, wide = false, className = '' }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean; className?: string }) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  useEffect(() => { closeRef.current = onClose; }, [onClose]);
  useEffect(() => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const dialog = dialogRef.current;
    if (!dialog?.contains(document.activeElement)) (dialog?.querySelector<HTMLElement>('input, select, button') ?? dialog)?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); closeRef.current(); }
      if (event.key !== 'Tab' || !dialog) return;
      const focusable = Array.from(dialog.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), [tabindex="0"]')).filter((element) => element.getClientRects().length > 0);
      const first = focusable[0]; const last = focusable[focusable.length - 1];
      if (!first) { event.preventDefault(); dialog.focus(); }
      else if (event.shiftKey && (document.activeElement === first || !dialog.contains(document.activeElement))) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && (document.activeElement === last || !dialog.contains(document.activeElement))) { event.preventDefault(); first.focus(); }
    };
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('keydown', onKey); document.body.style.overflow = previousOverflow; if (previousFocus?.isConnected) previousFocus.focus(); };
  }, []);
  return <div className="modal-backdrop" role="presentation" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}><div ref={dialogRef} tabIndex={-1} className={`modal-card ${wide ? 'wide' : ''} ${className}`} role="dialog" aria-modal="true" aria-label={title}><div className="modal-header"><h2 title={title}>{title}</h2><button className="icon-button" onClick={onClose} aria-label="关闭弹窗"><X size={18} /></button></div><div className="modal-body">{children}</div></div></div>;
}

function PublicSharePage() {
  const { token = '' } = useParams();
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  const share = useQuery({ queryKey: ['public-share', token], queryFn: () => api<{ fileName: string; sizeBytes: number; contentType: string; passwordRequired: boolean; expiresAt: number | null; remainingDownloads: number | null }>(`/public/shares/${token}`), retry: false, enabled: /^[A-Za-z0-9_-]{32,128}$/.test(token) });
  const download = useMutation({ mutationFn: () => api<{ url: string; expiresIn: number }>(`/public/shares/${token}/download`, jsonBody({ password: password || undefined })), onSuccess: (result) => { setDone(true); window.location.assign(result.url); }, onError: (e) => setError(messageOf(e)) });
  return <div className="public-share-page"><div className="public-share-header"><Link to="/" className="sidebar-brand"><div className="brand-mark"><Cloud size={21} /></div><div><strong>R2 Drive</strong><small>SECURE SHARED FILE</small></div></Link><Pill tone="success"><ShieldCheck size={12} />安全分享</Pill></div><div className="public-share-card">{share.isLoading ? <LoadingLine /> : share.isError ? <EmptyState icon={AlertCircle} title="分享链接不可用" description={messageOf(share.error)} /> : share.data ? <><div className="public-file-illustration"><FileText size={31} /></div><div className="eyebrow">SHARED FILE</div><h1>{share.data.fileName}</h1><p className="public-file-size">{formatBytes(share.data.sizeBytes)} <span>·</span> {share.data.contentType}</p><div className="public-share-meta"><div><span>链接有效期</span><strong>{dateTime(share.data.expiresAt)}</strong></div><div><span>剩余下载次数</span><strong>{share.data.remainingDownloads ?? '不限'}</strong></div></div>{share.data.passwordRequired && <label className="public-password">提取密码<input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="输入分享密码" autoComplete="off" /></label>}{error && <ErrorBanner message={error} />}<button className="button primary full" disabled={download.isPending || done} onClick={() => download.mutate()}>{download.isPending ? <LoaderCircle size={17} className="spin" /> : <ArrowDownToLine size={17} />}{download.isPending ? '正在准备下载…' : done ? '正在跳转…' : '下载文件'}</button><p className="public-share-note"><LockKeyhole size={13} />下载权限由服务端验证；普通分享使用短期签名 URL，限制次数的分享通过可撤销的流式网关下载。</p></> : null}</div><div className="public-share-footer">Powered by R2 Drive <span>·</span> Cloudflare R2</div></div>;
}

function NotFoundPage() { return <div className="panel"><EmptyState icon={Search} title="页面不存在" description="这个页面可能已移动，或地址输入有误。" action={<Link to="/" className="button primary">返回总览</Link>} /></div>; }

export default App;
