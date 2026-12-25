import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { OdooClient } from '@godoo-dev/client';
import { apply, companyValues, createConnection, drift, exact, lookup, openRecoveryJournal, plan, ref, resource, translated } from '@godoo-dev/stateman';

/** Synthetic fixtures only, in the environment wholly owned by the native caller. */
export async function scopedOdoo({ client, connection, root, url, database, versionOptions }) {
  const [accountModule] = await client.searchRead('ir.module.module', [['name', '=', 'account']], { fields: ['state'] });
  if (accountModule.state !== 'installed') await client.call('ir.module.module', 'button_immediate_install', [[accountModule.id]]);
  const uid = (await connection.identity()).uid;
  const [user] = await client.searchRead('res.users', [['id', '=', uid]], { fields: ['company_ids'] });
  const companyA = user.company_ids[0];
  const [country] = await client.searchRead('res.country', [['code', '=', 'US']], { fields: [] });
  const companyB = await client.create('res.company', { name: 'Stateman Company B', country_id: country.id });
  const companyC = await client.create('res.company', { name: 'Stateman Company C', country_id: country.id });
  const companies = [...user.company_ids, companyB, companyC];
  await client.write('res.users', [uid], { company_ids: companies.map(id => [4, id, 0]) });
  const context = { lang: 'en_US', allowed_company_ids: [companyB, ...companies.filter(id => id !== companyB)] };
  const scope = { ...versionOptions, context };
  const inCompany = id => ({ ...context, allowed_company_ids: [id, ...companies.filter(other => other !== id)] });
  const accountFields = await client.call('account.account', 'fields_get', [], { attributes: ['type'] });
  const accountValues = (name, code, company) => ({
    name,
    code,
    account_type: 'income',
    ...(accountFields.company_ids ? { company_ids: [[4, company, 0]] } : { company_id: company }),
  });
  const accountA = await client.create('account.account', accountValues('Stateman income A', 'SM1001', companyA), inCompany(companyA));
  const accountC = await client.create('account.account', accountValues('Stateman income C', 'SM1003', companyC), inCompany(companyC));
  const taxGroup = await client.create('account.tax.group', { name: 'Stateman synthetic tax group', company_id: companyB, country_id: country.id }, context);
  const taxValues = name => ({ name, amount: 5, amount_type: 'percent', type_tax_use: 'sale', company_id: companyB, tax_group_id: taxGroup });
  const taxA = await client.create('account.tax', taxValues('Stateman Tax A'), context);
  const taxB = await client.create('account.tax', taxValues('Stateman Tax B'), context);
  const unrelated = await client.create('product.template', { name: 'Stateman unrelated', type: 'service', taxes_id: [[4, taxB, 0]] }, context);
  const standardMetadata = (
    await client.call('account.account', 'fields_get', [['tax_ids']], {
      attributes: ['type', 'relation', 'store', 'readonly', 'company_dependent', 'domain', 'context'],
      context,
    })
  ).tax_ids;
  // Odoo 18 and 19 declare different display contexts; each must match its server exactly.
  const displayContext = versionOptions.odooMajorVersions?.includes(19) ? { append_fields: ['type_tax_use', 'company_id'] } : { append_type_to_tax_name: true };
  assert.deepEqual(standardMetadata.context, displayContext);
  assert.equal(standardMetadata.type, 'many2many');
  assert.equal(standardMetadata.relation, 'account.tax');
  assert.equal(standardMetadata.store, true);
  assert.equal(standardMetadata.readonly, false);
  assert.equal(standardMetadata.company_dependent, false);
  assert.match(standardMetadata.domain, /company_ids/);
  const standardAccount = await client.create('account.account', accountValues('Stateman standard account', 'SM2001', companyB), context);
  const standardDesired = [
    resource('account.account', 'stateman_scope.standard', { _ref: lookup('account.account', { id: standardAccount }), tax_ids: exact([]) }),
  ];
  const names = async extra =>
    (await client.searchRead('account.tax', [['id', '=', taxA]], { fields: ['name', 'display_name'], context: { ...context, ...extra } }))[0];
  const plain = await names({}),
    display = await names(displayContext);
  assert.equal(plain.name, display.name);
  assert.equal(plain.id, display.id);
  assert.notEqual(plain.display_name, display.display_name);
  await client.write('account.account', [standardAccount], { tax_ids: [[4, taxA, 0]] }, { ...context, ...displayContext });
  assert.deepEqual((await client.searchRead('account.account', [['id', '=', standardAccount]], { fields: ['tax_ids'], context }))[0].tax_ids, [taxA]);
  await client.write('account.account', [standardAccount], { tax_ids: [[3, taxA, 0]] }, { ...context, ...displayContext });
  const standardUnrelated = await client.create(
    'account.account',
    { ...accountValues('Stateman unrelated account', 'SM2002', companyB), tax_ids: [[4, taxB, 0]] },
    context,
  );
  const accountRead = async id =>
    (await client.searchRead('account.account', [['id', '=', id]], { fields: ['name', 'code', 'company_ids', 'tax_ids'], context }))[0];
  const standardBefore = await accountRead(standardAccount);
  const standardDefinitions = ids => [
    resource('account.account', 'stateman_scope.standard', { _ref: lookup('account.account', { id: standardAccount }), tax_ids: exact(ids) }),
  ];
  assert.equal((await apply(await plan(standardDesired, connection, scope), connection)).ok, true);
  for (const ids of [[taxA, taxB], [taxA], [], [taxB]]) {
    const reviewed = await plan(standardDefinitions(ids), connection, scope);
    assert.equal(reviewed.digest, (await plan(standardDefinitions(ids), connection, scope)).digest);
    assert.equal((await apply(JSON.parse(JSON.stringify(reviewed)), connection)).ok, true);
    assert.deepEqual((await accountRead(standardAccount)).tax_ids.sort(), [...ids].sort());
    assert.equal((await drift(standardDefinitions(ids), connection, scope)).converged, true);
    assert.equal((await apply(await plan(standardDefinitions(ids), connection, scope), connection)).committed, 0);
  }
  assert.deepEqual(await accountRead(standardAccount), { ...standardBefore, tax_ids: [taxB] });
  assert.deepEqual((await accountRead(standardUnrelated)).tax_ids, [taxB]);
  assert.equal((await client.searchRead('account.tax', [['id', 'in', [taxA, taxB]]], { fields: [], context })).length, 2);
  const standardReviewed = await plan(standardDefinitions([]), connection, scope);
  await client.write('account.account', [standardAccount], { tax_ids: [[4, taxA, 0]] }, context);
  await assert.rejects(apply(standardReviewed, connection), { code: 'STALE_PLAN' });
  assert.deepEqual((await accountRead(standardAccount)).tax_ids.sort(), [taxA, taxB].sort());
  // Fault adapters alter only returned metadata, retaining real RPC access. They
  // prove revalidation refuses changed contexts/domains before an Odoo write.
  const metadataConnection = modify => ({
    ...connection,
    client: new Proxy(client, {
      get(target, key) {
        if (key === 'call')
          return async (...args) => {
            const result = await target.call(...args);
            if (args[0] === 'account.account' && args[1] === 'fields_get') modify(result.tax_ids);
            return result;
          };
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }),
  });
  const freshStandard = await plan(standardDefinitions([]), connection, scope);
  for (const rejected of [{ append_type_to_tax_name: false }, { ...displayContext, active_test: false }, { allowed_company_ids: companies }]) {
    const altered = metadataConnection(field => {
      field.context = rejected;
    });
    for (const operation of [() => plan(standardDefinitions([]), altered, scope), () => apply(freshStandard, altered)]) {
      await assert.rejects(
        operation(),
        error =>
          error.code === 'EXACT_VISIBILITY' &&
          error.message.includes('stateman_scope.standard') &&
          error.message.includes('account.account.tax_ids') &&
          error.message.includes(Object.keys(rejected)[0]),
      );
    }
  }
  await assert.rejects(
    apply(
      freshStandard,
      metadataConnection(field => {
        field.context = {};
      }),
    ),
    { code: 'STALE_PLAN' },
  );
  await assert.rejects(
    apply(
      freshStandard,
      metadataConnection(field => {
        field.domain = [];
      }),
    ),
    { code: 'STALE_PLAN' },
  );
  await assert.rejects(plan(standardDefinitions([]), connection, { ...scope, context: { allowed_company_ids: [companyB] } }), { code: 'EXACT_VISIBILITY' });
  assert.deepEqual((await accountRead(standardAccount)).tax_ids.sort(), [taxA, taxB].sort());
  const hiddenRead = {
    ...connection,
    client: new Proxy(client, {
      get(target, key) {
        if (key === 'searchRead')
          return async (...args) => {
            const rows = await target.searchRead(...args);
            if (args[0] === 'account.account' && args[2]?.fields?.includes('tax_ids'))
              for (const row of rows) row.tax_ids = row.tax_ids.filter(id => id !== taxA);
            return rows;
          };
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }),
  };
  await assert.rejects(
    plan(standardDefinitions([]), hiddenRead, scope),
    error => error.code === 'EXACT_VISIBILITY' && error.message.includes('relation reads hide'),
  );
  await assert.rejects(apply(freshStandard, hiddenRead), { code: 'EXACT_VISIBILITY' });
  assert.equal((await apply(freshStandard, connection)).ok, true);
  const standardContext = {
    metadata: standardMetadata,
    plain,
    display,
    exactEmptyAndNonempty: true,
    preservation: true,
    zeroWriteRepeats: true,
    staleMembershipContextDomain: true,
    rejectedContexts: true,
    syntheticOnly: true,
  };
  const journal = await openRecoveryJournal(join(root, 'scoped-recovery.json'));
  let journalOpen = true;
  const desired = taxes => [resource('product.template', 'stateman_scope.service', { name: 'Stateman shared service', type: 'service', taxes_id: taxes })];
  try {
    if (versionOptions.odooMajorVersions?.includes(19)) {
      // The default chart's other taxes could be linked without Odoo 19 showing it.
      await assert.rejects(
        plan(desired(exact([taxA, taxB])), connection, scope),
        error => error.code === 'EXACT_VISIBILITY' && error.message.includes("outside the field's domain"),
      );
      // Delete them from this disposable database so the set becomes provable.
      // Archiving is not enough: planning also audits archived targets.
      const others = await client.searchRead('account.tax', [['type_tax_use', '!=', 'sale']], {
        fields: [],
        context: { ...context, active_test: false },
      });
      assert.ok(others.length);
      await client.unlink(
        'account.tax',
        others.map(row => row.id),
      );
    }
    const initial = await apply(await plan(desired(exact([taxA, taxB])), connection, { ...scope, recovery: journal.receipts }), connection, { journal });
    assert.equal(initial.ok, true, JSON.stringify(initial));
    const product = initial.drift.bindings['stateman_scope.service'];
    const [before] = await client.searchRead('product.template', [['id', '=', product]], { fields: ['name', 'type', 'taxes_id'], context });
    assert.equal((await drift(desired([taxA]), connection, scope)).converged, true);
    const reviewed = await plan(desired(exact([taxA])), connection, scope);
    assert.deepEqual(reviewed.operations.find(op => op.type === 'unlink').values, { taxes_id: [[3, taxB, 0]] });
    await client.write('product.template', [product], { taxes_id: [[3, taxA, 0]] }, context);
    await assert.rejects(apply(reviewed, connection), { code: 'STALE_PLAN' });
    await client.write('product.template', [product], { taxes_id: [[4, taxA, 0]] }, context);
    const exactResult = await apply(reviewed, connection);
    assert.equal(exactResult.ok, true, JSON.stringify(exactResult));
    const [after] = await client.searchRead('product.template', [['id', '=', product]], { fields: ['name', 'type', 'taxes_id'], context });
    assert.equal(after.name, before.name);
    assert.equal(after.type, before.type);
    assert.deepEqual(after.taxes_id, [taxA]);
    assert.equal((await client.searchRead('account.tax', [['id', '=', taxB]], { fields: ['name'], context })).length, 1);
    assert.deepEqual((await client.searchRead('product.template', [['id', '=', unrelated]], { fields: ['taxes_id'], context }))[0].taxes_id, [taxB]);
    const hiddenTax = await client.create('account.tax', { ...taxValues('Stateman purchase tax'), type_tax_use: 'purchase' }, context);
    await client.write('product.template', [product], { taxes_id: [[4, hiddenTax, 0]] }, context);
    await assert.rejects(
      plan(desired(exact([taxA])), connection, scope),
      error => error.code === 'EXACT_VISIBILITY' && error.message.includes(String(hiddenTax)),
    );
    // Odoo's filtered field cannot remove this purchase-tax link via command3.
    // Retire only this synthetic adversarial fixture, then continue ordinary
    // visible sale-tax reconciliation on the shared product.
    await client.unlink('account.tax', [hiddenTax]);
    assert.equal((await apply(await plan(desired(exact([taxA])), connection, scope), connection)).committed, 0);
    assert.equal((await apply(await plan(desired(exact([])), connection, scope), connection)).ok, true);
    assert.deepEqual((await client.searchRead('product.template', [['id', '=', product]], { fields: ['taxes_id'], context }))[0].taxes_id, []);
    await assert.rejects(plan(desired(exact([taxA])), connection, { ...scope, context: { allowed_company_ids: [companyA] } }), { code: 'EXACT_VISIBILITY' });
    const newTaxDesired = [...desired(exact([ref('stateman_scope.newtax')])), resource('account.tax', 'stateman_scope.newtax', taxValues('Stateman new tax'))];
    const newTaxResult = await apply(await plan(newTaxDesired, connection, { ...scope, recovery: journal.receipts }), connection, { journal });
    assert.equal(newTaxResult.ok, true);
    const newTax = newTaxResult.drift.bindings['stateman_scope.newtax'];

    await client.write('product.template', [product], { property_account_income_id: accountA }, inCompany(companyA));
    await client.write('product.template', [product], { property_account_income_id: false }, inCompany(companyB));
    await client.write('product.template', [product], { property_account_income_id: accountC }, inCompany(companyC));
    const [spanish] = await client.searchRead('res.lang', [['code', '=', 'es_ES']], { fields: ['active'], context: { active_test: false } });
    if (!spanish.active) await client.write('res.lang', [spanish.id], { active: true });
    const companyDesired = [
      resource('product.template', 'stateman_scope.service', {
        name: translated('Stateman shared service', { es_ES: 'Servicio compartido Stateman' }),
        property_account_income_id: companyValues([
          {
            company: lookup('res.company', { name: (await client.searchRead('res.company', [['id', '=', companyA]], { fields: ['name'] }))[0].name }),
            value: accountA,
          },
          { company: companyB, value: ref('stateman_scope.newaccount') },
        ]),
      }),
      resource('account.account', 'stateman_scope.newaccount', { name: 'Stateman income B', code: 'SM1002', account_type: 'income' }),
    ];
    const companyPlan = await plan(companyDesired, connection, { ...scope, recovery: journal.receipts });
    assert.deepEqual(
      companyPlan.operations.filter(op => op.companyId).map(op => op.companyId),
      [companyB],
    );
    await client.write('product.template', [product], { property_account_income_id: false }, inCompany(companyA));
    await assert.rejects(apply(companyPlan, connection, { journal }), { code: 'STALE_PLAN' });
    await client.write('product.template', [product], { property_account_income_id: accountA }, inCompany(companyA));
    // Inject one failed RPC before sending it, after the new account has committed.
    // Retry uses the durable receipt; actual writes and convergence remain real.
    const fault = {
      ...connection,
      client: new Proxy(client, {
        get(target, key) {
          if (key === 'call')
            return async (model, method, args, kwargs) => {
              if (method === 'web_save' && 'property_account_income_id' in args[1]) throw new Error('Synthetic contextual write failure');
              return target.call(model, method, args, kwargs);
            };
          const value = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }),
    };
    const failed = await apply(companyPlan, fault, { journal });
    assert.equal(failed.ok, false);
    assert.ok(failed.results.some(result => result.status === 'failed'));
    const retry = await apply(await plan(companyDesired, connection, { ...scope, recovery: journal.receipts }), connection, { journal });
    assert.equal(retry.ok, true, JSON.stringify(retry));
    assert.equal(retry.results.filter(result => result.operation.type === 'create').length, 0);
    const accountB = retry.drift.bindings['stateman_scope.newaccount'];
    const readAccount = async company =>
      (await client.searchRead('product.template', [['id', '=', product]], { fields: ['property_account_income_id'], context: inCompany(company) }))[0]
        .property_account_income_id;
    assert.equal((await readAccount(companyA))[0], accountA);
    assert.equal((await readAccount(companyB))[0], accountB);
    assert.equal((await readAccount(companyC))[0], accountC);
    assert.equal((await plan(companyDesired, connection, { ...scope, recovery: journal.receipts })).bindings['stateman_scope.service'], product);
    assert.equal((await apply(await plan(companyDesired, connection, { ...scope, recovery: journal.receipts }), connection)).committed, 0);
    const reset = [
      resource('product.template', 'stateman_scope.service', { property_account_income_id: companyValues([{ company: companyB, value: false }]) }),
    ];
    assert.equal((await apply(await plan(reset, connection, scope), connection)).ok, true);
    assert.equal(await readAccount(companyB), false);
    assert.equal((await readAccount(companyC))[0], accountC);

    // Real effective ORM reads across compatible records and two property fields.
    // C remains undeclared; each declared company's batch must contain all 12
    // records, with both fields, and still detect one changed middle record.
    const batchProducts = [];
    for (let i = 0; i < 12; i++)
      batchProducts.push(
        await client.create(
          'product.template',
          {
            name: `Stateman batch service ${i}`,
            type: 'service',
            taxes_id: [[6, 0, [taxA]]],
          },
          context,
        ),
      );
    await client.write('product.template', batchProducts, { property_account_income_id: accountA, property_account_expense_id: false }, inCompany(companyA));
    await client.write('product.template', batchProducts, { property_account_income_id: false, property_account_expense_id: false }, inCompany(companyB));
    await client.write('product.template', batchProducts, { property_account_income_id: accountC }, inCompany(companyC));
    const batchDesired = batchProducts.map((id, i) =>
      resource('product.template', `stateman_scope.batch_${i}`, {
        _ref: lookup('product.template', { id }),
        taxes_id: exact([taxA]),
        name: translated(`Stateman batch service ${i}`, { es_ES: `Servicio por lote ${i}` }),
        property_account_income_id: companyValues([
          { company: companyA, value: accountA },
          { company: companyB, value: false },
        ]),
        property_account_expense_id: companyValues([
          { company: companyA, value: false },
          { company: companyB, value: false },
        ]),
      }),
    );
    const batchReads = [];
    const batchAllReads = [];
    const measured = {
      ...connection,
      client: new Proxy(client, {
        get(target, key) {
          if (key === 'searchRead')
            return async (...args) => {
              batchAllReads.push(args);
              if (args[0] === 'product.template' && args[2]?.fields?.includes('property_account_income_id')) batchReads.push(args);
              return target.searchRead(...args);
            };
          const value = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }),
    };
    const batchPlan = await plan(batchDesired, measured, scope);
    assert.equal(batchReads.length, 2);
    for (const [, criteria, options] of batchReads) {
      assert.deepEqual(options.fields, ['id', 'property_account_expense_id', 'property_account_income_id']);
      assert.deepEqual(
        [...criteria[0][2]].sort((a, b) => a - b),
        [...batchProducts].sort((a, b) => a - b),
      );
      assert.equal(criteria[0][1], 'in');
    }
    assert.equal(batchPlan.operations.filter(op => op.companyId).length, 0);
    assert.equal(batchAllReads.filter(([model, , options]) => model === 'product.template' && options.context.lang === 'es_ES').length, 1);
    assert.ok(
      batchAllReads.some(
        ([model, criteria]) => model === 'product.template' && criteria[0]?.[1] === 'in' && criteria[0][2].length === 12 && criteria[1]?.[0] === 'taxes_id',
      ),
    );
    assert.equal((await apply(batchPlan, connection)).ok, true);
    batchAllReads.length = 0;
    const batchReviewed = await plan(batchDesired, measured, scope);
    assert.equal(batchAllReads.filter(([model]) => model === 'ir.model.data').length, 1);
    assert.equal(batchAllReads.filter(([model, , options]) => model === 'product.template' && options.fields.includes('taxes_id')).length, 1);
    assert.equal(batchAllReads.filter(([model, , options]) => model === 'product.template' && options.context.lang === 'es_ES').length, 1);
    const hiddenBatchTax = await client.create('account.tax', { ...taxValues('Stateman batch hidden tax'), type_tax_use: 'purchase' }, context);
    await client.write('product.template', [batchProducts[11]], { taxes_id: [[4, hiddenBatchTax, 0]] }, context);
    await assert.rejects(plan(batchDesired, connection, scope), error => error.code === 'EXACT_VISIBILITY' && error.message.includes(String(hiddenBatchTax)));
    await assert.rejects(apply(batchReviewed, connection), { code: 'EXACT_VISIBILITY' });
    assert.deepEqual(
      (
        await client.searchRead(
          'product.template',
          [
            ['id', 'in', batchProducts],
            ['taxes_id', 'in', [hiddenBatchTax]],
          ],
          { fields: [], context },
        )
      ).map(row => row.id),
      // Odoo 19 applies the field's own domain to this search too, so the link stays invisible.
      versionOptions.odooMajorVersions?.includes(19) ? [] : [batchProducts[11]],
    );
    await client.write('product.template', [batchProducts[11]], { taxes_id: [[3, hiddenBatchTax, 0]] }, context);
    await client.unlink('account.tax', [hiddenBatchTax]);
    await client.write('product.template', [batchProducts[6]], { name: 'Cambio de traducción' }, { ...context, lang: 'es_ES' });
    await assert.rejects(apply(batchReviewed, connection), { code: 'STALE_PLAN' });
    assert.equal((await apply(await plan(batchDesired, connection, scope), connection)).ok, true);
    await client.write('product.template', [batchProducts[6]], { property_account_income_id: false }, inCompany(companyA));
    await assert.rejects(apply(batchReviewed, connection), { code: 'STALE_PLAN' });
    const batchFresh = await plan(batchDesired, connection, scope);
    assert.deepEqual(
      batchFresh.operations.filter(op => op.companyId).map(op => op.before),
      [{ property_account_income_id: false }],
    );
    assert.equal((await apply(batchFresh, connection)).ok, true);
    assert.equal((await apply(await plan(batchDesired, connection, scope), connection)).committed, 0);
    const preserved = await client.searchRead('product.template', [['id', 'in', batchProducts]], {
      fields: ['property_account_income_id'],
      context: inCompany(companyC),
    });
    assert.equal(preserved.length, batchProducts.length);
    assert.ok(preserved.every(row => row.property_account_income_id[0] === accountC));

    // A real separate user with company A only cannot manage B. This is not a
    // credentials probe: this disposable user's password is synthetic test data.
    const [internal] = await client.searchRead(
      'ir.model.data',
      [
        ['module', '=', 'base'],
        ['name', '=', 'group_user'],
      ],
      { fields: ['res_id'] },
    );
    const userFields = await client.call('res.users', 'fields_get', [], { attributes: ['type'] });
    await client.create('res.users', {
      name: 'Stateman restricted',
      login: 'stateman_restricted',
      password: 'stateman_disposable',
      company_id: companyA,
      company_ids: [[6, 0, [companyA]]],
      [userFields.group_ids ? 'group_ids' : 'groups_id']: [[6, 0, [internal.res_id]]],
    });
    const restricted = new OdooClient({ url, database, username: 'stateman_restricted', password: 'stateman_disposable' });
    await restricted.authenticate();
    await assert.rejects(plan(reset, createConnection(restricted, { url }), scope));
    assert.equal(await readAccount(companyB), false);
    const packageRoot = dirname(dirname(fileURLToPath(import.meta.resolve('@godoo-dev/stateman'))));
    const cliInput = join(root, 'scoped-resources.mjs'),
      cliOptions = join(root, 'scoped-options.json'),
      cliPlan = join(root, 'scoped-reviewed.json');
    writeFileSync(
      cliInput,
      `import {resource,exact,companyValues} from '@godoo-dev/stateman'; export const service=resource('product.template','stateman_scope.service',{taxes_id:exact([${taxA}]),property_account_income_id:companyValues([{company:${companyB},value:false}])}); export const account=resource('account.account','stateman_scope.standard',{tax_ids:exact([${taxA}])});`,
    );
    writeFileSync(cliOptions, JSON.stringify(scope));
    const shared = ['--connection', join(root, 'connection.mjs'), '--journal', join(root, 'scoped-recovery.json'), '--options', cliOptions];
    const cli = args => JSON.parse(execFileSync(process.execPath, [join(packageRoot, 'bin/stateman.js'), ...args], { cwd: root, encoding: 'utf8' }));
    // Release the journal lock before CLI subprocesses take ownership.
    await journal.close();
    journalOpen = false;
    const saved = cli(['plan', cliInput, ...shared, '--out', cliPlan]);
    const service = saved.operations.filter(op => op.externalId === 'stateman_scope.service');
    assert.equal(service.length, 1);
    assert.deepEqual(service[0].values.taxes_id, [
      [4, taxA, 0],
      [3, newTax, 0],
    ]);
    assert.equal(cli(['apply', cliPlan, ...shared]).ok, true);
    assert.equal(cli(['drift', cliInput, ...shared]).converged, true);
    cli(['plan', cliInput, ...shared, '--out', cliPlan]);
    assert.equal(cli(['apply', cliPlan, ...shared]).committed, 0);
    return {
      standardContext,
      standardAccountingContext: true,
      exactRelations: true,
      companyValues: true,
      planningBatches: { products: 12, fields: 2, companies: 2, reads: batchReads.length },
      companies,
      product,
      accountB,
      checks: [
        'real product taxes additive/exact/empty/new-target/stale/unlink-only/preservation/no-op',
        'income property A/B/C effective context and undeclared preservation',
        '12-record two-field company batches, contextual stale mutation, undeclared-company preservation and zero-write repeat',
        'contextual stale refusal, translation coexistence, durable created-account retry',
        'actual restricted-user refusal, explicit false and zero-write repeat',
        'installed CLI scoped authoring, saved JSON plan/apply/drift and zero-write repeat',
      ],
    };
  } finally {
    if (journalOpen) await journal.close();
  }
}
