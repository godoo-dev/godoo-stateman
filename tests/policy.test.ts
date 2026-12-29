import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { digest } from '../src/state-utils.js';
import { main } from '../src/cli.js';
import { evaluatePolicy } from '../src/index.js';
import type { PolicyInput } from '../src/index.js';
import { FakeClient } from './fake-client.js';

const fake = fileURLToPath(new URL('./fake-client.ts', import.meta.url));
const stateman = fileURLToPath(new URL('../src/index.ts', import.meta.url));
type Shared = { statemanCliClient?: FakeClient; statemanConnectionLoads?: number; statemanPolicyInputs?: PolicyInput[] };
const shared = globalThis as Shared;
let area = '';

async function run(args: string[]): Promise<{ code: number; err: string }> {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    const code = await main(args.map(arg => arg.replaceAll('<area>', area)));
    return { code, err: error.mock.calls.map(call => String(call[0])).join('\n') };
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
}
beforeAll(async () => {
  area = await mkdtemp(join(tmpdir(), 'stateman-policy-'));
  await writeFile(
    join(area, 'resources.mts'),
    `import { resource } from ${JSON.stringify(stateman)};\nexport const root = resource('x', 'pol.root', { name: 'Root' });\n`,
  );
  // Sentinel: counts every load of the connection module.
  await writeFile(
    join(area, 'connection.mts'),
    `import type { FakeClient } from ${JSON.stringify(fake)};\nconst g = globalThis as { statemanCliClient?: FakeClient; statemanConnectionLoads?: number };\ng.statemanConnectionLoads = (g.statemanConnectionLoads ?? 0) + 1;\nexport default g.statemanCliClient!.connection();\n`,
  );
  const policy = (body: string, name = 'default') =>
    `${name === 'default' ? 'export default' : `export const ${name} =`} (input: { command: string }) => {\n  const g = globalThis as { statemanPolicyInputs?: unknown[] };\n  (g.statemanPolicyInputs ??= []).push(input);\n  ${body}\n};\n`;
  await writeFile(join(area, 'allow.mts'), policy('return { allowed: true };', 'policy'));
  await writeFile(join(area, 'deny.mts'), policy("return { allowed: false, reason: 'frozen window' };"));
  await writeFile(join(area, 'malformed.mts'), policy("return { allowed: 'yes' };"));
  await writeFile(join(area, 'throws.mts'), policy("throw new Error('policy exploded');"));
  await writeFile(
    join(area, 'mutates.mts'),
    policy("(input as { options: { select?: string[] } }).options.select = ['other.id'];\n  return { allowed: true };"),
  );
});
afterAll(async () => {
  await rm(area, { recursive: true, force: true });
  delete shared.statemanCliClient;
  delete shared.statemanConnectionLoads;
  delete shared.statemanPolicyInputs;
});
beforeEach(() => {
  shared.statemanCliClient = new FakeClient();
  shared.statemanConnectionLoads = 0;
  shared.statemanPolicyInputs = [];
});

const failures: [string, string][] = [
  ['deny', 'POLICY_DENIED'],
  ['malformed', 'POLICY_INVALID'],
  ['throws', 'ERROR'],
];

describe('--policy on plan and drift', () => {
  it.each(['plan', 'drift'].flatMap(command => failures.map(([policy, code]) => [command, policy, code])))(
    '%s with %s policy stops before the connection module loads',
    async (command, policy, code) => {
      const result = await run([command, '<area>/resources.mts', '--connection', '<area>/connection.mts', '--policy', `<area>/${policy}.mts`]);
      expect(result.code).toBe(1);
      expect(JSON.parse(result.err).code).toBe(code);
      expect(shared.statemanConnectionLoads).toBe(0);
      expect(shared.statemanPolicyInputs).toHaveLength(1);
    },
  );

  it.each(['plan', 'drift'])('%s rejects legacy options before policy and connection', async command => {
    await writeFile(join(area, 'options.json'), JSON.stringify({ recovery: [] }));
    const result = await run([
      command,
      '<area>/resources.mts',
      '--connection',
      '<area>/connection.mts',
      '--policy',
      '<area>/allow.mts',
      '--options',
      '<area>/options.json',
    ]);
    expect(JSON.parse(result.err).code).toBe('INVALID_OPTIONS');
    expect(shared.statemanPolicyInputs).toEqual([]);
    expect(shared.statemanConnectionLoads).toBe(0);
  });

  it('gives the policy a detached copy', async () => {
    const result = await run(['plan', '<area>/resources.mts', '--connection', '<area>/connection.mts', '--policy', '<area>/mutates.mts']);
    expect(result.code).toBe(0);
  });

  it.each(['plan', 'drift', 'apply'])('%s rejects an empty --policy before the connection module loads', async command => {
    for (const empty of ['', '   ']) {
      const result = await run([
        command,
        command === 'apply' ? '<area>/plan.json' : '<area>/resources.mts',
        '--connection',
        '<area>/connection.mts',
        '--policy',
        empty,
      ]);
      expect(result.code).toBe(1);
      expect(JSON.parse(result.err).code).toBe('POLICY_INVALID');
      expect(shared.statemanConnectionLoads).toBe(0);
      expect(shared.statemanPolicyInputs).toHaveLength(0);
    }
  });

  it('rejects --policy on offline commands', async () => {
    expect(JSON.parse((await run(['inspect', '<area>/resources.mts', '--policy', '<area>/allow.mts'])).err).code).toBe('USAGE');
  });
});

describe('--policy on saved-plan apply', () => {
  async function savedPlan(): Promise<string> {
    expect((await run(['plan', '<area>/resources.mts', '--connection', '<area>/connection.mts', '--out', '<area>/plan.json'])).code).toBe(0);
    shared.statemanConnectionLoads = 0;
    return join(area, 'plan.json');
  }

  it.each(failures)('%s policy stops before connection', async (policy, code) => {
    await savedPlan();
    const result = await run(['apply', '<area>/plan.json', '--connection', '<area>/connection.mts', '--policy', `<area>/${policy}.mts`]);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.err).code).toBe(code);
    expect(shared.statemanConnectionLoads).toBe(0);
    expect(shared.statemanPolicyInputs![0]).toMatchObject({ command: 'apply', plan: { kind: 'stateman-plan' } });
    expect(shared.statemanCliClient!.mutations).toEqual([]);
  });

  it.each([{ version: 2 }, { options: { recovery: [] } }, { options: { journal: null } }])('rejects legacy plans %j offline', async change => {
    const path = await savedPlan();
    const saved = JSON.parse(await readFile(path, 'utf8'));
    delete saved.digest;
    Object.assign(saved, change);
    await writeFile(path, JSON.stringify({ ...saved, digest: digest(saved) }));
    const result = await run(['apply', '<area>/plan.json', '--connection', '<area>/connection.mts', '--policy', '<area>/allow.mts']);
    expect(JSON.parse(result.err).code).toBe('INVALID_PLAN');
    expect(shared.statemanPolicyInputs).toEqual([]);
    expect(shared.statemanConnectionLoads).toBe(0);
  });

  it('verifies the saved plan digest before consulting the policy', async () => {
    const path = await savedPlan();
    const saved = JSON.parse(await readFile(path, 'utf8'));
    saved.operations[0].values.name = 'Tampered';
    await writeFile(path, JSON.stringify(saved));
    const result = await run(['apply', '<area>/plan.json', '--connection', '<area>/connection.mts', '--policy', '<area>/allow.mts']);
    expect(JSON.parse(result.err).code).toBe('PLAN_MODIFIED');
    expect(shared.statemanPolicyInputs).toEqual([]);
  });

  it('applies with live revalidation once the policy allows', async () => {
    await savedPlan();
    const result = await run(['apply', '<area>/plan.json', '--connection', '<area>/connection.mts', '--policy', '<area>/allow.mts']);
    expect(result.code).toBe(0);
    expect(shared.statemanConnectionLoads).toBe(1);
  });
});

describe('evaluatePolicy', () => {
  const input: PolicyInput = {
    command: 'plan',
    input: { kind: 'offline-inspection', resources: [], policies: [], files: [], diagnostics: [] },
    options: { select: ['a.b'] },
  };

  it('rejects legacy options from untyped callers before passing a copy to the policy', async () => {
    const policy = vi.fn(() => ({ allowed: true }));
    const options = JSON.parse('{"recovery":[]}');
    await expect(evaluatePolicy(policy, { ...input, options })).rejects.toMatchObject({ code: 'INVALID_OPTIONS' });
    const plan = JSON.parse('{"options":{"recovery":[]}}');
    await expect(evaluatePolicy(policy, { ...input, command: 'apply', plan })).rejects.toMatchObject({ code: 'INVALID_PLAN' });
    expect(policy).not.toHaveBeenCalled();
  });

  it('passes a detached clone', async () => {
    await evaluatePolicy(received => {
      received.options.select!.push('mutated');
      return { allowed: true };
    }, input);
    expect(input.options.select).toEqual(['a.b']);
  });

  it.each([undefined, null, 'yes', {}, { allowed: 1 }])('rejects malformed decision %j', async decision => {
    await expect(evaluatePolicy(() => decision as never, input)).rejects.toMatchObject({ code: 'POLICY_INVALID' });
  });

  it('reports denial reasons and propagates errors', async () => {
    await expect(evaluatePolicy(async () => ({ allowed: false, reason: 'no' }), input)).rejects.toMatchObject({
      code: 'POLICY_DENIED',
      message: 'Policy denied plan: no',
    });
    await expect(
      evaluatePolicy(() => {
        throw new TypeError('boom');
      }, input),
    ).rejects.toThrow(TypeError);
  });
});
