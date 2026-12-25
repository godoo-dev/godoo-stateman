# godoo-stateman

Compose desired Odoo configuration in TypeScript, review a deterministic plan,
apply it with explicit recovery storage, and check fresh drift. The package
`@godoo-dev/stateman` targets Node 24+ and Odoo 18. The [v0.1.0 release](https://github.com/godoo-dev/godoo-stateman/releases/tag/v0.1.0)
was published on 25 October 2026; its release record reports verified npm bytes
and installed API/CLI consumers. This is historical release evidence, not a fresh
registry or application acceptance check.

The current acceptance target is installed API/CLI behavior against sanitized
disposable Odoo 18. Native checks below distinguish offline simulation, installed
artifacts and disposable integration. Application migration, custom addons, business
workflows and deployed-instance acceptance remain with each application owner.

## Install and develop

```sh
npm ci --ignore-scripts
npm run lint
npm run format:check
npm run typecheck
npm test
npm run build
npm pack --pack-destination /absolute/path/to/artifacts
```

Install that tarball in a separate Node 24 ESM project:

```sh
npm install /absolute/path/to/artifacts/godoo-dev-stateman-0.2.0.tgz
```

The 0.2.0 candidate adopts published client 0.8.0 and introspection 0.2.4 in
both runtime ranges and the resolved lock. Testcontainers is an optional application
test supplier, not a Stateman dependency. The addon-inspection seam requires a
structural adapter from the selected supplier. No sibling source import is required.
Public npm distribution retains LGPL-3.0-only, source attribution and corresponding
TypeScript source in the archive. See [release preparation](docs/releasing.md).

For the complete local delivery, install the supplied client, introspection,
Stateman and testcontainers tarballs as direct `file:` dependencies. Retain the
provided package lock and verify `npm ls --all`. For candidate qualification, prevent registry ranges from introducing nested
older clients:

```json
{
  "overrides": {
    "@godoo-dev/client": "$@godoo-dev/client",
    "@godoo-dev/introspection": "$@godoo-dev/introspection"
  }
}
```

Use the delivery's exact artifact manifest and fresh-install recipe. Candidate versions and hashes identify tested bytes; they do not claim registry
publication.

## Author and inspect offline

Only load trusted modules: TS/ESM and imported helpers execute with ordinary Node
filesystem, process and network privileges. The loader is not a sandbox. It collects
exported resources and arrays without calling exported helper functions.

```ts
import { children, resource } from '@godoo-dev/stateman';

export const project = resource('project.project', 'example.project', {
  name: 'Example',
  type_ids: children('project.task.type', 'project_ids', [
    resource('project.task.type', 'ready', { name: 'Ready', sequence: 1 }),
    resource('project.task.type', 'done', { name: 'Done', sequence: 2 }),
  ]),
});
```

```sh
npx stateman load resources/project.ts
npx stateman inspect resources
```

Both print offline inspection JSON without a connection. `loadResources(path)` is
the API equivalent; `inspectResources(definitions)` renders in-memory definitions.
Discovery supports `.ts`, `.mts`, `.js` and `.mjs`, skips hidden/build/vendor folders,
and visits files and exports in sorted order. Re-exports of the same object are
deduplicated within each evaluation. Separate definitions claiming the same XML ID
fail. Local child IDs become `example.project.ready`; qualified IDs stay intact.
Shared references to the same declared child retain that canonical identity.

`md`, `mdFile`, `html` and `withCss` retain the predecessor content behavior.
`mdFile` strips leading YAML frontmatter unless `stripFrontmatter: false`. Relative
content paths use the input directory or `--content-root`; use module-relative
absolute paths for content in nested modules. Rendering is not HTML sanitization.
`translated` supports scalar string fields through contextual writes and fresh
language reads. Plans restore affected defaults after translation writes, using
the caller's base context; choose it explicitly (for example `{ lang: false }`).
See [translation write ordering](docs/index.md#translation-write-ordering).
Separate language records are ordinary resources. Python assembly
is an ordinary helper producing a string; Stateman never executes that Python.
[Computed fields and MIS Builder](docs/computed-fields-mis.md) use the same
resource graph and plan/apply/drift, including explicit multi-company report scope.
HTML fields use bounded Odoo storage comparison, including translations;
`equivalentHtml` exposes the same rules for read assertions. Authored strings,
text whitespace and exact stale-plan observations remain intact. See
[HTML storage convergence](docs/index.md#html-storage-convergence) for its limits.

## Plan, apply and inspect fresh drift

A `StateConnection` deliberately binds a client to its current URL/database/user.
It supplies `identity()` and read-only `serverInfo()`, plus `inspectAddons()` when
addon requirements are requested. `createConnection` can wrap an already authenticated
direct `OdooClient`; pass that client's URL explicitly. It never authenticates or
changes safety settings. A connection module owns its own credential/authentication
procedure; Stateman does not choose an environment or load credential files.

```ts
import {
  apply, createConnection, drift, openRecoveryJournal, plan,
} from '@godoo-dev/stateman';

// client has already been explicitly selected and authenticated by your application.
const connection = createConnection(client, { url: selectedUrl });
const journal = await openRecoveryJournal('/absolute/private/path/recovery.json');
try {
  const reviewed = await plan('./resources', connection, { recovery: journal.receipts });
  // Review or save this concrete plan before requesting writes.
  const result = await apply(reviewed, connection, { journal });
  if (!result.ok) throw new Error('Inspect result.results, result.recovery and result.drift');
  const fresh = await drift('./resources', connection, { recovery: journal.receipts });
  console.log(fresh.converged);
} finally {
  await journal.close();
}
```

The example assumes an existing private directory and an explicitly selected client;
it is not a live deployment instruction. See the [API guide](docs/index.md) for
adoption, prerequisites, ownership and recovery details.

The CLI consumes the same API. `connection.ts` must export a `StateConnection` as
`default` or `connection`. Keep it outside a directory being scanned for resources.
`options.json` contains `PlanOptions`, such as required addons and selected XML IDs.

```sh
npx stateman plan resources --connection connection.ts --journal recovery.json --options options.json --out reviewed.json
npx stateman apply reviewed.json --connection connection.ts --journal recovery.json
npx stateman drift resources --connection connection.ts --journal recovery.json
```

`plan` exits 0 when it produces a plan. `drift` exits 0 for convergence or 2 for
changes. Errors and incomplete/failed apply exit 1. Apply reads the saved rendered
input, not newly evaluated authoring files, and rejects changes to its digest,
target (URL and database) or observed state before writes. Changed source requires a new plan.
Journal changes also require re-planning with `--journal`. Initial validation is not
a transaction or a concurrent-writer lock. Keep an environment under one operator.

TypeScript apply sends a record and its ready relation edits in one Odoo
`web_save`. A rejected line rolls back that save. Earlier documents can remain
committed. See [apply and failure handling](docs/index.md#apply-and-failure-handling)
for the boundaries between saves. The [Python reference](docs/python-reference.md)
also saves each document through `godoo-client==0.6.2`.

### Policy gate, lint and review reports

`--policy policy.ts` adds a pre-connection gate to `plan`, `drift` and saved-plan
`apply`. The module exports a `PolicyFn` as `default` or `policy`; it is loaded and
trusted exactly like `--connection`. It receives a detached copy of the rendered
input and options (including `--journal` recovery receipts) and, for `apply`, the
saved plan after its kind, version, digest and journal receipts are verified. It
runs before the connection module is loaded. A denial (`POLICY_DENIED`), a decision
without a boolean `allowed` (`POLICY_INVALID`) or a thrown error stops the command;
apply releases its journal lock. An allowed apply still revalidates live state.

```sh
npx stateman lint resources --schema schema.json
```

`lint` runs offline without a connection, prints JSON diagnostics and exits 1 when
any diagnostic is an error. It checks Odoo domains (`ir.rule`, window actions,
filters, MIS queries), MIS expressions and QWeb view architecture with XPath
inheritance specs. Nothing is evaluated and no DTD or external entity is resolved.
`--schema` adds field-value checks against a `SchemaSnapshot` captured from a
reviewed plan; models or fields absent from the snapshot are reported as
unobserved, not as violations. `@godoo-dev/stateman/lint` exposes the same checks,
and `@godoo-dev/stateman/report` renders reviewed plans as Markdown or HTML and
diffs two inspections. See the [API guide](docs/index.md#policy-lint-and-reports).

```sh
npx stateman lint resources --python python3 --odoo-major 19
```

`--python <executable>` opts in to checking the Python in `ir.actions.server.code`
and `ir.model.fields.compute` against Odoo's `safe_eval` opcode allowlist and
forbidden names. A bundled, dependency-free verifier only compiles and disassembles
the code with that interpreter; it never runs it. Use an interpreter matching your
Odoo server, because bytecode differs between CPython versions. `--odoo-major`
accepts `18` (default) or `19`. If the interpreter is missing, times out or fails,
each snippet gets a `SAFE_EVAL_UNCHECKED` warning rather than passing silently.

Behavior change: live planning now validates field values more strictly. It rejects
writes to non-stored readonly fields (`READONLY_FIELD`), selection values outside the
observed keys or without selection metadata (`INVALID_SELECTION`), and values whose
shape does not fit the field type (`INVALID_FIELD_TYPE`) before any write is planned.
Stored readonly fields remain allowed, although
[Odoo may not keep the value](docs/index.md#field-value-validation).

### Install-free Owl apps

`@godoo-dev/stateman/app` builds Owl + Actions apps that need no addon install.
`defineOwlApp` and `buildAppFixture` emit a `godoo-state-fixture` v1 with one
fixed `ir.attachment` + `ir.asset` slot per asset kind, refuse primitives that
need a module (`ir.model`, stored fields, ORM classes, imports, raw SQL) and run
lint. `buildDeactivationFixture` gives an asset-only rollback and `detectOrphans`
nominates stale XML IDs in your namespaces for reviewed removal. See the
[Owl app guide](docs/owl-apps.md).

## Policies that affect writes

- `_ref: lookup(model, criteria)` explicitly permits adoption/configuration. Zero
  matches default to an error; pass fourth-argument `{ onMissing: 'create' }` to
  permit creation. Field lookups always require exactly one visible match.
- `ref('example.other')` refers to another managed resource. A fourth-argument
  `{ dependsOn: ['example.action'] }` declares opaque dependencies such as Python
  `env.ref()` calls. Stateman does not infer Python dependencies. A selection includes
  managed closure; missing definitions or unsupported cycles fail before writes.
- Nested M2O, declared child/inverse, same-model, list and recursive JSON references
  resolve to committed IDs. X2many lists are additive. Opt into owned M2M
  membership with `exact([...])`; its visibility audit requires an explicit complete
  authorized-company context. Reviewed unlinks remove only those relations.
- Odoo Reference fields such as `ir.ui.menu.action` use the same `ref()` syntax
  and resolve to `model,id`, including targets created in the same apply.
  See [Reference fields](docs/index.md#reference-fields) for validation and clearing.
- `companyValues([{ company: lookup('res.company', { name: 'Company A' }), value }])`
  manages effective values of a company-dependent field on one resource identity.
  Omitted companies stay unmanaged. See the [scoped-value contracts](docs/index.md#exact-relation-sets-and-company-dependent-values).
- Legacy `removeUnmanaged` is ignored with a diagnostic; model-wide orphan policies
  are rejected. Enumerate M2M unlink IDs, or record removals plus an exact ownership
  allowlist. Other XML-ID aliases protect a record from archive/delete. Adoption
  and relation membership do not grant destructive ownership.
- Models and desired fields are checked read-only. Access-denied metadata is unknown,
  not absent. Required addons need the generic inspection adapter and a complete
  installed dependency report. Plans install nothing and call no server action.
- Managed crons are created inactive. Relevant existing active crons pause during
  changes, and activation follows successful mutations and a fresh readiness plan.
- Apply returns committed/failed/skipped results and re-reads actual state even after
  partial failure. `ok` requires a fresh empty plan. There is no whole-run rollback.

## Recovery and supported scope

Retain the recovery journal across runs and crashes. Before create, apply saves a
`pending` receipt; after the returned record ID, it saves `record-created` **before**
writing the XML ID; after identity registration it saves `complete`. The file helper
uses an exclusive lock, atomic replacement and filesystem synchronization. A stale
lock needs investigation. Other stores must make `save` durable before resolving.

Pass retained receipts into the next plan. A known created ID is adopted rather
than created again. A pending receipt without an ID blocks automatic retry: inspect
the uncertain RPC outcome, supply the verified ID or deliberately retire the receipt
only after establishing that no record was created. Losing/omitting the journal
forfeits this protection. A save failure stops further writes and returns the known
receipt so it can be retained manually. Whole-run RPC rollback is not available.

The selected replacement for legacy snapshot helpers is [bounded rendered offline
fixtures and explicit seeding](docs/fixtures.md). `createFixture`, `serializeFixture`
and `parseFixture` preserve symbolic desired state; `seedFixture` uses the same
plan/apply/recovery engine and returns fresh target bindings. The CLI's `--fixture`
flag accepts bounded JSON for load/inspect/plan/drift. Broad live clone/export/import
is outside this path.

[Explicit addon stages](docs/modules.md) use `planModules`/`applyModules` with the
published client lifecycle API. Review the addon preview, apply only the selected
install/upgrade requests, invalidate introspection and make a fresh resource plan.
Record planning does not install addons. Testcontainers remains independent: call
Stateman seeding after the chosen disposable environment is ready.

## Source and product direction

The DSL, offline loader/content and useful engine ideas derive from Marc Fargas's
[odoo-state-manager](https://github.com/marcfargas/odoo-toolbox/tree/01512004814df8887a457e5ed9d6c5769fe3b730).
The resource scheduler, policies and recovery replace unsafe predecessor behavior.
See [NOTICE.md](NOTICE.md), [LICENSE](LICENSE) and [COPYING](COPYING); corresponding
TypeScript source ships in the tarball. Python source/tests/packaging are preserved
as an incomplete prior implementation; see the [Python reference](docs/python-reference.md).
This is not a commitment to maintain parallel implementations.

The [developer API guide](docs/index.md) describes the local core. The
[product contract and direction](docs/stateman.md) belong to this repository.
The [organization README](https://github.com/godoo-dev/.github/blob/main/profile/README.md)
provides optional family orientation; ordinary use requires no online profile
fetch. Source, offline tests, package publication,
disposable Odoo verification and consumer acceptance are distinct evidence.

## Required checks

`npm run check` lints (ESLint with typescript-eslint and a blocking complexity limit
of 20), checks Prettier formatting, type-checks all TypeScript source/tests, runs
maintained regressions and builds. `npm run format` applies the formatting. Create a fresh external directory, set `GODOO_ARTIFACT_DIR` to it, then run
`npm run check:package` followed by `npm run check:odoo18`. CI runs
`npm run check:ci` instead of the first two: the same source checks and package
check in one job, building once through `npm pack`. It expects a clean checkout
and fails if the tree is dirty afterwards. The package caller
retains the exact tarball/manifest and verifies it in an isolated consumer; the
Docker caller consumes those same bytes with owned Odoo18/Postgres15 resources,
synthetic base-addon records and cron scheduling disabled. It records observed
version/image identity and confirms all five owned resources are absent at cleanup.

For an unreleased supplier trial, the `GODOO_SUPPLIER_MANIFEST` option
selects a sealed TS candidate manifest for both package and Odoo callers. They
verify all three tarball hashes, install them directly with both dependency
overrides and retain their source/artifact identities separately from the registry
baseline. This is installed qualification, not publication.

The optional19 check requires explicit `GODOO_ENABLE_ODOO19=1` and retained18 proof
for the exact same candidate. It is not part of ordinary18 qualification. The CI
`required` aggregate fails if mandatory checks are skipped/cancelled/failed. Remote
protection and hosted execution remain separate evidence. Python publication and
docs deployment workflows are retired. npm publication is an explicit manual
operation; see [release preparation](docs/releasing.md).

## Reports and changes

Maintainers publish changes to `main` as commits from the development hub this
project is developed from. Their procedures are not part of this repository.

Report bugs and requests in this repository's
[issues](https://github.com/godoo-dev/godoo-stateman/issues). Pull requests
are not accepted; only collaborators can open them, and one opened here is
closed automatically.

## Semantic navigation

`npm ci` installs `typescript-language-server` as a dev dependency.

- **Claude Code:** `.claude/settings.json` enables the official
  `typescript-lsp@claude-plugins-official` plugin. Install it once with
  `claude plugin install typescript-lsp@claude-plugins-official --scope project`.
  The plugin starts `typescript-language-server` from `PATH`, so launch Claude
  Code with the project's binaries on it, for example `npm exec -- claude`.
- **Codex:** `.codex/config.toml` registers Serena 2.1.0 through `uvx`, using the
  committed `.serena/project.yml` (TypeScript); Codex loads it once the project is
  trusted. Check it with
  `uvx --from serena-agent==2.1.0 serena project health-check .`.
