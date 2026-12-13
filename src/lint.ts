/** Offline, pure lint for rendered inspections. No evaluation, network or filesystem access. */
import { isLookupRef, isResourceRef } from './dsl/types.js';
import { isCompanyValues, isExact } from './dsl/scoped-values.js';
import { fieldValueIssue } from './field-validation.js';
import type { InspectedResource, Inspection } from './inspect.js';
import { lintDomain } from './lint-domain.js';
import { lintMisExpression } from './lint-mis.js';
import { lintArch } from './lint-xml.js';
import type { LintDiagnostic, SchemaSnapshot } from './lint-types.js';
import { StateError } from './state-types.js';
import type { FieldMetadata, Plan, Schema } from './state-types.js';
import { copy, record } from './state-utils.js';

export type { LintDiagnostic, SchemaSnapshot } from './lint-types.js';
export { xpathProblem } from './lint-xml.js';
export { lintSafeEval } from './lint-safe-eval.js';
export type { SafeEvalLintOptions } from './lint-safe-eval.js';

const invalid = (message: string): never => {
  throw new StateError('INVALID_SCHEMA_SNAPSHOT', message);
};

/** Capture portable schema evidence from a reviewed plan (or explicit parts). capturedAt is caller-supplied; the clock is never read. */
export function captureSchemaSnapshot(plan: Plan, options?: { capturedAt?: string }): SchemaSnapshot;
export function captureSchemaSnapshot(parts: { odooMajor: number; schema: Schema; requiredAddons?: string[]; capturedAt?: string }): SchemaSnapshot;
export function captureSchemaSnapshot(
  source: Plan | { odooMajor: number; schema: Schema; requiredAddons?: string[]; capturedAt?: string },
  options: { capturedAt?: string } = {},
): SchemaSnapshot {
  if ('kind' in source && source.kind === 'stateman-plan') {
    const server = source.observations.find(o => o.kind === 'server');
    const version = record(server?.value) ? server.value.version : undefined;
    const odooMajor = typeof version === 'string' ? Number(/^(\d+)/.exec(version)?.[1]) : NaN;
    if (!Number.isSafeInteger(odooMajor)) throw new StateError('SNAPSHOT_SOURCE', 'The plan has no server version observation to derive odooMajor from');
    return snapshot({ odooMajor, schema: source.schema, requiredAddons: source.options.requiredAddons, capturedAt: options.capturedAt });
  }
  const parts = source as { odooMajor: number; schema: Schema; requiredAddons?: string[]; capturedAt?: string };
  return snapshot(parts);
}

function snapshot(parts: { odooMajor: number; schema: Schema; requiredAddons?: string[]; capturedAt?: string }): SchemaSnapshot {
  return parseSchemaSnapshot(
    JSON.stringify({
      format: 'godoo-schema-snapshot',
      version: 1,
      odooMajor: parts.odooMajor,
      ...(parts.requiredAddons ? { requiredAddons: [...new Set(parts.requiredAddons)].sort() } : {}),
      ...(parts.capturedAt !== undefined ? { capturedAt: parts.capturedAt } : {}),
      schema: parts.schema,
    }),
  );
}

/** Parse and validate a version-1 schema snapshot. */
export function parseSchemaSnapshot(json: string): SchemaSnapshot {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch (cause) {
    throw new StateError('INVALID_SCHEMA_SNAPSHOT', 'Schema snapshot is not valid JSON', { cause });
  }
  if (!record(value) || value.format !== 'godoo-schema-snapshot') invalid('Expected format "godoo-schema-snapshot"');
  const data = value as Record<string, unknown>;
  if (data.version !== 1) invalid(`Unsupported schema snapshot version ${String(data.version)}`);
  if (!Number.isSafeInteger(data.odooMajor) || (data.odooMajor as number) < 1) invalid('odooMajor must be a positive integer');
  if (data.requiredAddons !== undefined && (!Array.isArray(data.requiredAddons) || data.requiredAddons.some(a => typeof a !== 'string' || !a)))
    invalid('requiredAddons must be a list of addon names');
  if (data.capturedAt !== undefined && typeof data.capturedAt !== 'string') invalid('capturedAt must be a string');
  if (!record(data.schema)) invalid('schema must map models to fields');
  for (const [model, fields] of Object.entries(data.schema as Record<string, unknown>)) {
    if (!record(fields)) invalid(`${model}: fields must be an object`);
    for (const [name, field] of Object.entries(fields as Record<string, unknown>)) checkFieldMetadata(`${model}.${name}`, field);
  }
  return copy(data) as unknown as SchemaSnapshot;
}

function checkFieldMetadata(label: string, field: unknown): void {
  if (!record(field) || typeof field.type !== 'string' || !field.type) invalid(`${label}: type is required`);
  const meta = field as Record<string, unknown>;
  for (const key of ['relation', 'relation_field'])
    if (meta[key] !== undefined && meta[key] !== false && typeof meta[key] !== 'string') invalid(`${label}: ${key} must be a string`);
  for (const key of ['required', 'readonly', 'company_dependent', 'translate', 'store'])
    if (meta[key] !== undefined && typeof meta[key] !== 'boolean') invalid(`${label}: ${key} must be a boolean`);
  if (meta.context !== undefined && !record(meta.context)) invalid(`${label}: context must be an object`);
  if (
    meta.selection !== undefined &&
    (!Array.isArray(meta.selection) || meta.selection.some(pair => !Array.isArray(pair) || pair.length !== 2 || pair.some(part => typeof part !== 'string')))
  )
    invalid(`${label}: selection must be a list of [key, label] string pairs`);
}

/** Field-value checks against observed metadata; absence from the snapshot is reported separately from violations. */
export function validateAgainstSchema(inspection: Inspection, snapshot: SchemaSnapshot): LintDiagnostic[] {
  const diagnostics: LintDiagnostic[] = [];
  const models = new Map(inspection.resources.map(resource => [resource.externalId, resource.model]));
  for (const resource of inspection.resources) {
    const fields = snapshot.schema[resource.model];
    if (!fields) {
      diagnostics.push({
        code: 'SCHEMA_MODEL_UNOBSERVED',
        severity: 'info',
        externalId: resource.externalId,
        message: `Model ${resource.model} is absent from the schema snapshot; its fields are unchecked`,
      });
      continue;
    }
    for (const [name, raw] of Object.entries(resource.values)) {
      const base = { externalId: resource.externalId, field: name };
      const field = fields[name];
      if (!field) {
        diagnostics.push({
          ...base,
          code: 'SCHEMA_FIELD_UNOBSERVED',
          severity: 'warning',
          message: `Field ${resource.model}.${name} is absent from the schema snapshot`,
        });
        continue;
      }
      const issue = fieldValueIssue(resource.model, name, field, raw);
      if (issue) diagnostics.push({ ...base, code: issue.code, severity: 'error', message: issue.message });
      for (const message of relationTargetIssues(resource.model, name, field, raw, models))
        diagnostics.push({ ...base, code: 'INVALID_RELATION_TARGET', severity: 'error', message });
    }
  }
  return diagnostics;
}

function relationTargets(raw: unknown): unknown[] {
  if (isExact(raw)) return [...raw.targets];
  if (isCompanyValues(raw)) return raw.entries.map(entry => entry.value);
  return Array.isArray(raw) ? raw : [raw];
}

function relationTargetIssues(model: string, name: string, field: FieldMetadata, raw: unknown, models: Map<string, string>): string[] {
  const issues: string[] = [];
  const allowed = field.type === 'reference' ? (field.selection ?? []).map(([key]) => key) : field.relation ? [field.relation] : undefined;
  if (!allowed || !['many2one', 'one2many', 'many2many', 'reference'].includes(field.type)) return issues;
  for (const target of relationTargets(raw)) {
    const targetModel = isResourceRef(target) ? models.get(target.externalId) : isLookupRef(target) ? target.model : undefined;
    if (targetModel !== undefined && !allowed.includes(targetModel))
      issues.push(`${model}.${name} relates to ${allowed.join(' or ')}, but the value targets ${targetModel}`);
  }
  return issues;
}

const domainFields: Record<string, { field: string; target: string }> = {
  'ir.rule': { field: 'domain_force', target: 'model_id' },
  'ir.actions.act_window': { field: 'domain', target: 'res_model' },
  'ir.filters': { field: 'domain', target: 'model_id' },
  'mis.report.query': { field: 'domain', target: 'model_id' },
};

/** Static target model of a model reference value (char, ir.model lookup or managed ir.model resource). */
function modelName(value: unknown, resources: Map<string, InspectedResource>): string | undefined {
  if (typeof value === 'string' && value) return value;
  if (isLookupRef(value) && value.model === 'ir.model') {
    const domain = value.domain;
    if (Array.isArray(domain)) {
      const term = domain.find(t => Array.isArray(t) && t[0] === 'model' && t[1] === '=' && typeof t[2] === 'string');
      return term?.[2] as string | undefined;
    }
    return typeof domain.model === 'string' ? domain.model : undefined;
  }
  if (isResourceRef(value)) {
    const target = resources.get(value.externalId);
    return target?.model === 'ir.model' && typeof target.values.model === 'string' ? target.values.model : undefined;
  }
  return undefined;
}

function lintDomains(resource: InspectedResource, resources: Map<string, InspectedResource>, schema?: SchemaSnapshot): LintDiagnostic[] {
  const spec = domainFields[resource.model];
  const value = spec ? resource.values[spec.field] : undefined;
  if (!spec || value === undefined || value === false || value === null || value === '') return [];
  const model = modelName(resource.values[spec.target], resources);
  return lintDomain(value, { externalId: resource.externalId, field: spec.field, model, schema });
}

const misFields: Record<string, string[]> = { 'mis.report.kpi.expression': ['name'], 'mis.report.kpi': ['expression', 'style_expression'] };
const parentOf = (resource: InspectedResource | undefined, field: string): string | undefined =>
  resource?.parentScope?.parentExternalId ??
  (isResourceRef(resource?.values[field]) ? (resource!.values[field] as { externalId: string }).externalId : undefined);

function misSiblings(resource: InspectedResource, resources: Map<string, InspectedResource>, all: InspectedResource[]): Set<string> | undefined {
  const kpi = resource.model === 'mis.report.kpi' ? resource : resources.get(parentOf(resource, 'kpi_id') ?? '');
  const report = parentOf(kpi, 'report_id');
  if (!report || !resources.has(report)) return undefined;
  const names = new Set<string>();
  for (const candidate of all)
    if (['mis.report.kpi', 'mis.report.query', 'mis.report.subkpi'].includes(candidate.model) && parentOf(candidate, 'report_id') === report)
      if (typeof candidate.values.name === 'string') names.add(candidate.values.name);
  return names;
}

function lintMis(resource: InspectedResource, resources: Map<string, InspectedResource>, all: InspectedResource[]): LintDiagnostic[] {
  const fields = misFields[resource.model] ?? [];
  const present = fields.filter(field => typeof resource.values[field] === 'string' && (resource.values[field] as string).trim());
  if (!present.length) return [];
  const names = misSiblings(resource, resources, all);
  return present.flatMap(field => lintMisExpression(resource.values[field], resource, field, { names }));
}

function lintViews(resource: InspectedResource): LintDiagnostic[] {
  if (resource.model !== 'ir.ui.view') return [];
  const inherited = !!resource.values.inherit_id;
  return ['arch_db', 'arch', 'arch_base']
    .filter(field => typeof resource.values[field] === 'string')
    .flatMap(field => lintArch(resource.values[field] as string, { externalId: resource.externalId, field, inherited }));
}

const severityOrder = { error: 0, warning: 1, info: 2 };

/** Lint domains, MIS expressions and QWeb/XPath views; with a schema snapshot, also field values. */
export function lintInspection(inspection: Inspection, options: { schema?: SchemaSnapshot } = {}): LintDiagnostic[] {
  const resources = new Map(inspection.resources.map(resource => [resource.externalId, resource]));
  const diagnostics = inspection.resources.flatMap(resource => [
    ...lintDomains(resource, resources, options.schema),
    ...lintMis(resource, resources, inspection.resources),
    ...lintViews(resource),
  ]);
  if (options.schema) diagnostics.push(...validateAgainstSchema(inspection, options.schema));
  return diagnostics.sort(
    (a, b) =>
      severityOrder[a.severity] - severityOrder[b.severity] ||
      a.externalId.localeCompare(b.externalId) ||
      (a.field ?? '').localeCompare(b.field ?? '') ||
      a.code.localeCompare(b.code),
  );
}
