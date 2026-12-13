import { afterEach, describe, expect, it, vi } from 'vitest';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../src/cli.js';
import type { InspectedResource, Inspection } from '../src/index.js';
import { lintSafeEval } from '../src/lint.js';

const inspection = (resources: Partial<InspectedResource>[]): Inspection => ({
  kind: 'offline-inspection',
  resources: resources.map(r => ({ externalId: 'x.r', model: 'ir.actions.server', values: {}, ...r })),
  policies: [],
  files: [],
  diagnostics: [],
});
const action = (code: unknown, externalId = 'x.action'): Partial<InspectedResource> => ({ externalId, model: 'ir.actions.server', values: { code } });
const codes = async (code: string) => (await lintSafeEval(inspection([action(code)]))).map(d => d.code);

afterEach(() => vi.restoreAllMocks());

describe('lintSafeEval', () => {
  it('accepts valid server-action code and checks computed-field bodies', async () => {
    const valid =
      'for record in records:\n    record.write({"name": record.name.upper()})\nresult = [x * 2 for x in range(3) if x]\nvalue = sorted(result, key=lambda i: -i)\n';
    const diagnostics = await lintSafeEval(
      inspection([action(valid), { externalId: 'x.field', model: 'ir.model.fields', values: { compute: 'for rec in self:\n    rec.x = 1' } }]),
      { odooMajor: 19 },
    );
    expect(diagnostics.filter(d => d.externalId === 'x.action')).toEqual([]);
    expect(diagnostics.filter(d => d.externalId === 'x.field').map(d => [d.code, d.field])).toEqual([['SAFE_EVAL_OPCODE', 'compute']]);
  });

  it('reports syntax errors', async () => {
    const [diagnostic] = await lintSafeEval(inspection([action('if True print(1)')]));
    expect(diagnostic).toMatchObject({ code: 'SAFE_EVAL_SYNTAX', severity: 'error', externalId: 'x.action', field: 'code' });
  });

  it('reports forbidden imports and attribute stores as opcode errors', async () => {
    const imports = await lintSafeEval(inspection([action('import os')]));
    expect(imports.map(d => d.code)).toEqual(['SAFE_EVAL_OPCODE']);
    expect(imports[0].message).toContain('IMPORT_NAME');
    const stores = await lintSafeEval(inspection([action('record.name = "x"')]));
    expect(stores.map(d => d.code)).toEqual(['SAFE_EVAL_OPCODE']);
    expect(stores[0].message).toContain('STORE_ATTR');
  });

  it('reports dunder and unsafe attribute names', async () => {
    expect(await codes('x = record.__class__')).toEqual(['SAFE_EVAL_NAME']);
    expect(await codes('x = record.mro()')).toEqual(['SAFE_EVAL_NAME']);
    expect(await codes('x = frame.f_globals')).toEqual(['SAFE_EVAL_NAME']);
  });

  it('checks nested lambda and comprehension code objects', async () => {
    expect(await codes('f = lambda r: r.__dict__')).toEqual(['SAFE_EVAL_NAME']);
    expect(await codes('f = lambda: [1 for r in records if r.gi_frame]')).toEqual(['SAFE_EVAL_NAME']);
    expect(await codes('x = [r.f_code for r in records]')).toEqual(['SAFE_EVAL_NAME']);
    expect(await codes('f = lambda: (lambda: __import__("os"))')).toEqual(['SAFE_EVAL_NAME']);
  });

  it('turns hostile deeply nested snippets into errors, never a silent pass', async () => {
    const hostile = [
      '('.repeat(50_000) + '1' + ')'.repeat(50_000),
      '['.repeat(100_000),
      '-'.repeat(200_000) + '1',
      'x = ' + '(lambda: '.repeat(2_000) + '1' + ')'.repeat(2_000),
    ];
    for (const source of hostile) {
      const diagnostics = await lintSafeEval(inspection([action(source)]));
      expect(diagnostics.length).toBeGreaterThan(0);
      expect(diagnostics.every(d => d.code.startsWith('SAFE_EVAL_') && d.code !== 'SAFE_EVAL_UNCHECKED' && d.severity === 'error')).toBe(true);
    }
  }, 60_000);

  it('does not spawn Python when there is no snippet', async () => {
    const result = await lintSafeEval(inspection([action(false), action(''), { model: 'res.partner', values: { code: 'import os' } }]), {
      python: '/nonexistent/python',
    });
    expect(result).toEqual([]);
  });

  it('compiles but never executes snippets', async () => {
    const area = await mkdtemp(join(tmpdir(), 'stateman-safe-eval-'));
    try {
      const marker = join(area, 'marker');
      expect(await codes(`open(${JSON.stringify(marker)}, "w").write("ran")`)).toEqual([]);
      await expect(access(marker)).rejects.toThrow();
    } finally {
      await rm(area, { recursive: true, force: true });
    }
  });

  it('reports SAFE_EVAL_UNCHECKED when the interpreter is unavailable, fails or emits garbage', async () => {
    const area = await mkdtemp(join(tmpdir(), 'stateman-safe-eval-'));
    try {
      const resources = inspection([action('x = 1', 'x.a'), action('y = 2', 'x.b')]);
      const missing = await lintSafeEval(resources, { python: join(area, 'missing-python') });
      expect(missing.map(d => [d.code, d.severity, d.externalId])).toEqual([
        ['SAFE_EVAL_UNCHECKED', 'warning', 'x.a'],
        ['SAFE_EVAL_UNCHECKED', 'warning', 'x.b'],
      ]);
      expect(missing[0].message).toContain('not found');
      for (const body of [
        'exit 3',
        'echo not-json',
        `echo '{"diagnostics":[]}'`,
        `echo '{"pythonVersion":"3.12","diagnostics":[{"code":"SAFE_EVAL_OPCODE","severity":"warning","externalId":"x.a","field":"code","message":"x"}]}'`,
        `echo '{"pythonVersion":"3.12","diagnostics":[{"code":"BOGUS","severity":"error","externalId":"x.a","field":"code","message":"x"}]}'`,
        'trap "" TERM; sleep 5',
      ]) {
        const fake = join(area, 'fake.sh');
        await writeFile(fake, `#!/bin/sh\n${body}\n`, { mode: 0o700 });
        const result = await lintSafeEval(resources, { python: fake, timeoutMs: 500 });
        expect(result.map(d => d.code)).toEqual(['SAFE_EVAL_UNCHECKED', 'SAFE_EVAL_UNCHECKED']);
      }
      expect(await lintSafeEval(inspection([action('  result = 1\n')]))).toEqual([]);
    } finally {
      await rm(area, { recursive: true, force: true });
    }
  });

  it('validates options and the input and output caps', async () => {
    const resources = inspection([action('x = 1')]);
    for (const odooMajor of [17, 20, 18.5, '19'])
      await expect(lintSafeEval(resources, { odooMajor: odooMajor as 18 })).rejects.toMatchObject({ code: 'USAGE' });
    await expect(lintSafeEval(resources, { python: ' ' })).rejects.toMatchObject({ code: 'USAGE' });
    await expect(lintSafeEval(resources, { maxInputBytes: 10 })).rejects.toMatchObject({ code: 'SAFE_EVAL_INPUT_TOO_LARGE' });
    expect(await lintSafeEval(inspection([action('import os')]), { maxOutputBytes: 10 })).toMatchObject([{ code: 'SAFE_EVAL_UNCHECKED' }]);
  });
});

describe('stateman lint --python', () => {
  const fixture = (code: string) =>
    JSON.stringify({
      format: 'godoo-state-fixture',
      version: 1,
      namespaces: ['seed'],
      resources: [{ externalId: 'seed.action', model: 'ir.actions.server', values: { name: 'A', code } }],
    });

  it('appends safe_eval diagnostics, exits 1 on errors and validates flags', async () => {
    const area = await mkdtemp(join(tmpdir(), 'stateman-safe-eval-cli-'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const lastCodes = () => (JSON.parse(log.mock.calls.at(-1)![0]) as { code: string }[]).map(d => d.code);
    try {
      const bad = join(area, 'bad.json');
      const good = join(area, 'good.json');
      await writeFile(bad, fixture('import os'));
      await writeFile(good, fixture('x = 1'));
      expect(await main(['lint', bad, '--fixture'])).toBe(0);
      expect(await main(['lint', bad, '--fixture', '--python', 'python3', '--odoo-major', '19'])).toBe(1);
      expect(lastCodes()).toEqual(['SAFE_EVAL_OPCODE']);
      expect(await main(['lint', good, '--fixture', '--python', 'python3'])).toBe(0);
      expect(lastCodes()).toEqual([]);
      expect(await main(['lint', bad, '--fixture', '--python', join(area, 'missing')])).toBe(0);
      expect(lastCodes()).toEqual(['SAFE_EVAL_UNCHECKED']);
      const usage = [
        ['--python', 'python3', '--odoo-major', '17'],
        ['--python', 'python3', '--odoo-major', 'abc'],
        ['--python', '  '],
        ['--python', ''],
        ['--odoo-major', '18'],
      ];
      for (const flags of usage) {
        expect(await main(['lint', good, '--fixture', ...flags])).toBe(1);
        expect(JSON.parse(error.mock.calls.at(-1)![0]).code).toBe('USAGE');
      }
      expect(await main(['load', good, '--fixture', '--python', 'python3'])).toBe(1);
    } finally {
      await rm(area, { recursive: true, force: true });
    }
  });
});
