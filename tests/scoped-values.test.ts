import { describe, expect, it } from 'vitest';
import { apply, companyValues, exact, inspectResources, lookup, plan, ref, resource, translated } from '@godoo-dev/stateman';
import type { CompanyValue, RecoveryReceipt } from '@godoo-dev/stateman';
import { scopedAcceptance, standardContextAcceptance } from './scoped-acceptance.js';
import { scopedStore } from './scoped-client.js';

describe('scoped relation and company values', () => {
  it.each([18, 19] as const)('qualifies the bounded accounting display context on Odoo %s', standardContextAcceptance);
  it('reconciles exact sets and company values through failure/recovery', scopedAcceptance);
  it.each(['missing-context', 'partial-companies', 'field-context', 'record-rule', 'target-hidden', 'non-m2m', 'competing-context'] as const)(
    'refuses unsafe exact visibility: %s',
    async kind => {
      const { store, companies, context } = scopedStore();
      const target = store.seed('x', {});
      store.seed('x', { items: [target] }, 'scope.root');
      let options = { context };
      let field = 'items';
      if (kind === 'missing-context') options = { context: {} as typeof context };
      if (kind === 'partial-companies') options.context = { ...context, allowed_company_ids: [companies[0]] };
      if (kind === 'field-context') store.schema.x.items.context = { allowed_company_ids: [companies[0]] };
      if (kind === 'record-rule')
        store.seed('ir.rule', { name: 'Hidden rows', 'model_id.model': 'x', active: true, perm_read: true, domain_force: "[('name','=','Visible')]" });
      if (kind === 'target-hidden') store.data.x = store.data.x.filter(row => row.id !== target);
      if (kind === 'non-m2m') field = 'parent_id';
      if (kind === 'competing-context') Object.assign(options.context, { force_company: companies[0] });
      await expect(plan([resource('x', 'scope.root', { [field]: exact([]) })], store.connection(), options)).rejects.toMatchObject({
        code: kind === 'non-m2m' ? 'EXACT_UNSUPPORTED' : 'EXACT_VISIBILITY',
      });
      expect(store.mutations).toHaveLength(0);
    },
  );
  describe('links a field domain can hide', () => {
    const setup = (major: number, fieldDomain: unknown) => {
      const { store, context } = scopedStore();
      store.version = `${major}.0`;
      const visible = store.seed('x', { name: 'Sale' });
      const outside = store.seed('x', { name: 'Purchase' });
      store.seed('x', { name: 'Sale', items: [visible] }, 'scope.root');
      Object.assign(store.schema.x.items, { domain: fieldDomain });
      const run = (ids: number[]) => plan([resource('x', 'scope.root', { items: exact(ids) })], store.connection(), { context, odooMajorVersions: [major] });
      return { store, visible, outside, run };
    };
    const literal = [['name', '=', 'Sale']];
    const company = "['|', ('company_id', '=', False), ('company_id', 'parent_of', [company_id])]";
    it.each([
      ['a domain the server applies', literal],
      ['a company domain combined with a field domain', `(company_id and ${company} or ${company}) + ([('name', '=', 'Sale')])`],
      ['an unparenthesized combined domain', `${company} + [('name', '=', 'Sale')]`],
      ['a joined string that may be client-only', "[('active', '=', True)] + [('id', 'in', allowed_ids)]"],
      ['missing metadata', undefined],
      ['malformed metadata', false],
    ])('refuses %s on Odoo 19 but not on 18', async (_label, fieldDomain) => {
      const odoo19 = setup(19, fieldDomain);
      await expect(odoo19.run([odoo19.visible])).rejects.toMatchObject({ code: 'EXACT_VISIBILITY' });
      expect(odoo19.store.mutations).toHaveLength(0);
      const odoo18 = setup(18, fieldDomain);
      expect((await odoo18.run([odoo18.visible])).operations).toEqual([]);
    });
    it('names the targets outside the domain', async () => {
      const { outside, run } = setup(19, literal);
      await expect(run([])).rejects.toThrow(new RegExp(`cannot rule out 1 of them: IDs ${outside}$`));
    });
    it.each([
      ['no domain', []],
      ['a client-only string', "[('name', '=', 'A+B')]"],
      ['a client-only expression', "[('id', 'in', allowed_ids + [1])]"],
      ['a client-only concatenation', "[('active','=',True)]+[('id','in',allowed_ids)]"],
      ['a company domain alone', `(company_id and ${company} or ${company}) + ([])`],
      ['an unparenthesized company domain alone', `${company} + []`],
      ['a company domain with an always-true domain', `(company_id and ${company} or ${company}) + ([(1, '=', 1)])`],
    ])('accepts %s on Odoo 19', async (_label, fieldDomain) => {
      const { visible, run } = setup(19, fieldDomain);
      expect((await run([visible])).operations).toEqual([]);
    });
    it('accepts a server domain that every unseen target matches', async () => {
      const { store, visible, outside, run } = setup(19, literal);
      store.data.x.find(row => row.id === outside)!.name = 'Sale';
      expect((await run([visible])).operations).toEqual([]);
    });
    it('needs no domain when every target is already linked', async () => {
      const { store, visible, outside, run } = setup(19, undefined);
      const root = store.data.x.find(row => (row.items as number[]).length)!;
      root.items = [visible, outside, root.id];
      expect((await run([visible, outside, root.id as number])).operations).toEqual([]);
    });
    describe('same-plan created targets on Odoo 19', () => {
      const planWithNew = (major: number, fieldDomain: unknown, newValues: Record<string, unknown>, linkNew = true) => {
        const { store, context } = scopedStore();
        store.version = `${major}.0`;
        const visible = store.seed('x', { name: 'Sale' });
        const root = store.seed('x', { name: 'Sale', items: [visible] }, 'scope.root');
        store.data.x.find(row => row.id === root)!.items = [visible, root];
        Object.assign(store.schema.x.items, { domain: fieldDomain });
        const targets = linkNew ? [visible, root, ref('scope.new')] : [visible, root];
        return {
          store,
          run: () =>
            plan([resource('x', 'scope.root', { items: exact(targets) }), resource('x', 'scope.new', newValues)], store.connection(), {
              context,
              odooMajorVersions: [major],
            }),
        };
      };
      const planProductTax = (
        major: number,
        taxValues: Record<string, unknown>,
        options: {
          fieldDomain?: unknown;
          linkNew?: boolean;
          mutateTaxMeta?: (meta: Record<string, unknown>) => void;
        } = {},
      ) => {
        const { store, context } = scopedStore();
        store.version = `${major}.0`;
        store.schema['account.tax'] = {
          name: { type: 'char' },
          type_tax_use: {
            type: 'selection',
            store: true,
            readonly: false,
            company_dependent: false,
            selection: [
              ['sale', 'Sales'],
              ['purchase', 'Purchases'],
            ],
          },
        };
        store.schema['product.template'] = {
          name: { type: 'char' },
          taxes_id: {
            type: 'many2many',
            relation: 'account.tax',
            store: true,
            readonly: false,
            company_dependent: false,
            domain: 'fieldDomain' in options ? options.fieldDomain : [['type_tax_use', '=', 'sale']],
          },
        };
        options.mutateTaxMeta?.(store.schema['account.tax'].type_tax_use as unknown as Record<string, unknown>);
        const saleTax = store.seed('account.tax', { name: 'Sale', type_tax_use: 'sale' });
        store.seed('product.template', { name: 'Service', taxes_id: [saleTax] }, 'scope.product');
        const targets = options.linkNew === false ? [saleTax] : [saleTax, ref('scope.new_tax')];
        return {
          store,
          run: () =>
            plan(
              [resource('product.template', 'scope.product', { taxes_id: exact(targets) }), resource('account.tax', 'scope.new_tax', taxValues)],
              store.connection(),
              { context, odooMajorVersions: [major] },
            ),
        };
      };
      it.each([
        ['unqualified model/domain', literal, { name: 'Sale' }],
        ['joined string domain', `${company} + [('name', '=', 'Sale')]`, { name: 'Sale' }],
        ['missing domain metadata', undefined, { name: 'Sale' }],
      ])('refuses %s on Odoo 19 before writing, but accepts on 18', async (_label, fieldDomain, newValues) => {
        const odoo19 = planWithNew(19, fieldDomain, newValues);
        await expect(odoo19.run()).rejects.toMatchObject({ code: 'EXACT_VISIBILITY' });
        expect(odoo19.store.mutations).toHaveLength(0);
        const odoo18 = planWithNew(18, fieldDomain, newValues);
        expect((await odoo18.run()).operations.length).toBeGreaterThan(0);
      });
      it('refuses a new ir.cron target against an active domain on Odoo 19', async () => {
        const { store, context } = scopedStore();
        store.version = '19.0';
        store.schema.x.crons = {
          type: 'many2many',
          relation: 'ir.cron',
          store: true,
          readonly: false,
          company_dependent: false,
          domain: [['active', '=', true]],
        };
        store.seed('x', { name: 'Root', crons: [] }, 'scope.root');
        const serverAction = store.seed('ir.actions.server', { name: 'Act' });
        await expect(
          plan(
            [
              resource('x', 'scope.root', { crons: exact([ref('scope.new_cron')]) }),
              resource('ir.cron', 'scope.new_cron', { name: 'Job', active: true, ir_actions_server_id: serverAction }),
            ],
            store.connection(),
            { context, odooMajorVersions: [19] },
          ),
        ).rejects.toMatchObject({ code: 'EXACT_VISIBILITY' });
        expect(store.mutations).toHaveLength(0);
      });
      it('accepts qualified product.template.taxes_id same-plan sale tax on Odoo 19 and refuses purchase/omitted/unqualified variants', async () => {
        const sale = planProductTax(19, { name: 'New sale', type_tax_use: 'sale' });
        expect((await sale.run()).operations.length).toBeGreaterThan(0);
        const purchase = planProductTax(19, { name: 'New purchase', type_tax_use: 'purchase' });
        await expect(purchase.run()).rejects.toThrow(/cannot prove same-plan targets match it: scope\.new_tax$/);
        expect(purchase.store.mutations).toHaveLength(0);
        const unlinkedPurchase = planProductTax(19, { name: 'Unlinked purchase', type_tax_use: 'purchase' }, { linkNew: false });
        await expect(unlinkedPurchase.run()).rejects.toMatchObject({ code: 'EXACT_VISIBILITY' });
        const omitted = planProductTax(19, { name: 'Omitted type' });
        await expect(omitted.run()).rejects.toMatchObject({ code: 'EXACT_VISIBILITY' });
        const alteredDomain = planProductTax(19, { name: 'Sale', type_tax_use: 'sale' }, { fieldDomain: [['type_tax_use', '!=', 'purchase']] });
        await expect(alteredDomain.run()).rejects.toMatchObject({ code: 'EXACT_VISIBILITY' });
        const missingStore = planProductTax(19, { name: 'Sale', type_tax_use: 'sale' }, { mutateTaxMeta: meta => delete meta.store });
        await expect(missingStore.run()).rejects.toMatchObject({ code: 'EXACT_VISIBILITY' });
        const purchase18 = planProductTax(18, { name: 'New purchase', type_tax_use: 'purchase' });
        expect((await purchase18.run()).operations.length).toBeGreaterThan(0);
      });
      it.each([
        ['empty domain', []],
        ['client-only string domain', "[('name', '=', 'A+B')]"],
      ])('accepts %s on Odoo 19', async (_label, fieldDomain) => {
        const { run } = planWithNew(19, fieldDomain, { name: 'Purchase' });
        expect((await run()).operations.length).toBeGreaterThan(0);
      });
    });
  });
  it('plans the same for any user with the same companies and refuses a user with others', async () => {
    const { store, companies, context } = scopedStore();
    const target = store.seed('x', {});
    store.seed('x', { items: [target] }, 'scope.root');
    const property = companyValues([{ company: companies[1], value: target }]);
    const both = [resource('x', 'scope.root', { items: exact([target]), property })];
    const reviewed = await plan(both, store.connection(), { context });
    const valuesOnly = await plan([resource('x', 'scope.root', { property })], store.connection(), { context });
    const other = (store.uid = store.seed('res.users', { company_ids: companies }));
    expect((await plan(both, store.connection(), { context })).digest).toBe(reviewed.digest);
    store.data['res.users'].find(row => row.id === other)!.company_ids = [...companies, store.seed('res.company', { name: 'Company D' })];
    await expect(apply(valuesOnly, store.connection())).rejects.toMatchObject({ code: 'STALE_PLAN' });
    expect(store.mutations).toHaveLength(0);
  });
  it('accepts only supported company rules and refuses stale authorization/rules', async () => {
    const { store, companies, context } = scopedStore();
    const target = store.seed('x', {});
    store.seed('x', { items: [target] }, 'scope.root');
    const rule = store.seed('ir.rule', {
      name: 'Company',
      'model_id.model': 'x',
      active: true,
      perm_read: true,
      domain_force: "['|', ('company_id', '=', False), ('company_id', 'parent_of', company_ids)]",
    });
    const desired = [resource('x', 'scope.root', { items: exact([]) })];
    const reviewed = await plan(desired, store.connection(), { context });
    store.data['ir.rule'].find(row => row.id === rule)!.domain_force = '[]';
    await expect(apply(reviewed, store.connection())).rejects.toMatchObject({ code: 'STALE_PLAN' });
    store.data['res.users'][0].company_ids = [companies[0]];
    await expect(apply(reviewed, store.connection())).rejects.toMatchObject({ code: 'EXACT_VISIBILITY' });
  });
  it.each([
    'not-dependent',
    'translated',
    'duplicate',
    'unauthorized',
    'missing',
    'ambiguous',
    'hidden',
    'new-company',
    'nested',
    'null',
    'context',
    'required-create',
  ] as const)('refuses unsupported company values: %s', async kind => {
    const { store, companies, context } = scopedStore();
    const target = store.seed('x', {});
    store.seed('x', { property: target }, 'scope.root');
    let company: CompanyValue['company'] = companies[1],
      value: unknown = target;
    let field = 'property';
    const entries: CompanyValue[] = [];
    const definitions = [];
    if (kind === 'not-dependent') field = 'parent_id';
    if (kind === 'translated') store.schema.x.property.translate = true;
    if (kind === 'unauthorized') store.data['res.users'][0].company_ids = [companies[0]];
    if (kind === 'missing') company = lookup('res.company', { name: 'Missing' });
    if (kind === 'ambiguous') {
      store.seed('res.company', { name: 'Company A' });
      company = lookup('res.company', { name: 'Company A' });
    }
    if (kind === 'hidden') store.hiddenCompany = companies[1];
    if (kind === 'new-company') {
      definitions.push(resource('res.company', 'scope.newcompany', { name: 'New company' }));
      company = ref('scope.newcompany');
    }
    if (kind === 'nested') value = exact([]);
    if (kind === 'null') value = null;
    if (kind === 'context') Object.assign(context, { force_company: companies[0] });
    if (kind === 'required-create') {
      store.schema.x.property.required = true;
      store.data['ir.model.data'] = [];
    }
    entries.push({ company, value });
    if (kind === 'duplicate') entries.push({ company, value });
    definitions.push(resource('x', 'scope.root', { [field]: companyValues(entries) }));
    await expect(plan(definitions, store.connection(), { context })).rejects.toBeInstanceOf(Error);
    expect(store.mutations).toHaveLength(0);
  });
  it('rejects nested company translations and translated company metadata before writes', async () => {
    await expect(
      inspectResources([resource('x', 'scope.root', { property: companyValues([{ company: 1, value: translated('Text', { es_ES: 'Texto' }) }]) })]),
    ).rejects.toThrow('translated() must be a direct');
    const { store } = scopedStore();
    store.schema.x.description.company_dependent = true;
    await expect(plan([resource('x', 'scope.root', { description: translated('Text', { es_ES: 'Texto' }) })], store.connection())).rejects.toMatchObject({
      code: 'COMPANY_VALUE_UNSUPPORTED',
    });
  });
  it('includes company resources and newly created targets in selection and full readiness', async () => {
    const { store, companies, context } = scopedStore();
    store.seed('res.company', { name: 'Company managed' }, 'scope.company');
    const managedCompany = store.data['res.company'].find(row => row.name === 'Company managed')!.id as number;
    store.data['res.users'][0].company_ids = [...companies, managedCompany];
    const desired = [
      resource('res.company', 'scope.company', { name: 'Company managed' }),
      resource('x', 'scope.account', { name: 'Account' }),
      resource('x', 'scope.root', { property: companyValues([{ company: ref('scope.company'), value: ref('scope.account') }]) }),
      resource('x', 'scope.dependent', { name: 'Dependent' }, { dependsOn: ['scope.root'] }),
    ];
    const reviewed = await plan(desired, store.connection(), {
      select: ['scope.dependent'],
      context: { ...context, allowed_company_ids: [...companies, managedCompany] },
    });
    expect(reviewed.resources).toHaveLength(4);
    const dependent = reviewed.operations.find(op => op.externalId === 'scope.dependent')!;
    expect(dependent.dependsOn).toContain(`scope.root:company:property:${managedCompany}`);
    const receipts: RecoveryReceipt[] = [];
    store.failure = (_method, _model, values) => (values?.property ? new Error('denied') : undefined);
    const failed = await apply(reviewed, store.connection(), {
      journal: {
        save: async receipt => {
          receipts.push(receipt);
        },
      },
      stopOnError: false,
    });
    expect(failed.results.find(result => result.operation.externalId === 'scope.dependent')?.status).toBe('skipped');
  });
});

it('refuses hidden relation-read links independently of field domains', async () => {
  const { store, context } = scopedStore();
  const a = store.seed('x', {}),
    b = store.seed('x', {});
  store.seed('x', { items: [a, b] }, 'scope.root');
  store.schema.x.items.domain = "company_id and [('company_id', '=', company_id)] or []";
  const read = store.searchRead.bind(store);
  store.searchRead = async (model, domain, options) => {
    const rows = await read(model, domain, options);
    if (model === 'x' && options?.fields?.includes('items')) for (const row of rows) row.items = [a];
    return rows;
  };
  for (const domain of ["[('name','=','Filtered')]", [['name', '=', 'Filtered']]]) {
    store.schema.x.items.domain = domain;
    await expect(plan([resource('x', 'scope.root', { items: exact([a]) })], store.connection(), { context })).rejects.toMatchObject({
      code: 'EXACT_VISIBILITY',
      message: expect.stringContaining(String(b)),
    });
  }
  expect(store.mutations).toHaveLength(0);
});

it('preserves links outside the authorized company partition and retries the whole document on an unlink failure', async () => {
  const { store, companies, context } = scopedStore();
  store.schema.x.company_id = { type: 'many2one', relation: 'res.company' };
  const foreignCompany = store.seed('res.company', { name: 'Outside authorized scope' });
  const shared = store.seed('x', {}),
    extra = store.seed('x', { company_id: companies[0] }),
    foreign = store.seed('x', { company_id: foreignCompany });
  const root = store.seed('x', { items: [extra, foreign] }, 'scope.root');
  const desired = [resource('x', 'scope.root', { name: 'Updated', items: exact([shared]) })];
  const reviewed = await plan(desired, store.connection(), { context });
  expect(reviewed.operations).toMatchObject([
    {
      type: 'update',
      values: {
        name: 'Updated',
        items: [
          [4, shared, 0],
          [3, extra, 0],
        ],
      },
    },
  ]);
  store.failure = (_method, _model, values) =>
    (values?.items as number[][] | undefined)?.some(([command]) => command === 3) ? new Error('unlink refused') : undefined;
  const partial = await apply(reviewed, store.connection());
  expect(partial.ok).toBe(false);
  expect(store.data.x.find(row => row.id === root)).toMatchObject({ name: false, items: [extra, foreign] });
  store.failure = undefined;
  const retry = await apply(await plan(desired, store.connection(), { context }), store.connection());
  expect(retry.ok).toBe(true);
  expect(store.data.x.find(row => row.id === root)?.items).toEqual([foreign, shared]);
  expect(store.data.x.find(row => row.id === extra)).toBeDefined();
});

it('suppresses server M2M defaults only for exact creates', async () => {
  const { store, context } = scopedStore();
  const defaultTarget = store.seed('x', { name: 'Server default' });
  const seed = store.seed.bind(store);
  store.seed = (model, values, externalId) => seed(model, model === 'x' ? { items: [defaultTarget], ...values } : values, externalId);
  const receipts: RecoveryReceipt[] = [];
  const journal = {
    save: async (receipt: RecoveryReceipt) => {
      receipts.push(receipt);
    },
  };
  for (const [id, value, expected] of [
    ['scope.exact', exact([]), []],
    ['scope.linked', exact([defaultTarget]), [defaultTarget]],
    ['scope.additive', [], [defaultTarget]],
  ] as const) {
    const result = await apply(await plan([resource('x', id, { items: value })], store.connection(), { context }), store.connection(), { journal });
    expect(result.ok).toBe(true);
    const record = result.drift!.bindings[id];
    expect(store.data.x.find(row => row.id === record)!.items).toEqual(expected);
  }
  expect(store.data.x.find(row => row.id === defaultTarget)).toBeDefined();
});
