import { describe, expect, it } from 'vitest';
import { inspectResources, plan, ref, resource, translated } from '../src/index.js';
import type { Inspection, Plan } from '../src/index.js';
import { diffInspections, renderPlanHtml, renderPlanMarkdown } from '../src/report.js';
import { FakeClient } from './fake-client.js';

const base = (): Promise<Inspection> =>
  inspectResources([
    resource('x', 'r.parent', { name: 'Parent' }),
    resource('x', 'r.child', { name: 'Child', parent_id: ref('r.parent') }),
    resource('x', 'r.alone', { name: 'Alone' }),
  ]);

describe('diffInspections', () => {
  it('reports added, removed and changed resources', async () => {
    const before = await base();
    const after = await inspectResources([
      resource('x', 'r.parent', { name: 'Parent 2' }),
      resource('x', 'r.child', { name: 'Child', parent_id: ref('r.parent') }),
      resource('x', 'r.new', { name: 'New' }),
    ]);
    const diff = diffInspections(before, after);
    expect(diff.added.map(r => r.externalId)).toEqual(['r.new']);
    expect(diff.removed.map(r => r.externalId)).toEqual(['r.alone']);
    expect(diff.changed).toEqual([{ externalId: 'r.parent', model: 'x', changes: [{ kind: 'value', field: 'name', before: 'Parent', after: 'Parent 2' }] }]);
    expect(diff.unchanged).toEqual(['r.child']);
  });

  it('tracks ref, parent scope, dependencies and translations when values are identical', async () => {
    const before = await base();
    const after: Inspection = structuredClone(before);
    const child = after.resources.find(r => r.externalId === 'r.child')!;
    child.options = { dependsOn: ['r.alone'] };
    child.parentScope = { parentExternalId: 'r.parent', inverseField: 'parent_id' };
    child.ref = { __type: 'lookup', model: 'x', domain: { name: 'Child' } };
    const translatedAfter = await inspectResources([resource('x', 'r.alone', { name: translated('Alone', { es_ES: 'Sola' }) })]);
    after.resources[after.resources.findIndex(r => r.externalId === 'r.alone')] = translatedAfter.resources[0];
    const diff = diffInspections(before, after);
    const kinds = Object.fromEntries(diff.changed.map(c => [c.externalId, c.changes.map(change => change.kind)]));
    expect(kinds).toEqual({ 'r.alone': ['translations'], 'r.child': ['ref', 'parentScope', 'dependsOn'] });
  });

  it('treats an explicit null as different from an absent field', async () => {
    const withNull = await inspectResources([resource('x', 'r.n', { name: 'N', parent_id: null })]);
    const without = await inspectResources([resource('x', 'r.n', { name: 'N' })]);
    const added = diffInspections(without, withNull);
    expect(added.unchanged).toEqual([]);
    expect(added.changed[0].changes).toEqual([{ kind: 'value', field: 'parent_id', before: undefined, after: null }]);
    const removed = diffInspections(withNull, without);
    expect(removed.changed[0].changes).toEqual([{ kind: 'value', field: 'parent_id', before: null, after: undefined }]);
    expect(diffInspections(withNull, withNull).unchanged).toEqual(['r.n']);
  });

  it('compares the union of each side closure for a selection', async () => {
    const before = await base();
    const after = await inspectResources([
      resource('x', 'r.parent', { name: 'Parent' }),
      resource('x', 'r.child', { name: 'Child', parent_id: ref('r.other') }),
      resource('x', 'r.other', { name: 'Other' }),
      resource('x', 'r.alone', { name: 'Alone changed' }),
    ]);
    const diff = diffInspections(before, after, { select: ['r.child'] });
    expect(diff.added.map(r => r.externalId)).toEqual(['r.other']);
    expect(diff.changed.map(c => c.externalId)).toEqual(['r.child']);
    // r.parent is only in the before-side closure and still compared.
    expect(diff.unchanged).toEqual(['r.parent']);
  });
});

async function reviewed(): Promise<Plan> {
  const fake = new FakeClient();
  fake.seed('x', { name: 'Old' }, 'r.root');
  return plan(
    [resource('x', 'r.root', { name: 'New | <script>alert(1)</script> *bold*\nline' }), resource('x', 'r.added', { name: 'Added' })],
    fake.connection(),
  );
}

describe('plan reports', () => {
  it('renders escaped Markdown with explicit unobserved values and diagnostics', async () => {
    const markdown = renderPlanMarkdown(await reviewed());
    expect(markdown).toContain('| # | Type | Resource |');
    expect(markdown).toContain('\\(unobserved\\)');
    expect(markdown).toContain('"New \\| &lt;script&gt;alert\\(1\\)&lt;/script&gt; \\*bold\\*\\\\nline"');
    expect(markdown).not.toContain('<script>');
    expect(markdown).toContain('## Diagnostics');
  });

  it('renders contextual company and language operations and removals', async () => {
    const p = await reviewed();
    p.operations[0] = { ...p.operations[0], companyId: 3, context: { lang: 'es_ES' }, before: { name: 'Antes' } };
    p.options.removals = [{ externalId: 'r.gone', model: 'x', id: 9, action: 'archive' }];
    p.options.unlink = [{ externalId: 'r.root', field: 'items', ids: [4, 5] }];
    const markdown = renderPlanMarkdown(p);
    expect(markdown).toContain('company 3, lang es\\_ES');
    expect(markdown).toContain('"Antes"');
    expect(markdown).toContain('archive x\\#9 \\(r.gone\\)');
    expect(markdown).toContain('r.root.items: 4, 5');
  });

  it('renders self-contained HTML without scripts and with light/dark parity', async () => {
    const html = renderPlanHtml(await reviewed());
    expect(html).not.toMatch(/<script/i);
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('@media (prefers-color-scheme: dark)');
    const light = /:root\{([^}]*)\}/.exec(html)![1];
    const dark = /prefers-color-scheme: dark\)\{:root\{([^}]*)\}/.exec(html)![1];
    const variables = (block: string) => [...block.matchAll(/(--[a-z]+):/g)].map(m => m[1]).sort();
    expect(variables(dark)).toEqual(variables(light));
    expect(html).not.toMatch(/(src|href)=/);
  });

  it('escapes hostile uid and operation id values from a parsed JSON plan', async () => {
    const p = JSON.parse(JSON.stringify(await reviewed())) as Plan;
    const hostile = '<img src=x onerror=alert(1)>';
    (p.target as { uid: unknown }).uid = hostile;
    (p.operations[0] as { id: unknown }).id = hostile;
    const html = renderPlanHtml(p);
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(renderPlanMarkdown(p)).not.toContain('<img');
  });

  it('lists the ordered allowed_company_ids of an operation', async () => {
    const p = await reviewed();
    p.operations[0] = { ...p.operations[0], context: { allowed_company_ids: [3, 1, 2] } };
    expect(renderPlanMarkdown(p)).toContain('allowed companies \\[3, 1, 2\\]');
    expect(renderPlanHtml(p)).toContain('allowed companies [3, 1, 2]');
  });

  it('states when there are no changes', async () => {
    const fake = new FakeClient();
    const empty = await plan([], fake.connection());
    expect(renderPlanMarkdown(empty)).toContain('No changes.');
    expect(renderPlanHtml(empty)).toContain('No changes.');
  });
});
