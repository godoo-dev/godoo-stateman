import { parsePython, PySyntaxError, tokenize, walkPython } from './lint-python.js';
import type { OpaqueMatcher, PyNode } from './lint-python.js';
import type { InspectedResource } from './inspect.js';
import type { LintDiagnostic } from './lint-types.js';

/**
 * MIS Builder accounting terms (bal/crd/deb/pbal/nbal/fld, optional mode and
 * `_suffix`, optional `.field`) followed by up to two bracket groups. They are
 * opaque to the outer expression; their bracket contents are linted separately.
 * @see atlas:oca/mis-builder-dev-expression-syntax
 */
const accountingHead = /(?:bal|crd|deb|pbal|nbal|fld)[piseu]?(?:_[A-Za-z0-9]+)?(?:\.[A-Za-z_][A-Za-z0-9_]*)?/y;

/** Index just past the bracket group opening at `start`, honouring nesting and quoted strings. */
function bracketEnd(source: string, start: number): number | undefined {
  let depth = 0;
  for (let i = start; i < source.length; i++) {
    const c = source[i];
    if (c === "'" || c === '"') {
      for (i++; i < source.length && source[i] !== c; i += source[i] === '\\' ? 2 : 1);
    } else if (c === '[') depth++;
    else if (c === ']' && --depth === 0) return i + 1;
  }
  return undefined;
}

interface AccountingTerm {
  text: string;
  brackets: string[];
}
function accountingAt(source: string, index: number): AccountingTerm | undefined {
  if (index > 0 && /[A-Za-z0-9_.]/.test(source[index - 1])) return undefined;
  accountingHead.lastIndex = index;
  const head = accountingHead.exec(source);
  if (!head) return undefined;
  let end = index + head[0].length;
  const brackets: string[] = [];
  while (brackets.length < 2) {
    const open = end + /^\s*/.exec(source.slice(end))![0].length;
    if (source[open] !== '[') break;
    const close = bracketEnd(source, open);
    if (close === undefined) break;
    brackets.push(source.slice(open + 1, close - 1));
    end = close;
  }
  return brackets.length ? { text: source.slice(index, end), brackets } : undefined;
}
const accountingToken: OpaqueMatcher = (source, index) => accountingAt(source, index)?.text;

const builtins = new Set([
  'AccountingNone',
  'SimpleArray',
  'abs',
  'min',
  'max',
  'len',
  'sum',
  'avg',
  'round',
  'int',
  'float',
  'bool',
  'str',
  'date',
  'datetime',
  'time',
  'timedelta',
  'dateutil',
  'relativedelta',
  'date_from',
  'date_to',
]);

export interface MisSiblings {
  /** KPI, query and sub-KPI names of the same report; undefined when the report is unknown. */
  names?: Set<string>;
}

/** Lint one MIS expression string structurally; nothing is evaluated. */
export function lintMisExpression(expression: unknown, resource: InspectedResource, field: string, siblings: MisSiblings): LintDiagnostic[] {
  const diagnostics: LintDiagnostic[] = [];
  const emit = (d: Omit<LintDiagnostic, 'externalId' | 'field'>): void => {
    diagnostics.push({ externalId: resource.externalId, field, ...d });
  };
  if (typeof expression !== 'string' || !expression.trim()) return diagnostics;
  let root: PyNode;
  try {
    root = parsePython(expression, accountingToken);
  } catch (error) {
    const position = error instanceof PySyntaxError ? ` at offset ${error.position}` : '';
    emit({ code: 'MIS_SYNTAX', severity: 'error', message: `Invalid MIS expression${position}: ${(error as Error).message}` });
    return diagnostics;
  }
  walkPython(root, node => {
    if (node.kind !== 'opaque') return;
    const term = accountingAt(node.text, 0);
    for (const bracket of term?.brackets ?? []) accountingDomainRefs(bracket, emit);
  });
  const unresolved = new Set<string>();
  const bound = comprehensionNames(root);
  walkPython(root, node => {
    if (node.kind === 'call' && isRef(node.callee)) {
      emit({ code: 'MIS_REF_FORBIDDEN', severity: 'error', message: 'env.ref()/ref() is not allowed in MIS expressions; reference stable names instead' });
      return false;
    }
    if (node.kind === 'name' && !builtins.has(node.name) && !bound.has(node.name) && siblings.names && !siblings.names.has(node.name))
      unresolved.add(node.name);
  });
  if (!siblings.names)
    emit({ code: 'MIS_SIBLINGS_UNRESOLVED', severity: 'info', message: 'The owning report is not in this inspection; KPI and query names are unchecked' });
  for (const name of [...unresolved].sort())
    emit({ code: 'MIS_IDENTIFIER_UNRESOLVED', severity: 'warning', message: `${name} is not a KPI, sub-KPI or query of the same report, nor a MIS builtin` });
  return diagnostics;
}

type Emit = (d: Omit<LintDiagnostic, 'externalId' | 'field'>) => void;

/** Inside accounting brackets MIS Builder binds `ref` to `self.env.ref`, so `ref('x').id` is a valid stable reference. */
function accountingDomainRefs(bracket: string, emit: Emit): void {
  const forbid = (message: string): void => emit({ code: 'MIS_REF_FORBIDDEN', severity: 'error', message });
  let root: PyNode | undefined;
  try {
    root = parsePython(`[${bracket}]`);
  } catch {
    // Native account selectors such as `[700%]` are not Python; scan tokens (strings stay opaque) for env.ref.
    try {
      const tokens = tokenize(bracket);
      tokens.forEach((token, i) => {
        if (token.type === 'name' && token.value === 'env' && tokens[i + 1]?.value === '.' && tokens[i + 2]?.value === 'ref')
          forbid('env.ref() is not allowed in MIS accounting domains; use ref()');
      });
    } catch {
      // Unlexable selector text carries no call syntax to lint.
    }
    return;
  }
  const allowed = new Set<PyNode>();
  walkPython(root, node => {
    if (node.kind === 'attr' && node.name === 'id' && node.object.kind === 'call' && isPlainRef(node.object, 'ref') && onlyStringArg(node.object))
      allowed.add(node.object);
    if (node.kind === 'call' && isRef(node.callee) && !allowed.has(node)) {
      forbid(
        isPlainRef(node, 'env.ref')
          ? 'env.ref() is not allowed in MIS accounting domains; use ref()'
          : "ref() in an accounting domain must be written ref('module.name').id",
      );
      return false;
    }
  });
}
const onlyStringArg = (node: PyNode): boolean =>
  node.kind === 'call' && node.args.length === 1 && node.args[0].kind === 'const' && typeof node.args[0].value === 'string';
const isPlainRef = (node: PyNode, form: 'ref' | 'env.ref'): boolean =>
  node.kind === 'call' &&
  (form === 'ref' ? node.callee.kind === 'name' && node.callee.name === 'ref' : node.callee.kind === 'attr' && node.callee.name === 'ref');

const isRef = (callee: PyNode): boolean =>
  (callee.kind === 'name' && callee.name === 'ref') ||
  (callee.kind === 'attr' && callee.name === 'ref' && callee.object.kind === 'name' && callee.object.name === 'env');

function comprehensionNames(root: PyNode): Set<string> {
  const names = new Set<string>();
  walkPython(root, node => {
    if (node.kind === 'comprehension')
      walkPython(node.parts[0], child => {
        if (child.kind === 'name') names.add(child.name);
      });
  });
  return names;
}
