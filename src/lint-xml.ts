/** Structural XML, QWeb and XPath checks. No DTD, external entity or network resolution ever happens. */
import type { LintDiagnostic } from './lint-types.js';

export interface XmlElement {
  name: string;
  attributes: Map<string, string>;
  children: XmlNode[];
  position: number;
}
export type XmlNode = { kind: 'element'; element: XmlElement } | { kind: 'text'; text: string } | { kind: 'comment' };

export class XmlSyntaxError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly position: number,
  ) {
    super(message);
  }
}

const namePattern = /^[A-Za-z_:][-A-Za-z0-9_.:]*/;
const predefined: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

function decode(text: string, position: number): string {
  return text.replace(/&([^;\s&]*);?/g, (match, entity: string) => {
    if (!match.endsWith(';')) throw new XmlSyntaxError('XML_MALFORMED', 'Bare "&" must be written as &amp;', position);
    if (Object.hasOwn(predefined, entity)) return predefined[entity];
    const numeric = /^#(x[0-9a-fA-F]+|[0-9]+)$/.exec(entity);
    if (numeric) {
      const code = parseInt(numeric[1].replace(/^x/, ''), numeric[1].startsWith('x') ? 16 : 10);
      // XML 1.0 Char production: #x9 | #xA | #xD | [#x20-#xD7FF] | [#xE000-#xFFFD] | [#x10000-#x10FFFF]
      const valid =
        code === 0x9 ||
        code === 0xa ||
        code === 0xd ||
        (code >= 0x20 && code <= 0xd7ff) ||
        (code >= 0xe000 && code <= 0xfffd) ||
        (code >= 0x10000 && code <= 0x10ffff);
      if (!valid) throw new XmlSyntaxError('XML_MALFORMED', `Character reference &${entity}; is not a valid XML 1.0 character`, position);
      return String.fromCodePoint(code);
    }
    throw new XmlSyntaxError('XML_ENTITY_UNDEFINED', `Undefined entity &${entity}; (only XML's predefined and numeric references are allowed)`, position);
  });
}

/** Parses a single-rooted XML document. */
export function parseXml(source: string): XmlElement {
  const parser = new XmlParser(source.replace(/^\uFEFF/, ''));
  return parser.document();
}

class XmlParser {
  private i = 0;
  constructor(private readonly s: string) {}

  document(): XmlElement {
    this.misc(true);
    if (!this.s.startsWith('<', this.i) || this.i >= this.s.length) throw this.error('XML_MALFORMED', 'Expected a root element');
    const root = this.element();
    this.misc(false);
    if (this.i < this.s.length) throw this.error('XML_MALFORMED', 'Content after the root element (an arch needs exactly one root)');
    return root;
  }
  private error(code: string, message: string): XmlSyntaxError {
    return new XmlSyntaxError(code, message, this.i);
  }
  private misc(prolog: boolean): void {
    for (;;) {
      const space = /^\s*/.exec(this.s.slice(this.i))![0];
      this.i += space.length;
      if (this.s.startsWith('<!--', this.i)) this.comment();
      else if (prolog && this.s.startsWith('<?', this.i)) this.until('?>', 'Unterminated processing instruction');
      else if (this.s.startsWith('<!DOCTYPE', this.i) || this.s.startsWith('<!ENTITY', this.i))
        throw this.error('XML_DTD_FORBIDDEN', 'DOCTYPE/ENTITY declarations are not allowed in view architecture and are never resolved');
      else return;
    }
  }
  private until(terminator: string, message: string): string {
    const end = this.s.indexOf(terminator, this.i);
    if (end < 0) throw this.error('XML_MALFORMED', message);
    const body = this.s.slice(this.i, end);
    this.i = end + terminator.length;
    return body;
  }
  private comment(): void {
    this.i += 4;
    const body = this.until('-->', 'Unterminated comment');
    if (body.includes('--')) throw this.error('XML_MALFORMED', 'Comments cannot contain "--"');
  }
  private name(): string {
    const match = namePattern.exec(this.s.slice(this.i));
    if (!match) throw this.error('XML_MALFORMED', 'Expected a name');
    this.i += match[0].length;
    return match[0];
  }
  private element(): XmlElement {
    const position = this.i;
    this.i++;
    const element: XmlElement = { name: this.name(), attributes: new Map(), children: [], position };
    this.attributes(element);
    if (this.s.startsWith('/>', this.i)) {
      this.i += 2;
      return element;
    }
    if (this.s[this.i] !== '>') throw this.error('XML_MALFORMED', `Malformed start tag <${element.name}>`);
    this.i++;
    this.content(element);
    return element;
  }
  private attributes(element: XmlElement): void {
    for (;;) {
      const space = /^\s*/.exec(this.s.slice(this.i))![0];
      this.i += space.length;
      if (this.s[this.i] === '>' || this.s.startsWith('/>', this.i)) return;
      if (!space) throw this.error('XML_MALFORMED', `Attributes of <${element.name}> need separating whitespace`);
      const name = this.name();
      const assignment = /^\s*=\s*(["'])/.exec(this.s.slice(this.i));
      if (!assignment) throw this.error('XML_MALFORMED', `Attribute ${name} needs a quoted value`);
      this.i += assignment[0].length;
      const start = this.i;
      const raw = this.until(assignment[1], `Unterminated value of attribute ${name}`);
      if (raw.includes('<')) throw new XmlSyntaxError('XML_MALFORMED', `Attribute ${name} contains "<"`, start);
      if (element.attributes.has(name)) throw new XmlSyntaxError('XML_MALFORMED', `Duplicate attribute ${name} on <${element.name}>`, start);
      element.attributes.set(name, decode(raw, start));
    }
  }
  private content(element: XmlElement): void {
    for (;;) {
      if (this.i >= this.s.length) throw this.error('XML_MALFORMED', `Unclosed <${element.name}>`);
      if (this.s.startsWith('</', this.i)) {
        this.i += 2;
        const name = this.name();
        if (name !== element.name) throw this.error('XML_MALFORMED', `Mismatched </${name}>; expected </${element.name}>`);
        if (!/^\s*>/.test(this.s.slice(this.i))) throw this.error('XML_MALFORMED', `Malformed end tag </${name}>`);
        this.i = this.s.indexOf('>', this.i) + 1;
        return;
      }
      this.child(element);
    }
  }
  private child(element: XmlElement): void {
    if (this.s.startsWith('<!--', this.i)) {
      this.comment();
      element.children.push({ kind: 'comment' });
    } else if (this.s.startsWith('<![CDATA[', this.i)) {
      this.i += 9;
      element.children.push({ kind: 'text', text: this.until(']]>', 'Unterminated CDATA section') });
    } else if (this.s.startsWith('<?', this.i)) this.until('?>', 'Unterminated processing instruction');
    else if (this.s.startsWith('<!', this.i)) throw this.error('XML_DTD_FORBIDDEN', 'Markup declarations are not allowed in view architecture');
    else if (this.s[this.i] === '<') element.children.push({ kind: 'element', element: this.element() });
    else {
      const start = this.i;
      const end = this.s.indexOf('<', this.i);
      this.i = end < 0 ? this.s.length : end;
      element.children.push({ kind: 'text', text: decode(this.s.slice(start, this.i), start) });
    }
  }
}

const positions = new Set(['inside', 'replace', 'before', 'after', 'attributes', 'move']);
type Emit = (diagnostic: Omit<LintDiagnostic, 'externalId' | 'field'>) => void;

/** Lint ir.ui.view architecture: well-formedness, QWeb conditionals, t-esc and inheritance specs. */
export function lintArch(arch: string, source: { externalId: string; field: string; inherited: boolean }): LintDiagnostic[] {
  const diagnostics: LintDiagnostic[] = [];
  const emit: Emit = d => diagnostics.push({ externalId: source.externalId, field: source.field, ...d });
  let root: XmlElement;
  try {
    root = parseXml(arch);
  } catch (error) {
    if (!(error instanceof XmlSyntaxError)) throw error;
    emit({ code: error.code, severity: 'error', message: `${error.message} (offset ${error.position})` });
    return diagnostics;
  }
  visit(root, `/${root.name}`, 0, source.inherited, emit);
  return diagnostics;
}

function visit(element: XmlElement, path: string, depth: number, inherited: boolean, emit: Emit): void {
  if (element.attributes.has('t-esc'))
    emit({ code: 'QWEB_T_ESC_DEPRECATED', severity: 'warning', path, message: 't-esc is deprecated; use t-out (which also escapes by default)' });
  if (element.name === 'xpath') checkXpath(element, path, emit);
  else if (inherited && depth <= 1 && element.attributes.has('position')) checkPosition(element, path, emit);
  checkConditionals(element, path, emit);
  const counts = new Map<string, number>();
  for (const child of element.children) {
    if (child.kind !== 'element') continue;
    const index = (counts.get(child.element.name) ?? 0) + 1;
    counts.set(child.element.name, index);
    visit(child.element, `${path}/${child.element.name}[${index}]`, depth + 1, inherited, emit);
  }
}

function checkConditionals(element: XmlElement, path: string, emit: Emit): void {
  let previous: XmlElement | undefined;
  for (const child of element.children) {
    if (child.kind === 'comment') continue;
    if (child.kind === 'text') {
      if (child.text.trim()) previous = undefined;
      continue;
    }
    const current = child.element;
    const branch = current.attributes.has('t-elif') ? 't-elif' : current.attributes.has('t-else') ? 't-else' : undefined;
    const chained = previous && (previous.attributes.has('t-if') || previous.attributes.has('t-elif'));
    if (branch && !chained)
      emit({
        code: 'QWEB_CONDITIONAL_ORPHAN',
        severity: 'error',
        path: `${path}/${current.name}`,
        message: `${branch} must directly follow a sibling element with t-if or t-elif (only whitespace or comments may separate them)`,
      });
    if (branch && current.attributes.has('t-if'))
      emit({ code: 'QWEB_CONDITIONAL_CONFLICT', severity: 'error', path: `${path}/${current.name}`, message: `${branch} cannot be combined with t-if` });
    previous = current;
  }
}

function checkPosition(element: XmlElement, path: string, emit: Emit): void {
  const position = element.attributes.get('position');
  if (position !== undefined && !positions.has(position))
    emit({
      code: 'XPATH_POSITION_INVALID',
      severity: 'error',
      path,
      message: `position="${position}" is invalid; use one of ${[...positions].join(', ')}`,
    });
}

function checkXpath(element: XmlElement, path: string, emit: Emit): void {
  checkPosition(element, path, emit);
  const expr = element.attributes.get('expr');
  if (expr === undefined || !expr.trim()) {
    emit({ code: 'XPATH_INVALID', severity: 'error', path, message: '<xpath> needs a non-empty expr attribute' });
    return;
  }
  const problem = xpathProblem(expr);
  if (problem) emit({ code: 'XPATH_INVALID', severity: 'error', path, message: `Invalid XPath ${JSON.stringify(expr)}: ${problem}` });
}

// --- XPath 1.0 structural parser -------------------------------------------------

const axes = new Set([
  'ancestor',
  'ancestor-or-self',
  'attribute',
  'child',
  'descendant',
  'descendant-or-self',
  'following',
  'following-sibling',
  'namespace',
  'parent',
  'preceding',
  'preceding-sibling',
  'self',
]);
const nodeTypes = new Set(['node', 'text', 'comment', 'processing-instruction']);
const xpathTokens =
  /\s*(\/\/|\/|::|\.\.|\.|@|,|\||\+|-|!=|<=|>=|=|<|>|\*|\(|\)|\[|\]|\$|"[^"]*"|'[^']*'|\d+(?:\.\d*)?|\.\d+|[A-Za-z_][-A-Za-z0-9_.]*(?::(?:[A-Za-z_][-A-Za-z0-9_.]*|\*))?)/y;

/** Returns a description of the first structural problem, or undefined when well formed. */
export function xpathProblem(expr: string): string | undefined {
  const tokens: string[] = [];
  xpathTokens.lastIndex = 0;
  while (xpathTokens.lastIndex < expr.length) {
    const start = xpathTokens.lastIndex;
    const match = xpathTokens.exec(expr);
    if (!match) {
      if (!expr.slice(start).trim()) break;
      return `unexpected ${JSON.stringify(expr.slice(start).trim()[0])} at offset ${start}`;
    }
    tokens.push(match[1]);
  }
  try {
    const parser = new XPathParser(tokens);
    parser.expression();
    if (!parser.done()) return `unexpected ${JSON.stringify(parser.peek())}`;
    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
}

class XPathParser {
  private i = 0;
  constructor(private readonly t: string[]) {}
  done(): boolean {
    return this.i >= this.t.length;
  }
  peek(offset = 0): string | undefined {
    return this.t[this.i + offset];
  }
  private take(value?: string): string {
    const token = this.t[this.i];
    if (token === undefined) throw new Error('unexpected end of expression');
    if (value !== undefined && token !== value) throw new Error(`expected ${value}, found ${JSON.stringify(token)}`);
    this.i++;
    return token;
  }
  private binary(next: () => void, operators: string[]): void {
    next();
    while (this.peek() !== undefined && operators.includes(this.peek()!)) {
      this.i++;
      next();
    }
  }
  expression(): void {
    this.binary(
      () =>
        this.binary(
          () => this.binary(() => this.binary(() => this.binary(() => this.unary(), ['*', 'div', 'mod']), ['+', '-']), ['=', '!=', '<', '>', '<=', '>=']),
          ['and'],
        ),
      ['or'],
    );
  }
  private unary(): void {
    while (this.peek() === '-') this.i++;
    this.binary(() => this.path(), ['|']);
  }
  private isName(token = this.peek()): boolean {
    return token !== undefined && /^[A-Za-z_]/.test(token);
  }
  private path(): void {
    const token = this.peek();
    if (token === '/' || token === '//') {
      this.i++;
      if (token === '//' || this.stepStart()) this.relative();
      return;
    }
    if (this.primaryStart()) {
      this.primary();
      while (this.peek() === '[') this.predicate();
      if (this.peek() === '/' || this.peek() === '//') {
        this.i++;
        this.relative();
      }
      return;
    }
    this.relative();
  }
  private primaryStart(): boolean {
    const token = this.peek();
    if (token === undefined) return false;
    if (token === '$' || token === '(' || /^["'\d]/.test(token) || /^\.\d/.test(token)) return true;
    return this.isName(token) && this.peek(1) === '(' && !nodeTypes.has(token);
  }
  private primary(): void {
    const token = this.take();
    if (token === '$') {
      if (!this.isName()) throw new Error('expected a variable name after $');
      this.i++;
    } else if (token === '(') {
      this.expression();
      this.take(')');
    } else if (this.isName(token)) {
      this.take('(');
      if (this.peek() !== ')') {
        this.expression();
        while (this.peek() === ',') {
          this.i++;
          this.expression();
        }
      }
      this.take(')');
    }
  }
  private stepStart(): boolean {
    const token = this.peek();
    return token !== undefined && (token === '.' || token === '..' || token === '@' || token === '*' || this.isName(token));
  }
  private relative(): void {
    this.step();
    while (this.peek() === '/' || this.peek() === '//') {
      this.i++;
      this.step();
    }
  }
  private step(): void {
    const token = this.peek();
    if (token === '.' || token === '..') {
      this.i++;
      return;
    }
    if (token === '@') this.i++;
    else if (this.isName(token) && this.peek(1) === '::') {
      if (!axes.has(token!)) throw new Error(`unknown axis ${token}`);
      this.i += 2;
    }
    this.nodeTest();
    while (this.peek() === '[') this.predicate();
  }
  private nodeTest(): void {
    const token = this.take();
    if (token === '*') return;
    if (!this.isName(token)) throw new Error(`expected a node test, found ${JSON.stringify(token)}`);
    if (nodeTypes.has(token) && this.peek() === '(') {
      this.i++;
      if (token === 'processing-instruction' && /^["']/.test(this.peek() ?? '')) this.i++;
      this.take(')');
    }
  }
  private predicate(): void {
    this.take('[');
    this.expression();
    this.take(']');
  }
}
