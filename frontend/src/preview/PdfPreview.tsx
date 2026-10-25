import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, FileText, LoaderCircle, Minus, Plus } from 'lucide-react';
import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy, type RenderTask } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

GlobalWorkerOptions.workerSrc = workerUrl;

export default function PdfPreview({ buffer, name }: { buffer: ArrayBuffer; name: string }) {
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null);
  const [pageNumber, setPageNumber] = useState(1);
  const [zoom, setZoom] = useState(1);
  const [width, setWidth] = useState(600);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    const base = `${import.meta.env.BASE_URL}pdfjs/`;
    // PDF.js transfers its input buffer to its worker. Keep the query's copy intact.
    const task = getDocument({ data: new Uint8Array(buffer.slice(0)), cMapUrl: `${base}cmaps/`, cMapPacked: true, standardFontDataUrl: `${base}standard_fonts/`, wasmUrl: `${base}wasm/`, iccUrl: `${base}iccs/` });
    setPdf(null); setPageNumber(1); setError(''); setBusy(true);
    void task.promise.then((document) => { if (!cancelled) setPdf(document); }).catch((cause: unknown) => {
      if (cancelled) return;
      setBusy(false);
      setError(cause instanceof Error && cause.name === 'PasswordException' ? '此 PDF 已加密，请下载后输入密码查看。' : '无法解析 PDF，文件可能损坏，请下载查看。');
    });
    return () => { cancelled = true; void task.destroy().catch(() => undefined); };
  }, [buffer]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.max(120, entry.contentRect.width - 32)));
    observer.observe(container);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!pdf) return;
    let cancelled = false;
    let renderTask: RenderTask | undefined;
    setBusy(true); setError('');
    void pdf.getPage(pageNumber).then(async (page) => {
      const canvas = canvasRef.current;
      if (cancelled || !canvas) return;
      const natural = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: width / natural.width * zoom });
      // Cap the canvas pixel budget so unusually tall pages remain renderable.
      const outputScale = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(12_000_000 / (viewport.width * viewport.height)));
      canvas.width = Math.max(1, Math.floor(viewport.width * outputScale));
      canvas.height = Math.max(1, Math.floor(viewport.height * outputScale));
      canvas.style.width = `${viewport.width}px`; canvas.style.height = `${viewport.height}px`;
      renderTask = page.render({ canvas, viewport, transform: [outputScale, 0, 0, outputScale, 0, 0] });
      await renderTask.promise;
      if (!cancelled) setBusy(false);
    }).catch(() => { if (!cancelled) { setBusy(false); setError('这一页暂时无法显示，请尝试其他页面或下载查看。'); } });
    return () => { cancelled = true; renderTask?.cancel(); };
  }, [pdf, pageNumber, width, zoom]);

  return <div className="document-preview">
    <div className="preview-toolbar pdf-toolbar"><span className="preview-format"><FileText size={15} />PDF</span><div className="pdf-page-controls"><button className="icon-button" aria-label="上一页" disabled={!pdf || pageNumber <= 1} onClick={() => setPageNumber((value) => value - 1)}><ChevronLeft size={18} /></button><span aria-live="polite">{pageNumber} / {pdf?.numPages ?? '—'} 页</span><button className="icon-button" aria-label="下一页" disabled={!pdf || pageNumber >= pdf.numPages} onClick={() => setPageNumber((value) => value + 1)}><ChevronRight size={18} /></button></div><div className="pdf-zoom-controls"><button className="icon-button" aria-label="缩小 PDF" disabled={zoom <= .5} onClick={() => setZoom((value) => Math.max(.5, value - .25))}><Minus size={16} /></button><button className="button ghost small" title="恢复适合宽度" onClick={() => setZoom(1)}>{Math.round(zoom * 100)}%</button><button className="icon-button" aria-label="放大 PDF" disabled={zoom >= 2} onClick={() => setZoom((value) => Math.min(2, value + .25))}><Plus size={16} /></button></div></div>
    <div ref={containerRef} className="pdf-preview-scroll" role="region" aria-label="PDF 页面" tabIndex={0}>
      {busy && !error && <div className="pdf-loading" role="status"><LoaderCircle className="spin" size={18} />正在渲染 PDF…</div>}
      {error && <div className="preview-placeholder" role="alert">{error}</div>}
      <canvas ref={canvasRef} aria-label={`${name}，第 ${pageNumber} 页`} style={{ visibility: busy || error ? 'hidden' : 'visible' }} />
    </div>
    <div className="preview-caption">{pdf ? `共 ${pdf.numPages} 页 · ` : ''}点击百分比可恢复适合宽度</div>
  </div>;
}
