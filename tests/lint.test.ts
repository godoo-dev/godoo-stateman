import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectResources, lookup, plan, ref, resource } from '../src/index.js';
import type { InspectedResource, Inspection } from '../src/index.js';
import { captureSchemaSnapshot, lintInspection, parseSchemaSnapshot, validateAgainstSchema, xpathProblem } from '../src/lint.js';
import type { SchemaSnapshot } from '../src/lint.js';
import { main } from '../src/cli.js';
import { FakeClient } from './fake-client.js';

const inspection = (resources: Partial<InspectedResource>[]): Inspection => ({
  kind: 'offline-inspection',
  resources: resources.map((r, i) => ({ externalId: `t.r${i}`, model: 'x', values: {}, ...r })),
  policies: [],
  files: [],
  diagnostics: [],
});
const codes = (diagnostics: { code: string; severity: string }[]) => diagnostics.map(d => `${d.severity}:${d.code}`);
const snapshot: SchemaSnapshot = {
  format: 'godoo-schema-snapshot',
  version: 1,
  odooMajor: 18,
  schema: {
    'res.partner': {
      name: { type: 'char' },
      company_id: { type: 'many2one', relation: 'res.company' },
      category_id: { type: 'many2many', relation: 'res.partner.category' },
    },
    'res.company': { name: { type: 'char' } },
    'res.partner.category': { name: { type: 'char' } },
  },
};
const rule = (domain: unknown, model = 'res.partner') => ({
  model: 'ir.rule',
  values: { name: 'R', model_id: lookup('ir.model', { model }), domain_force: domain },
});

describe('domain lint', () => {
  it.each([
    ["[('name', '=', 'a'), ('company_id', '=', False)]", []],
    ["['|', ('name', '=', 'a'), ('name', '=', 'b')]", []],
    ["['!', ('name', '=', 'a')]", []],
    ['[(1, "=", 1)]', []],
    ["[('name', '=', 'a'), '|', ('name', '=', 'b'), ('name', '=', 'c')]", []],
    ["['|', ('name', '=', 'a'), ('name', '=', 'b'), ('name', '=', 'c')]", ['warning:DOMAIN_IMPLICIT_AND_HAZARD']],
    ["['|', ('name', '=', 'a')]", ['error:DOMAIN_ARITY']],
    ["['&']", ['error:DOMAIN_ARITY']],
    ["[('name', 'equals', 'a')]", ['error:DOMAIN_OPERATOR_INVALID']],
    ["[('name', '=')]", ['error:DOMAIN_TERM_INVALID']],
    ["[('name', '=', 'a')", ['error:DOMAIN_SYNTAX']],
    ["('name', '=', 'a')", ['error:DOMAIN_TERM_INVALID', 'error:DOMAIN_TERM_INVALID', 'error:DOMAIN_TERM_INVALID']],
    ["[('name.id', '=', 1)]", ['error:DOMAIN_PATH_INVALID']],
    ["[('company_id.name', '=', 'a')]", []],
    ["[('company_id.missing', '=', 'a')]", ['warning:SCHEMA_FIELD_UNOBSERVED']],
    ["[('company_id', 'in', company_ids)]", ['info:DOMAIN_OPERAND_UNCHECKED']],
    ["[('category_id', 'any', [('name', '=', 'a'), ('nope', '=', 1)])]", ['warning:SCHEMA_FIELD_UNOBSERVED']],
    ["[('category_id', 'not any', ['|', ('name', '=', 'a'), ('name', '=', 'b'), ('name', '=', 'c')])]", ['warning:DOMAIN_IMPLICIT_AND_HAZARD']],
  ])('%s', (domain, expected) => {
    expect(codes(lintInspection(inspection([rule(domain)]), { schema: snapshot }).filter(d => d.code !== 'SCHEMA_MODEL_UNOBSERVED'))).toEqual(expected);
  });

  it('checks JSON-list domains and resolves each supported target model', () => {
    const diagnostics = lintInspection(
      inspection([
        { model: 'ir.actions.act_window', values: { res_model: 'res.partner', domain: [['bogus', '=', 1]] } },
        { model: 'ir.filters', values: { model_id: 'res.partner', domain: "[('company_id.name', 'ilike', 'x')]" } },
        { model: 'mis.report.query', values: { model_id: lookup('ir.model', [['model', '=', 'res.partner']]), domain: "[('name', '!=', False)]" } },
      ]),
      { schema: snapshot },
    );
    expect(diagnostics.filter(d => d.code !== 'SCHEMA_MODEL_UNOBSERVED').map(d => [d.externalId, d.code])).toEqual([['t.r0', 'SCHEMA_FIELD_UNOBSERVED']]);
  });

  it('reports unresolved targets and unchecked paths without a schema', () => {
    const unresolved = lintInspection(inspection([{ model: 'ir.rule', values: { model_id: 5, domain_force: '[]' } }]));
    expect(codes(unresolved)).toEqual(['info:DOMAIN_TARGET_UNRESOLVED']);
    expect(codes(lintInspection(inspection([rule('[]')])))).toEqual(['info:DOMAIN_PATHS_UNCHECKED']);
  });

  it('never evaluates domain expressions', () => {
    const sentinel = globalThis as { linted?: boolean };
    lintInspection(inspection([rule("[('name', '=', __import__('os').system('touch ignored') or globalThis.linted)]")]));
    expect(sentinel.linted).toBeUndefined();
  });
});

describe('MIS expression lint', () => {
  const report = (expression: string): Inspection =>
    inspection([
      { externalId: 'm.report', model: 'mis.report', values: { name: 'R' } },
      {
        externalId: 'm.report.kpi.a',
        model: 'mis.report.kpi',
        values: { name: 'a' },
        parentScope: { parentExternalId: 'm.report', inverseField: 'report_id' },
      },
      {
        externalId: 'm.report.query.q',
        model: 'mis.report.query',
        values: { name: 'q' },
        parentScope: { parentExternalId: 'm.report', inverseField: 'report_id' },
      },
      {
        externalId: 'm.report.kpi.b',
        model: 'mis.report.kpi',
        values: { name: 'b' },
        parentScope: { parentExternalId: 'm.report', inverseField: 'report_id' },
      },
      {
        externalId: 'm.report.kpi.b.expression.value',
        model: 'mis.report.kpi.expression',
        values: { name: expression },
        parentScope: { parentExternalId: 'm.report.kpi.b', inverseField: 'kpi_id' },
      },
    ]);
  it.each([
    ['a + q.amount * 2', []],
    ["balp[70%] - crdp[6%][('journal_id.code', '=', 'X')] + a", []],
    ['max(a, 0) if a else AccountingNone', []],
    ['sum(x for x in [a, 1])', []],
    ['a + missing', ['warning:MIS_IDENTIFIER_UNRESOLVED']],
    ['(a + 1', ['error:MIS_SYNTAX']],
    ['a + ]', ['error:MIS_SYNTAX']],
    ['a +', ['error:MIS_SYNTAX']],
    ['a b', ['error:MIS_SYNTAX']],
    ["env.ref('base.main_company').id", ['error:MIS_REF_FORBIDDEN']],
    ["ref('base.x').id + a", ['error:MIS_REF_FORBIDDEN']],
    ["balp[][('company_id', '=', ref('base.main_company').id)]", []],
    ["bal[700%][('company_id', '=', ref('base.main_company').id)] + a", []],
    ["balp[('x', 'in', ['a', 'b'])] + a", []],
    ["balp[][('company_id', '=', env.ref('base.main_company').id)]", ['error:MIS_REF_FORBIDDEN']],
    ["balp[][('company_id', '=', ref('base.main_company'))]", ['error:MIS_REF_FORBIDDEN']],
    ["balp[700%][('company_id', '=', env.ref('base.main_company').id)]", ['error:MIS_REF_FORBIDDEN']],
    ["ref('base.main_company').id + balp[]", ['error:MIS_REF_FORBIDDEN']],
    ['fldp.quantity[700%]', []],
    ['fldp.quantity[700%] + a', []],
    ['"ref(x) bal[1]" if a else 1', []],
  ])('%s', (expression, expected) => {
    expect(codes(lintInspection(report(expression)))).toEqual(expected);
  });

  it('marks sibling names unchecked when the report is not in the inspection', () => {
    const lone = inspection([{ model: 'mis.report.kpi.expression', values: { name: 'a + b' } }]);
    expect(codes(lintInspection(lone))).toEqual(['info:MIS_SIBLINGS_UNRESOLVED']);
  });
});

describe('QWeb and XPath lint', () => {
  const view = (arch: string, inherit = false) =>
    inspection([{ model: 'ir.ui.view', values: { arch_db: arch, ...(inherit ? { inherit_id: ref('t.base') } : {}) } }]);
  it.each([
    ['<t t-name="x"><div t-if="a"/><!-- c -->\n <div t-elif="b"/><div t-else=""/></t>', []],
    ['<t t-name="x"><span t-esc="a"/></t>', ['warning:QWEB_T_ESC_DEPRECATED']],
    ['<t><div t-if="a"/><p>text</p><div t-else=""/></t>', ['error:QWEB_CONDITIONAL_ORPHAN']],
    ['<t><div t-if="a"/>text<div t-elif="b"/></t>', ['error:QWEB_CONDITIONAL_ORPHAN']],
    ['<t><div t-else="" t-if="a"/></t>', ['error:QWEB_CONDITIONAL_CONFLICT', 'error:QWEB_CONDITIONAL_ORPHAN']],
    ['<t><div></t>', ['error:XML_MALFORMED']],
    ['<t a="1" a="2"/>', ['error:XML_MALFORMED']],
    ['<t/><t/>', ['error:XML_MALFORMED']],
    ['<t>&nbsp;</t>', ['error:XML_ENTITY_UNDEFINED']],
    ['<t>&lt;&#169;&#xA9;<![CDATA[<raw>]]></t>', []],
    ['<t>&#x110000;</t>', ['error:XML_MALFORMED']],
    ['<t>&#0;</t>', ['error:XML_MALFORMED']],
    ['<t>&#xD800;</t>', ['error:XML_MALFORMED']],
    ['<t>&#1;</t>', ['error:XML_MALFORMED']],
    ['<t a="&#x110000;"/>', ['error:XML_MALFORMED']],
    ['<?xml version="1.0"?><!DOCTYPE t [<!ENTITY x SYSTEM "https://example.invalid/x.dtd">]><t>&x;</t>', ['error:XML_DTD_FORBIDDEN']],
  ])('%s', (arch, expected) => {
    expect(codes(lintInspection(view(arch)))).toEqual(expected);
  });

  it.each([
    ['<data><xpath expr="//field[@name=\'partner_id\']" position="after"><field name="x"/></xpath></data>', []],
    ['<data><xpath expr="//div[hasclass(\'o_x\')]/following-sibling::div[1]" position="replace"/></data>', []],
    ['<xpath expr="/form/sheet/group[2]//field[@name=\'a\' and not(@invisible)]" position="attributes"/>', []],
    ['<data><xpath expr="//field[@name=\'a\'" position="after"/></data>', ['error:XPATH_INVALID']],
    ['<data><xpath expr="//field[" position="after"/></data>', ['error:XPATH_INVALID']],
    ['<data><xpath expr="" position="after"/></data>', ['error:XPATH_INVALID']],
    ['<data><xpath expr="//a" position="sideways"/></data>', ['error:XPATH_POSITION_INVALID']],
    ['<data><field name="a" position="later"/></data>', ['error:XPATH_POSITION_INVALID']],
  ])('inherited %s', (arch, expected) => {
    expect(codes(lintInspection(view(arch, true)))).toEqual(expected);
  });

  it.each(['//a/b[@c="d"]', 'count(//a) > 1', '/a | //b', '.', '../a', 'ancestor::div[1]', 'text()', '$v'])('accepts XPath %s', expr => {
    expect(xpathProblem(expr)).toBeUndefined();
  });
  it.each(['//', 'a[', 'a]', 'bogus::a', 'a b', "a[@b='c]", '(a'])('rejects XPath %s', expr => {
    expect(xpathProblem(expr)).toBeDefined();
  });
});

describe('schema snapshots', () => {
  it('captures from a plan deterministically without reading the clock', async () => {
    const fake = new FakeClient();
    const reviewed = await plan([resource('x', 's.a', { name: 'A' })], fake.connection(), { requiredAddons: ['web', 'base', 'web'] });
    const now = vi.spyOn(Date, 'now');
    const captured = captureSchemaSnapshot(reviewed);
    expect(now).not.toHaveBeenCalled();
    now.mockRestore();
    expect(captured).toEqual({ format: 'godoo-schema-snapshot', version: 1, odooMajor: 18, requiredAddons: ['base', 'web'], schema: reviewed.schema });
    expect(captureSchemaSnapshot(reviewed, { capturedAt: '2026-01-01T00:00:00Z' }).capturedAt).toBe('2026-01-01T00:00:00Z');
    expect(parseSchemaSnapshot(JSON.stringify(captured))).toEqual(captured);
  });

  it('captures from explicit parts', () => {
    expect(captureSchemaSnapshot({ odooMajor: 19, schema: snapshot.schema }).odooMajor).toBe(19);
  });

  it.each([
    ['not json', '{'],
    ['wrong format', { ...snapshot, format: 'other' }],
    ['wrong version', { ...snapshot, version: 2 }],
    ['missing major', { ...snapshot, odooMajor: undefined }],
    ['bad field', { ...snapshot, schema: { x: { a: { relation: 'y' } } } }],
    ['bad boolean', { ...snapshot, schema: { x: { a: { type: 'char', readonly: 'yes' } } } }],
    ['bad selection', { ...snapshot, schema: { x: { a: { type: 'selection', selection: [['a']] } } } }],
    ['bad addons', { ...snapshot, requiredAddons: [1] }],
  ])('rejects %s', (_name, value) => {
    expect(() => parseSchemaSnapshot(typeof value === 'string' ? value : JSON.stringify(value))).toThrow(
      expect.objectContaining({ code: 'INVALID_SCHEMA_SNAPSHOT' }),
    );
  });

  it('separates unobserved schema from confirmed violations', async () => {
    const schema: SchemaSnapshot = {
      ...snapshot,
      schema: {
        x: {
          name: { type: 'char', readonly: true },
          state: { type: 'selection', selection: [['a', 'A']] },
          count: { type: 'integer' },
          parent_id: { type: 'many2one', relation: 'x' },
          kind: { type: 'reference', selection: [['x', 'X']] },
        },
        y: { name: { type: 'char' } },
      },
    };
    const input = await inspectResources([
      resource('x', 's.a', { name: 'A', state: 'zzz', count: 'many', parent_id: ref('s.y'), kind: ref('s.y'), extra: 1 }),
      resource('y', 's.y', { name: 'Y' }),
      resource('z', 's.z', { name: 'Z' }),
    ]);
    expect(validateAgainstSchema(input, schema).map(d => [d.severity, d.code, d.field])).toEqual([
      ['error', 'READONLY_FIELD', 'name'],
      ['error', 'INVALID_SELECTION', 'state'],
      ['error', 'INVALID_FIELD_TYPE', 'count'],
      ['error', 'INVALID_RELATION_TARGET', 'parent_id'],
      ['error', 'INVALID_RELATION_TARGET', 'kind'],
      ['warning', 'SCHEMA_FIELD_UNOBSERVED', 'extra'],
      ['info', 'SCHEMA_MODEL_UNOBSERVED', undefined],
    ]);
  });
});

describe('stateman lint CLI', () => {
  const stateman = fileURLToPath(new URL('../src/index.ts', import.meta.url));
  let area = '';
  beforeAll(async () => {
    area = await mkdtemp(join(tmpdir(), 'stateman-lint-'));
    await writeFile(
      join(area, 'clean.mts'),
      `import { resource } from ${JSON.stringify(stateman)};\nexport const v = resource('ir.ui.view', 'l.v', { arch_db: '<t t-esc="a"/>' });\n`,
    );
    await writeFile(
      join(area, 'broken.mts'),
      `import { resource } from ${JSON.stringify(stateman)};\nexport const v = resource('ir.ui.view', 'l.v', { arch_db: '<t>' });\n`,
    );
    await writeFile(join(area, 'schema.json'), JSON.stringify({ ...snapshot, schema: { 'ir.ui.view': { arch_db: { type: 'text', readonly: true } } } }));
  });
  afterAll(() => rm(area, { recursive: true, force: true }));
  async function run(args: string[]): Promise<{ code: number; out: unknown }> {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const code = await main(args);
      return { code, out: log.mock.calls.length ? JSON.parse(String(log.mock.calls[0][0])) : JSON.parse(String(error.mock.calls[0][0])) };
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  }
  it('exits 0 with warnings only, 1 with errors, and applies --schema', async () => {
    expect(await run(['lint', join(area, 'clean.mts')])).toMatchObject({ code: 0, out: [{ code: 'QWEB_T_ESC_DEPRECATED', severity: 'warning' }] });
    expect(await run(['lint', join(area, 'broken.mts')])).toMatchObject({ code: 1, out: [{ code: 'XML_MALFORMED', severity: 'error' }] });
    const withSchema = await run(['lint', join(area, 'clean.mts'), '--schema', join(area, 'schema.json')]);
    expect(withSchema.code).toBe(1);
    expect(withSchema.out).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'READONLY_FIELD', field: 'arch_db' })]));
  });
  it('rejects --schema outside lint', async () => {
    expect((await run(['inspect', join(area, 'clean.mts'), '--schema', join(area, 'schema.json')])).out).toMatchObject({ code: 'USAGE' });
  });
});
