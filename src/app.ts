/** Install-free Owl + Actions apps compiled to a portable `godoo-state-fixture` v1. Building never reads Odoo. */
import { createHash } from 'node:crypto';
import { lookup } from './dsl/lookup.js';
import { resource } from './dsl/resource.js';
import { isLookupRef, isResourceRef } from './dsl/types.js';
import type { LookupRef, ResourceDefinition, ResourceRef } from './dsl/types.js';
import { createFixture, parseFixture, serializeFixture } from './fixtures.js';
import type { StateFixture } from './fixtures.js';
import { normalizeResources } from './inspect.js';
import type { InspectedResource, Inspection } from './inspect.js';
import { lintInspection } from './lint.js';
import { lintSafeEval } from './lint-safe-eval.js';
import type { SafeEvalLintOptions } from './lint-safe-eval.js';
import type { LintDiagnostic, SchemaSnapshot } from './lint-types.js';
import { lintArch } from './lint-xml.js';
import type { Removal, Row, StateConnection } from './state-types.js';
import { assertId, fail } from './state-utils.js';

export type { StateFixture } from './fixtures.js';
export type { LintDiagnostic, SchemaSnapshot } from './lint-types.js';
export type { SafeEvalLintOptions } from './lint-safe-eval.js';

export interface OwlAppAsset {
  /** Logical source name, e.g. `components/board.js`. Only orders files and labels boundaries. */
  readonly name: string;
  readonly content: string;
}
export interface OwlAppAssets {
  readonly js?: readonly OwlAppAsset[];
  /** Each file must be one `<templates>` document; their children are merged into one bundle. */
  readonly xml?: readonly OwlAppAsset[];
  /** SCSS or plain CSS. */
  readonly scss?: readonly OwlAppAsset[];
}
export type OwlAppGroups = readonly (ResourceRef | LookupRef)[];
export interface OwlAppClientAction {
  readonly id: string;
  readonly name: string;
  readonly tag: string;
  readonly target?: 'current' | 'new' | 'fullscreen' | 'main';
  /** JSON-serializable action parameters (may contain managed refs or lookups). */
  readonly params?: Readonly<Record<string, unknown>>;
}
export interface OwlAppServerAction {
  readonly id: string;
  readonly name: string;
  /** Model name (resolved through an `ir.model` lookup), or an explicit ref/lookup. */
  readonly model: string | ResourceRef | LookupRef;
  readonly code: string;
  readonly groups?: OwlAppGroups;
  readonly state?: 'code';
  /** Opt-in: permit static `SELECT ... FOR UPDATE/SHARE` row-locking `.execute()` calls. */
  readonly allowRowLocks?: boolean;
}
export interface OwlAppMenu {
  readonly id: string;
  readonly name: string;
  readonly action?: ResourceRef;
  readonly parent?: ResourceRef | LookupRef;
  readonly sequence?: number;
  readonly groups?: OwlAppGroups;
}
export interface OwlAppDefinition {
  /** XML-ID module prefix; must not be an installed addon's technical name. */
  readonly namespace: string;
  readonly name: string;
  /** Default `web.assets_backend`. */
  readonly bundle?: string;
  readonly assets?: OwlAppAssets;
  readonly clientActions?: readonly OwlAppClientAction[];
  readonly serverActions?: readonly OwlAppServerAction[];
  readonly menus?: readonly OwlAppMenu[];
  /** Further portable resources only; see the primitive allowlist. */
  readonly extraResources?: readonly ResourceDefinition[];
}
/** A validated, frozen app definition. */
export interface OwlApp extends OwlAppDefinition {
  readonly __type: 'owl-app';
  readonly bundle: string;
}
export interface OwlAppBuildOptions {
  /** Field checks for every resource (Tier 1 lint). */
  readonly schema?: SchemaSnapshot;
  /** Enables Tier 2 `lintSafeEval`. */
  readonly safeEval?: SafeEvalLintOptions;
  /** Shorthand for `safeEval: { python }`. */
  readonly python?: string;
  /**
   * Selects the group relation name: `groups_id` (18, default) or `group_ids` (19).
   * @see atlas:base/group-membership-fields
   */
  readonly odooMajor?: 18 | 19;
}
export interface OwlAppBuildResult {
  readonly fixture: StateFixture;
  /** Warnings and info from lint; errors fail the build. */
  readonly diagnostics: LintDiagnostic[];
}
/** A proposed removal, assignable to `PlanOptions['removals']`. Nothing is removed until a reviewed plan says so. */
export type OrphanCandidate = Removal;
export interface DetectOrphansOptions {
  readonly namespaces: readonly string[];
  /** Override the proposed action for every candidate. By default models with `active` are archived and others deleted. */
  readonly action?: 'archive' | 'delete';
}

type AssetKind = 'js' | 'xml' | 'scss';
const slotKinds: Record<AssetKind, { mimetype: string; comment: (name: string) => string }> = {
  js: { mimetype: 'application/javascript', comment: name => `/* ---- ${name} ---- */` },
  xml: { mimetype: 'application/xml', comment: name => `<!-- ==== ${name} ==== -->` },
  scss: { mimetype: 'text/scss', comment: name => `/* ---- ${name} ---- */` },
};
const assetKinds = Object.keys(slotKinds) as AssetKind[];

const namespacePattern = /^[a-z][a-z0-9_]*$/;
const localIdPattern = /^[a-z][a-z0-9_]*$/;
const assetNamePattern = /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/;
const bundlePattern = /^[a-z][a-z0-9_]*\.[a-z0-9_.]+$/;
const reservedIds = new Set(assetKinds.flatMap(kind => [`asset_${kind}`, `asset_${kind}_attachment`]));

/** Models an app may declare. Everything else, including `ir.model` and stored fields, is refused. */
export const portableAppModels: readonly string[] = Object.freeze([
  'ir.model.fields',
  'ir.ui.view',
  'ir.actions.act_window',
  'ir.filters',
  'ir.rule',
  'ir.actions.server',
  'ir.actions.client',
  'ir.ui.menu',
  'ir.asset',
  'ir.attachment',
]);
const archivable = new Set(['ir.asset', 'ir.ui.view', 'ir.ui.menu', 'ir.rule', 'ir.filters']);

const forbidden = (message: string): never => fail('APP_PRIMITIVE_FORBIDDEN', message);
const invalid = (message: string): never => fail('APP_DEFINITION_INVALID', message);

export const assetSlotUrl = (namespace: string, kind: AssetKind): string => `/${namespace}/static/src/bundle.${kind}`;

function checkAssets(assets: OwlAppAssets | undefined): void {
  if (assets === undefined) return;
  if (!assets || typeof assets !== 'object') invalid('assets must be an object');
  for (const key of Object.keys(assets)) if (!assetKinds.includes(key as AssetKind)) invalid(`Unsupported asset kind ${key}`);
  for (const kind of assetKinds) {
    const files = assets[kind];
    if (files === undefined) continue;
    if (!Array.isArray(files)) invalid(`assets.${kind} must be a list`);
    const names = new Set<string>();
    for (const file of files) {
      if (!file || typeof file.name !== 'string' || !assetNamePattern.test(file.name) || file.name.includes('..') || file.name.includes('--'))
        invalid(`assets.${kind} has an invalid file name ${String(file?.name)}`);
      if (typeof file.content !== 'string') invalid(`assets.${kind} ${file.name} needs string content`);
      if (names.has(file.name)) invalid(`assets.${kind} has duplicate file ${file.name}`);
      names.add(file.name);
    }
  }
}

function checkEntries(label: string, entries: readonly { id: string; name: string }[] | undefined, ids: Set<string>): void {
  if (entries === undefined) return;
  if (!Array.isArray(entries)) invalid(`${label} must be a list`);
  for (const entry of entries) {
    if (!entry || typeof entry.id !== 'string' || !localIdPattern.test(entry.id)) invalid(`${label} needs a local id matching ${localIdPattern}`);
    if (reservedIds.has(entry.id)) invalid(`${label} id ${entry.id} is reserved for an asset slot`);
    if (ids.has(entry.id)) invalid(`Duplicate app id ${entry.id}`);
    ids.add(entry.id);
    if (typeof entry.name !== 'string' || !entry.name.trim()) invalid(`${label} ${entry.id} needs a name`);
  }
}

/** Validate a declarative app. No resources are rendered until `buildAppFixture`. */
export function defineOwlApp(definition: OwlAppDefinition): OwlApp {
  if (!definition || typeof definition !== 'object') invalid('Expected an app definition');
  if (typeof definition.namespace !== 'string' || !namespacePattern.test(definition.namespace))
    invalid(`namespace must match ${namespacePattern} (an XML-ID module prefix)`);
  if (typeof definition.name !== 'string' || !definition.name.trim()) invalid('name is required');
  const bundle = definition.bundle ?? 'web.assets_backend';
  if (typeof bundle !== 'string' || !bundlePattern.test(bundle)) invalid(`Invalid asset bundle ${String(bundle)}`);
  checkAssets(definition.assets);
  checkActions(definition);
  if (definition.extraResources !== undefined && !Array.isArray(definition.extraResources)) invalid('extraResources must be a list');
  return Object.freeze({ ...definition, __type: 'owl-app', bundle });
}

function checkActions(definition: OwlAppDefinition): void {
  const ids = new Set<string>();
  checkEntries('clientActions', definition.clientActions, ids);
  checkEntries('serverActions', definition.serverActions, ids);
  checkEntries('menus', definition.menus, ids);
  for (const action of definition.clientActions ?? []) {
    if (typeof action.tag !== 'string' || !action.tag.trim()) invalid(`${action.id} needs a tag`);
    if (
      action.params !== undefined &&
      (!action.params || typeof action.params !== 'object' || Array.isArray(action.params) || isResourceRef(action.params) || isLookupRef(action.params))
    )
      invalid(`${action.id}.params must be a plain object`);
  }
  for (const action of definition.serverActions ?? []) {
    if (typeof action.code !== 'string' || !action.code.trim()) invalid(`${action.id} needs code`);
    if (action.state !== undefined && action.state !== 'code') forbidden(`${action.id}: only state 'code' server actions are supported`);
    if (action.allowRowLocks !== undefined && typeof action.allowRowLocks !== 'boolean') invalid(`${action.id}.allowRowLocks must be a boolean`);
  }
}

const xmlnsPattern = /\sxmlns:([A-Za-z_][\w.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

function mergeXml(file: OwlAppAsset, namespaces: Map<string, string>): string {
  const match = /^\s*<templates\b([^>]*)>([\s\S]*)<\/templates>\s*$/.exec(file.content);
  if (!match) return invalid(`assets.xml ${file.name} must be a single <templates> document without an XML declaration`);
  for (const [, prefix, double, single] of match[1].matchAll(xmlnsPattern)) {
    const uri = (double ?? single).replaceAll('"', '&quot;');
    const bound = namespaces.get(prefix);
    if (bound !== undefined && bound !== uri) fail('APP_LINT_FAILED', `assets.xml ${file.name} rebinds xmlns:${prefix} to a different namespace`);
    namespaces.set(prefix, uri);
  }
  return match[2].trim();
}

/** Deterministic concatenation: files sorted by name, each preceded by a boundary comment. */
function bundleContent(kind: AssetKind, files: readonly OwlAppAsset[]): string {
  const sorted = [...files].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const namespaces = new Map<string, string>();
  const parts = sorted.map(
    file => `${slotKinds[kind].comment(file.name)}\n${kind === 'xml' ? mergeXml(file, namespaces) : file.content.replace(/\s+$/, '')}\n`,
  );
  const declared = [...namespaces].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([prefix, uri]) => ` xmlns:${prefix}="${uri}"`);
  return kind === 'xml' ? `<templates xml:space="preserve"${declared.join('')}>\n${parts.join('')}</templates>\n` : parts.join('');
}

function assetResources(app: OwlApp): ResourceDefinition[] {
  const ns = app.namespace;
  return assetKinds.flatMap(kind => {
    const files = app.assets?.[kind] ?? [];
    if (!files.length) return [];
    const url = assetSlotUrl(ns, kind);
    const attachment = `${ns}.asset_${kind}_attachment`;
    const bytes = Buffer.from(bundleContent(kind, files), 'utf8');
    return [
      resource('ir.attachment', attachment, {
        name: `bundle.${kind}`,
        url,
        type: 'binary',
        public: true,
        mimetype: slotKinds[kind].mimetype,
        datas: bytes.toString('base64'),
      }),
      // The content hash in the name makes the ir.asset change with the bytes, so Odoo drops cached bundles.
      // atlas: base/asset-bundle-refresh
      resource('ir.asset', `${ns}.asset_${kind}`, assetValues(app, kind, `${kind} ${createHash('sha256').update(bytes).digest('hex').slice(0, 12)}`), {
        dependsOn: [attachment],
      }),
    ];
  });
}

const assetValues = (app: OwlApp, kind: AssetKind, label: string): Row => ({
  name: `${app.name} (${label})`,
  bundle: app.bundle,
  directive: 'append',
  path: assetSlotUrl(app.namespace, kind),
  active: true,
});

const modelRef = (model: OwlAppServerAction['model']): ResourceRef | LookupRef =>
  typeof model === 'string' ? lookup('ir.model', { model }) : isResourceRef(model) || isLookupRef(model) ? model : invalid('server action model is invalid');

function appResources(app: OwlApp, groupsField: string): ResourceDefinition[] {
  const ns = app.namespace;
  const groups = (value: OwlAppGroups | undefined): Row => (value ? { [groupsField]: [...value] } : {});
  return [
    ...assetResources(app),
    ...(app.clientActions ?? []).map(action =>
      resource('ir.actions.client', `${ns}.${action.id}`, {
        name: action.name,
        tag: action.tag,
        ...(action.target !== undefined ? { target: action.target } : {}),
        ...(action.params !== undefined ? { params: { ...action.params } } : {}),
      }),
    ),
    ...(app.serverActions ?? []).map(action =>
      resource('ir.actions.server', `${ns}.${action.id}`, {
        name: action.name,
        model_id: modelRef(action.model),
        state: 'code',
        code: action.code,
        ...groups(action.groups),
      }),
    ),
    ...(app.menus ?? []).map(menu =>
      resource('ir.ui.menu', `${ns}.${menu.id}`, {
        name: menu.name,
        ...(menu.action !== undefined ? { action: menu.action } : {}),
        ...(menu.parent !== undefined ? { parent_id: menu.parent } : {}),
        ...(menu.sequence !== undefined ? { sequence: menu.sequence } : {}),
        ...groups(menu.groups),
      }),
    ),
    ...(app.extraResources ?? []),
  ];
}

interface PyToken {
  type: 'name' | 'op' | 'string';
  value: string;
  fstring?: boolean;
}

/** Minimal Python scanner: skips comments and yields names, delimiter ops and string bodies. f-string bodies are scanned as code too. */
function scanPython(source: string): PyToken[] {
  const tokens: PyToken[] = [];
  let i = 0;
  while (i < source.length) {
    const char = source[i];
    const prefix = /^(?:[rRuUbBfF]{1,2})?(['"])/.exec(source.slice(i, i + 3));
    if (char === '#') {
      while (i < source.length && source[i] !== '\n') i++;
    } else if (prefix) {
      const open = i + prefix[0].length - 1;
      const delimiter = source.startsWith(prefix[1].repeat(3), open) ? prefix[1].repeat(3) : prefix[1];
      let j = open + delimiter.length;
      while (j < source.length && !source.startsWith(delimiter, j)) j += source[j] === '\\' ? 2 : 1;
      const body = source.slice(open + delimiter.length, Math.min(j, source.length));
      const fstring = /[fF]/.test(prefix[0]);
      tokens.push({ type: 'string', value: body, ...(fstring ? { fstring: true } : {}) });
      if (fstring) tokens.push(...scanPython(body));
      i = j + delimiter.length;
    } else if (/[A-Za-z_]/.test(char)) {
      const name = /^[A-Za-z0-9_]+/.exec(source.slice(i))![0];
      tokens.push({ type: 'name', value: name });
      i += name.length;
    } else {
      if ('.,()+%'.includes(char)) tokens.push({ type: 'op', value: char });
      i++;
    }
  }
  return tokens;
}

const ormClasses = new Set(['Model', 'TransientModel', 'AbstractModel']);
const rowLock = /\bfor\s+(?:no\s+key\s+|key\s+)?(?:update|share)\b/i;
const trailingRowLock = /\s+for\s+(?:no\s+key\s+|key\s+)?(?:update|share)(?:\s+of\s+[a-z0-9_.,\s]+)?(?:\s+(?:nowait|skip\s+locked))?\s*$/i;
const forbiddenSqlWord =
  /\b(?:insert|update|delete|merge|drop|alter|create|truncate|grant|revoke|copy|call|do|set|lock|vacuum|execute|prepare|deallocate|into)\b/i;

function isSelectRowLockQuery(sql: string): boolean {
  const trimmed = sql.trim();
  if (!/^select\s+/i.test(trimmed) || trimmed.includes(';') || trimmed.includes('--') || trimmed.includes('/*')) return false;
  if (!trailingRowLock.test(trimmed)) return false;
  const body = trimmed.replace(trailingRowLock, '');
  return !forbiddenSqlWord.test(body);
}

function isAllowedRowLockExecute(tokens: readonly PyToken[], openParen: number): boolean {
  let cursor = openParen + 1;
  const parts: string[] = [];
  while (cursor < tokens.length && tokens[cursor].type === 'string' && !tokens[cursor].fstring) {
    parts.push(tokens[cursor].value);
    cursor++;
  }
  if (!parts.length) return false;
  const terminator = tokens[cursor];
  if (terminator?.type !== 'op' || (terminator.value !== ',' && terminator.value !== ')')) return false;
  return isSelectRowLockQuery(parts.join(''));
}

function forbiddenExecute(tokens: readonly PyToken[], index: number, allowRowLocks: boolean): string | undefined {
  const next = tokens[index + 1];
  const after = tokens[index + 2];
  if (tokens[index].value !== '.' || next?.type !== 'name' || after?.value !== '(') return undefined;
  if (next.value === 'executemany') return 'raw SQL cursor execution';
  if (next.value !== 'execute') return undefined;
  if (!allowRowLocks) return 'raw SQL cursor execution';
  return isAllowedRowLockExecute(tokens, index + 2) ? undefined : 'raw SQL cursor execution outside SELECT ... FOR UPDATE/SHARE';
}

function forbiddenCode(code: string, allowRowLocks: boolean): string | undefined {
  const tokens = scanPython(code);
  for (const [index, token] of tokens.entries()) {
    if (token.type === 'string') {
      if (!allowRowLocks && rowLock.test(token.value)) return 'SQL row locking (FOR UPDATE)';
      continue;
    }
    if (token.type === 'name' && ['import', 'from', '__import__'].includes(token.value)) return 'an import statement';
    if (token.value === 'models' && tokens[index + 1]?.value === '.' && ormClasses.has(tokens[index + 2]?.value ?? ''))
      return 'an ORM model class (models.Model/TransientModel/AbstractModel)';
    const execIssue = forbiddenExecute(tokens, index, allowRowLocks);
    if (execIssue) return execIssue;
  }
  return undefined;
}
const codeFields: Record<string, string> = { 'ir.actions.server': 'code', 'ir.model.fields': 'compute' };

function guardResource(resource: InspectedResource, namespace: string, allowRowLocks: boolean): void {
  const id = resource.externalId;
  if (!id.startsWith(`${namespace}.`)) forbidden(`${id} is outside the app namespace ${namespace}`);
  if (resource.model === 'ir.model') forbidden(`${id}: creating models (ir.model) is not an install-free primitive`);
  if (!portableAppModels.includes(resource.model)) forbidden(`${id}: model ${resource.model} is not a portable app primitive`);
  const values = resource.values;
  if (
    resource.model === 'ir.model.fields' &&
    (values.state !== 'manual' ||
      values.store !== false ||
      values.readonly !== true ||
      values.ttype !== 'json' ||
      typeof values.name !== 'string' ||
      !values.name.startsWith('x_') ||
      typeof values.compute !== 'string' ||
      !values.compute.trim() ||
      values.related)
  )
    forbidden(`${id}: only non-stored readonly computedField() declarations are allowed; stored schema needs a module`);
  if (resource.model === 'ir.actions.server' && values.state !== 'code') forbidden(`${id}: only state 'code' server actions are supported`);
  const field = codeFields[resource.model];
  const code = field ? values[field] : undefined;
  if (typeof code !== 'string') return;
  const what = forbiddenCode(code, allowRowLocks && resource.model === 'ir.actions.server');
  if (what) forbidden(`${id}.${field} contains ${what}`);
}

function lintXmlSources(app: OwlApp): LintDiagnostic[] {
  const files = app.assets?.xml ?? [];
  if (!files.length) return [];
  const source = { externalId: `${app.namespace}.asset_xml_attachment`, field: 'datas', inherited: false };
  return [
    ...files.flatMap(file => lintArch(file.content, source).map(d => ({ ...d, path: file.name }))),
    ...lintArch(bundleContent('xml', files), source).map(d => ({ ...d, path: 'bundle.xml' })),
  ];
}

function failOnErrors(code: string, diagnostics: readonly LintDiagnostic[]): void {
  const errors = diagnostics.filter(d => d.severity === 'error');
  if (errors.length)
    fail(
      code,
      `App lint failed:\n${errors.map(d => `${d.externalId}${d.field ? `.${d.field}` : ''}${d.path ? ` (${d.path})` : ''}: ${d.code} ${d.message}`).join('\n')}`,
    );
}

function requireApp(app: OwlApp): void {
  if (!app || app.__type !== 'owl-app') invalid('Pass the result of defineOwlApp()');
}

/**
 * Render, guard and lint an app, then return its `godoo-state-fixture` v1.
 * Fails closed on forbidden primitives (`APP_PRIMITIVE_FORBIDDEN`), lint errors (`APP_LINT_FAILED`)
 * and safe_eval errors (`APP_SAFE_EVAL_FAILED`).
 */
export async function buildAppFixture(app: OwlApp, options: OwlAppBuildOptions = {}): Promise<OwlAppBuildResult> {
  requireApp(app);
  const odooMajor = options.odooMajor ?? 18;
  if (odooMajor !== 18 && odooMajor !== 19) invalid('odooMajor must be 18 or 19');
  const resources = normalizeResources(appResources(app, odooMajor === 19 ? 'group_ids' : 'groups_id'));
  const rowLockActions = new Set((app.serverActions ?? []).filter(a => a.allowRowLocks).map(a => `${app.namespace}.${a.id}`));
  for (const resource of resources) guardResource(resource, app.namespace, rowLockActions.has(resource.externalId));
  const inspection: Inspection = { kind: 'offline-inspection', resources, policies: [], files: [], diagnostics: [] };
  const diagnostics = [...lintXmlSources(app), ...lintInspection(inspection, { schema: options.schema })];
  failOnErrors('APP_LINT_FAILED', diagnostics);
  const safeEval = options.safeEval ?? (options.python !== undefined ? { python: options.python } : undefined);
  if (safeEval) {
    const verdicts = await lintSafeEval(inspection, { odooMajor, ...safeEval });
    failOnErrors('APP_SAFE_EVAL_FAILED', verdicts);
    diagnostics.push(...verdicts);
  }
  const fixture = createFixture(inspection, { namespaces: [app.namespace] });
  parseFixture(serializeFixture(fixture));
  return { fixture, diagnostics };
}

/**
 * Companion fixture that only sets `active: false` on the app's `ir.asset` slots, for fast rollback when a bundle breaks `/web`.
 * Each slot is bound by its XML ID, with an adoption lookup on `path` and `bundle` and `onMissing: 'error'`,
 * so applying it never creates a missing slot.
 */
export function buildDeactivationFixture(app: OwlApp): StateFixture {
  requireApp(app);
  const resources = normalizeResources(
    assetKinds
      .filter(kind => app.assets?.[kind]?.length)
      .map(kind =>
        resource(
          'ir.asset',
          `${app.namespace}.asset_${kind}`,
          { _ref: lookup('ir.asset', { path: assetSlotUrl(app.namespace, kind), bundle: app.bundle }), active: false },
          { onMissing: 'error' },
        ),
      ),
  );
  return createFixture({ kind: 'offline-inspection', resources, policies: [], files: [], diagnostics: [] }, { namespaces: [app.namespace] });
}

const isFixture = (value: Inspection | StateFixture): value is StateFixture => (value as StateFixture).format === 'godoo-state-fixture';

/**
 * Read-only: nominate XML IDs in the given modules that the desired state no longer declares.
 * Never writes; pass reviewed candidates as `PlanOptions.removals` to act on them.
 */
export async function detectOrphans(
  connection: StateConnection,
  desired: Inspection | StateFixture,
  options: DetectOrphansOptions,
): Promise<OrphanCandidate[]> {
  const namespaces = options?.namespaces;
  if (!Array.isArray(namespaces) || !namespaces.length || namespaces.some(ns => typeof ns !== 'string' || !namespacePattern.test(ns)))
    fail('USAGE', `namespaces must be a non-empty list of module prefixes matching ${namespacePattern}`);
  if (options.action !== undefined && options.action !== 'archive' && options.action !== 'delete') fail('USAGE', "action must be 'archive' or 'delete'");
  const scope = new Set(namespaces);
  if (!desired || (!isFixture(desired) && desired.kind !== 'offline-inspection')) fail('USAGE', 'Expected an inspection or state fixture');
  const wanted = new Set(desired.resources.map(r => r.externalId).filter(id => scope.has(id.slice(0, id.indexOf('.')))));
  const rows = await connection.client.searchRead('ir.model.data', [['module', 'in', [...scope].sort()]], {
    fields: ['module', 'name', 'model', 'res_id'],
    order: 'module, name',
  });
  const candidates: OrphanCandidate[] = [];
  for (const row of rows) {
    if (typeof row.module !== 'string' || typeof row.name !== 'string' || typeof row.model !== 'string' || !row.model)
      fail('INVALID_READ', 'Incomplete ir.model.data row');
    if (!scope.has(row.module)) continue;
    const externalId = `${row.module}.${row.name}`;
    if (wanted.has(externalId)) continue;
    assertId(row.res_id, `XML ID ${externalId}`);
    candidates.push({ externalId, model: row.model, id: row.res_id, action: options.action ?? (archivable.has(row.model) ? 'archive' : 'delete') });
  }
  return candidates.sort((a, b) => (a.externalId < b.externalId ? -1 : a.externalId > b.externalId ? 1 : 0));
}
