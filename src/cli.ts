import { parseArgs } from 'node:util';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { register } from 'tsx/esm/api';
import { randomUUID } from 'node:crypto';
import { loadResources } from './inspect.js';
import { parseFixture } from './fixtures.js';
import { plan, drift } from './plan.js';
import { apply, verifyReviewedPlan } from './apply.js';
import { openRecoveryJournal, readRecoveryJournal } from './journal.js';
import { evaluatePolicy, loadPolicy } from './policy.js';
import type { PolicyInput } from './policy.js';
import { lintInspection, parseSchemaSnapshot } from './lint.js';
import { lintSafeEval } from './lint-safe-eval.js';
import type { Inspection } from './inspect.js';
import type { PlanOptions, StateConnection } from './state-types.js';
import { StateError } from './state-types.js';
import { equal } from './state-utils.js';

const help = `Usage: stateman <load|inspect> <file-or-directory> [--content-root <directory>] [--fixture]
       stateman lint <file-or-directory> [--content-root <directory>] [--fixture] [--schema <snapshot.json>] [--python <executable> [--odoo-major <18|19>]]
       stateman <plan|drift> <file-or-directory> --connection <module> [--policy <module>] [--options <json>] [--journal <json>] [--out <json>] [--fixture]
       stateman apply <reviewed-plan.json> --connection <module> --journal <json> [--policy <module>]
       stateman --help

Loads trusted TypeScript/ESM modules with ordinary filesystem/network privileges.
--connection explicitly selects a trusted module exporting a StateConnection as default
or connection. That module owns credentials/authentication and retains client safety.
Plans serialize rendered input and observed target assumptions; apply revalidates them.
Plan exits 0; drift exits 0 when converged, 2 for differences; errors/apply failure exit 1.
Apply requires a durable journal for record creation; retain it across crashes and retries.
--policy selects a trusted module exporting a policy function as default or policy.
It receives a detached copy of the rendered input and options (and, for apply, the
verified saved plan) before the connection module is loaded; a denial stops the run.
Lint prints JSON diagnostics offline; it exits 1 when any diagnostic is an error.
--python also verifies server-action and computed-field Python against Odoo's safe_eval
rules by compiling (never executing) it with that interpreter; --odoo-major picks 18 (default) or 19.
--fixture reads bounded portable JSON instead of executing resource modules.
No implicit action execution, addon changes, broad live export/import or snapshots.`;

async function connectionFrom(path: string): Promise<StateConnection> {
  const loader = register({ namespace: randomUUID() });
  try {
    const module = (await loader.import(pathToFileURL(resolve(path)).href, import.meta.url)) as { default?: StateConnection; connection?: StateConnection };
    const connection = module.default ?? module.connection;
    if (!connection?.client || typeof connection.identity !== 'function' || typeof connection.serverInfo !== 'function')
      throw new StateError('INVALID_CONNECTION', 'Connection module must export a StateConnection');
    return connection;
  } finally {
    await loader.unregister();
  }
}

type CliValues = {
  help?: boolean;
  fixture?: boolean;
  'content-root'?: string;
  connection?: string;
  policy?: string;
  schema?: string;
  python?: string;
  'odoo-major'?: string;
  options?: string;
  journal?: string;
  out?: string;
};
const offlineCommands = ['load', 'inspect', 'lint'];

export async function main(args = process.argv.slice(2)): Promise<number> {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        help: { type: 'boolean', short: 'h' },
        fixture: { type: 'boolean' },
        'content-root': { type: 'string' },
        connection: { type: 'string' },
        policy: { type: 'string' },
        schema: { type: 'string' },
        python: { type: 'string' },
        'odoo-major': { type: 'string' },
        options: { type: 'string' },
        journal: { type: 'string' },
        out: { type: 'string' },
      },
    });
    if (values.help) {
      console.log(help);
      return 0;
    }
    const [command, path] = positionals;
    checkUsage(command, path, positionals.length, values);
    const input =
      command === 'apply'
        ? undefined
        : values.fixture
          ? parseFixture(await readFile(path, 'utf8'))
          : await loadResources(path, { contentRoot: values['content-root'] });
    if (['load', 'inspect'].includes(command)) {
      console.log(JSON.stringify(input, null, 2));
      return 0;
    }
    if (command === 'lint') return await lintCommand(input!, values);
    checkJournal(command, path, values);
    if (command === 'apply') return await applyCommand(path, values);
    const options: PlanOptions = values.options ? (JSON.parse(await readFile(values.options, 'utf8')) as PlanOptions) : {};
    return await planCommand(command, input!, options, values);
  } catch (error) {
    console.error(
      JSON.stringify({ code: error instanceof StateError ? error.code : 'ERROR', message: error instanceof Error ? error.message : String(error) }),
    );
    return 1;
  }
}

function checkUsage(command: string | undefined, path: string | undefined, count: number, values: CliValues): asserts command is string {
  if (!['load', 'inspect', 'lint', 'plan', 'apply', 'drift'].includes(command ?? '') || !path || count !== 2) throw new StateError('USAGE', help);
  if (!offlineCommands.includes(command!) && !values.connection) throw new StateError('CONNECTION_REQUIRED', 'Select an explicit --connection module');
  if (command === 'apply' && values.fixture) throw new StateError('USAGE', 'Apply takes a reviewed plan, not a fixture');
  if (values.schema && command !== 'lint') throw new StateError('USAGE', '--schema applies to lint only');
  checkSafeEvalFlags(command!, values);
  if (values.policy !== undefined && offlineCommands.includes(command!)) throw new StateError('USAGE', '--policy applies to plan, drift and apply only');
  if (values.policy !== undefined && !values.policy.trim()) throw new StateError('POLICY_INVALID', '--policy requires a non-empty module path');
}

function checkSafeEvalFlags(command: string, values: CliValues): void {
  const { python, 'odoo-major': major } = values;
  if (python === undefined && major === undefined) return;
  if (command !== 'lint') throw new StateError('USAGE', '--python and --odoo-major apply to lint only');
  if (python !== undefined && !python.trim()) throw new StateError('USAGE', '--python requires a non-empty executable');
  if (major !== undefined && !['18', '19'].includes(major)) throw new StateError('USAGE', '--odoo-major must be 18 or 19');
  if (major !== undefined && python === undefined) throw new StateError('USAGE', '--odoo-major requires --python');
}

function checkJournal(command: string, path: string, values: CliValues): void {
  if (command === 'apply' && !values.journal) throw new StateError('RECOVERY_JOURNAL_REQUIRED', 'Apply requires an explicit --journal path');
  if (
    values.journal &&
    [path, values.connection, values.policy, values.options, values.out].some(other => other && resolve(other) === resolve(values.journal!))
  )
    throw new StateError('PATH_COLLISION', 'Journal must have its own path, separate from inputs and output');
}

// Security gate: the policy decides on offline evidence strictly before the
// connection module (and its credentials) is loaded.
async function checkPolicy(values: CliValues, input: PolicyInput): Promise<void> {
  if (values.policy) await evaluatePolicy(await loadPolicy(values.policy), input);
}

async function applyCommand(path: string, values: CliValues): Promise<number> {
  const reviewed: unknown = JSON.parse(await readFile(path, 'utf8'));
  verifyReviewedPlan(reviewed);
  const journal = await openRecoveryJournal(values.journal!);
  try {
    if (!equal(journal.receipts, reviewed.options?.recovery ?? []))
      throw new StateError('JOURNAL_CHANGED', 'Journal receipts differ from this reviewed plan; re-plan with --journal before applying');
    await checkPolicy(values, { command: 'apply', input: reviewed.input, options: reviewed.options, plan: reviewed });
    const connection = await connectionFrom(values.connection!);
    const result = await apply(reviewed, connection, { journal });
    await emit(result, values.out);
    return result.ok ? 0 : 1;
  } finally {
    await journal.close();
  }
}

async function planCommand(command: string, input: Inspection, options: PlanOptions, values: CliValues): Promise<number> {
  if (values.journal) options.recovery = await readRecoveryJournal(values.journal);
  await checkPolicy(values, { command: command as 'plan' | 'drift', input, options });
  const connection = await connectionFrom(values.connection!);
  const result = command === 'drift' ? await drift(input, connection, options) : await plan(input, connection, options);
  await emit(result, values.out);
  return command === 'drift' && 'converged' in result && !result.converged ? 2 : 0;
}

const odooMajor = (values: CliValues): 18 | 19 | undefined => (values['odoo-major'] === undefined ? undefined : (Number(values['odoo-major']) as 18 | 19));

async function lintCommand(input: Inspection, values: CliValues): Promise<number> {
  const schema = values.schema ? parseSchemaSnapshot(await readFile(values.schema, 'utf8')) : undefined;
  const diagnostics = lintInspection(input, { schema });
  if (values.python !== undefined) diagnostics.push(...(await lintSafeEval(input, { python: values.python, odooMajor: odooMajor(values) })));
  console.log(JSON.stringify(diagnostics, null, 2));
  return diagnostics.some(d => d.severity === 'error') ? 1 : 0;
}

async function emit(result: unknown, out: string | undefined): Promise<void> {
  const output = JSON.stringify(result, null, 2) + '\n';
  if (out) await writeFile(out, output, { mode: 0o600 });
  console.log(output.trimEnd());
}
