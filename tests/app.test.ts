import { describe, expect, it } from 'vitest';
import { buildAppFixture, buildDeactivationFixture, defineOwlApp, detectOrphans } from '../src/app.js';
import type { OwlAppDefinition } from '../src/app.js';
import { computedField, lookup, parseFixture, ref, resource, serializeFixture, StateError } from '../src/index.js';
import type { Row, StateConnection } from '../src/index.js';

const decode = (datas: unknown): string => Buffer.from(String(datas), 'base64').toString('utf8');
const templates = (name: string) => `<templates xml:space="preserve"><t t-name="${name}"><div class="o_board"/></t></templates>`;
const base: OwlAppDefinition = {
  namespace: 'acme_dashboard',
  name: 'Acme Dashboard',
  assets: {
    js: [
      { name: 'main.js', content: 'registry.category("actions").add("acme_dashboard.board", Board);' },
      { name: 'board.js', content: 'export class Board extends Component {}' },
    ],
    xml: [{ name: 'board.xml', content: templates('acme_dashboard.Board') }],
    scss: [{ name: 'board.scss', content: '.o_board { display: grid; }' }],
  },
  clientActions: [{ id: 'board_action', name: 'Board', tag: 'acme_dashboard.board', target: 'current' }],
  serverActions: [{ id: 'refresh', name: 'Refresh', model: 'res.partner', code: 'records.write({"comment": "ok"})' }],
  menus: [{ id: 'board_menu', name: 'Board', action: ref('acme_dashboard.board_action'), sequence: 10 }],
};
const build = (definition: Partial<OwlAppDefinition> = {}) => buildAppFixture(defineOwlApp({ ...base, ...definition }));
const byId = (resources: { externalId: string }[]) => new Map(resources.map(r => [r.externalId, r as { externalId: string; model: string; values: Row }]));
const rejects = async (definition: Partial<OwlAppDefinition>, code: string, message?: RegExp) => {
  const error = await build(definition).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(StateError);
  expect((error as StateError).code).toBe(code);
  if (message) expect((error as StateError).message).toMatch(message);
};
const action = (code: string) => ({ serverActions: [{ id: 'refresh', name: 'Refresh', model: 'res.partner', code }] });

describe('buildAppFixture', () => {
  it('emits a round-trip valid godoo-state-fixture with fixed logical asset slots', async () => {
    const { fixture, diagnostics } = await build();
    expect(fixture).toMatchObject({ format: 'godoo-state-fixture', version: 1, namespaces: ['acme_dashboard'] });
    expect(parseFixture(serializeFixture(fixture)).resources).toEqual(fixture.resources);
    expect(diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const resources = byId(fixture.resources);
    expect([...resources.keys()].sort()).toEqual([
      'acme_dashboard.asset_js',
      'acme_dashboard.asset_js_attachment',
      'acme_dashboard.asset_scss',
      'acme_dashboard.asset_scss_attachment',
      'acme_dashboard.asset_xml',
      'acme_dashboard.asset_xml_attachment',
      'acme_dashboard.board_action',
      'acme_dashboard.board_menu',
      'acme_dashboard.refresh',
    ]);
    expect(resources.get('acme_dashboard.asset_js_attachment')).toMatchObject({
      model: 'ir.attachment',
      values: { url: '/acme_dashboard/static/src/bundle.js', type: 'binary', public: true, mimetype: 'application/javascript' },
    });
    expect(resources.get('acme_dashboard.asset_js')).toMatchObject({
      model: 'ir.asset',
      values: { bundle: 'web.assets_backend', directive: 'append', path: '/acme_dashboard/static/src/bundle.js', active: true },
      options: { dependsOn: ['acme_dashboard.asset_js_attachment'] },
    });
    expect(resources.get('acme_dashboard.asset_xml_attachment')?.values).toMatchObject({
      url: '/acme_dashboard/static/src/bundle.xml',
      mimetype: 'application/xml',
    });
    expect(resources.get('acme_dashboard.asset_scss_attachment')?.values).toMatchObject({
      url: '/acme_dashboard/static/src/bundle.scss',
      mimetype: 'text/scss',
    });
    const js = decode(resources.get('acme_dashboard.asset_js_attachment')?.values.datas);
    expect(js.indexOf('board.js')).toBeLessThan(js.indexOf('main.js'));
    expect(js).toContain('/* ---- board.js ---- */\nexport class Board');
    expect(decode(resources.get('acme_dashboard.asset_xml_attachment')?.values.datas)).toBe(
      '<templates xml:space="preserve">\n<!-- ==== board.xml ==== -->\n<t t-name="acme_dashboard.Board"><div class="o_board"/></t>\n</templates>\n',
    );
    expect(resources.get('acme_dashboard.board_action')).toMatchObject({
      model: 'ir.actions.client',
      values: { tag: 'acme_dashboard.board', target: 'current' },
    });
    expect(resources.get('acme_dashboard.board_action')?.values).not.toHaveProperty('params');
    expect(resources.get('acme_dashboard.refresh')).toMatchObject({
      model: 'ir.actions.server',
      values: { state: 'code', model_id: { __type: 'lookup', model: 'ir.model', domain: { model: 'res.partner' } } },
    });
    expect(resources.get('acme_dashboard.board_menu')?.values).toMatchObject({ action: { __type: 'resourceRef', externalId: 'acme_dashboard.board_action' } });
  });

  it('keeps slot XML IDs and URLs when source files are renamed, added or deleted', async () => {
    const slots = (fixture: { resources: { externalId: string; model: string; values: Row }[] }) =>
      fixture.resources.filter(r => r.model === 'ir.asset' || r.model === 'ir.attachment').map(r => [r.externalId, r.values.url ?? r.values.path]);
    const before = await build();
    const after = await build({
      assets: {
        js: [
          { name: 'components/board_view.js', content: 'export class Board {}' },
          { name: 'components/chart.js', content: 'export class Chart {}' },
        ],
        xml: [{ name: 'views/renamed.xml', content: templates('acme_dashboard.Board') }],
        scss: [{ name: 'theme.scss', content: '.o_board { gap: 1rem; }' }],
      },
    });
    expect(slots(after.fixture)).toEqual(slots(before.fixture));
    const datas = (f: typeof before) => byId(f.fixture.resources).get('acme_dashboard.asset_js_attachment')?.values.datas;
    expect(datas(after)).not.toEqual(datas(before));
    const again = await build();
    expect(serializeFixture(again.fixture)).toBe(serializeFixture(before.fixture));
  });

  it('changes the ir.asset name, not its identity, whenever bundle content changes', async () => {
    const asset = (f: typeof before, kind: string) => byId(f.fixture.resources).get(`acme_dashboard.asset_${kind}`)!.values;
    const before = await build();
    const edits = {
      js: { js: [{ name: 'main.js', content: 'changed();' }] },
      xml: { xml: [{ name: 'board.xml', content: templates('acme_dashboard.Other') }] },
      scss: { scss: [{ name: 'board.scss', content: '.o_board { display: flex; }' }] },
    };
    for (const [kind, change] of Object.entries(edits)) {
      const after = await build({ assets: { ...base.assets, ...change } });
      expect(asset(after, kind).name).not.toBe(asset(before, kind).name);
      expect(asset(after, kind).name).toMatch(new RegExp(`^Acme Dashboard \\(${kind} [0-9a-f]{12}\\)$`));
      expect(asset(after, kind).path).toBe(asset(before, kind).path);
      for (const other of Object.keys(edits).filter(k => k !== kind)) expect(asset(after, other).name).toBe(asset(before, other).name);
    }
  });

  it('preserves xmlns prefixes on the merged templates root and lints the merged bundle', async () => {
    const svg = (name: string, extra = '') =>
      `<templates xmlns:svg="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"${extra}><t t-name="${name}"><svg:svg><svg:use xlink:href="#a"/></svg:svg></t></templates>`;
    const { fixture } = await build({
      assets: {
        xml: [
          { name: 'a.xml', content: svg('acme_dashboard.A') },
          { name: 'b.xml', content: svg('acme_dashboard.B') },
        ],
      },
    });
    const merged = decode(byId(fixture.resources).get('acme_dashboard.asset_xml_attachment')?.values.datas);
    expect(merged.startsWith('<templates xml:space="preserve" xmlns:svg="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">\n')).toBe(
      true,
    );
    await rejects(
      {
        assets: {
          xml: [
            { name: 'a.xml', content: svg('acme_dashboard.A') },
            { name: 'b.xml', content: '<templates xmlns:svg="urn:other"><t t-name="acme_dashboard.B"/></templates>' },
          ],
        },
      },
      'APP_LINT_FAILED',
      /xmlns:svg/,
    );
  });

  it('omits slots for asset kinds without files and selects the Odoo 19 group relation', async () => {
    const groups = [lookup('res.groups', { name: 'Internal User' })];
    const { fixture } = await buildAppFixture(
      defineOwlApp({ ...base, assets: { js: base.assets!.js }, menus: [{ id: 'board_menu', name: 'Board', groups }] }),
      { odooMajor: 19 },
    );
    expect(fixture.resources.filter(r => r.model === 'ir.asset').map(r => r.externalId)).toEqual(['acme_dashboard.asset_js']);
    expect(byId(fixture.resources).get('acme_dashboard.board_menu')?.values).toHaveProperty('group_ids');
  });

  it('accepts portable extra resources including computedField()', async () => {
    const field = computedField('res.partner', 'acme_dashboard.x_score', {
      name: 'x_score',
      label: 'Score',
      type: 'json',
      store: false,
      readonly: true,
      compute: 'for record in self:\n    record["x_score"] = {"n": 1}',
      depends: ['name'],
    });
    const view = resource('ir.ui.view', 'acme_dashboard.partner_form', {
      name: 'Score',
      type: 'form',
      model: 'res.partner',
      arch_db: '<form><field name="name"/></form>',
    });
    const { fixture } = await build({ extraResources: [field, view] });
    expect(fixture.resources.map(r => r.externalId)).toContain('acme_dashboard.x_score');
  });
});

describe('compile-time primitive guard', () => {
  it('refuses ORM model class definitions', () =>
    rejects(action('class Board(models.Model):\n    _name = "x.board"'), 'APP_PRIMITIVE_FORBIDDEN', /ORM model class/));

  it('refuses transient and abstract model classes in computed fields', async () => {
    for (const base of ['TransientModel', 'AbstractModel'])
      await rejects(
        {
          extraResources: [
            resource('ir.model.fields', 'acme_dashboard.x_f', {
              name: 'x_f',
              ttype: 'json',
              store: false,
              readonly: true,
              compute: `class W(models.${base}): pass`,
            }),
          ],
        },
        'APP_PRIMITIVE_FORBIDDEN',
      );
  });

  it('refuses import statements', async () => {
    await rejects(action('import os\nos.getcwd()'), 'APP_PRIMITIVE_FORBIDDEN', /import/);
    await rejects(action('from odoo import models'), 'APP_PRIMITIVE_FORBIDDEN', /import/);
    await rejects(action('x = __import__("os")'), 'APP_PRIMITIVE_FORBIDDEN', /import/);
    await rejects(action('x = 1; import os'), 'APP_PRIMITIVE_FORBIDDEN', /import/);
    await rejects(action('if x: from os import path'), 'APP_PRIMITIVE_FORBIDDEN', /import/);
  });

  it('ignores forbidden words in comments and ordinary strings', async () => {
    const { fixture } = await build(action('# import os; cr.execute(1)\nrecords.write({"comment": "import me, models.Model"})'));
    expect(fixture.resources.map(r => r.externalId)).toContain('acme_dashboard.refresh');
  });

  it('refuses indirect cursor execution', async () => {
    await rejects(action('cur = env.cr\ncur.execute("SELECT 1")'), 'APP_PRIMITIVE_FORBIDDEN', /raw SQL/);
    await rejects(action('self.env.registry.cursor().execute ("SELECT 1")'), 'APP_PRIMITIVE_FORBIDDEN', /raw SQL/);
    await rejects(action('cur.executemany("SELECT 1", [])'), 'APP_PRIMITIVE_FORBIDDEN', /raw SQL/);
  });

  it('requires the full computedField() shape for ir.model.fields', async () => {
    const field = (values: Row) =>
      resource('ir.model.fields', 'acme_dashboard.x_f', {
        name: 'x_f',
        ttype: 'json',
        state: 'manual',
        store: false,
        readonly: true,
        compute: 'pass',
        ...values,
      });
    const { fixture } = await build({ extraResources: [field({})] });
    expect(fixture.resources.map(r => r.externalId)).toContain('acme_dashboard.x_f');
    for (const bad of [{ ttype: 'char' }, { compute: '  ' }, { store: true }, { readonly: false }, { state: 'base' }, { name: 'total' }])
      await rejects({ extraResources: [field(bad)] }, 'APP_PRIMITIVE_FORBIDDEN', /non-stored readonly/);
  });

  it('refuses stored schema', async () => {
    await rejects(
      { extraResources: [resource('ir.model', 'acme_dashboard.model_board', { model: 'x_board', name: 'Board' })] },
      'APP_PRIMITIVE_FORBIDDEN',
      /ir\.model/,
    );
    await rejects(
      {
        extraResources: [
          resource('ir.model.fields', 'acme_dashboard.x_total', { name: 'x_total', ttype: 'float', store: true, readonly: true, compute: 'pass' }),
        ],
      },
      'APP_PRIMITIVE_FORBIDDEN',
      /non-stored readonly/,
    );
  });

  it('refuses raw SQL and row locking', async () => {
    await rejects(action('env.cr.execute("UPDATE res_partner SET active = false")'), 'APP_PRIMITIVE_FORBIDDEN', /raw SQL/);
    await rejects(action('self._cr.execute("SELECT 1")'), 'APP_PRIMITIVE_FORBIDDEN', /raw SQL/);
    await rejects(action('query = "SELECT id FROM res_partner FOR UPDATE"'), 'APP_PRIMITIVE_FORBIDDEN', /FOR UPDATE/);
  });

  it('supports client action params with managed refs and passes binary schema validation', async () => {
    const schema = {
      format: 'godoo-schema-snapshot' as const,
      version: 1 as const,
      odooMajor: 18,
      capturedAt: '2026-12-13T00:00:00Z',
      schema: {
        'ir.actions.client': {
          name: { type: 'char', store: true },
          tag: { type: 'char', store: true },
          target: { type: 'selection', store: true, selection: [['current', 'Current']] as [string, string][] },
          params: { type: 'binary', store: false },
        },
      },
    };
    const app = defineOwlApp({
      ...base,
      clientActions: [
        {
          id: 'board_action',
          name: 'Board',
          tag: 'acme_dashboard.board',
          params: { dataset_action_id: ref('acme_dashboard.refresh'), mode: 'edit' },
        },
      ],
    });
    const { fixture, diagnostics } = await buildAppFixture(app, { schema });
    expect(diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    expect(byId(fixture.resources).get('acme_dashboard.board_action')?.values.params).toEqual({
      dataset_action_id: ref('acme_dashboard.refresh'),
      mode: 'edit',
    });
  });

  it('allows static SELECT ... FOR UPDATE/SHARE only when allowRowLocks is opted in', async () => {
    const lockAction = (code: string, allowRowLocks = true) => ({
      serverActions: [{ id: 'update_status', name: 'Update', model: 'res.partner', code, allowRowLocks }],
    });
    const validLocks = [
      'env.cr.execute("SELECT id FROM res_partner WHERE id = %s FOR SHARE", (rec.id,))\nenv.cr.execute("SELECT id FROM res_partner WHERE id = %s FOR UPDATE", (rec.id,))',
      'env.cr.execute(\n  "SELECT id FROM res_partner "\n  "WHERE id = %s FOR NO KEY UPDATE NOWAIT",\n  (rec.id,),\n)',
      'env.cr.execute("SELECT id FROM res_partner FOR KEY SHARE SKIP LOCKED")',
    ];
    for (const code of validLocks) {
      const { fixture } = await build(lockAction(code, true));
      expect(fixture.resources.map(r => r.externalId)).toContain('acme_dashboard.update_status');
    }

    // Still rejected when opt-in is absent or false.
    await rejects(lockAction(validLocks[0], false), 'APP_PRIMITIVE_FORBIDDEN', /FOR UPDATE|raw SQL/);

    // Even with allowRowLocks: true, reject non-lock SQL, dynamic SQL, DML/DDL, multi-statement, comments, executemany, imports.
    for (const bad of [
      'env.cr.execute("UPDATE res_partner SET active = false")',
      'env.cr.execute("DELETE FROM res_partner WHERE id = %s", (1,))',
      'env.cr.execute("SELECT id FROM res_partner WHERE id = %s", (1,))',
      'env.cr.execute("SELECT id FROM res_partner FOR UPDATE; DELETE FROM res_partner")',
      'env.cr.execute("SELECT id FROM res_partner -- comment\\n FOR UPDATE")',
      'env.cr.execute("SELECT id INTO tmp FROM res_partner FOR UPDATE")',
      'env.cr.execute(f"SELECT id FROM {tbl} FOR UPDATE")',
      'env.cr.execute("SELECT id FROM res_partner FOR UPDATE" + extra)',
      'env.cr.execute("SELECT id FROM res_partner FOR UPDATE".format(x))',
      'env.cr.execute(query_var)',
      'env.cr.executemany("SELECT id FROM res_partner WHERE id = %s FOR UPDATE", [(1,)])',
      'import os\nenv.cr.execute("SELECT id FROM res_partner FOR UPDATE")',
    ])
      await rejects(lockAction(bad, true), 'APP_PRIMITIVE_FORBIDDEN');
  });

  it('refuses non-portable models and resources outside the namespace', async () => {
    await rejects({ extraResources: [resource('res.partner', 'acme_dashboard.partner', { name: 'Acme' })] }, 'APP_PRIMITIVE_FORBIDDEN', /not a portable/);
    await rejects(
      { extraResources: [resource('ir.ui.view', 'other_app.view', { name: 'x', arch_db: '<form/>' })] },
      'APP_PRIMITIVE_FORBIDDEN',
      /outside the app namespace/,
    );
  });

  it('propagates Tier 1 QWeb and domain lint errors', async () => {
    await rejects(
      { extraResources: [resource('ir.ui.view', 'acme_dashboard.bad_view', { name: 'x', arch_db: '<form><div></form>' })] },
      'APP_LINT_FAILED',
      /XML_MALFORMED/,
    );
    await rejects(
      { extraResources: [resource('ir.filters', 'acme_dashboard.bad_filter', { name: 'x', model_id: 'res.partner', domain: "['|', ('name', '=', 'a')]" })] },
      'APP_LINT_FAILED',
      /DOMAIN_ARITY/,
    );
    await rejects({ assets: { xml: [{ name: 'broken.xml', content: '<templates><t t-name="x"><div></t></templates>' }] } }, 'APP_LINT_FAILED', /broken\.xml/);
  });

  it('runs Tier 2 safe_eval verification when requested', async () => {
    const app = defineOwlApp({ ...base, ...action('record.name = "x"') });
    const error = await buildAppFixture(app, { python: 'python3' }).catch((e: unknown) => e);
    expect((error as StateError).code).toBe('APP_SAFE_EVAL_FAILED');
    expect((error as StateError).message).toContain('SAFE_EVAL_OPCODE');
    const unchecked = await buildAppFixture(defineOwlApp(base), { safeEval: { python: 'definitely-missing-python-for-app-test' } });
    expect(unchecked.diagnostics.map(d => d.code)).toContain('SAFE_EVAL_UNCHECKED');
  });

  it('validates the declarative definition', () => {
    expect(() => defineOwlApp({ ...base, namespace: 'Acme-Dashboard' })).toThrow(/namespace/);
    expect(() => defineOwlApp({ ...base, clientActions: [{ id: 'asset_js', name: 'x', tag: 'x' }] })).toThrow(/reserved/);
    expect(() => defineOwlApp({ ...base, clientActions: [{ id: 'board_action', name: 'x', tag: 'x', params: [] as unknown as Row }] })).toThrow(/params/);
    expect(() =>
      defineOwlApp({ ...base, serverActions: [{ id: 'refresh', name: 'x', model: 'res.partner', code: 'pass', allowRowLocks: 'yes' as unknown as boolean }] }),
    ).toThrow(/allowRowLocks/);
    expect(() =>
      defineOwlApp({
        ...base,
        assets: {
          js: [
            { name: 'a.js', content: '' },
            { name: 'a.js', content: '' },
          ],
        },
      }),
    ).toThrow(/duplicate/);
  });
});

describe('buildDeactivationFixture', () => {
  it('only sets active: false on the app ir.asset slots', async () => {
    const app = defineOwlApp(base);
    const fixture = buildDeactivationFixture(app);
    expect(parseFixture(serializeFixture(fixture)).resources).toEqual(fixture.resources);
    expect(fixture.resources.map(r => [r.externalId, r.model, r.values])).toEqual([
      ['acme_dashboard.asset_js', 'ir.asset', { active: false }],
      ['acme_dashboard.asset_scss', 'ir.asset', { active: false }],
      ['acme_dashboard.asset_xml', 'ir.asset', { active: false }],
    ]);
    const built = byId((await buildAppFixture(app)).fixture.resources);
    for (const resource of fixture.resources) {
      expect(resource.options).toEqual({ onMissing: 'error' });
      expect(resource.ref).toEqual({
        __type: 'lookup',
        model: 'ir.asset',
        domain: { path: built.get(resource.externalId)?.values.path, bundle: 'web.assets_backend' },
      });
    }
  });
});

describe('detectOrphans', () => {
  const rows: Row[] = [
    { module: 'acme_dashboard', name: 'asset_js', model: 'ir.asset', res_id: 1 },
    { module: 'acme_dashboard', name: 'old_menu', model: 'ir.ui.menu', res_id: 7 },
    { module: 'acme_dashboard', name: 'old_action', model: 'ir.actions.client', res_id: 9 },
    { module: 'tax_control', name: 'foreign', model: 'ir.ui.menu', res_id: 3 },
  ];
  const connection = () => {
    const calls: unknown[][] = [];
    const deny = () => {
      throw new Error('write attempted');
    };
    const client = {
      searchRead: async (model: string, domain?: unknown[], options?: Row) => {
        calls.push([model, domain, options]);
        return rows;
      },
      call: deny,
      create: deny,
      write: deny,
      unlink: deny,
    };
    return { calls, connection: { client, identity: deny, serverInfo: deny } as unknown as StateConnection };
  };

  it('nominates orphans in the requested namespaces only, without writing', async () => {
    const { fixture } = await build();
    const { calls, connection: conn } = connection();
    const candidates = await detectOrphans(conn, fixture, { namespaces: ['acme_dashboard'] });
    expect(calls).toEqual([
      ['ir.model.data', [['module', 'in', ['acme_dashboard']]], { fields: ['module', 'name', 'model', 'res_id'], order: 'module, name' }],
    ]);
    expect(candidates).toEqual([
      { externalId: 'acme_dashboard.old_action', model: 'ir.actions.client', id: 9, action: 'delete' },
      { externalId: 'acme_dashboard.old_menu', model: 'ir.ui.menu', id: 7, action: 'archive' },
    ]);
    expect(candidates.some(c => c.externalId.startsWith('tax_control.'))).toBe(false);
  });

  it('accepts inspections, explicit actions and rejects empty or invalid namespaces', async () => {
    const { connection: conn } = connection();
    const inspection = parseFixture(serializeFixture((await build()).fixture));
    const candidates = await detectOrphans(conn, inspection, { namespaces: ['acme_dashboard'], action: 'delete' });
    expect(candidates.map(c => c.action)).toEqual(['delete', 'delete']);
    await expect(detectOrphans(conn, inspection, { namespaces: [] })).rejects.toThrow(/namespaces/);
    await expect(detectOrphans(conn, inspection, { namespaces: ['bad.ns'] })).rejects.toThrow(/namespaces/);
  });
});
