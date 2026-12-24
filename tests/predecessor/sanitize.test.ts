// Adapted from Marc Fargas, odoo-toolbox at 01512004814df8887a457e5ed9d6c5769fe3b730.
// SPDX-License-Identifier: LGPL-3.0-only. See NOTICE.md.
import { describe, it, expect } from 'vitest';
import { checkSanitization } from '../../src/content.js';

// The keys Odoo 18 returns from fields_get; it reports neither sanitize_form nor sanitize_conditional_comments.
function makeFieldAttrs(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sanitize: true,
    sanitize_tags: true,
    sanitize_attributes: true,
    sanitize_style: false,
    strip_style: false,
    strip_classes: false,
    ...overrides,
  };
}

describe('checkSanitization', () => {
  it('warns about <script> tags when sanitize=true', () => {
    const warnings = checkSanitization('<p>ok</p><script>alert(1)</script>', makeFieldAttrs());
    expect(warnings).toContainEqual(expect.objectContaining({ pattern: 'script' }));
  });

  it('warns about <style> blocks when sanitize_tags=true', () => {
    const warnings = checkSanitization('<style>h1{color:red}</style><h1>Hi</h1>', makeFieldAttrs());
    expect(warnings).toContainEqual(expect.objectContaining({ pattern: 'style' }));
  });

  it('does not warn about <style> when sanitize_tags=false', () => {
    const warnings = checkSanitization('<style>h1{}</style>', makeFieldAttrs({ sanitize_tags: false }));
    expect(warnings.find(w => w.pattern === 'style')).toBeUndefined();
  });

  it.each([true, false])('warns about event handlers when sanitize_attributes=%s', sanitize_attributes => {
    const warnings = checkSanitization('<div onclick="alert(1)">Hi</div>', makeFieldAttrs({ sanitize_attributes }));
    expect(warnings).toContainEqual(expect.objectContaining({ pattern: 'event_handler' }));
  });

  it.each(['<p title=">" onclick="x()">A</p>', '<svg/onload=x()>', '<img src="x"onerror="a()">', "<p\nonclick='x()'>A</p>"])(
    'finds the event handler in %s',
    html => {
      expect(checkSanitization(html, makeFieldAttrs())).toEqual([expect.objectContaining({ pattern: 'event_handler' })]);
    },
  );

  it.each(['<a href="/?online=1">A</a>', '<p title="x onclick=1">A</p>', '<p title="onclick=1">A</p>', '<p>set online = true</p>'])(
    'finds no event handler in %s',
    html => {
      expect(checkSanitization(html, makeFieldAttrs())).toEqual([]);
    },
  );

  it('warns about <form> elements when sanitize_form=true', () => {
    const warnings = checkSanitization('<form><input type="text"></form>', makeFieldAttrs({ sanitize_form: true }));
    expect(warnings).toContainEqual(expect.objectContaining({ pattern: 'form' }));
  });

  it('warns about conditional comments when sanitize_conditional_comments=true', () => {
    const warnings = checkSanitization('<!--[if mso]><p>M</p><![endif]-->', makeFieldAttrs({ sanitize_conditional_comments: true }));
    expect(warnings).toEqual([expect.objectContaining({ pattern: 'conditional_comment' })]);
  });

  it.each([
    ['res.partner.comment', {}],
    ['res.company.invoice_terms_html', { sanitize_attributes: false }],
    ['mail.template.body_html', { sanitize_tags: false, sanitize_attributes: false }],
  ])('does not guess about forms or conditional comments from the fields_get of %s', (_field, attrs) => {
    const html = '<form action="/x"><input name="a"><select></select><textarea></textarea></form><!--[if mso]><p>M</p><![endif]-->';
    expect(checkSanitization(html, makeFieldAttrs(attrs))).toEqual([]);
    expect(checkSanitization(html, makeFieldAttrs({ ...attrs, sanitize_form: false, sanitize_conditional_comments: false }))).toEqual([]);
  });

  it('warns about <iframe> when sanitize=true', () => {
    const warnings = checkSanitization('<iframe src="http://evil.com"></iframe>', makeFieldAttrs());
    expect(warnings).toContainEqual(expect.objectContaining({ pattern: 'embed' }));
  });

  it('warns about inline style attrs when strip_style=true', () => {
    const warnings = checkSanitization('<p style="color:red">Hi</p>', makeFieldAttrs({ strip_style: true }));
    expect(warnings).toContainEqual(expect.objectContaining({ pattern: 'inline_style' }));
  });

  it('warns about class attrs when strip_classes=true', () => {
    const warnings = checkSanitization('<p class="foo">Hi</p>', makeFieldAttrs({ strip_classes: true }));
    expect(warnings).toContainEqual(expect.objectContaining({ pattern: 'class' }));
  });

  it('returns empty array for clean HTML', () => {
    const warnings = checkSanitization('<p>Hello <strong>world</strong></p>', makeFieldAttrs());
    expect(warnings).toEqual([]);
  });

  it('returns empty array when sanitize=false', () => {
    const warnings = checkSanitization('<script>x</script>', makeFieldAttrs({ sanitize: false }));
    expect(warnings).toEqual([]);
  });
});
