import { Component, lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowDownToLine, FileText, Info, LoaderCircle, RefreshCw } from 'lucide-react';
import type { FileItem } from '../../../packages/contracts/api';
import { api } from '../api';
import { fetchPreviewBytes, getPreviewKind, PREVIEW_LIMITS } from './utils';
import TextPreview from './TextPreview';

const PdfPreview = lazy(() => import('./PdfPreview'));
const DocxPreview = lazy(() => import('./DocxPreview'));

class PreviewBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? <div className="preview-placeholder" role="alert">预览组件加载失败，请重新打开预览，或下载文件查看。</div> : this.props.children; }
}

export default function FilePreview({ file, onDownload }: { file: FileItem; onDownload: () => void }) {
  const kind = getPreviewKind(file);
  const [attempt, setAttempt] = useState(0);
  const [mediaError, setMediaError] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const needsBytes = kind === 'text' || kind === 'csv' || kind === 'docx' || kind === 'pdf';
  const limit = needsBytes ? PREVIEW_LIMITS[kind] : Infinity;
  const allowed = !file.isFolder && file.status === 'ready' && kind !== 'unsupported' && file.sizeBytes <= limit;
  const previewUrl = useQuery({
    queryKey: ['preview-url', file.id, file.updatedAt, attempt],
    queryFn: ({ signal }) => api<{ url: string; expiresIn: number }>(`/files/${file.id}/preview-url`, { signal }),
    enabled: allowed, retry: false, refetchOnWindowFocus: false, staleTime: Infinity, gcTime: 0,
  });
  const content = useQuery({
    queryKey: ['preview-content', file.id, file.updatedAt, attempt, previewUrl.data?.url],
    queryFn: ({ signal }) => fetchPreviewBytes(previewUrl.data!.url, limit, signal),
    enabled: allowed && needsBytes && Boolean(previewUrl.data?.url), retry: false, refetchOnWindowFocus: false, staleTime: Infinity, gcTime: 0,
  });
  const cause = previewUrl.error ?? content.error;
  useEffect(() => {
    const media = containerRef.current?.querySelector<HTMLMediaElement>('video, audio');
    // Capture the element now: the ref is cleared when switching or closing previews.
    return () => { media?.pause(); };
  }, [previewUrl.data?.url, mediaError]);
  let unavailable = '';
  if (file.status !== 'ready') unavailable = '文件尚未就绪，完成上传或迁移后即可预览。';
  else if (kind === 'unsupported') unavailable = '此格式暂不支持内嵌预览，可下载查看。';
  else if (file.sizeBytes > limit) unavailable = `文件超过 ${limit / 1024 ** 2} MB 预览上限，请下载查看。`;
  else if (cause) unavailable = cause instanceof Error ? cause.message : '读取文件失败，请重试。';
  else if (mediaError) unavailable = '浏览器无法预览此媒体格式，请下载查看。';

  let body: ReactNode;
  if (unavailable) body = <div className="preview-placeholder" role={cause || mediaError ? 'alert' : undefined}><Info size={25} /><span>{unavailable}</span><div className="preview-fallback-actions">{(cause || mediaError) && <button className="button secondary small" onClick={() => { setMediaError(false); setAttempt((value) => value + 1); }}><RefreshCw size={14} />重新加载</button>}<button className="button secondary small" disabled={file.status !== 'ready'} onClick={onDownload}><ArrowDownToLine size={14} />下载文件</button></div></div>;
  else if (!previewUrl.data || (needsBytes && !content.data)) body = <div className="loading-line" role="status"><LoaderCircle className="spin" size={18} />正在读取文件…</div>;
  else if (kind === 'image') body = <img src={previewUrl.data.url} alt={file.name} onError={() => setMediaError(true)} />;
  else if (kind === 'video') body = <video controls playsInline preload="metadata" src={previewUrl.data.url} onError={() => setMediaError(true)} />;
  else if (kind === 'audio') body = <audio controls preload="metadata" src={previewUrl.data.url} onError={() => setMediaError(true)} />;
  else if ((kind === 'text' || kind === 'csv') && content.data) body = <TextPreview buffer={content.data.buffer} contentType={content.data.contentType || file.contentType} name={file.name} csv={kind === 'csv'} />;
  else if (kind === 'pdf' && content.data) body = <PdfPreview buffer={content.data.buffer} name={file.name} />;
  else if (kind === 'docx' && content.data) body = <DocxPreview buffer={content.data.buffer} name={file.name} />;
  else body = <div className="preview-placeholder"><FileText size={25} />无法预览此文件。</div>;

  return <div ref={containerRef} className={`file-preview ${needsBytes ? 'file-preview-document' : ''}`}><PreviewBoundary key={`${file.id}:${attempt}`}><Suspense fallback={<div className="loading-line"><LoaderCircle className="spin" size={18} />正在加载预览组件…</div>}>{body}</Suspense></PreviewBoundary></div>;
}
