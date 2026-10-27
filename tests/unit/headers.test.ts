import { beforeAll, describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// 前端静态资源由 Cloudflare Static Assets（assets.directory=./dist）直接服务，
// 不经 Worker，因此需要 _headers 文件为前端 HTML/静态资源附加 CSP。
// 该测试验证源文件 frontend/public/_headers 存在、包含正确 CSP 且路径规则覆盖 index.html。

const headersPath = resolve(dirname(fileURLToPath(import.meta.url)), '../../frontend/public/_headers');

function parseBlocks(text: string): { path: string; headers: Record<string, string> }[] {
  const blocks: { path: string; headers: Record<string, string> }[] = [];
  let current: { path: string; headers: Record<string, string> } | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (/^[ \t]/.test(line)) {
      // 缩进行 = 头定义
      const idx = line.indexOf(':');
      if (idx === -1) continue;
      const name = line.slice(0, idx).trim();
      const value = line.slice(idx + 1).trim();
      current!.headers[name] = value;
    } else {
      current = { path: line.trim(), headers: {} };
      blocks.push(current);
    }
  }
  return blocks;
}

function normalizeCsp(value: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const directive of value.split(';')) {
    const trimmed = directive.trim();
    if (!trimmed) continue;
    const space = trimmed.indexOf(' ');
    const name = trimmed.slice(0, space === -1 ? trimmed.length : space);
    const value = space === -1 ? '' : trimmed.slice(space + 1).trim();
    result[name] = value;
  }
  return result;
}

describe('frontend _headers CSP', () => {
  let blocks: { path: string; headers: Record<string, string> }[];

  beforeAll(async () => {
    const text = await readFile(headersPath, 'utf8');
    blocks = parseBlocks(text);
  });

  it('defines at least one rule that covers the HTML document (/*)', () => {
    expect(blocks.some((block) => block.path === '/*')).toBe(true);
  });

  it('sets a Content-Security-Policy header on the /* rule', () => {
    const block = blocks.find((block) => block.path === '/*');
    expect(block).toBeDefined();
    expect(block!.headers['Content-Security-Policy']).toBeTruthy();
  });

  it('enforces a strict default-src and baseline hardening directives', () => {
    const block = blocks.find((block) => block.path === '/*')!;
    const csp = normalizeCsp(block.headers['Content-Security-Policy']);
    expect(csp['default-src']).toContain("'self'");
    expect(csp['object-src']).toBe("'none'");
    expect(csp['base-uri']).toContain("'self'");
    expect(csp['frame-ancestors']).toBe("'none'");
    expect(csp['form-action']).toContain("'self'");
  });

  it('does not grant unsafe-inline or unsafe-eval to scripts (no inline scripts in the app)', () => {
    const block = blocks.find((block) => block.path === '/*')!;
    const csp = normalizeCsp(block.headers['Content-Security-Policy']);
    expect(csp['script-src']).toBeDefined();
    expect(csp['script-src']).not.toContain('unsafe-inline');
    expect(csp['script-src']).not.toContain('unsafe-eval');
    expect(csp['script-src']).toContain("'self'");
  });

  it('allows the same-origin PDF.js module worker via worker-src', () => {
    const block = blocks.find((block) => block.path === '/*')!;
    const csp = normalizeCsp(block.headers['Content-Security-Policy']);
    expect(csp['worker-src']).toContain("'self'");
  });

  it('allows R2 presigned media, data/blob images, and DOCX base64 images', () => {
    const block = blocks.find((block) => block.path === '/*')!;
    const csp = normalizeCsp(block.headers['Content-Security-Policy']);
    expect(csp['img-src']).toContain('data:');
    expect(csp['img-src']).toContain('blob:');
    expect(csp['img-src']).toContain('https://*.r2.cloudflarestorage.com');
    expect(csp['media-src']).toContain('https://*.r2.cloudflarestorage.com');
  });

  it('allows same-origin API and R2 byte fetches used by preview', () => {
    const block = blocks.find((block) => block.path === '/*')!;
    const csp = normalizeCsp(block.headers['Content-Security-Policy']);
    expect(csp['connect-src']).toContain("'self'");
    expect(csp['connect-src']).toContain('https://*.r2.cloudflarestorage.com');
  });

  it('allows fonts from self/data (Vite fonts + PDF.js standard_fonts)', () => {
    const block = blocks.find((block) => block.path === '/*')!;
    const csp = normalizeCsp(block.headers['Content-Security-Policy']);
    expect(csp['font-src']).toContain("'self'");
    expect(csp['font-src']).toContain('data:');
  });
});
