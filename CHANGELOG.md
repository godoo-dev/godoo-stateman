# Changelog

## Unreleased

- Upgrade `juice` from `^11.1.1` to `^12.4.0`, removing the `cheerio`/`parse5`
  transitive chain and clearing production dependency advisories in `css-what`
  (`GHSA-4x64-245j-54h4`), `domutils` (`GHSA-42h4-gpjh-8xhf`) and `parse5`
  (`GHSA-wp8c-jm64-5g84`). Node 24+ requirements and the public API are
  unchanged.

## 0.6.0

- **Breaking** — Resource planning, apply, drift and fixture seeding are stateless.
  Remove `--journal`, `PlanOptions.recovery`, `ApplyOptions.journal` and
  `SeedOptions.journal`. The package no longer exports `RecoveryReceipt`,
  `RecoveryJournal`, `openRecoveryJournal` or `readRecoveryJournal`.
  Inspect `ApplyResult.results` instead of `ApplyResult.recovery`.
- **Breaking** — The CLI rejects `--journal` as an unknown option. Remove
  `recovery` and `journal` keys from JSON plan options. They cause
  `INVALID_OPTIONS` on input or `INVALID_PLAN` in a saved plan. Retire handlers
  for `RECOVERY_*`, `INVALID_JOURNAL`, `JOURNAL_CHANGED` and `PATH_COLLISION`.
- **Breaking** — Regenerate resource plans in version 3. Apply rejects earlier
  plans offline. Planner ordering is independent of the process locale.
  Addon plans stay at version 2 and fixtures at version 1.
- Investigate unresolved creates before retiring old journals. A create can
  commit before XML-ID registration. A blind retry can duplicate the record.
  Check Odoo and use an explicit lookup to adopt a verified unbound record.

## 0.5.1

- Classify `@godoo-dev/client` RPC errors reliably across `tsx` module namespaces
  and duplicate package copies, so CLI `apply` transitions definite create
  refusals to `state: 'refused'` and CLI `plan` translates `OdooAccessError` and
  missing-model `builtins.KeyError` into `METADATA_INACCESSIBLE` and
  `MODEL_MISSING` while keeping transport, protocol, rate-limit, proxy,
  operational and unrecognized errors fail-closed.

## 0.5.0

- `apply()` now verifies that the target (`url` and `database`) of its internal
  cron-activation readiness plan and final drift plan still matches the reviewed
  plan's target, failing with `TARGET_CHANGED` when it differs even when no
  recovery receipts are present.
- A definite Odoo application refusal during record creation
  (`OdooValidationError`, `OdooAccessError`, `OdooMissingError`,
  `OdooAuthError`, or an `OdooRpcError` with code `'200'` (Odoo 18) or `'0'`
  (Odoo 19) and an allowlisted
  Odoo/PostgreSQL constraint exception in `data.name`) now transitions the
  recovery receipt from `pending` to `refused` so subsequent `plan` and `apply`
  runs are not blocked by `RECOVERY_REQUIRED`. Ambiguous transport, timeout,
  protocol, unclassified/operational/generic Python RPC and post-create failures
  keep fail-closed `pending` / `record-created` recovery.
- **Breaking:** plans and recovery receipts target a server `url` and `database`.
  The authenticated user's `uid` is no longer part of the target, so it is not
  compared between plan and apply or during apply. `Plan.target`,
  `ModulePlan.target` and `RecoveryReceipt.target` are the new `PlanTarget`
  (`{ url, database }`), `Observation.kind` adds `'user'`, and review reports no
  longer print a uid.
- **Breaking:** plan format `version` is 2. `apply` and `applyModules` refuse a
  plan or addon preview saved by 0.4.3 or earlier with `INVALID_PLAN` or
  `INVALID_MODULE_PLAN`; make it again. Recovery journals keep working.
- `exact()` accepts `account.account.tax_ids` on Odoo 19, whose standard field
  declares a different display context from Odoo 18. Planning refused it with
  `EXACT_VISIBILITY`. Each version accepts only its own standard context.
- **Behavior change on Odoo 19:** `exact()` refuses a field with `EXACT_VISIBILITY`
  when visible targets in the company scope that are not already in the set fall
  outside a domain the server applies, because Odoo 19 never shows whether they
  are linked. Planning could report such a set as converged while hidden links
  remained. This includes `product.template.taxes_id` when the scope has visible
  purchase taxes. It also refuses unseen targets when the field description
  joins several domains, because the server may apply one of them.
  Odoo 18 is unchanged.
- **Behavior change on Odoo 19:** `exact()` also checks target-model records
  created in the same plan against the field's domain, refusing with
  `EXACT_VISIBILITY` before writing when a same-plan target cannot be proven to
  match a server-applied domain (only core `product.template.taxes_id` ->
  `account.tax` with `[['type_tax_use', '=', 'sale']]` and authored
  `type_tax_use: 'sale'` is proven locally; other server-applied domains fail
  closed), or when domain metadata is missing or joins domains without an empty
  or always-true suffix. Odoo 18 is unchanged.
- Planning uses up to half less CPU time on catalogs that repeat the same lookups
  for many records, fields and companies. Plans, digests and RPC calls are unchanged.

## 0.4.3

- `equivalentHtml` and planning accept both forms in which Odoo 18 stores an empty
  list item: `<li/>`, and `<li>` without its closing tag. An authored `<li></li>`
  directly followed by the next list tag no longer causes the same update in every
  plan.
- `checkSanitization` warns about event handler attributes even when
  `sanitize_attributes` is false, because Odoo 18 removes them anyway, and no longer
  mistakes text or URLs such as `/?online=1` for one. It no longer
  warns about form controls or conditional comments based on `fields_get`, which
  does not report whether a field removes them. Set `sanitize_form` or
  `sanitize_conditional_comments` to `true` in the field attributes to get those
  warnings.

## 0.4.2

- Require `@godoo-dev/client` `0.11.2` and `@godoo-dev/introspection` `0.4.2`
  exactly. The Python reference requires `godoo-client`, `godoo-introspection`
  and, for development, `godoo-testcontainers` `0.6.2`.
- Planning and lint reject a string for `ir.actions.client.params` with
  `INVALID_FIELD_TYPE`. Odoo 18 evaluates the stored text as Python, so JSON text
  containing `true` or `null` made every later read of `params` fail. Pass a plain
  object instead of JSON text.
- `equivalentHtml` and planning accept both forms in which Odoo 18 stores empty
  `div`, `p`, `span` and `td` elements (`<div></div>` and `<div/>`), a `<br />`
  stored without its space, and an unfinished final paragraph completed as
  `<p style="..."></p>`. These no longer cause the same update in every plan.
- Correct the guide: the stored HTML form depends on the field, and Odoo does not
  keep every value written to a stored readonly field.

## 0.4.1

- Update `@godoo-dev/introspection` to `^0.4.0`.
- Link planning and validation rules to the Atlas entries that document the
  underlying Odoo behavior.

## 0.4.0

- TypeScript apply saves each record with its ready relation commands in one
  `web_save`. A failed line rolls back that save. Earlier documents may remain
  committed. Regenerate affected plans before applying them.
- Use `@godoo-dev/client` `^0.11.0` and `@godoo-dev/introspection` `^0.3.2`.
- The Python reference now requires `godoo-client>=0.5.0`. Apply saves each
  record with its relation commands in one `web_save`. A failed command
  rolls back that save. Earlier documents can remain committed.

## 0.3.1

- Support `params` (plain JSON objects, including `ref()`/`lookup()` values) on
  `ir.actions.client` in live planning, offline schema lint, and
  `@godoo-dev/stateman/app` (`OwlAppClientAction.params`).
- Add per-action `allowRowLocks: true` opt-in on `OwlAppServerAction` to permit
  static read-only `SELECT ... FOR UPDATE` / `FOR SHARE` `.execute()` calls while
  keeping the default strict cutoff and continuing to reject dynamic SQL,
  DML/DDL, multi-statement queries, and `.executemany()`.
- Bump runtime dependency ranges to `@godoo-dev/client` `^0.10.0` and
  `@godoo-dev/introspection` `^0.3.1`.

## 0.3.0

- Add `@godoo-dev/stateman/app` for install-free Owl + Actions apps:
  `defineOwlApp` and `buildAppFixture` emit a `godoo-state-fixture` v1 with fixed
  logical `ir.attachment` + `ir.asset` slots per asset kind (JS, XML, SCSS), so
  renaming source files never orphans records. Builds refuse `ir.model`, stored
  fields, non-portable models, ORM model classes, imports and raw SQL or row
  locking (`APP_PRIMITIVE_FORBIDDEN`) and fail on lint (`APP_LINT_FAILED`) or
  optional `safe_eval` errors (`APP_SAFE_EVAL_FAILED`). `buildDeactivationFixture`
  deactivates only the asset slots, and read-only `detectOrphans` proposes
  `Removal` candidates from `ir.model.data` in the given namespaces. See
  [docs/owl-apps.md](docs/owl-apps.md), which also covers `/web` smoke checks and measuring
  `computedField()` cost.
- **Behavior change:** planning now rejects writes to non-stored readonly fields
  (`READONLY_FIELD`; stored UI-readonly fields with `store: true` remain allowed),
  selection values outside the observed selection keys or
  without selection metadata (`INVALID_SELECTION`), and values whose shape does not
  match the field type (`INVALID_FIELD_TYPE`), including each `companyValues()`
  entry. `computedField()` declarations remain valid. Inputs that previously
  failed only when Odoo rejected the write now fail at plan time.
- Add `readAuthorizedCompanyContext` to build an explicit `allowed_company_ids`
  context from the authenticated user's authorized companies.
- Add a pre-connection `--policy <module>` gate for `plan`, `drift` and saved-plan
  `apply`, with `evaluatePolicy`, `loadPolicy` and the `PolicyFn` types.
- Add `@godoo-dev/stateman/report`: inspection diffs and Markdown/HTML plan reports.
- Add `@godoo-dev/stateman/lint` and `stateman lint`: offline domain, MIS
  expression and QWeb/XPath checks, plus field checks against a captured
  `SchemaSnapshot`.
- Add optional Python `safe_eval` verification: `lintSafeEval` and
  `stateman lint --python <executable> [--odoo-major 18|19]` compile (never
  execute) server-action and manual compute code with a bundled zero-dependency
  verifier and report forbidden opcodes, dunder or unsafe names and syntax errors
  (`SAFE_EVAL_OPCODE`, `SAFE_EVAL_NAME`, `SAFE_EVAL_SYNTAX`). An unavailable or
  failing interpreter yields `SAFE_EVAL_UNCHECKED` warnings, never a silent pass.
- `StateClient.searchRead` and `StateClient.call` declare their domain and argument
  lists as `unknown[]` instead of `any[]`. Existing client implementations remain
  assignable and callers are unaffected.
- The check now runs ESLint (including a blocking complexity limit of 20) and a
  Prettier format check; the planner and other complex functions were split
  without behaviour changes.

## 0.2.0

Prepared next public npm release; publication and registry-consumer acceptance
remain subject to the native release gates.

- Adopt production client 0.8.0 and introspection 0.2.4 as the runtime baseline.
  The resolved tree shares client 0.8.0 without an older nested client.
- Add exact relation-set ownership and effective company-dependent values, with
  fresh scope checks, contextual observations and durable recovery.
- Converge multilingual HTML storage and restore authored defaults after
  contextual translation writes.
- Batch identity, translation, relation-membership and effective company reads
  while retaining fresh apply revalidation.
- Add computed-field and multi-company MIS resource graphs through the public
  `@godoo-dev/stateman/mis` entry point.
- Support managed references and explicit clearing in Odoo Reference fields.
- Use main for integration and exact-archive native release qualification; retain
  Node 24+, Odoo 18 and all LGPL notices and corresponding source.

## 0.1.0

First prepared public npm baseline for the standalone TypeScript package.
Registry availability follows completed publication and registry-consumer checks.

- Author resources and bounded portable fixtures, compose reusable seeds, and
  preview explicit addon stages through the API and installed CLI.
- Review deterministic plans, apply with durable recovery receipts, and check
  fresh drift. Preserve explicit adoption, scoped removals and XML-ID aliases.
- Include full parent/child readiness before dependent work, pause managed crons
  before changes, and activate only after successful reconciliation.
- Require Node 24+ and Odoo 18 as the disposable integration baseline; later
  majors require explicit same-candidate qualification after 18.
- Retain LGPL-3.0-only, predecessor attribution and corresponding TypeScript
  source. Python remains a preserved reference implementation.
- Prepare manual npm promotion of the same installed and Odoo18-tested tarball,
  with source/hash/consumer-lock checks and exact-byte publication recovery.
