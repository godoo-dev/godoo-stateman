// Adapted from Marc Fargas, odoo-toolbox at 01512004814df8887a457e5ed9d6c5769fe3b730.
// SPDX-License-Identifier: LGPL-3.0-only. See NOTICE.md.
import { marked } from 'marked';
import { resolve as resolvePath } from 'path';
import { readFile as fsReadFile } from 'fs/promises';
import createDebug from 'debug';
import juice from 'juice';
import { isMdMarker, isMdFileMarker, isHtmlMarker, isCssMarker, isTranslatedMarker } from './dsl/markers.js';
export interface TranslationEntry {
  field: string;
  lang: string;
  value: unknown;
}
export interface TranslationMeta {
  entries: TranslationEntry[];
}

const debug = createDebug('stateman:content');

/** File reader function signature — injected for testability. */
export type FileReader = (absolutePath: string) => Promise<string>;

/**
 * Default file reader using fs.
 */
export const defaultReadFile: FileReader = path => fsReadFile(path, 'utf-8');

// ---------------------------------------------------------------------------
// Markdown rendering
// ---------------------------------------------------------------------------

async function renderMarkdown(source: string): Promise<string> {
  const html = await marked.parse(source, { async: true });
  return html.trim();
}

// ---------------------------------------------------------------------------
// CSS injection
// ---------------------------------------------------------------------------

/**
 * Apply CSS to an HTML string.
 *
 * @param htmlContent - The HTML content
 * @param cssFile - Relative path to CSS file
 * @param inline - If true, inline styles into elements. If false, inject <style> block.
 * @param projectDir - Project root for resolving relative paths
 * @param readFile - File reader function
 */
export async function applyCss(htmlContent: string, cssFile: string, inline: boolean, projectDir: string, readFile: FileReader): Promise<string> {
  const absPath = resolvePath(projectDir, cssFile);
  const css = await readFile(absPath);
  debug('apply CSS from %s (%d chars, inline=%s)', absPath, css.length, inline);

  if (inline) {
    return juice.inlineContent(htmlContent, css);
  }

  return `<style>${css}</style>\n${htmlContent}`;
}

// ---------------------------------------------------------------------------
// Frontmatter stripping
// ---------------------------------------------------------------------------

/**
 * Strip YAML frontmatter from Markdown source.
 * Frontmatter is delimited by `---` at the start of the file.
 */
function stripFrontmatter(source: string): string {
  const match = source.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/);
  if (match) {
    return source.slice(match[0].length);
  }
  return source;
}

// ---------------------------------------------------------------------------
// renderMarkerValue — process a single field value
// ---------------------------------------------------------------------------

/**
 * Process a field value, resolving any content markers into their final string form.
 *
 * - Plain values (string, number, boolean, null, arrays, objects): pass through
 * - MdMarker: render Markdown source to HTML
 * - MdFileMarker: read file, render Markdown to HTML
 * - HtmlMarker: unwrap to the raw value string
 * - Other markers (CssMarker, TranslatedMarker): handled by callers or later tasks
 */
export async function renderMarkerValue(value: unknown, projectDir: string, readFile: FileReader): Promise<unknown> {
  if (isMdMarker(value)) {
    debug('render md marker (%d chars)', value.source.length);
    return renderMarkdown(value.source);
  }

  if (isMdFileMarker(value)) {
    const absPath = resolvePath(projectDir, value.path);
    debug('render mdFile marker: %s', absPath);
    let source = await readFile(absPath);

    // Strip frontmatter unless explicitly disabled
    if (value.stripFrontmatter !== false) {
      source = stripFrontmatter(source);
    }

    const html = await renderMarkdown(source);
    if (value.css !== undefined) {
      return applyCss(html, value.css, value.inlineCss ?? true, projectDir, readFile);
    }
    return html;
  }

  if (isCssMarker(value)) {
    return applyCss(value.html, value.cssFile, value.inline ?? true, projectDir, readFile);
  }

  if (isHtmlMarker(value)) {
    return value.value;
  }

  // Non-marker values pass through
  return value;
}

// ---------------------------------------------------------------------------
// Sanitization heuristics
// ---------------------------------------------------------------------------

export interface SanitizationWarning {
  pattern: string;
  message: string;
}

/**
 * Heuristic check: scan HTML for patterns that Odoo's sanitizer would strip.
 * Returns warnings — not errors. The post-apply re-plan is the definitive check.
 *
 * `fieldAttrs` is the field's `fields_get` description. Odoo 18 leaves
 * `sanitize_form` and `sanitize_conditional_comments` out of it, so form controls
 * and conditional comments are reported only when the caller sets that key to
 * `true` from the field's definition. No warning does not mean they are kept.
 * @see atlas:base/html-sanitizer-removed-markup
 */
export function checkSanitization(html: string, fieldAttrs: Record<string, unknown>): SanitizationWarning[] {
  if (!fieldAttrs.sanitize) return [];

  const warnings: SanitizationWarning[] = [];

  // <script> — always stripped when sanitize=true
  if (/<script[\s>]/i.test(html)) {
    warnings.push({
      pattern: 'script',
      message: 'HTML contains <script> tag that will be stripped',
    });
  }

  // <style> blocks — stripped when sanitize_tags=true
  if (fieldAttrs.sanitize_tags !== false && /<style[\s>]/i.test(html)) {
    warnings.push({
      pattern: 'style',
      message: 'HTML contains <style> block likely stripped (sanitize_tags=true)',
    });
  }

  // Event handlers — always stripped when sanitize=true, even with sanitize_attributes=false
  if (/<[a-z](?:"[^"]*"|'[^']*'|[^'"<>])*?(?<=[\s/"'])on\w+\s*=/i.test(html)) {
    warnings.push({
      pattern: 'event_handler',
      message: 'HTML contains event handler attributes that will be stripped',
    });
  }

  // <form>, <input>, <select>, <textarea> — stripped when sanitize_form=true, which fields_get does not report
  if (fieldAttrs.sanitize_form === true && /<(form|input|select|textarea)[\s>]/i.test(html)) {
    warnings.push({
      pattern: 'form',
      message: 'HTML contains form elements likely stripped (sanitize_form=true)',
    });
  }

  // <iframe>, <embed>, <object> — always stripped when sanitize=true
  if (/<(iframe|embed|object)[\s>]/i.test(html)) {
    warnings.push({
      pattern: 'embed',
      message: 'HTML contains <iframe>/<embed>/<object> that will be stripped',
    });
  }

  // Conditional comments — stripped when sanitize_conditional_comments=true, which fields_get does not report
  if (fieldAttrs.sanitize_conditional_comments === true && /<!--\[if/i.test(html)) {
    warnings.push({
      pattern: 'conditional_comment',
      message: 'HTML contains IE conditional comments likely stripped (sanitize_conditional_comments=true)',
    });
  }

  // Inline style="" — stripped only when strip_style=true
  if (fieldAttrs.strip_style && /\bstyle\s*=/i.test(html)) {
    warnings.push({
      pattern: 'inline_style',
      message: 'HTML contains inline style attributes that will be stripped (strip_style=true)',
    });
  }

  // class="" — stripped only when strip_classes=true
  if (fieldAttrs.strip_classes && /\bclass\s*=/i.test(html)) {
    warnings.push({
      pattern: 'class',
      message: 'HTML contains class attributes that will be stripped (strip_classes=true)',
    });
  }

  return warnings;
}

// ---------------------------------------------------------------------------
// extractTranslations — walk field values, extract translated() markers
// ---------------------------------------------------------------------------

/**
 * Process all field values, extracting translated() markers into separate
 * translation metadata and resolving the default value into resolvedValues.
 */
export async function extractTranslations(
  values: Record<string, unknown>,
  projectDir: string,
  readFile: FileReader,
): Promise<{ resolvedValues: Record<string, unknown>; translations: TranslationMeta }> {
  const resolvedValues: Record<string, unknown> = {};
  const entries: TranslationEntry[] = [];

  for (const [field, value] of Object.entries(values)) {
    if (isTranslatedMarker(value)) {
      // Resolve the default value (may be md/mdFile/string)
      resolvedValues[field] = await renderMarkerValue(value.defaultValue, projectDir, readFile);

      // Resolve each translation
      for (const [lang, transValue] of Object.entries(value.translations)) {
        const resolved = await renderMarkerValue(transValue, projectDir, readFile);
        entries.push({ field, lang, value: resolved });
      }
    } else {
      // Process non-translated markers (md, mdFile, withCss, html, or plain values)
      resolvedValues[field] = await renderMarkerValue(value, projectDir, readFile);
    }
  }

  return { resolvedValues, translations: { entries } };
}
