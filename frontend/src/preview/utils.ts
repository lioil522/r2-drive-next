import Papa from 'papaparse';

export type PreviewKind = 'image' | 'video' | 'audio' | 'text' | 'csv' | 'pdf' | 'docx' | 'unsupported';
export type TextEncoding = 'auto' | 'utf-8' | 'gb18030' | 'utf-16le' | 'utf-16be' | 'big5' | 'windows-1252';
export const PREVIEW_LIMITS = { text: 5 * 1024 ** 2, csv: 5 * 1024 ** 2, docx: 20 * 1024 ** 2, pdf: 50 * 1024 ** 2 };
export const TEXT_DISPLAY_LIMIT = 200_000;
export const CSV_ROW_LIMIT = 500;
export const CSV_COLUMN_LIMIT = 100;

const inferredTypes: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', avif: 'image/avif', bmp: 'image/bmp',
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', ogv: 'video/ogg',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac', opus: 'audio/ogg',
  pdf: 'application/pdf', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', tsv: 'text/tab-separated-values', json: 'application/json', xml: 'application/xml',
  log: 'text/plain', yaml: 'text/yaml', yml: 'text/yaml', html: 'text/html', htm: 'text/html', css: 'text/css', js: 'text/javascript',
};

export function fileExtension(name: string): string { return name.includes('.') ? name.split('.').pop()!.toLowerCase() : ''; }

export function previewContentType(file: { name: string; contentType: string }): string {
  const mime = (file.contentType ?? '').split(';')[0].trim().toLowerCase();
  return !mime || mime === 'application/octet-stream' ? inferredTypes[fileExtension(file.name)] ?? 'application/octet-stream' : mime;
}

export function getPreviewKind(file: { name: string; contentType: string }): PreviewKind {
  const ext = fileExtension(file.name);
  const mime = previewContentType(file);
  if (ext === 'docx' || mime === inferredTypes.docx) return 'docx';
  if (ext === 'pdf' || mime === 'application/pdf') return 'pdf';
  if (['csv', 'tsv'].includes(ext) || ['text/csv', 'application/csv', 'text/tab-separated-values'].includes(mime)) return 'csv';
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('text/') || /(?:json|xml|yaml)$/.test(mime) || /^(txt|md|log|json|xml|yaml|yml|ini|conf|toml)$/.test(ext)) return 'text';
  return 'unsupported';
}

/** UTF-8 is validated before falling back to the GBK-compatible GB18030 decoder. */
export function decodePreviewText(buffer: ArrayBuffer, encoding: TextEncoding = 'auto', contentType = ''): { text: string; encoding: string } {
  const bytes = new Uint8Array(buffer);
  const decode = (label: string, fatal = false) => {
    const decoder = new TextDecoder(label, { fatal });
    return { text: decoder.decode(bytes).replace(/^\uFEFF/, ''), encoding: decoder.encoding };
  };
  if (encoding !== 'auto') return decode(encoding);
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return decode('utf-8');
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return decode('utf-16le');
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return decode('utf-16be');

  // Some Windows editors omit the UTF-16 BOM. ASCII/newlines reveal byte order.
  const pairs = Math.floor(Math.min(bytes.length, 2048) / 2);
  let evenZeros = 0; let oddZeros = 0;
  for (let i = 0; i < pairs * 2; i += 2) { if (bytes[i] === 0) evenZeros++; if (bytes[i + 1] === 0) oddZeros++; }
  if (pairs >= 2 && oddZeros / pairs > .25 && evenZeros / pairs < .05) return decode('utf-16le');
  if (pairs >= 2 && evenZeros / pairs > .25 && oddZeros / pairs < .05) return decode('utf-16be');
  try { return decode('utf-8', true); } catch { /* A legacy encoding needs a different decoder. */ }
  const declaredCharset = /charset\s*=\s*["']?([^\s;"']+)/i.exec(contentType)?.[1];
  if (declaredCharset) {
    try { return decode(declaredCharset, true); } catch { /* Invalid or inaccurate charset headers are common in old objects. */ }
  }
  return decode('gb18030');
}

export function parseCsvPreview(text: string, delimiter = '') {
  const result = Papa.parse<string[]>(text, { delimiter, preview: CSV_ROW_LIMIT + 1, skipEmptyLines: true, dynamicTyping: false });
  const columnCount = result.data.reduce((max, row) => Math.max(max, row.length), 0);
  return {
    rows: result.data.slice(0, CSV_ROW_LIMIT).map((row) => row.slice(0, CSV_COLUMN_LIMIT)),
    columns: Math.min(columnCount, CSV_COLUMN_LIMIT),
    truncated: result.meta.truncated || result.data.length > CSV_ROW_LIMIT || columnCount > CSV_COLUMN_LIMIT,
    malformed: result.errors.some((error) => error.type === 'Quotes'),
  };
}

export function csvColumnName(index: number): string {
  let name = '';
  for (let value = index + 1; value > 0; value = Math.floor((value - 1) / 26)) name = String.fromCharCode(65 + (value - 1) % 26) + name;
  return name;
}

export async function fetchPreviewBytes(url: string, limit: number, signal: AbortSignal): Promise<{ buffer: ArrayBuffer; contentType: string }> {
  let response: Response;
  try { response = await fetch(url, { signal, credentials: 'omit', referrerPolicy: 'no-referrer' }); }
  catch (error) {
    if (signal.aborted) throw error;
    throw new Error('无法读取文件内容。请检查网络，或在“账号与存储桶”中为该桶修复 CORS 后重试。');
  }
  if (!response.ok) throw new Error(response.status === 403 ? '预览链接已过期或无权读取，请点击重新加载。' : `读取文件失败（${response.status}），请重试。`);
  const tooLarge = () => new Error(`文件超过 ${limit / 1024 ** 2} MB 预览上限，请下载查看。`);
  if (Number(response.headers.get('content-length')) > limit) { await response.body?.cancel(); throw tooLarge(); }
  const reader = response.body?.getReader();
  if (!reader) throw new Error('无法读取文件内容，请重试。');
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) { await reader.cancel(); throw tooLarge(); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return { buffer: bytes.buffer, contentType: response.headers.get('content-type') ?? '' };
}
