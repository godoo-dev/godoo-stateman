/** Optional compile-only Python `safe_eval` verification. Snippets are sent to a bundled verifier that never executes them. */
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { Inspection } from './inspect.js';
import type { LintDiagnostic } from './lint-types.js';
import { StateError } from './state-types.js';

export interface SafeEvalLintOptions {
  /** Python executable; defaults to `python3`. */
  readonly python?: string;
  /** Odoo major version whose `safe_eval` rules apply (default 18). */
  readonly odooMajor?: 18 | 19;
  /** Verifier time limit in milliseconds (default 10_000). */
  readonly timeoutMs?: number;
  /** Maximum JSON request size in bytes (default 10 MiB). */
  readonly maxInputBytes?: number;
  /** Maximum verifier output size in bytes (default 4 MiB). */
  readonly maxOutputBytes?: number;
}

interface Snippet {
  readonly externalId: string;
  readonly field: string;
  readonly mode: 'exec';
  readonly source: string;
}

// Server-action code and manual computed-field bodies run through safe_eval in exec mode.
const snippetFields: Record<string, string> = { 'ir.actions.server': 'code', 'ir.model.fields': 'compute' };
const verdictCodes = new Set(['SAFE_EVAL_SYNTAX', 'SAFE_EVAL_OPCODE', 'SAFE_EVAL_NAME']);
const scriptPath = fileURLToPath(new URL('../bin/safe-eval-check.py', import.meta.url));

function collect(inspection: Inspection): Snippet[] {
  const snippets: Snippet[] = [];
  for (const resource of inspection.resources) {
    const field = snippetFields[resource.model];
    const source = field ? resource.values[field] : undefined;
    if (field && typeof source === 'string' && source.trim()) snippets.push({ externalId: resource.externalId, field, mode: 'exec', source });
  }
  return snippets;
}

const unchecked = (snippets: readonly Snippet[], reason: string): LintDiagnostic[] =>
  snippets.map(({ externalId, field }) => ({
    code: 'SAFE_EVAL_UNCHECKED',
    severity: 'warning',
    externalId,
    field,
    message: `safe_eval bytecode and names were not verified: ${reason}`,
  }));

function positive(name: string, value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1) throw new StateError('USAGE', `${name} must be a positive integer`);
  return value;
}

function run(python: string, input: string, timeout: number, maxBuffer: number): Promise<string> {
  return new Promise((resolve, reject) => {
    // No shell: the interpreter and script are argv entries; snippets travel on stdin only.
    const child = execFile(python, ['-I', scriptPath], { timeout, killSignal: 'SIGKILL', maxBuffer, encoding: 'utf8', windowsHide: true }, (error, stdout) =>
      error ? reject(error) : resolve(stdout),
    );
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(input);
  });
}

function reason(error: unknown): string {
  const failure = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null };
  if (failure.code === 'ENOENT') return 'Python interpreter not found';
  if (failure.killed || failure.signal) return 'Python verifier timed out or was terminated';
  if (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'Python verifier output exceeded the limit';
  return 'Python verifier failed';
}

function parseVerdicts(stdout: string, snippets: readonly Snippet[]): LintDiagnostic[] | undefined {
  let data: unknown;
  try {
    data = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (typeof data !== 'object' || data === null) return undefined;
  const envelope = data as { pythonVersion?: unknown; diagnostics?: unknown };
  if (typeof envelope.pythonVersion !== 'string' || !envelope.pythonVersion.trim()) return undefined;
  const list = envelope.diagnostics;
  if (!Array.isArray(list)) return undefined;
  const known = new Set(snippets.map(s => `${s.externalId}\u0000${s.field}`));
  const out: LintDiagnostic[] = [];
  for (const entry of list as Record<string, unknown>[]) {
    if (
      typeof entry !== 'object' ||
      entry === null ||
      !verdictCodes.has(entry.code as string) ||
      entry.severity !== 'error' ||
      typeof entry.externalId !== 'string' ||
      typeof entry.field !== 'string' ||
      typeof entry.message !== 'string' ||
      !known.has(`${entry.externalId}\u0000${entry.field}`)
    )
      return undefined;
    out.push({
      code: entry.code as string,
      severity: 'error',
      externalId: entry.externalId,
      field: entry.field,
      message: entry.message,
    });
  }
  return out;
}

/**
 * Verify server-action and manual compute Python against Odoo's `safe_eval` opcode
 * allowlist and forbidden names. Compile-only; failures to verify are reported, never passed silently.
 */
// atlas: base/safe-eval-bytecode
// atlas: base/safe-eval-dunder-names
export async function lintSafeEval(inspection: Inspection, options: SafeEvalLintOptions = {}): Promise<LintDiagnostic[]> {
  const odooMajor = options.odooMajor ?? 18;
  if (odooMajor !== 18 && odooMajor !== 19) throw new StateError('USAGE', 'odooMajor must be 18 or 19');
  const python = options.python ?? 'python3';
  if (typeof python !== 'string' || !python.trim()) throw new StateError('USAGE', 'python must be a non-empty executable');
  const timeoutMs = positive('timeoutMs', options.timeoutMs, 10_000);
  const maxInputBytes = positive('maxInputBytes', options.maxInputBytes, 10 * 1024 * 1024);
  const maxOutputBytes = positive('maxOutputBytes', options.maxOutputBytes, 4 * 1024 * 1024);
  const snippets = collect(inspection);
  if (!snippets.length) return [];
  const input = JSON.stringify({ items: snippets, odooMajor });
  if (Buffer.byteLength(input) > maxInputBytes) throw new StateError('SAFE_EVAL_INPUT_TOO_LARGE', `safe_eval snippets exceed ${maxInputBytes} bytes`);
  let stdout: string;
  try {
    stdout = await run(python, input, timeoutMs, maxOutputBytes);
  } catch (error) {
    return unchecked(snippets, reason(error));
  }
  return parseVerdicts(stdout, snippets) ?? unchecked(snippets, 'Python verifier returned malformed output');
}
