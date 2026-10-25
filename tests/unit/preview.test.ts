import { afterEach, describe, expect, it, vi } from 'vitest';
import { CSV_COLUMN_LIMIT, CSV_ROW_LIMIT, csvColumnName, decodePreviewText, fetchPreviewBytes, getPreviewKind, parseCsvPreview, previewContentType } from '../../frontend/src/preview/utils';

const bytes = (...values: number[]) => new Uint8Array(values).buffer;
const utf8 = (text: string) => new TextEncoder().encode(text).buffer;

describe('text preview decoding', () => {
  it('keeps UTF-8 Chinese and emoji even when the stored charset is inaccurate', () => {
    expect(decodePreviewText(utf8('中文内容 🌲'), 'auto', 'text/plain; charset=gbk')).toEqual({ text: '中文内容 🌲', encoding: 'utf-8' });
    expect(decodePreviewText(utf8('\uFEFF中文')).text).toBe('中文');
  });
  it('detects GBK Chinese instead of introducing replacement characters', () => {
    expect(decodePreviewText(bytes(0xd6, 0xd0, 0xce, 0xc4))).toEqual({ text: '中文', encoding: 'gb18030' });
    expect(decodePreviewText(bytes(0xd6, 0xd0, 0xce, 0xc4), 'auto', 'text/plain; charset=utf-8').text).toBe('中文');
  });
  it('decodes BOM-marked UTF-16 in either byte order', () => {
    expect(decodePreviewText(bytes(0xff, 0xfe, 0x2d, 0x4e, 0x87, 0x65))).toEqual({ text: '中文', encoding: 'utf-16le' });
    expect(decodePreviewText(bytes(0xfe, 0xff, 0x4e, 0x2d, 0x65, 0x87))).toEqual({ text: '中文', encoding: 'utf-16be' });
  });
  it('recognizes UTF-16 without a BOM when ASCII gives a byte-order signal', () => {
    expect(decodePreviewText(bytes(0x41, 0, 0x42, 0, 0x2d, 0x4e, 0x87, 0x65)).text).toBe('AB中文');
    expect(decodePreviewText(bytes(0, 0x41, 0, 0x42, 0x4e, 0x2d, 0x65, 0x87)).text).toBe('AB中文');
  });
  it('supports a declared legacy charset and a manual override', () => {
    const big5 = bytes(0xa4, 0xa4, 0xa4, 0xe5);
    expect(decodePreviewText(big5, 'auto', 'text/plain; charset="Big5"').text).toBe('中文');
    expect(decodePreviewText(big5, 'big5').text).toBe('中文');
    expect(decodePreviewText(bytes(0xe9), 'windows-1252').text).toBe('é');
    expect(decodePreviewText(bytes(0xd6, 0xd0), 'auto', 'text/plain; charset=unknown').text).toBe('中');
  });
  it('accepts empty files', () => {
    expect(decodePreviewText(bytes())).toEqual({ text: '', encoding: 'utf-8' });
  });
});

describe('preview format routing', () => {
  it.each([
    ['说明.TXT', 'application/octet-stream', 'text'],
    ['数据.CSV', 'application/vnd.ms-excel', 'csv'],
    ['数据.tsv', '', 'csv'],
    ['文档.PDF', 'application/octet-stream', 'pdf'],
    ['文档.DOCX', 'application/zip', 'docx'],
    ['without-extension', 'Application/PDF; charset=binary', 'pdf'],
    ['notes', 'text/plain; charset=GBK', 'text'],
    ['data.json', '', 'text'],
    ['photo.jpg', '', 'image'],
    ['video.mp4', '', 'video'],
    ['audio.mp3', '', 'audio'],
    ['旧版.doc', 'application/msword', 'unsupported'],
    ['table.xlsx', 'application/octet-stream', 'unsupported'],
  ])('routes %s (%s) to %s', (name, contentType, kind) => {
    expect(getPreviewKind({ name, contentType })).toBe(kind);
  });
  it('normalizes MIME parameters before extension inference', () => {
    expect(previewContentType({ name: '中文.TXT', contentType: 'Application/Octet-Stream; charset=binary' })).toBe('text/plain');
  });
});

describe('CSV preview', () => {
  it('preserves Chinese, leading zeros, quoted separators, escaped quotes and multiline fields', () => {
    const result = parseCsvPreview('姓名,编号,备注\r\n张三,00123,"第一行,第二项\n他说""你好"""\r\n李四,00001,正常');
    expect(result.rows).toEqual([['姓名', '编号', '备注'], ['张三', '00123', '第一行,第二项\n他说"你好"'], ['李四', '00001', '正常']]);
    expect(result.malformed).toBe(false);
    expect(result.truncated).toBe(false);
  });
  it('auto-detects semicolons and supports explicit TSV parsing', () => {
    expect(parseCsvPreview('姓名;编号\n张三;001').rows[1]).toEqual(['张三', '001']);
    expect(parseCsvPreview('姓名\t编号\r\n张三\t001', '\t').rows[1]).toEqual(['张三', '001']);
  });
  it('limits visible rows and columns and reports truncation accurately', () => {
    const rows = Array.from({ length: CSV_ROW_LIMIT }, (_, i) => `第${i}行,值`).join('\n');
    expect(parseCsvPreview(rows).truncated).toBe(false);
    const extraRow = parseCsvPreview(`${rows}\n额外,值`);
    expect(extraRow.rows).toHaveLength(CSV_ROW_LIMIT);
    expect(extraRow.truncated).toBe(true);
    const extraColumn = parseCsvPreview(Array.from({ length: CSV_COLUMN_LIMIT + 1 }, () => '值').join(','));
    expect(extraColumn.rows[0]).toHaveLength(CSV_COLUMN_LIMIT);
    expect(extraColumn.truncated).toBe(true);
    expect(csvColumnName(26)).toBe('AA');
  });
  it('reports broken quoting and handles empty input', () => {
    expect(parseCsvPreview('name,note\n张三,"未结束').malformed).toBe(true);
    expect(parseCsvPreview('').rows).toEqual([]);
  });
});

describe('bounded preview fetch', () => {
  afterEach(() => vi.unstubAllGlobals());
  const signal = () => new AbortController().signal;
  function mockResponse(response: Response) {
    const fetchMock = vi.fn().mockResolvedValue(response);
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }
  it('joins streamed bytes without decoding chunks separately and forwards cancellation', async () => {
    const response = new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new Uint8Array([0xd6]));
      controller.enqueue(new Uint8Array([0xd0, 0xce, 0xc4]));
      controller.close();
    } }), { headers: { 'content-type': 'text/plain; charset=gbk' } });
    const fetchMock = mockResponse(response);
    const abortSignal = signal();
    const result = await fetchPreviewBytes('https://storage.example/file', 4, abortSignal);
    expect(decodePreviewText(result.buffer).text).toBe('中文');
    expect(result.contentType).toBe('text/plain; charset=gbk');
    expect(fetchMock).toHaveBeenCalledWith('https://storage.example/file', { signal: abortSignal, credentials: 'omit', referrerPolicy: 'no-referrer' });
    expect(response.body!.locked).toBe(false);
  });
  it('rejects and cancels oversized bodies using the declared length', async () => {
    const cancel = vi.fn();
    mockResponse(new Response(new ReadableStream({ cancel }), { headers: { 'content-length': '100' } }));
    await expect(fetchPreviewBytes('https://storage.example/file', 4, signal())).rejects.toThrow('预览上限');
    expect(cancel).toHaveBeenCalledOnce();
  });
  it.each([undefined, '1'])('enforces actual streamed size when Content-Length is %s', async (length) => {
    const cancel = vi.fn();
    mockResponse(new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(5)); }, cancel }), { headers: length ? { 'content-length': length } : {} }));
    await expect(fetchPreviewBytes('https://storage.example/file', 4, signal())).rejects.toThrow('预览上限');
    expect(cancel).toHaveBeenCalledOnce();
  });
  it('returns actionable errors for expired links and CORS/network failures', async () => {
    mockResponse(new Response('', { status: 403 }));
    await expect(fetchPreviewBytes('https://storage.example/file', 4, signal())).rejects.toThrow('预览链接已过期');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    await expect(fetchPreviewBytes('https://storage.example/file', 4, signal())).rejects.toThrow('CORS');
  });
  it('preserves aborts instead of reporting them as network failures', async () => {
    const controller = new AbortController();
    controller.abort();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(controller.signal.reason));
    await expect(fetchPreviewBytes('https://storage.example/file', 4, controller.signal)).rejects.toBe(controller.signal.reason);
  });
});
