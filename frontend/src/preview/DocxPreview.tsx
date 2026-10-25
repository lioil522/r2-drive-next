import { useEffect, useState } from 'react';
import mammoth from 'mammoth';
import DOMPurify from 'dompurify';
import { FileText, LoaderCircle } from 'lucide-react';

export default function DocxPreview({ buffer, name }: { buffer: ArrayBuffer; name: string }) {
  const [html, setHtml] = useState<string | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let cancelled = false;
    setHtml(null); setError('');
    void mammoth.convertToHtml({ arrayBuffer: buffer }, { externalFileAccess: false, includeEmbeddedStyleMap: false, styleMap: ['u => u'] }).then((result) => {
      if (cancelled) return;
      const fragment = DOMPurify.sanitize(result.value, {
        ALLOWED_TAGS: ['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'strong', 'em', 'u', 's', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'br', 'hr', 'blockquote', 'pre', 'code', 'sub', 'sup', 'span', 'img'],
        ALLOWED_ATTR: ['src', 'alt', 'colspan', 'rowspan', 'start'], ALLOW_DATA_ATTR: false, RETURN_DOM: true,
      });
      if (!(fragment instanceof HTMLElement)) throw new Error('Invalid document content');
      for (const image of fragment.querySelectorAll('img')) {
        if (!/^data:image\/(png|jpeg|gif|webp|bmp);base64,/i.test(image.getAttribute('src') ?? '')) image.remove();
      }
      setHtml(fragment.innerHTML || '<p>文档没有可预览的内容。</p>');
    }).catch(() => { if (!cancelled) setError('无法解析 DOCX。文件可能已损坏、已加密，或不是有效的 .docx 文档，请下载查看。'); });
    return () => { cancelled = true; };
  }, [buffer]);
  if (error) return <div className="preview-placeholder" role="alert"><FileText size={27} /><span>{error}</span></div>;
  if (html === null) return <div className="loading-line"><LoaderCircle className="spin" size={18} />正在解析 Word 文档…</div>;
  const srcDoc = `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><style>html{background:#f0f3ef}body{box-sizing:border-box;max-width:820px;min-height:100vh;margin:0 auto;padding:30px;background:white;color:#34453b;font:15px/1.85 system-ui,'Microsoft YaHei',sans-serif;overflow-wrap:anywhere}h1,h2,h3{line-height:1.5}p{margin:0 0 1em}img{max-width:100%;height:auto}table{border-collapse:collapse;max-width:100%;margin:16px 0;display:block;overflow:auto}td,th{padding:8px 12px;border:1px solid #dce4dd;min-width:60px}blockquote{border-left:3px solid #9ebaa5;margin:12px 0;padding-left:16px}pre{white-space:pre-wrap}li p{margin:0}@media(max-width:480px){body{padding:18px;font-size:14px}}</style></head><body>${html}</body></html>`;
  return <div className="document-preview"><div className="preview-toolbar"><span className="preview-format"><FileText size={15} />Word 文档</span><span className="muted">DOCX</span></div><iframe className="docx-preview-frame" title={`Word 预览 ${name}`} sandbox="" referrerPolicy="no-referrer" srcDoc={srcDoc} /><div className="preview-caption">展示正文、标题、列表、表格与内嵌图片；复杂分页和排版以原文档为准。</div></div>;
}
