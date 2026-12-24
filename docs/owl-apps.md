# Install-free Owl apps

`@godoo-dev/stateman/app` builds an Owl + Actions app that needs no addon
installation. It compiles a declarative definition into a portable
`godoo-state-fixture` v1, which ordinary `plan`, `apply` and `drift` deploy like any
other fixture. Building is offline: it never reads Odoo.

```ts
import { defineOwlApp, buildAppFixture, buildDeactivationFixture, detectOrphans } from '@godoo-dev/stateman/app';
import { ref, serializeFixture } from '@godoo-dev/stateman';

const app = defineOwlApp({
  namespace: 'acme_dashboard',
  name: 'Acme Dashboard',
  assets: {
    js: [{ name: 'board.js', content: boardJs }],
    xml: [{ name: 'board.xml', content: boardTemplates }],
    scss: [{ name: 'board.scss', content: boardScss }],
  },
  clientActions: [{ id: 'board_action', name: 'Board', tag: 'acme_dashboard.board' }],
  serverActions: [{ id: 'refresh', name: 'Refresh', model: 'res.partner', code: 'records.write({"comment": "ok"})' }],
  menus: [{ id: 'board_menu', name: 'Board', action: ref('acme_dashboard.board_action'), sequence: 10 }],
});

const { fixture, diagnostics } = await buildAppFixture(app, { python: 'python3' });
await writeFile('acme_dashboard.fixture.json', serializeFixture(fixture));
await writeFile('acme_dashboard.rollback.json', serializeFixture(buildDeactivationFixture(app)));
```

## API

```ts
defineOwlApp(definition: OwlAppDefinition): OwlApp
buildAppFixture(app, { schema?, safeEval?, python?, odooMajor?: 18 | 19 }): Promise<{ fixture: StateFixture; diagnostics: LintDiagnostic[] }>
buildDeactivationFixture(app): StateFixture
detectOrphans(connection, inspectionOrFixture, { namespaces, action? }): Promise<OrphanCandidate[]>
```

`OwlAppDefinition` fields:

- `namespace`: the XML-ID module prefix, matching `/^[a-z][a-z0-9_]*$/`. It must not
  be the technical name of an installed addon.
- `name`: display title. `bundle`: the asset bundle, default `web.assets_backend`.
- `assets`: `{ js?, xml?, scss? }`, each a list of `{ name, content }`. SCSS slots
  also accept plain CSS. Each XML file must be a single `<templates>` document
  without an XML declaration.
- `clientActions`: `{ id, name, tag, target?, params? }` as `ir.actions.client`.
  `params` is a plain JSON-serializable object and may include `ref(...)` or
  `lookup(...)` values (for example server-action IDs).
- `serverActions`: `{ id, name, model, code, groups?, allowRowLocks? }` as
  `state: 'code'` `ir.actions.server`. A string `model` resolves through an
  `ir.model` lookup. Set `allowRowLocks: true` on a specific action to opt in to
  static `SELECT ... FOR UPDATE` / `FOR SHARE` row-locking `.execute()` calls.
- `menus`: `{ id, name, action?, parent?, sequence?, groups? }` as `ir.ui.menu`.
- `extraResources`: further portable `ResourceDefinition`s (see below).

<!-- atlas: base/group-membership-fields -->

Every `id` becomes `<namespace>.<id>`. The `asset_<kind>` and
`asset_<kind>_attachment` IDs are reserved. `groups` are written to `groups_id`, or
to `group_ids` with `odooMajor: 19`. Group lists are additive: removing a group from
the definition does not revoke access that already exists, unless the plan uses
`exact()` for that field.

## Package and build boundary

Keep each app in its own package, which can live in a monorepo. The app package
owns its UI, unit and behavioral tests and its build. Its only deployable output is
the fixture JSON (plus the rollback fixture). Environment configuration stays a
separate Stateman input that is checked for drift; it does not import app source.
A typical layout:

```
apps/acme-dashboard/
  src/            Owl components, templates, styles
  tests/          component and /web smoke tests
  build.ts        defineOwlApp + buildAppFixture, writes dist/*.fixture.json
environments/
  production/     drift-only Stateman configuration
```

Bundle JavaScript with your own toolchain first if the sources import each other:
the JS slot concatenates files into one asset, so import bindings must not collide.

## Allowed primitives and the compile-time cutoff

An app may only declare these models: `ir.asset`, URL `ir.attachment`,
`ir.actions.client`, `ir.actions.server` (`state: 'code'`), `ir.ui.view`,
`ir.ui.menu`, `ir.actions.act_window`, `ir.filters`, `ir.rule` and non-stored readonly
`ir.model.fields` from `computedField()` (state `manual`, `x_` name, `ttype: 'json'`,
`store: false`, `readonly: true` and a non-empty `compute`). Anything that needs a module is refused
with `APP_PRIMITIVE_FORBIDDEN` before any fixture is produced:

- `ir.model` (new models) and stored or writable `ir.model.fields`;
- any other model, or a resource outside the app namespace;
- server-action `code` or compute bodies that define `models.Model`,
  `models.TransientModel` or `models.AbstractModel` classes, use the `import` or
  `from` keyword anywhere (including after `;`) or `__import__`, call any
  `.execute(` or `.executemany(`, or contain a string with `FOR UPDATE`/`FOR SHARE`.
  On a server action with `allowRowLocks: true`, static read-only
  `SELECT ... FOR [NO KEY | KEY] UPDATE|SHARE` `.execute()` calls (no dynamic
  SQL, comments, semicolons, DML/DDL or `.executemany()`) are permitted.

The checks scan Python tokens, skipping comments, and are deliberately
conservative: any `from` keyword (even `yield from`) is refused. After the guard, `buildAppFixture` runs Tier 1 `lintInspection` (with
`schema` when given) and well-formedness and QWeb checks on each XML source and on
the merged XML bundle; any error fails with `APP_LINT_FAILED`. With `safeEval` or `python`, Tier 2
`lintSafeEval` also runs and errors fail with `APP_SAFE_EVAL_FAILED`. Warnings and
info, including `SAFE_EVAL_UNCHECKED`, are returned in `diagnostics`.

## Fixed logical asset slots

Each asset kind with at least one file becomes exactly one URL `ir.attachment` and
one `ir.asset`:

| Kind | Attachment XML ID | Asset XML ID | URL and `path` | Mimetype |
| --- | --- | --- | --- | --- |
| js | `<ns>.asset_js_attachment` | `<ns>.asset_js` | `/<ns>/static/src/bundle.js` | `application/javascript` |
| xml | `<ns>.asset_xml_attachment` | `<ns>.asset_xml` | `/<ns>/static/src/bundle.xml` | `application/xml` |
| scss | `<ns>.asset_scss_attachment` | `<ns>.asset_scss` | `/<ns>/static/src/bundle.scss` | `text/scss` |

<!-- atlas: base/asset-bundle-refresh -->

Files are sorted by name and each is preceded by a boundary comment, so the same
sources always produce the same bytes. XML files are merged into one
`<templates>` root, which keeps every `xmlns:*` declaration from the sources
(conflicting bindings of one prefix fail with `APP_LINT_FAILED`). Assets use
`directive: 'append'` and depend on their attachment. Because the identities and
URLs never depend on file names, renaming, adding or deleting source files updates
the slot in place on the next apply. The `ir.asset` name carries a short hash of
the bundle bytes (`<name> (js 0123456789ab)`), so it changes whenever the content
does and Odoo refreshes its cached bundles.

## Upgrades and orphans

Removing a whole kind, an action or a menu from the definition leaves its record in
Odoo: Stateman never deletes implicitly. `detectOrphans` finds those records
read-only. It reads `ir.model.data` only for `[['module', 'in', namespaces]]`,
compares the observed XML IDs with the desired resources in those namespaces and
returns candidates sorted by XML ID. Rows of any other module are never nominated.
Models with an `active` flag (`ir.asset`, `ir.ui.view`, `ir.ui.menu`, `ir.rule`,
`ir.filters`) are proposed for `archive`, others for `delete`; pass `action` to
choose one for all.

```ts
const candidates = await detectOrphans(connection, fixture, { namespaces: ['acme_dashboard'] });
// Review the candidates, then plan with exactly the ones you accept:
const reviewed = await plan(parseFixture(json), connection, {
  owned: accepted.map(({ externalId, model, id }) => ({ externalId, model, id })),
  removals: accepted,
});
```

Planning still revalidates each removal: the XML ID binding, the absence of
foreign aliases and, for archive, the `active` field. Field removals are refused by
the planner; an orphaned computed field stays until it is removed by hand.

## Safe rollback

<!-- atlas: base/asset-bundle-refresh -->

`buildDeactivationFixture(app)` returns a fixture with only the app's `ir.asset`
slots, each with just `active: false`, bound by XML ID with an adoption lookup on
`path` and `bundle` and `onMissing: 'error'`. It never creates a missing slot. If a bundle breaks `/web`,
plan and apply this fixture over RPC: the assets leave the bundle and the
backend loads again, without touching actions, menus or attachments. Apply the
normal fixture again to reactivate.

## Smoke-check `/web` before publishing

Treat a fixture as publishable only after `/web` loads cleanly with it:

1. Start a disposable Odoo of the target major in a container (for example with
   Testcontainers) and apply the fixture with `plan` and `apply`.
2. Open `/web` with Playwright, log in and wait for the web client to finish
   loading.
3. Fail on any `console` error, any `pageerror`, any failed asset request and any
   asset bundle error notification.
4. Open the client action (`/odoo/action-<namespace>.<id>` or through the menu) and
   assert the main component renders.
5. Apply the deactivation fixture and confirm `/web` still loads, so the rollback
   is known to work.

## Measuring `computedField()` cost

A non-stored compute runs on every read of the field, for every record in the
batch. Before shipping one, the implementing agent must measure it:

- Use representative record volumes (list views at their page size, exports,
  and the largest realistic batch) in a disposable container or the target.
- Measure RPC latency for `web_search_read`/`read` with and without the field.
- Count SQL queries per batch, for example with Odoo's `--log-level=debug_sql` or
  a query counter, and confirm the count does not grow with the record count.
- Avoid per-record searches, `browse` calls or reads inside the loop over `self`;
  prefetch with one `search_read` or `read_group` for the whole batch and map the
  results.
- Keep `depends` to fields the compute really reads, and re-measure after each
  change to the compute body.
- Record the numbers with the change for review; if the cost grows with volume,
  use a stored field in a real module instead.
