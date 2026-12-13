/** Structural lexer/parser for the Python expression subset used in Odoo domains
 * and MIS expressions. It builds a syntax tree only; nothing is ever evaluated.
 */
export type PyNode =
  | { kind: 'const'; value: string | number | boolean | null }
  | { kind: 'name'; name: string }
  | { kind: 'opaque'; text: string }
  | { kind: 'list' | 'tuple' | 'set'; items: PyNode[] }
  | { kind: 'dict'; entries: [PyNode, PyNode][] }
  | { kind: 'attr'; object: PyNode; name: string }
  | { kind: 'call'; callee: PyNode; args: PyNode[] }
  | { kind: 'index'; object: PyNode; items: PyNode[] }
  | { kind: 'op'; operator: string; operands: PyNode[] }
  | { kind: 'comprehension'; parts: PyNode[] };

export class PySyntaxError extends Error {
  constructor(
    message: string,
    readonly position: number,
  ) {
    super(message);
  }
}

type TokenType = 'name' | 'number' | 'string' | 'op' | 'opaque' | 'end';
interface Token {
  type: TokenType;
  value: string;
  position: number;
}

const operators = [
  '**',
  '//',
  '==',
  '!=',
  '<=',
  '>=',
  '<<',
  '>>',
  '<',
  '>',
  '+',
  '-',
  '*',
  '/',
  '%',
  '~',
  '&',
  '|',
  '^',
  '(',
  ')',
  '[',
  ']',
  '{',
  '}',
  ',',
  ':',
  '.',
  '=',
];
const closing: Record<string, string> = { '(': ')', '[': ']', '{': '}' };

/** Returns the raw token text starting at `index`, or undefined (MIS accounting expressions). */
export type OpaqueMatcher = (source: string, index: number) => string | undefined;

/** opaque: optional matcher for a raw token at a token start; string literals are always consumed first by the lexer. */
export function tokenize(source: string, opaque?: OpaqueMatcher): Token[] {
  const tokens: Token[] = [];
  const stack: Token[] = [];
  let i = 0;
  while (i < source.length) {
    const rest = source.slice(i);
    const space = /^\s+/.exec(rest);
    if (space) {
      i += space[0].length;
      continue;
    }
    const token = readToken(source, i, rest, opaque);
    if (token.type === 'op' && Object.hasOwn(closing, token.value)) stack.push(token);
    else if (token.type === 'op' && Object.values(closing).includes(token.value)) {
      const open = stack.pop();
      if (!open || closing[open.value] !== token.value) throw new PySyntaxError(`Unbalanced ${token.value}`, token.position);
    }
    tokens.push(token);
    i += token.value.length;
  }
  if (stack.length) throw new PySyntaxError(`Unclosed ${stack[stack.length - 1].value}`, stack[stack.length - 1].position);
  tokens.push({ type: 'end', value: '', position: source.length });
  return tokens;
}

function readToken(source: string, i: number, rest: string, opaque?: OpaqueMatcher): Token {
  const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(rest);
  const quote = /^[rRuUbB]?(['"])/.exec(rest);
  if (quote) return { type: 'string', value: readString(source, i, quote[0].length - 1), position: i };
  const raw = name ? opaque?.(source, i) : undefined;
  if (raw) return { type: 'opaque', value: raw, position: i };
  if (name) return { type: 'name', value: name[0], position: i };
  const number = /^(\d[\d_]*(\.\d*)?|\.\d+)([eE][+-]?\d+)?[jJ]?/.exec(rest) ?? /^0[xXoObB][0-9a-fA-F_]+/.exec(rest);
  if (number) return { type: 'number', value: number[0], position: i };
  const operator = operators.find(op => rest.startsWith(op));
  if (operator) return { type: 'op', value: operator, position: i };
  throw new PySyntaxError(`Unexpected character ${JSON.stringify(source[i])}`, i);
}

function readString(source: string, start: number, prefix: number): string {
  const open = start + prefix;
  const quote = source[open];
  const triple = source.startsWith(quote.repeat(3), open);
  const delimiter = triple ? quote.repeat(3) : quote;
  let j = open + delimiter.length;
  while (j < source.length) {
    if (source[j] === '\\') j += 2;
    else if (source.startsWith(delimiter, j)) return source.slice(start, j + delimiter.length);
    else if (!triple && source[j] === '\n') break;
    else j++;
  }
  throw new PySyntaxError('Unterminated string literal', start);
}

function stringValue(token: string): string {
  const body = token.replace(/^[rRuUbB]?/, '');
  const delimiter = body.startsWith(body[0].repeat(3)) ? 3 : 1;
  return body.slice(delimiter, body.length - delimiter).replace(/\\(.)/g, '$1');
}

const comparisons = ['==', '!=', '<', '>', '<=', '>=', 'in', 'not in', 'is', 'is not'];
const binary: [number, string[]][] = [
  [6, ['|']],
  [7, ['^']],
  [8, ['&']],
  [9, ['<<', '>>']],
  [10, ['+', '-']],
  [11, ['*', '/', '//', '%']],
];
const keywords = new Set(['and', 'or', 'not', 'in', 'is', 'if', 'else', 'for', 'lambda']);

/** Parses one complete expression. Throws PySyntaxError with a source position. */
export function parsePython(source: string, opaque?: OpaqueMatcher): PyNode {
  return new Parser(tokenize(source, opaque)).complete();
}

class Parser {
  private index = 0;
  constructor(private readonly tokens: Token[]) {}

  complete(): PyNode {
    if (this.peek().type === 'end') throw new PySyntaxError('Empty expression', 0);
    const node = this.expression();
    if (this.peek().type !== 'end') throw this.unexpected();
    return node;
  }

  private peek(offset = 0): Token {
    return this.tokens[Math.min(this.index + offset, this.tokens.length - 1)];
  }
  private next(): Token {
    return this.tokens[this.index++];
  }
  private is(value: string, offset = 0): boolean {
    const token = this.peek(offset);
    return (token.type === 'op' || token.type === 'name') && token.value === value;
  }
  private expect(value: string): void {
    if (!this.is(value)) throw this.unexpected(`expected ${value}`);
    this.index++;
  }
  private unexpected(detail?: string): PySyntaxError {
    const token = this.peek();
    return new PySyntaxError(
      `${token.type === 'end' ? 'Unexpected end of expression' : `Unexpected ${JSON.stringify(token.value)}`}${detail ? `; ${detail}` : ''}`,
      token.position,
    );
  }

  expression(): PyNode {
    if (this.is('lambda')) throw this.unexpected('lambda is unsupported');
    const value = this.or();
    if (!this.is('if')) return value;
    this.index++;
    const condition = this.or();
    this.expect('else');
    return { kind: 'op', operator: 'if', operands: [value, condition, this.expression()] };
  }
  private or(): PyNode {
    let left = this.and();
    while (this.is('or')) {
      this.index++;
      left = { kind: 'op', operator: 'or', operands: [left, this.and()] };
    }
    return left;
  }
  private and(): PyNode {
    let left = this.not();
    while (this.is('and')) {
      this.index++;
      left = { kind: 'op', operator: 'and', operands: [left, this.not()] };
    }
    return left;
  }
  private not(): PyNode {
    if (!this.is('not')) return this.comparison();
    this.index++;
    return { kind: 'op', operator: 'not', operands: [this.not()] };
  }
  private comparisonOperator(): string | undefined {
    if (this.is('not') && this.is('in', 1)) return 'not in';
    if (this.is('is') && this.is('not', 1)) return 'is not';
    const token = this.peek();
    return comparisons.includes(token.value) && (token.type === 'op' || token.type === 'name') ? token.value : undefined;
  }
  private comparison(): PyNode {
    let left = this.binary(0);
    for (let operator = this.comparisonOperator(); operator; operator = this.comparisonOperator()) {
      this.index += operator.includes(' ') ? 2 : 1;
      left = { kind: 'op', operator, operands: [left, this.binary(0)] };
    }
    return left;
  }
  private binary(level: number): PyNode {
    if (level >= binary.length) return this.unary();
    let left = this.binary(level + 1);
    while (this.peek().type === 'op' && binary[level][1].includes(this.peek().value)) {
      const operator = this.next().value;
      left = { kind: 'op', operator, operands: [left, this.binary(level + 1)] };
    }
    return left;
  }
  private unary(): PyNode {
    if (this.peek().type === 'op' && ['-', '+', '~'].includes(this.peek().value)) {
      const operator = this.next().value;
      return { kind: 'op', operator, operands: [this.unary()] };
    }
    return this.power();
  }
  private power(): PyNode {
    const base = this.postfix(this.primary());
    if (!this.is('**')) return base;
    this.index++;
    return { kind: 'op', operator: '**', operands: [base, this.unary()] };
  }
  private postfix(node: PyNode): PyNode {
    for (;;) {
      if (this.is('.')) {
        this.index++;
        const name = this.next();
        if (name.type !== 'name') throw new PySyntaxError('Expected an attribute name', name.position);
        node = { kind: 'attr', object: node, name: name.value };
      } else if (this.is('(')) node = { kind: 'call', callee: node, args: this.sequence(')', true) };
      else if (this.is('[')) node = { kind: 'index', object: node, items: this.sequence(']', false, true) };
      else return node;
    }
  }
  private primary(): PyNode {
    const token = this.peek();
    if (token.type === 'number' || token.type === 'opaque') {
      this.index++;
      return token.type === 'number' ? { kind: 'const', value: Number(token.value.replace(/_/g, '')) } : { kind: 'opaque', text: token.value };
    }
    if (token.type === 'string') {
      let value = '';
      while (this.peek().type === 'string') value += stringValue(this.next().value);
      return { kind: 'const', value };
    }
    if (token.type === 'name' && !keywords.has(token.value)) {
      this.index++;
      const constants: Record<string, boolean | null> = { True: true, False: false, None: null };
      return token.value in constants ? { kind: 'const', value: constants[token.value] } : { kind: 'name', name: token.value };
    }
    if (this.is('(')) {
      const start = this.index;
      const items = this.sequence(')');
      const single = items.length === 1 && this.tokens[this.index - 2].value !== ',' && this.tokens[start + 1].value !== ')';
      return single ? items[0] : { kind: 'tuple', items };
    }
    if (this.is('[')) return { kind: 'list', items: this.sequence(']') };
    if (this.is('{')) return this.braces();
    throw this.unexpected();
  }
  /** Comma-separated items up to the closing delimiter, including comprehensions. */
  private sequence(close: string, call = false, subscript = false): PyNode[] {
    this.index++;
    const items: PyNode[] = [];
    while (!this.is(close)) {
      items.push(this.item(call, subscript));
      if (this.is('for')) items.push(this.comprehension(close));
      if (!this.is(close)) this.expect(',');
    }
    this.index++;
    return items;
  }
  private item(call: boolean, subscript: boolean): PyNode {
    if (call && this.peek().type === 'op' && ['*', '**'].includes(this.peek().value)) this.index++;
    if (call && this.peek().type === 'name' && this.is('=', 1)) this.index += 2;
    if (subscript && this.is(':')) return this.slice();
    const value = this.expression();
    return subscript && this.is(':') ? this.slice() : value;
  }
  private slice(): PyNode {
    while (this.is(':')) {
      this.index++;
      if (!this.is(':') && !this.is(']') && !this.is(',')) this.expression();
    }
    return { kind: 'opaque', text: 'slice' };
  }
  private comprehension(close: string): PyNode {
    const parts: PyNode[] = [];
    while (this.is('for') || this.is('if')) {
      const clause = this.next().value;
      if (clause === 'for') {
        parts.push(this.binary(0));
        while (this.is(',')) {
          this.index++;
          parts.push(this.binary(0));
        }
        this.expect('in');
      }
      parts.push(this.or());
    }
    if (!this.is(close)) throw this.unexpected(`expected ${close}`);
    return { kind: 'comprehension', parts };
  }
  private braces(): PyNode {
    this.index++;
    const entries: [PyNode, PyNode][] = [];
    const items: PyNode[] = [];
    while (!this.is('}')) {
      const key = this.expression();
      if (this.is(':')) {
        this.index++;
        entries.push([key, this.expression()]);
      } else items.push(key);
      if (this.is('for')) items.push(this.comprehension('}'));
      if (!this.is('}')) this.expect(',');
    }
    this.index++;
    if (entries.length && items.length) throw this.unexpected('mixed dict and set items');
    return items.length ? { kind: 'set', items } : { kind: 'dict', entries };
  }
}

/** Visits every node; the visitor returns false to skip children. */
export function walkPython(node: PyNode, visit: (node: PyNode) => boolean | void): void {
  if (visit(node) === false) return;
  const children: PyNode[] =
    node.kind === 'list' || node.kind === 'tuple' || node.kind === 'set'
      ? node.items
      : node.kind === 'dict'
        ? node.entries.flat()
        : node.kind === 'attr'
          ? [node.object]
          : node.kind === 'call'
            ? [node.callee, ...node.args]
            : node.kind === 'index'
              ? [node.object, ...node.items]
              : node.kind === 'op'
                ? node.operands
                : node.kind === 'comprehension'
                  ? node.parts
                  : [];
  children.forEach(child => walkPython(child, visit));
}
