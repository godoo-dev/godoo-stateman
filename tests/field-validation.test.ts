import { describe, expect, it } from 'vitest';
import { apply, children, companyValues, computedField, exact, lookup, plan, ref, resource } from '../src/index.js';
import type { RecoveryReceipt } from '../src/index.js';
import { fieldValueIssue } from '../src/field-validation.js';
import { FakeClient } from './fake-client.js';
import { fieldFixture } from './fields-client.js';

function client(): FakeClient {
  const fake = new FakeClient();
  Object.assign(fake.schema.x, {
    kind: { type: 'selection', selection: [['a', 'A']] },
    count: { type: 'integer' },
    ratio: { type: 'float' },
    amount: { type: 'monetary' },
    note: { type: 'text' },
    day: { type: 'date' },
    locked: { type: 'char', readonly: true },
    tier: { type: 'selection', company_dependent: true, selection: [['gold', 'Gold']] },
  });
  return fake;
}
const planX = (values: Record<string, unknown>) =>
  plan([resource('x', 'v.x', { name: 'X', ...values }), resource('x', 'v.other', { name: 'Other' })], client().connection());

describe('live field-value validation', () => {
  it.each([
    [{ kind: 'zzz' }, 'INVALID_SELECTION'],
    [{ kind: 1 }, 'INVALID_SELECTION'],
    [{ kind: { a: 1 } }, 'INVALID_SELECTION'],
    [{ locked: 'value' }, 'READONLY_FIELD'],
    [{ active: 'yes' }, 'INVALID_FIELD_TYPE'],
    [{ count: 1.5 }, 'INVALID_FIELD_TYPE'],
    [{ ratio: '1.5' }, 'INVALID_FIELD_TYPE'],
    [{ amount: '10' }, 'INVALID_FIELD_TYPE'],
    [{ note: 12 }, 'INVALID_FIELD_TYPE'],
    [{ name: ref('v.other') }, 'INVALID_FIELD_TYPE'],
    [{ day: lookup('x', { name: 'A' }) }, 'INVALID_FIELD_TYPE'],
    [{ parent_id: 'A' }, 'INVALID_FIELD_TYPE'],
    [{ parent_id: -1 }, 'INVALID_FIELD_TYPE'],
    [{ items: 3 }, 'INVALID_FIELD_TYPE'],
    [{ tier: companyValues([{ company: 1, value: 'silver' }]) }, 'INVALID_SELECTION'],
  ])('rejects %j with %s before any write', async (values, code) => {
    await expect(planX(values)).rejects.toMatchObject({ code });
  });

  it.each([{ kind: 'a' }, { kind: false }, { kind: null }, { note: false }, { day: '2026-01-01' }, { count: 0 }, { ratio: 1.5 }, { parent_id: null }])(
    'accepts %j',
    async values => {
      expect((await planX(values)).operations.map(o => o.type)).toEqual(['create', 'create']);
    },
  );

  it('allows stored UI-readonly fields (e.g. account.tax.company_id) while rejecting non-stored readonly fields', () => {
    expect(fieldValueIssue('account.tax', 'company_id', { type: 'many2one', relation: 'res.company', readonly: true, store: true }, 1)).toBeUndefined();
    expect(fieldValueIssue('x', 'display_name', { type: 'char', readonly: true, store: false }, 'X')?.code).toBe('READONLY_FIELD');
  });

  it('takes client action params as an object, not a string', () => {
    const field = { type: 'binary', store: false };
    const issue = (raw: unknown) => fieldValueIssue('ir.actions.client', 'params', field, raw)?.code;
    expect(['{"a": true}', '{"a": 1}', ''].map(issue)).toEqual(Array(3).fill('INVALID_FIELD_TYPE'));
    expect([{ a: true, b: null }, false, null].map(issue)).toEqual(Array(3).fill(undefined));
  });

  it('keeps exact() restricted to eligible many2many fields', () => {
    expect(fieldValueIssue('x', 'children', { type: 'one2many', relation: 'x' }, exact([1]))?.code).toBe('EXACT_UNSUPPORTED');
    expect(fieldValueIssue('x', 'items', { type: 'many2many', relation: 'x', store: true }, exact([1]))).toBeUndefined();
  });

  it('checks companyValues() entries against the scalar contract', () => {
    const field = { type: 'integer', company_dependent: true };
    expect(fieldValueIssue('x', 'n', field, companyValues([{ company: 1, value: 2 }]))).toBeUndefined();
    expect(fieldValueIssue('x', 'n', field, companyValues([{ company: 1, value: '2' }]))?.code).toBe('INVALID_FIELD_TYPE');
  });
});

describe('shared companyValues() eligibility', () => {
  const entry = { company: 1, value: 2 };
  it.each([
    [{ type: 'integer' }, 'COMPANY_VALUE_UNSUPPORTED'],
    [{ type: 'integer', company_dependent: true, translate: true }, 'COMPANY_VALUE_UNSUPPORTED'],
    [{ type: 'integer', company_dependent: true, readonly: true }, 'COMPANY_VALUE_UNSUPPORTED'],
    [{ type: 'one2many', relation: 'x', company_dependent: true }, 'COMPANY_VALUE_UNSUPPORTED'],
  ])('offline rejects %j with %s', (field, code) => {
    expect(fieldValueIssue('x', 'n', field, companyValues([entry]))?.code).toBe(code);
  });

  it.each([[[]], [[{ company: null, value: 1 }]], [[{ company: 1 }]], [[null]]])('rejects invalid entries %j offline and live', async entries => {
    const field = { type: 'integer', company_dependent: true };
    expect(fieldValueIssue('x', 'n', field, companyValues(entries as never))?.code).toBe('COMPANY_VALUE_INVALID');
    const fake = client();
    fake.schema.x.n = field;
    await expect(plan([resource('x', 'v.x', { name: 'X', n: companyValues(entries as never) })], fake.connection())).rejects.toMatchObject({
      code: 'COMPANY_VALUE_INVALID',
    });
  });
});

describe('children inverse field', () => {
  it('rejects a readonly inverse before it enters the plan', async () => {
    const fake = client();
    fake.schema.x.parent_id = { type: 'many2one', relation: 'x', readonly: true };
    const input = [resource('x', 'v.parent', { name: 'P', items: children('x', 'parent_id', [resource('x', 'v.child', { name: 'C' })]) })];
    await expect(plan(input, fake.connection())).rejects.toMatchObject({ code: 'READONLY_FIELD' });
  });
});

describe('computedField() with realistic readonly ir.model.fields.state metadata', () => {
  const values = {
    name: 'x_total',
    label: 'Total',
    type: 'json' as const,
    compute: "for record in self:\n    record['x_total'] = 1\n",
    depends: ['name'],
    readonly: true as const,
    store: false as const,
  };
  function fixture(): FakeClient {
    const fake = fieldFixture();
    // Odoo 18/19 fields_get reports ir.model.fields.state as a readonly selection.
    fake.schema['ir.model.fields'].state = {
      type: 'selection',
      readonly: true,
      selection: [
        ['manual', 'Custom Field'],
        ['base', 'Base Field'],
      ],
    };
    return fake;
  }

  it('plans, applies and converges', async () => {
    const fake = fixture();
    const receipts: RecoveryReceipt[] = [];
    const journal = {
      save: async (receipt: RecoveryReceipt) => void receipts.splice(0, receipts.length, ...receipts.filter(r => r.externalId !== receipt.externalId), receipt),
    };
    const input = [computedField('x', 'v.total', values)];
    expect((await apply(await plan(input, fake.connection()), fake.connection(), { journal })).ok).toBe(true);
    expect((await plan(input, fake.connection(), { recovery: receipts })).operations).toEqual([]);
  });

  it('still rejects any other write to the readonly state field', async () => {
    const input = [resource('ir.model.fields', 'v.base', { name: 'x_other', state: 'base', model_id: lookup('ir.model', { model: 'x' }) })];
    await expect(plan(input, fixture().connection())).rejects.toMatchObject({ code: 'READONLY_FIELD' });
  });
});
