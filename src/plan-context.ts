import { classifyOdooRpcError } from './client-errors.js';
import type { Inspection, InspectedResource } from './inspect.js';
import { isLookupRef, isResourceRef } from './dsl/types.js';
import { assertId, copy, digest, domain, fail, identity, record, xmlid } from './state-utils.js';
import { StateError } from './state-types.js';
import type { FieldMetadata, Observation, PlanTarget, Row, Schema, StateConnection, StoredPlanOptions } from './state-types.js';

const schemaAttributes = [
  'type',
  'relation',
  'relation_field',
  'required',
  'readonly',
  'company_dependent',
  'translate',
  'store',
  'domain',
  'context',
  'selection',
];

/** State shared by the phases of one plan() call. Never reused across plans. */
export interface PlanContext {
  connection: StateConnection;
  complete: Inspection;
  stored: StoredPlanOptions;
  context: Row;
  observations: Observation[];
  diagnostics: string[];
  all: Map<string, InspectedResource>;
  selected: Set<string>;
  target: PlanTarget;
  /** The authenticated user. Read for its companies; never recorded in the plan. */
  uid: number;
  major: number;
  schema: Schema;
  identities: Map<string, Row | undefined>;
  bindings: Record<string, number>;
  authorizedCompanies?: number[];
  fields(model: string): Promise<Record<string, FieldMetadata>>;
  search(model: string, criteria: unknown[], names: string[], limit?: number, extraContext?: Row): Promise<Row[]>;
  /** The authenticated user's own row with `company_ids`, read once per plan. */
  ownUser(): Promise<Row[]>;
  imd(id: string): Promise<Row | undefined>;
  validateDomain(model: string, criteria: unknown[]): Promise<void>;
  resolveValue(value: unknown, expectedModel?: string, valueContext?: Row): Promise<unknown>;
}

export type PlanContextBase = Pick<
  PlanContext,
  'connection' | 'complete' | 'stored' | 'context' | 'observations' | 'diagnostics' | 'all' | 'selected' | 'target' | 'uid' | 'major'
>;

export function createPlanContext(base: PlanContextBase): PlanContext {
  const ctx = { ...base, schema: Object.create(null) as Schema, identities: new Map(), bindings: {} } as PlanContext;
  const schemaReads = new Map<string, Promise<Record<string, FieldMetadata>>>();
  // Lifetime is exactly one plan, including in-flight reads. Apply's independent
  // revalidation/final drift therefore never reuse a previous plan's evidence.
  const searches = new Map<string, Promise<Row[]>>();
  // Planning repeats the same lookup for every resource, field and company. The
  // plain JSON of the arguments finds those repeats without normalizing and hashing
  // the query again; other spellings of a query still meet in `searches`.
  const repeated = new Map<string, Promise<Row[]>>();
  ctx.fields = async model => {
    if (ctx.schema[model]) return ctx.schema[model];
    let pending = schemaReads.get(model);
    if (!pending) {
      pending = readFields(ctx, model);
      schemaReads.set(model, pending);
    }
    return pending;
  };
  ctx.search = async (model, criteria, names, limit, extraContext) => {
    const call = JSON.stringify([model, criteria, names, limit, extraContext]);
    let pending = repeated.get(call);
    if (!pending) {
      const query = copy({
        model,
        domain: criteria,
        fields: [...new Set(['id', ...names])].sort(),
        limit,
        order: 'id',
        context: { ...ctx.context, ...extraContext },
      });
      const key = digest(query);
      pending = searches.get(key) ?? runSearch(ctx, query, rows => ({ kind: 'search', key, value: { query: copy(query), rows } }));
      searches.set(key, pending);
      repeated.set(call, pending);
    }
    // Membership audits may extend their local arrays. No caller owns cached
    // rows or the immutable observation used for stale-plan comparison.
    return copy(await pending);
  };
  let ownUser: Promise<Row[]> | undefined;
  ctx.ownUser = async () => copy(await (ownUser ??= readOwnUser(ctx)));
  ctx.imd = async id => {
    if (ctx.identities.has(id)) return ctx.identities.get(id);
    const { module, name } = xmlid(id);
    const rows = await ctx.search(
      'ir.model.data',
      [
        ['module', '=', module],
        ['name', '=', name],
      ],
      ['model', 'res_id'],
      2,
    );
    if (rows.length > 1) fail('IDENTITY_COLLISION', `Multiple XML-ID bindings for ${id}`);
    return rows[0];
  };
  ctx.validateDomain = async (model, criteria) => {
    for (const term of criteria) if (Array.isArray(term) && typeof term[0] === 'string') await validatePath(ctx, model, term[0]);
  };
  ctx.resolveValue = (value, expectedModel, valueContext) => resolveValue(ctx, value, expectedModel, valueContext);
  return ctx;
}

async function readFields(ctx: PlanContext, model: string): Promise<Record<string, FieldMetadata>> {
  let result: Record<string, FieldMetadata>;
  try {
    result = await ctx.connection.client.call(model, 'fields_get', [], { attributes: schemaAttributes, context: ctx.context });
  } catch (cause) {
    const classified = classifyOdooRpcError(cause);
    if (classified?.kind === 'OdooAccessError')
      throw new StateError('METADATA_INACCESSIBLE', `Permission denied reading schema for ${model}; model/field availability is unknown`, { cause });
    if (classified?.kind === 'OdooRpcError' && classified.exceptionName === 'builtins.KeyError' && classified.firstArgument === model)
      throw new StateError('MODEL_MISSING', `Model ${model} is unavailable`, { cause });
    throw cause;
  }
  if (!record(result) || Object.values(result).some(f => !record(f) || typeof f.type !== 'string'))
    fail('INVALID_SCHEMA', `Invalid fields_get result for ${model}`);
  ctx.schema[model] = copy(result);
  ctx.observations.push({ kind: 'schema', key: model, value: copy(result) });
  return result;
}

type Query = { model: string; domain: unknown[]; fields: string[]; limit?: number; order: string; context: Row };
async function runSearch(ctx: PlanContext, query: Query, observe: (rows: Row[]) => Observation): Promise<Row[]> {
  const rows = await ctx.connection.client.searchRead(query.model, query.domain, {
    fields: query.fields,
    limit: query.limit,
    order: query.order,
    context: query.context,
  });
  if (!Array.isArray(rows) || rows.some(row => !record(row))) fail('INVALID_READ', `Invalid search_read result for ${query.model}`);
  for (const row of rows) assertId(row.id, query.model);
  const result = copy(rows).sort((a, b) => Number(a.id) - Number(b.id));
  ctx.observations.push(observe(result));
  return result;
}
// Recorded without the user's ID: a plan targets a database, and any user who
// observes the same state makes the same plan.
function readOwnUser(ctx: PlanContext): Promise<Row[]> {
  const query = copy({ model: 'res.users', domain: [['id', '=', ctx.uid]], fields: ['company_ids', 'id'], order: 'id', context: ctx.context });
  return runSearch(ctx, query, rows => ({ kind: 'user', key: 'company_ids', value: rows.map(row => row.company_ids) }));
}

async function validatePath(ctx: PlanContext, model: string, path: string): Promise<void> {
  const parts = path.split('.');
  for (const [index, name] of parts.entries()) {
    if (name === 'id' && index === parts.length - 1) continue;
    const meta = (await ctx.fields(model))[name];
    if (!meta) await failMissingField(ctx, model, name);
    if (name.startsWith('x_')) await checkManualField(ctx, model, name);
    if (index < parts.length - 1) {
      if (!meta.relation) fail('INVALID_LOOKUP', `${model}.${name} is not relational`);
      model = meta.relation;
    }
  }
}
async function failMissingField(ctx: PlanContext, model: string, name: string): Promise<never> {
  let declared: InspectedResource | undefined;
  for (const candidate of ctx.complete.resources.filter(r => r.model === 'ir.model.fields' && r.values.name === name)) {
    if ((await declaredModel(ctx, candidate)) === model) {
      declared = candidate;
      break;
    }
  }
  if (declared)
    fail(
      'FIELD_PENDING',
      `${model}.${name} requires a fresh schema: plan/apply with select: ['${declared.externalId}'] first, then make a fresh consumer plan`,
    );
  fail('FIELD_UNAVAILABLE', `Field ${model}.${name} is unavailable or restricted`);
}
async function declaredModel(ctx: PlanContext, candidate: InspectedResource): Promise<unknown> {
  let targetModel = candidate.values.model;
  const modelId = candidate.values.model_id;
  if (!targetModel && (typeof modelId === 'number' || (isLookupRef(modelId) && modelId.model === 'ir.model'))) {
    const criteria = typeof modelId === 'number' ? [['id', '=', modelId]] : domain(modelId.domain);
    await ctx.validateDomain('ir.model', criteria);
    const rows = await ctx.search('ir.model', criteria, ['model'], 2);
    if (rows.length === 1) targetModel = rows[0].model;
  }
  return targetModel;
}
async function checkManualField(ctx: PlanContext, model: string, name: string): Promise<void> {
  const rows = await ctx.search(
    'ir.model.fields',
    [
      ['model', '=', model],
      ['name', '=', name],
    ],
    ['state', 'compute'],
    2,
  );
  if (rows.length !== 1) fail('METADATA_INACCESSIBLE', `Cannot establish manual field metadata for ${model}.${name}`);
  if (rows[0].state === 'manual' && rows[0].compute) fail('COMPUTED_VALUE_UNSUPPORTED', `Planning cannot read or filter computed values of ${model}.${name}`);
}

async function resolveValue(ctx: PlanContext, value: unknown, expectedModel?: string, valueContext?: Row): Promise<unknown> {
  if (isLookupRef(value)) return resolveLookup(ctx, value, expectedModel, valueContext);
  if (isResourceRef(value)) return resolveResourceRef(ctx, value, expectedModel, valueContext);
  if (Array.isArray(value)) return Promise.all(value.map(v => ctx.resolveValue(v, expectedModel, valueContext)));
  if (record(value)) {
    if ('__type' in value) fail('UNRENDERED_MARKER', 'Content/DSL markers must be rendered before record planning');
    return Object.fromEntries(await Promise.all(Object.entries(value).map(async ([k, v]) => [k, await ctx.resolveValue(v, undefined, valueContext)])));
  }
  if (typeof value === 'number' && expectedModel) {
    assertId(value, expectedModel);
    const rows = await ctx.search(expectedModel, [['id', '=', value]], [], undefined, valueContext);
    if (rows.length !== 1) fail('RECORD_UNAVAILABLE', `Referenced ${expectedModel}#${value} is missing or inaccessible`);
  }
  return value;
}
async function resolveLookup(
  ctx: PlanContext,
  value: { model: string; domain: Parameters<typeof domain>[0] },
  expectedModel?: string,
  valueContext?: Row,
): Promise<unknown> {
  if (expectedModel && value.model !== expectedModel) fail('RELATION_MODEL', `Lookup ${value.model} does not match relation ${expectedModel}`);
  await ctx.fields(value.model);
  await ctx.validateDomain(value.model, domain(value.domain));
  const rows = await ctx.search(value.model, domain(value.domain), [], 2, valueContext);
  if (rows.length !== 1)
    fail(rows.length ? 'AMBIGUOUS_LOOKUP' : 'LOOKUP_MISSING', `Field lookup for ${value.model} requires exactly one visible record, found ${rows.length}`);
  return rows[0].id;
}
async function resolveResourceRef(ctx: PlanContext, value: { externalId: string }, expectedModel?: string, valueContext?: Row): Promise<unknown> {
  const resource = ctx.all.get(value.externalId);
  if (!resource || !ctx.selected.has(value.externalId)) fail('MISSING_DEPENDENCY', `Missing managed reference ${value.externalId}`);
  if (expectedModel && resource.model !== expectedModel) fail('RELATION_MODEL', `${value.externalId} is ${resource.model}, expected ${expectedModel}`);
  if (valueContext && ctx.bindings[value.externalId]) {
    const rows = await ctx.search(resource.model, [['id', '=', ctx.bindings[value.externalId]]], [], undefined, valueContext);
    if (rows.length !== 1) fail('RECORD_UNAVAILABLE', `${value.externalId} is inaccessible in the intended company context`);
  }
  return ctx.bindings[value.externalId] ?? value;
}

/** Resolve a Reference field value to Odoo's canonical "model,id" form. */
// atlas: base/reference-field-encoding
export async function resolveReference(ctx: PlanContext, value: unknown, field: FieldMetadata, label: string): Promise<unknown> {
  if (value === false || value === null) return false;
  let model: string;
  let targetValue: unknown = value;
  if (isResourceRef(value)) {
    const resource = ctx.all.get(value.externalId);
    if (!resource || !ctx.selected.has(value.externalId)) fail('MISSING_DEPENDENCY', `Missing managed reference ${value.externalId}`);
    model = resource.model;
  } else if (isLookupRef(value)) model = value.model;
  else {
    const match = typeof value === 'string' && /^([A-Za-z_][A-Za-z0-9_.]*),([1-9][0-9]*)$/.exec(value);
    if (!match || !Number.isSafeInteger(Number(match[2])))
      fail('REFERENCE_VALUE', `${label}: expected a managed ref, lookup, canonical "model,id" or false/null`);
    model = match[1];
    targetValue = Number(match[2]);
  }
  if (!validSelection(field.selection)) fail('REFERENCE_METADATA', `${label}: complete Reference selection metadata is required`);
  if (!field.selection.some(([key]) => key === model)) fail('REFERENCE_MODEL', `${label}: target model ${model} is not allowed by Reference selection`);
  await ctx.fields(model);
  const resolved = await ctx.resolveValue(targetValue, model);
  return typeof resolved === 'number' ? `${model},${resolved}` : resolved;
}
function validSelection(selection: unknown): selection is [string, string][] {
  return (
    Array.isArray(selection) && !selection.some(pair => !Array.isArray(pair) || pair.length !== 2 || pair.some(part => typeof part !== 'string') || !pair[0])
  );
}

/** Company context for companyValues(); the user's authorized companies are read lazily, once per plan. */
export async function companyContext(ctx: PlanContext, company: unknown): Promise<{ companyId: number; context: Row }> {
  const companyId = await ctx.resolveValue(company, 'res.company');
  if (isResourceRef(companyId)) fail('COMPANY_UNRESOLVED', 'Company contexts require existing companies; create companies in an earlier reviewed stage');
  assertId(companyId, 'Company');
  const authorized = await authorizedCompanies(ctx);
  if (!authorized.includes(companyId)) fail('COMPANY_ACCESS', `Company ${companyId} is not authorized for the authenticated user`);
  const visible = ctx.context.allowed_company_ids ?? [companyId];
  if (
    !Array.isArray(visible) ||
    !visible.length ||
    visible.some(id => !Number.isSafeInteger(id) || !authorized.includes(id)) ||
    !visible.includes(companyId) ||
    new Set(visible).size !== visible.length
  )
    fail('COMPANY_CONTEXT', `Base allowed_company_ids must authorize and include company ${companyId}`);
  return { companyId, context: { ...ctx.context, allowed_company_ids: [companyId, ...visible.filter(id => id !== companyId)] } };
}
async function authorizedCompanies(ctx: PlanContext): Promise<number[]> {
  ctx.authorizedCompanies ??= parseAuthorizedCompanies(await ctx.ownUser());
  return ctx.authorizedCompanies;
}

/** Validates the authenticated user's res.users.company_ids read. */
function parseAuthorizedCompanies(users: Row[]): number[] {
  if (users.length !== 1 || !Array.isArray(users[0].company_ids)) fail('COMPANY_ACCESS', 'Cannot read the authenticated user company authorization');
  const companies = users[0].company_ids as number[];
  companies.forEach(id => assertId(id, 'Authorized company'));
  return companies;
}

/** Reads the authenticated user's authorized companies and builds an explicit
 * allowed_company_ids context. Caller-supplied company order is preserved (the
 * first entry is the current company); the default is the full authorized set,
 * which exact() requires. companyValues() keeps its own single-company default.
 * @see atlas:base/multi-company-allowed-company-ids
 * @see atlas:base/multi-company-field-shape-gotcha
 */
export async function readAuthorizedCompanyContext(
  connection: StateConnection,
  options: { companies?: number[]; baseContext?: Row } = {},
): Promise<{ authorizedCompanies: number[]; context: Row }> {
  const base = { ...options.baseContext };
  if ('force_company' in base || 'company_id' in base)
    fail('COMPANY_CONTEXT', 'allowed_company_ids is the only supported company context key; remove force_company/company_id');
  const { uid } = identity(await connection.identity());
  const rows = await connection.client.searchRead('res.users', [['id', '=', uid]], { fields: ['id', 'company_ids'], context: base });
  if (!Array.isArray(rows) || rows.some(row => !record(row))) fail('INVALID_READ', 'Invalid search_read result for res.users');
  const authorizedCompanies = parseAuthorizedCompanies(rows);
  const companies =
    options.companies !== undefined
      ? options.companies
      : Object.prototype.hasOwnProperty.call(base, 'allowed_company_ids') && base.allowed_company_ids !== undefined
        ? base.allowed_company_ids
        : authorizedCompanies;
  if (!Array.isArray(companies) || !companies.length) fail('COMPANY_CONTEXT', 'Company scope must name at least one company');
  companies.forEach(id => assertId(id, 'Company scope'));
  if (new Set(companies).size !== companies.length) fail('COMPANY_CONTEXT', 'Company scope contains duplicate companies');
  const unauthorized = companies.filter(id => !authorizedCompanies.includes(id));
  if (unauthorized.length) fail('COMPANY_ACCESS', `Companies ${unauthorized.join(', ')} are not authorized for the authenticated user`);
  return { authorizedCompanies: [...authorizedCompanies], context: { ...base, allowed_company_ids: [...companies] } };
}
