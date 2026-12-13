/** Pure, I/O-free review artifacts: inspection diffs and plan reports. */
import { isResourceRef } from './dsl/types.js';
import type { InspectedResource, Inspection } from './inspect.js';
import type { Mutation, Plan } from './state-types.js';
import { canonical, equal } from './state-utils.js';

export type InspectionChangeKind = 'model' | 'value' | 'ref' | 'parentScope' | 'dependsOn' | 'options' | 'translations';
export interface InspectionChange {
  kind: InspectionChangeKind;
  /** Field name for value changes. */
  field?: string;
  /** undefined means absent on that side. */
  before?: unknown;
  after?: unknown;
}
export interface InspectionDiff {
  added: InspectedResource[];
  removed: InspectedResource[];
  changed: { externalId: string; model: string; changes: InspectionChange[] }[];
  unchanged: string[];
}

function refsOf(value: unknown, visit: (id: string) => void): void {
  if (isResourceRef(value)) visit(value.externalId);
  else if (Array.isArray(value)) value.forEach(item => refsOf(item, visit));
  else if (value && typeof value === 'object') Object.values(value).forEach(item => refsOf(item, visit));
}

/** Closure over one side only; roots and dependencies absent from that side are skipped. */
function sideClosure(resources: Map<string, InspectedResource>, roots: string[]): Set<string> {
  const selected = new Set<string>();
  const include = (id: string): void => {
    const resource = resources.get(id);
    if (!resource || selected.has(id)) return;
    selected.add(id);
    refsOf(resource.values, include);
    for (const dependency of resource.options?.dependsOn ?? []) include(dependency);
    if (resource.parentScope?.parentExternalId) include(resource.parentScope.parentExternalId);
  };
  roots.forEach(include);
  return selected;
}

function resourceChanges(before: InspectedResource, after: InspectedResource): InspectionChange[] {
  const changes: InspectionChange[] = [];
  const push = (kind: InspectionChangeKind, a: unknown, b: unknown, field?: string): void => {
    if (!equal(a, b)) changes.push({ kind, ...(field !== undefined ? { field } : {}), before: a, after: b });
  };
  push('model', before.model, after.model);
  for (const field of [...new Set([...Object.keys(before.values), ...Object.keys(after.values)])].sort()) {
    const had = Object.prototype.hasOwnProperty.call(before.values, field),
      has = Object.prototype.hasOwnProperty.call(after.values, field);
    // Absent and explicit null are different authored states.
    if (had !== has) changes.push({ kind: 'value', field, before: before.values[field], after: after.values[field] });
    else push('value', before.values[field], after.values[field], field);
  }
  push('ref', before.ref, after.ref);
  push('parentScope', before.parentScope, after.parentScope);
  push('dependsOn', [...(before.options?.dependsOn ?? [])].sort(), [...(after.options?.dependsOn ?? [])].sort());
  const { dependsOn: _a, ...beforeOptions } = before.options ?? {};
  const { dependsOn: _b, ...afterOptions } = after.options ?? {};
  push('options', beforeOptions, afterOptions);
  push('translations', before.translations, after.translations);
  return changes;
}

/** Compare two rendered inspections. With select, each side's dependency closure is computed from the roots present on that side and their union is compared. */
export function diffInspections(before: Inspection, after: Inspection, options: { select?: string[] } = {}): InspectionDiff {
  const left = new Map(before.resources.map(resource => [resource.externalId, resource]));
  const right = new Map(after.resources.map(resource => [resource.externalId, resource]));
  const ids = options.select
    ? new Set([...sideClosure(left, options.select), ...sideClosure(right, options.select)])
    : new Set([...left.keys(), ...right.keys()]);
  const diff: InspectionDiff = { added: [], removed: [], changed: [], unchanged: [] };
  for (const id of [...ids].sort()) {
    const a = left.get(id),
      b = right.get(id);
    if (!a) diff.added.push(b!);
    else if (!b) diff.removed.push(a);
    else {
      const changes = resourceChanges(a, b);
      if (changes.length) diff.changed.push({ externalId: id, model: b.model, changes });
      else diff.unchanged.push(id);
    }
  }
  return diff;
}

const show = (value: unknown): string => (value === undefined ? '(unset)' : typeof value === 'string' ? JSON.stringify(value) : canonical(value));

/** Before value for one field; undefined means the planner did not record one. */
function beforeValue(operation: Mutation, field: string): string {
  if (!operation.before || !(field in operation.before)) return '(unobserved)';
  const value = operation.before[field];
  return value === null ? '(new record)' : show(value);
}

interface ReportRow {
  index: number;
  operation: Mutation;
  changes: { field: string; before: string; after: string }[];
}
function reportRows(plan: Plan): ReportRow[] {
  return plan.operations.map((operation, index) => ({
    index: index + 1,
    operation,
    changes: Object.entries(operation.values)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([field, value]) => ({ field, before: beforeValue(operation, field), after: show(value) })),
  }));
}
const contextLabel = (operation: Mutation): string =>
  [
    operation.companyId !== undefined ? `company ${operation.companyId}` : '',
    typeof operation.context?.lang === 'string' ? `lang ${operation.context.lang}` : '',
    Array.isArray(operation.context?.allowed_company_ids) ? `allowed companies [${operation.context.allowed_company_ids.join(', ')}]` : '',
  ]
    .filter(Boolean)
    .join(', ');

const removalLabel = (plan: Plan): string[] => (plan.options.removals ?? []).map(r => `${r.action} ${r.model}#${r.id} (${r.externalId})`);
const unlinkLabel = (plan: Plan): string[] => (plan.options.unlink ?? []).map(u => `${u.externalId}.${u.field}: ${u.ids.join(', ')}`);
function summary(plan: Plan): [string, number][] {
  const counts = new Map<string, number>();
  for (const operation of plan.operations) counts.set(operation.type, (counts.get(operation.type) ?? 0) + 1);
  return [...counts.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
}

/** Escape authored text for a Markdown table cell. */
function md(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/([\\`*_{}[\]()#+!|~-])/g, '\\$1')
    .replace(/\r?\n/g, '<br>');
}

export function renderPlanMarkdown(plan: Plan): string {
  const lines = [
    '# Stateman plan',
    '',
    `- Target: ${md(plan.target.url)} / ${md(plan.target.database)} (uid ${md(String(plan.target.uid))})`,
    `- Digest: \`${plan.digest.replace(/`/g, '')}\``,
    `- Operations: ${plan.operations.length}${
      summary(plan).length
        ? ' (' +
          summary(plan)
            .map(([type, n]) => `${md(type)} ${n}`)
            .join(', ') +
          ')'
        : ''
    }`,
    '',
    '## Operations',
    '',
  ];
  if (!plan.operations.length) lines.push('No changes.', '');
  else {
    lines.push('| # | Type | Resource | Model | Record | Context | Field | Before | After |', '|---|---|---|---|---|---|---|---|---|');
    for (const row of reportRows(plan)) {
      const op = row.operation;
      const base = [String(row.index), md(op.type), md(op.externalId), md(op.model), op.id !== undefined ? md(String(op.id)) : '(new)', md(contextLabel(op))];
      const changes = row.changes.length ? row.changes : [{ field: '', before: '', after: '' }];
      for (const change of changes) lines.push(`| ${[...base, md(change.field), md(change.before), md(change.after)].join(' | ')} |`);
    }
    lines.push('');
  }
  for (const [title, items] of [
    ['Requested removals', removalLabel(plan)],
    ['Requested unlinks', unlinkLabel(plan)],
    ['Diagnostics', plan.diagnostics],
  ] as const) {
    if (!items.length) continue;
    lines.push(`## ${title}`, '', ...items.map(item => `- ${md(item)}`), '');
  }
  return lines.join('\n');
}

function html(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const css = `:root{color-scheme:light dark;--bg:#ffffff;--fg:#1f2328;--muted:#59636e;--border:#d1d9e0;--head:#f6f8fa;--create:#1a7f37;--remove:#cf222e}
@media (prefers-color-scheme: dark){:root{--bg:#0d1117;--fg:#e6edf3;--muted:#9198a1;--border:#3d444d;--head:#151b23;--create:#3fb950;--remove:#f85149}}
body{background:var(--bg);color:var(--fg);font:14px/1.5 system-ui,sans-serif;margin:0;padding:16px}
h1,h2{margin:16px 0 8px}p,li{color:var(--fg)}.muted{color:var(--muted)}
.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%}th,td{border:1px solid var(--border);padding:4px 8px;text-align:left;vertical-align:top}
th{background:var(--head)}code{font-family:ui-monospace,monospace;word-break:break-all}
.create,.adopt,.link,.activate{color:var(--create)}.unlink,.delete,.archive,.deactivate{color:var(--remove)}`;

/** Self-contained HTML report: no scripts, no external resources, light/dark parity. */
export function renderPlanHtml(plan: Plan): string {
  const body: string[] = [
    '<h1>Stateman plan</h1>',
    `<p>Target: <code>${html(plan.target.url)}</code> / <code>${html(plan.target.database)}</code> (uid ${html(String(plan.target.uid))})</p>`,
    `<p>Digest: <code>${html(plan.digest)}</code></p>`,
    `<p>Operations: ${plan.operations.length}${
      summary(plan).length
        ? ' (' +
          html(
            summary(plan)
              .map(([type, n]) => `${type} ${n}`)
              .join(', '),
          ) +
          ')'
        : ''
    }</p>`,
    '<h2>Operations</h2>',
  ];
  if (!plan.operations.length) body.push('<p class="muted">No changes.</p>');
  else {
    body.push(
      '<div class="scroll"><table><thead><tr><th>#</th><th>Type</th><th>Resource</th><th>Model</th><th>Record</th><th>Context</th><th>Field</th><th>Before</th><th>After</th></tr></thead><tbody>',
    );
    for (const row of reportRows(plan)) {
      const op = row.operation;
      const changes = row.changes.length ? row.changes : [{ field: '', before: '', after: '' }];
      changes.forEach((change, index) => {
        const lead =
          index === 0
            ? [
                String(row.index),
                `<span class="${html(op.type)}">${html(op.type)}</span>`,
                `<code>${html(op.externalId)}</code>`,
                html(op.model),
                op.id !== undefined ? html(String(op.id)) : '(new)',
                html(contextLabel(op)),
              ]
                .map(cell => `<td rowspan="${changes.length}">${cell}</td>`)
                .join('')
            : '';
        body.push(`<tr>${lead}<td>${html(change.field)}</td><td><code>${html(change.before)}</code></td><td><code>${html(change.after)}</code></td></tr>`);
      });
    }
    body.push('</tbody></table></div>');
  }
  for (const [title, items] of [
    ['Requested removals', removalLabel(plan)],
    ['Requested unlinks', unlinkLabel(plan)],
    ['Diagnostics', plan.diagnostics],
  ] as const) {
    if (!items.length) continue;
    body.push(`<h2>${html(title)}</h2><ul>${items.map(item => `<li>${html(item)}</li>`).join('')}</ul>`);
  }
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Stateman plan</title>
<style>${css}</style>
</head>
<body>
${body.join('\n')}
</body>
</html>
`;
}
