import { parsePython, PySyntaxError, walkPython } from './lint-python.js';
import type { PyNode } from './lint-python.js';
import type { LintDiagnostic, SchemaSnapshot } from './lint-types.js';

// atlas: base/domains-comparison-operators
const operators = new Set([
  '=',
  '!=',
  '<>',
  '<',
  '<=',
  '>',
  '>=',
  '=?',
  '=like',
  '=ilike',
  'like',
  'not like',
  'ilike',
  'not ilike',
  'in',
  'not in',
  'child_of',
  'parent_of',
  'any',
  'not any',
  'any!',
  'not any!',
]);
const subdomainOperators = new Set(['any', 'not any', 'any!', 'not any!']);
const pathPattern = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/;

export interface DomainSource {
  externalId: string;
  field: string;
  /** Target model, when it can be established statically. */
  model?: string;
  schema?: SchemaSnapshot;
}
type Emit = (diagnostic: Omit<LintDiagnostic, 'externalId' | 'field'>) => void;

type Element =
  { kind: 'operator'; operator: '&' | '|' | '!'; path: string } | { kind: 'term'; node: PyNode[]; path: string } | { kind: 'invalid'; path: string };

/** Lint one Odoo domain value: a Python literal string or a JSON/JS list. */
export function lintDomain(value: unknown, source: DomainSource): LintDiagnostic[] {
  const diagnostics: LintDiagnostic[] = [];
  const emit: Emit = d => diagnostics.push({ externalId: source.externalId, field: source.field, ...d });
  let root: PyNode;
  try {
    root = typeof value === 'string' ? parsePython(value) : fromJson(value);
  } catch (error) {
    const position = error instanceof PySyntaxError ? ` at offset ${error.position}` : '';
    emit({ code: 'DOMAIN_SYNTAX', severity: 'error', message: `Invalid domain syntax${position}: ${(error as Error).message}` });
    return diagnostics;
  }
  if (source.model === undefined)
    emit({ code: 'DOMAIN_TARGET_UNRESOLVED', severity: 'info', message: 'Domain target model cannot be established statically; field paths are unchecked' });
  else if (!source.schema)
    emit({ code: 'DOMAIN_PATHS_UNCHECKED', severity: 'info', message: `Field paths on ${source.model} are unchecked without a schema snapshot` });
  checkDomain(root, source.model, source, emit, '');
  return diagnostics;
}

function fromJson(value: unknown): PyNode {
  if (Array.isArray(value)) return { kind: 'list', items: value.map(fromJson) };
  if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) return { kind: 'const', value: value as string | number | boolean | null };
  throw new Error(`Unsupported domain value ${typeof value}`);
}

function checkDomain(root: PyNode, model: string | undefined, source: DomainSource, emit: Emit, prefix: string): void {
  if (root.kind !== 'list' && root.kind !== 'tuple') {
    emit({ code: 'DOMAIN_SYNTAX', severity: 'error', path: prefix || undefined, message: 'A domain must be a list of terms and prefix operators' });
    return;
  }
  const elements = root.items.map((item, index) => element(item, `${prefix}[${index}]`));
  for (const invalid of elements.filter(e => e.kind === 'invalid'))
    emit({ code: 'DOMAIN_TERM_INVALID', severity: 'error', path: invalid.path, message: 'Expected "&", "|", "!" or a (field, operator, value) term' });
  checkArity(elements, emit, prefix);
  for (const term of elements) if (term.kind === 'term') checkTerm(term.node, term.path, model, source, emit);
}

function element(node: PyNode, path: string): Element {
  if (node.kind === 'const' && (node.value === '&' || node.value === '|' || node.value === '!')) return { kind: 'operator', operator: node.value, path };
  if ((node.kind === 'tuple' || node.kind === 'list') && node.items.length === 3) return { kind: 'term', node: node.items, path };
  return { kind: 'invalid', path };
}

/** Checks prefix operator arity and the implicit AND between expressions.
 * @see atlas:base/domains-logical-prefix
 */
function checkArity(elements: Element[], emit: Emit, prefix: string): void {
  const consume = (index: number): number => {
    if (index >= elements.length) return -1;
    const current = elements[index];
    if (current.kind !== 'operator') return index + 1;
    const first = consume(index + 1);
    return current.operator === '!' || first < 0 ? first : consume(first);
  };
  const roots: Element[] = [];
  for (let index = 0; index < elements.length;) {
    const end = consume(index);
    if (end < 0) {
      emit({
        code: 'DOMAIN_ARITY',
        severity: 'error',
        path: elements[index].path,
        message: 'A prefix operator is missing operands ("!" takes one, "&" and "|" take two)',
      });
      return;
    }
    roots.push(elements[index]);
    index = end;
  }
  const hazard = roots.findIndex((root, index) => root.kind === 'operator' && root.operator === '|' && index < roots.length - 1);
  if (hazard >= 0)
    emit({
      code: 'DOMAIN_IMPLICIT_AND_HAZARD',
      severity: 'warning',
      path: roots[hazard].path || prefix || undefined,
      message: '"|" applies to the next two expressions only; the following terms are joined by an implicit "&". Add an explicit operator to state the intent',
    });
}

const constant = (node: PyNode): unknown => (node.kind === 'const' ? node.value : undefined);
const dynamicNames = (node: PyNode): string[] => {
  const names: string[] = [];
  walkPython(node, child => {
    if (child.kind === 'name') names.push(child.name);
    if (child.kind === 'attr' || child.kind === 'call') {
      names.push(describe(child));
      return false;
    }
  });
  return names;
};
const describe = (node: PyNode): string =>
  node.kind === 'name' ? node.name : node.kind === 'attr' ? `${describe(node.object)}.${node.name}` : node.kind === 'call' ? `${describe(node.callee)}()` : '…';

function checkTerm([pathNode, operatorNode, valueNode]: PyNode[], path: string, model: string | undefined, source: DomainSource, emit: Emit): void {
  const field = constant(pathNode),
    operator = constant(operatorNode);
  if ((field === 1 || field === 0) && operator === '=' && constant(valueNode) === 1) return;
  if (typeof field !== 'string' || !pathPattern.test(field)) {
    emit({ code: 'DOMAIN_PATH_INVALID', severity: 'error', path, message: `Term field path must be a dotted field name, got ${describe(pathNode)}` });
    return;
  }
  if (typeof operator !== 'string' || !operators.has(operator.toLowerCase())) {
    emit({
      code: 'DOMAIN_OPERATOR_INVALID',
      severity: 'error',
      path,
      message: `Unsupported domain operator ${JSON.stringify(operator ?? describe(operatorNode))}`,
    });
    return;
  }
  const target = resolvePath(field, model, source, emit, path);
  if (subdomainOperators.has(operator.toLowerCase()) && (valueNode.kind === 'list' || valueNode.kind === 'tuple')) {
    checkDomain(valueNode, target, source, emit, `${path}[2]`);
    return;
  }
  const names = dynamicNames(valueNode);
  if (names.length)
    emit({
      code: 'DOMAIN_OPERAND_UNCHECKED',
      severity: 'info',
      path,
      message: `Operand of ${field} depends on runtime values (${[...new Set(names)].join(', ')}); it is not checked statically`,
    });
}

/** Resolve a dotted path; returns the relation model of the last field, if known. */
function resolvePath(fieldPath: string, model: string | undefined, source: DomainSource, emit: Emit, path: string): string | undefined {
  if (!model || !source.schema) return undefined;
  // atlas: base/domains-relational-traversal
  const parts = fieldPath.split('.');
  let current = model;
  for (const [index, name] of parts.entries()) {
    const fields = source.schema.schema[current];
    if (!fields) {
      emit({
        code: 'SCHEMA_MODEL_UNOBSERVED',
        severity: 'info',
        path,
        message: `Model ${current} is absent from the schema snapshot; ${fieldPath} is unchecked`,
      });
      return undefined;
    }
    if (name === 'id' && index === parts.length - 1) return undefined;
    const meta = fields[name];
    if (!meta) {
      emit({ code: 'SCHEMA_FIELD_UNOBSERVED', severity: 'warning', path, message: `Field ${current}.${name} is absent from the schema snapshot` });
      return undefined;
    }
    if (index === parts.length - 1) return meta.relation;
    if (!meta.relation) {
      emit({ code: 'DOMAIN_PATH_INVALID', severity: 'error', path, message: `${current}.${name} is not relational; ${fieldPath} cannot traverse it` });
      return undefined;
    }
    current = meta.relation;
  }
  return undefined;
}
