import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import HelpDetails from '../../frontend/src/HelpDetails';

describe('collapsible page help', () => {
  it('uses native disclosure elements and starts collapsed', () => {
    const markup = renderToStaticMarkup(createElement(HelpDetails, { title: '保护范围与限制' }, '仅限本应用。'));
    expect(markup).toContain('<details class="help-details">');
    expect(markup).toContain('<summary>保护范围与限制</summary>');
    expect(markup).not.toMatch(/\sopen(?:[\s=>])/);
  });

  it('keeps detailed instructions and links available', () => {
    const markup = renderToStaticMarkup(createElement(HelpDetails, { title: '配置说明' },
      createElement('a', { href: 'https://dash.cloudflare.com/profile/api-tokens' }, '创建只读 Token')));
    expect(markup).toContain('<div class="help-details-body">');
    expect(markup).toContain('href="https://dash.cloudflare.com/profile/api-tokens"');
    expect(markup).toContain('创建只读 Token');
  });

  it('escapes the title and plain-text body', () => {
    const markup = renderToStaticMarkup(createElement(HelpDetails, { title: '<script>' }, '<script>alert(1)</script>'));
    expect(markup).not.toContain('<script>');
    expect(markup).toContain('&lt;script&gt;');
  });
});
