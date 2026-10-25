import { useMemo, useState } from 'react';
import { AlignLeft, Table2 } from 'lucide-react';
import { CSV_COLUMN_LIMIT, CSV_ROW_LIMIT, csvColumnName, decodePreviewText, fileExtension, parseCsvPreview, TEXT_DISPLAY_LIMIT, type TextEncoding } from './utils';

export default function TextPreview({ buffer, contentType, name, csv }: { buffer: ArrayBuffer; contentType: string; name: string; csv: boolean }) {
  const [encoding, setEncoding] = useState<TextEncoding>('auto');
  const [delimiter, setDelimiter] = useState(fileExtension(name) === 'tsv' ? '\t' : '');
  const [raw, setRaw] = useState(false);
  const decoded = useMemo(() => decodePreviewText(buffer, encoding, contentType), [buffer, encoding, contentType]);
  const table = useMemo(() => csv ? parseCsvPreview(decoded.text, delimiter) : null, [csv, decoded.text, delimiter]);
  const showTable = table && !raw;
  return <div className="document-preview">
    <div className="preview-toolbar">
      <span className="preview-format">{showTable ? <Table2 size={15} /> : <AlignLeft size={15} />}{showTable ? '表格预览' : '文本预览'}</span>
      <label>编码<select aria-label="文本编码" value={encoding} onChange={(event) => setEncoding(event.target.value as TextEncoding)}>
        <option value="auto">自动（{decoded.encoding.toUpperCase()}）</option><option value="utf-8">UTF-8</option><option value="gb18030">GB18030 / GBK</option><option value="utf-16le">UTF-16 LE</option><option value="utf-16be">UTF-16 BE</option><option value="big5">Big5</option><option value="windows-1252">Windows-1252</option>
      </select></label>
      {csv && <><label>分隔符<select aria-label="CSV 分隔符" value={delimiter} onChange={(event) => setDelimiter(event.target.value)}><option value="">自动</option><option value=",">逗号</option><option value=";">分号</option><option value={'\t'}>制表符</option><option value="|">竖线</option></select></label><button className="button ghost small" onClick={() => setRaw(!raw)}>{raw ? '查看表格' : '查看原文'}</button></>}
    </div>
    {!decoded.text ? <div className="preview-placeholder">这个文件是空的。</div> : showTable ? <div className="csv-preview-scroll" role="region" aria-label="CSV 表格内容" tabIndex={0}><table className="csv-preview-table"><thead><tr><th scope="col">#</th>{Array.from({ length: table.columns }, (_, index) => <th scope="col" key={index}>{csvColumnName(index)}</th>)}</tr></thead><tbody>{table.rows.map((row, rowIndex) => <tr key={rowIndex}><th scope="row">{rowIndex + 1}</th>{Array.from({ length: table.columns }, (_, colIndex) => <td key={colIndex}>{row[colIndex] ?? ''}</td>)}</tr>)}</tbody></table></div> : <pre className="text-preview-content" tabIndex={0} aria-label="文本内容">{decoded.text.slice(0, TEXT_DISPLAY_LIMIT)}</pre>}
    <div className="preview-caption">{showTable ? `${table.rows.length} 行 · ${table.columns} 列` : `${decoded.text.length.toLocaleString()} 个字符`} · {decoded.encoding.toUpperCase()}
      {showTable && table.truncated ? ` · 仅显示前 ${CSV_ROW_LIMIT} 行 / ${CSV_COLUMN_LIMIT} 列，请下载查看完整内容。` : !showTable && decoded.text.length > TEXT_DISPLAY_LIMIT ? ` · 仅显示前 ${TEXT_DISPLAY_LIMIT.toLocaleString()} 个字符。` : ''}
      {showTable && table.malformed && ' · CSV 引号格式不完整，可切换“查看原文”。'}
    </div>
  </div>;
}
