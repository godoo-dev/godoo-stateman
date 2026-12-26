# Stateman developer API

The local TypeScript core on Node 24+ provides offline loading plus read-only
planning, explicit apply and fresh drift. See the [README](../README.md) for install
and CLI commands. Odoo 18 is the default and required acceptance baseline. Majors
below18 are unsupported even with `odooMajorVersions`; later majors require explicit
caller opt-in and instance-specific verification after18. The native checks separate
offline simulation, isolated installed packages and owned disposable integration.
They do not certify application business workflows or deployed instances.

## Entry points

```ts
plan(input: StateInput, connection: StateConnection, options?: PlanOptions): Promise<Plan>
apply(reviewed: Plan, connection: StateConnection, options?: ApplyOptions): Promise<ApplyResult>
drift(input: StateInput, connection: StateConnection, options?: PlanOptions): Promise<{converged: boolean, plan: Plan}>
```

`StateInput` accepts a trusted module path, rendered `Inspection`, or an array of
`ResourceDefinition`. `loadResources` and `inspectResources` render content through
the same offline pipeline. A plan stores the complete rendered inspection and
serializable options. Apply does not re-execute trusted input modules.

`StateClient` is structural: `searchRead`, `call`, `create`, `write`, `unlink`, with
the released godoo-client argument shapes. `StateConnection` adds fresh `identity()`
returning `{url,database,uid}`, `serverInfo()` returning `{version}`, and optionally
`inspectAddons(names,{context})`. Identity must describe the same authenticated
client; URLs are canonicalized without userinfo/query/fragment or trailing slash.
`createConnection(client,{url,serverInfo?,inspectAddons?})` binds an existing direct
client. The old client has no public config getter, so callers must supply its
actual URL. The default server-version adapter uses the read-only web endpoint.
It neither authenticates nor sets/disables a safety context.

`createSchemaContext(client)` retains the introspection seam without RPC calls.
The planner uses fresh `fields_get`, not a previously cached schema. Transport,
authentication and unexpected RPC errors propagate; denied schema access produces
`METADATA_INACCESSIBLE` with its original cause. A hidden field is unavailable or
restricted, not proof that an addon is absent. Reads establish no write permission.

## Authoring identity and dependencies

```ts
import { resource, lookup, ref } from '@godoo-dev/stateman';

const action = resource('ir.actions.server', 'example.action', {
  name: 'Action', state: 'code', code: "project = env.ref('example.project')",
}, { dependsOn: ['example.project'] });
const project = resource('project.project', 'example.project', {
  _ref: lookup('project.project', { name: 'Example' }), name: 'Example',
}, { onMissing: 'create' });
const cron = resource('ir.cron', 'example.cron', {
  name: 'Cron', active: true, ir_actions_server_id: ref('example.action'),
}, { dependsOn: ['example.project'] });
```

XML ID is authoritative; `_ref` is an adoption fallback only when that XML ID is
absent. The default missing-adoption policy is `error`; `create` must be explicit.
Adoption can configure an existing module/manual record and add your XML-ID alias;
it does not grant destructive ownership. Duplicate matches, model mismatches, stale
XML IDs and two managed identities claiming one record are errors. Field lookups
always require one match. Record-rule visibility remains a limitation of remote
reads. No zero match is interpreted as proof of global absence.

`ref()` must target a managed definition in the supplied complete set. Use a lookup
for an external existing record. `dependsOn` also names managed definitions; opaque
Python references are not inferred. `select` expands through all these edges and
parent scope. Missing closure reports the missing ID. Unsupported cycles report a
resource path before writes. Same-model dependencies work when acyclic.

The resource DAG orders creation, including required inverse M2O fields. Explicit
dependencies wait for deferred relation, translation and unlink work too, including
through unchanged intermediate resources. Full readiness includes desired managed
children even when the parent relation is already linked or only parent scalars
change. Child inverses need parent identity; an explicit full-readiness cycle
rejects before writes. When a child needs a new parent's ID, Stateman
creates the parent first, saves the independently managed child, then links it. `children`
scopes adoption to the actual parent; if that parent is new, it never falls back
to a global name lookup. JSON/list refs resolve recursively. X2many authoring uses
lists of numeric IDs/lookups/refs, not arbitrary command tuples. Use `exact()`
for explicit M2M ownership within a validated company visibility scope (below). Numeric relation
IDs are checked for visible target records. Field metadata validates relation
models. Ordinary lists use positive links to preserve unrelated/manual records.

### Reference fields

<!-- atlas: base/reference-field-encoding -->

Use the same managed `ref()` for Odoo `reference` fields, including menu actions:

```ts
import { resource, ref } from '@godoo-dev/stateman';

export const dashboard = resource('ir.actions.client', 'example.dashboard', {
  name: 'Dashboard', tag: 'example.dashboard',
});
export const menu = resource('ir.ui.menu', 'example.dashboard_menu', {
  name: 'Dashboard', action: ref('example.dashboard'),
});
```

Field-aware resolution writes `ir.actions.client,<id>` using the
target definition's model and its existing, newly created or recovered ID. Selecting
the menu includes the action; both use one reviewed plan/apply and the ordinary
durable recovery journal. Missing definitions and unsupported cycles fail before
writes. Many2one and recursive JSON references continue to resolve to numeric IDs.
External field lookups retain their explicit target model and must find exactly
one visible record. A canonical `"model,id"` literal must contain a positive safe
integer ID without leading zeros and identify a visible record. Nonempty targets
require fresh, valid `selection` metadata allowing their model; missing or
malformed metadata and disallowed models fail before writes. These observations
are revalidated when applying a saved plan.

`false` or `null` clears a Reference field; omitting it leaves the field unmanaged.
Bare numeric IDs cannot identify a Reference target. The separate Odoo
`many2one_reference` type is outside this feature and retains numeric resolution.
Reference fields cannot use `translated()`; contextual Reference translation
entries are rejected before writes.

<!-- atlas: base/menus-full-list-context -->

When administratively managing Odoo 18 menus that may be hidden from navigation,
including an empty leaf menu after clearing its action, explicitly pass
`context: { 'ir.ui.menu.full_list': true, lang: false }` in plan/drift options.
Odoo otherwise filters such menus from searches, which can prevent fresh
verification after a successful write. The same filter hides menus restricted to
a group the connection user lacks. This context skips menu-tree visibility
filtering; normal model access rights and record rules still apply. Stateman does
not enable it automatically.

Saved plans retain unresolved managed refs alongside their target resource models
until creation commits. Apply uses those reviewed models when formatting values
and retains ordinary dependency and recovery checks. Regenerate plans made by
earlier planner revisions: fresh schema observations now include `selection`.

## Planning and prerequisites

`Plan` has format `version` 2 and contains `target` (the server `url` and `database`),
complete `input`/`options`, selected `resources`, resource
`order`, concrete existing `bindings`, fresh `schema`, read `observations`, concrete
`operations`, diagnostics and a SHA-256 `digest`. Newly created targets remain named
symbolic references until their earlier create commits. Operations never use an
unspecified record target or model-wide deletion placeholder.

<!-- atlas: base/search-active-domain-override -->

`PlanOptions` supports `select`, `requiredAddons`, `odooMajorVersions`, `context`,
`recovery`, `owned`, `removals`, `unlink` and content-loading options. Read context
sets `active_test:false` to include archived records by default. Language and
company context remain part of the plan.
`readFile` and `contentRoot` affect initial rendering and are excluded from stored
options because the rendered input is already captured.

XML identities, base records and translated
fields use batches of at most 100 compatible keys. Exact relation audits batch only
identical candidate predicates across source records; a positive probe still
identifies concrete hidden links per source and refuses unsafe reconciliation.
All batch results must be complete and unambiguous. Missing translated records
fail before writes instead of producing an update from an empty observation.
Independent plan/apply passes remain fresh; older saved plans require regeneration.
No read or write concurrency is introduced by this change.

Identical reads share one observation within a
single plan. Company-effective reads group only declared fields for the same
record/context, then batch records with identical field sets in bounded chunks.
The full context, including company order and language, remains significant.
Each independent plan, apply revalidation and final drift starts fresh. This
does not provide a database snapshot or concurrent-writer lock; exact membership
audits and missing/inaccessible-record checks still apply. Plans made by older
planner revisions must be regenerated because their observations differ.

The maintained fictional catalog benchmark covers seven company-dependent fields,
nine companies, translations, repeated references and exact tax/suggestion sets.
At 300 existing records the original planner made 55,501 search RPCs. Request
sharing and company batches first reduced this to 1,561; identity, base, translation
and membership batches now use 76 searches, with the same 27 effective-value reads
instead of the original 18,900. The same fixture uses 48 searches at both 30 and
100 records. Serialized 300-record plans shrink from the original 25.8 MB to
6.5 MB. These are in-memory RPC counts and payload sizes, not production timing
guarantees. The regression budget is `14 * ceil(records / 100) + 40` search calls,
zero identical repeats and `9 * ceil(records / 100)` effective-value reads for this
exact workload. A separate mixed fixture checks three languages, seven exact
relations, varying field signatures and a target universe above 1,000 records.
Membership probes group only identical unseen-target chunks; a positive probe
may need additional per-source diagnostic reads and still fails closed.

Run `npx vitest run tests/planning-benchmark.test.ts` for the maintained
30/100/300-record checks. `GODOO_BENCH_SIZES=30,100,300,530` selects a wider run;
`GODOO_BENCH_OUT=/absolute/path/result.json` retains measurements. Reported
50 ms latency projections are arithmetic estimates; the fixture injects no
network latency. Source and installed API checks also cover fresh-plan mutations,
batched-read completeness, contextual separation and apply revalidation.

Required addons use a structural adapter compatible with godoo-ts
`inspectModulePrerequisites`: `{modules,closureComplete,diagnostics}`. Every requested
addon and its visible closure must report installed; inaccessible, missing,
transitional, unknown or incomplete metadata blocks planning. The 0.2.0 candidate
adopts published client 0.8.0; inject its inspection API through this structural
adapter. No source-relative dependency is required. An empty `requiredAddons`
checks models/fields but asserts no addon closure. Source availability, catalog freshness, unfiltered visibility and
Python/system prerequisites remain unknown even with complete registered edges.
No module refresh/install/upgrade or action execution occurs in this core.

## Translation write ordering

<!-- atlas: base/translations-context-lang-read-write -->

When a contextual translation differs, the reviewed plan includes its update and
one final `translation-defaults` update containing the authored default values of
only the fields with translation writes. This final operation uses the caller's
base context (for example `{ lang: false }`). When `en_US` is inactive, writing
another language in Odoo 18 can replace the fallback. The last write restores
the authored default without activating a language. Text and HTML defaults keep
their original authoring bytes.

Dependent resources and cron activation wait for this visible operation. A failed
write uses ordinary failure handling; a fresh plan after partial completion can
restore the base through an ordinary scalar update. Already-converged plans stay
empty. There is no hidden post-apply repair or extra language/ACL discovery.

Choose the base context explicitly when managing translations. With `lang: false`,
Stateman treats `en_US` as the base language. With an explicit language string,
defaults belong to that language. A translation targeting that language must
agree with its default (using the field's storage comparison), or planning fails with
`TRANSLATION_CONFLICT`. If `lang` is omitted, the connection's effective language
remains caller-owned; Stateman does not discover it. Every translated field must
have an authored string default, including manually supplied inspections.

## HTML storage convergence

<!-- atlas: base/html-field-serialization -->

For fields reported as `html`, planning uses `equivalentHtml(a, b)` for both
base values and contextual translation reads. Odoo 18 rewrites sanitized HTML
when it saves it, and the field's definition decides how. `mail.template.body_html`
uses XML syntax: `<br/>`, `<div/>`, `<span/>`, `<td/>`, `<li/>`, `<t .../>`, and `<p style="margin:0px"/>` for a
final paragraph authored as `<p style="margin:0px`. Fields such as
`res.partner.comment` and `ir.actions.act_window.help` use HTML syntax instead:
`<br>`, `<div></div>`, `<span></span>`, `<td></td>` and
`<p style="margin:0px"></p>`. They store an empty list item as `<li>` without its
closing tag, and drop `<t>` elements.

The comparison accepts either form of standard HTML void elements and of empty
`t`, `div`, `p`, `span`, `td` and `li` elements, whichever one was authored. An
`<li>` without a closing tag counts as empty only directly before the next `<li>`
or the closing `</ul>` or `</ol>`. Fields that use HTML syntax store whitespace
authored after an empty item inside that item, which stays a difference in every
plan; for these fields, write the next tag directly after `<li></li>`. The
comparison also accepts `<br />`, whose space Odoo does not keep. Other empty
elements, such as `<b></b>` and `<b/>`, and other spaced forms, such as `<hr />`,
must match exactly.

An element that Odoo removed stays a difference. QWeb `<t>` elements authored
for a field that drops them therefore appear in every plan; remove them from the
definition.

The unfinished final paragraph is recognized only when it is empty and its one
attribute is a double-quoted literal `style`. This narrow EOF case requires
balanced preceding elements and a style value containing only ASCII
letters/digits, spaces and `. : ; # % _ + -`. It excludes expression syntax, URLs
and other attributes. Other malformed structure is never repaired.

All text and whitespace, entities, attribute spelling/order/values, URLs and QWeb
expressions remain significant. The helper is for storage comparison, not rendering
or sanitization. Writes retain the authored string, and reviewed-plan observations
retain the exact server values for stale-plan checks. Languages are read and
compared separately. Arbitrary DOM repair and whitespace equivalence are excluded.
Tag names must be lowercase and attribute values quoted for these rules to apply.
Raw-text elements (such as `script`, `style` and `textarea`), text interpolation
syntax (`{{`, `#{`, `${`), and unsupported markup cause the whole comparison to
fall back to exact equality. Comments are retained exactly.

```ts
import { equivalentHtml } from '@godoo-dev/stateman';
equivalentHtml('<t t-out="object.name"></t><br>', '<t t-out="object.name"/><br/>'); // true
equivalentHtml('<div></div>', '<div/>'); // true
equivalentHtml('<ul><li></li></ul>', '<ul><li></ul>'); // true
equivalentHtml('<p>A B<br></p>', '<p>AB<br/></p>'); // false
```

### Check for markup Odoo removes

<!-- atlas: base/html-sanitizer-removed-markup -->

`checkSanitization(html, fieldAttrs)` returns warnings for markup that Odoo's
sanitizer is expected to remove. Pass the field's `fields_get` description as
`fieldAttrs`. When it reports `sanitize`, scripts, embedded content and event
handler attributes such as `onclick` always give a warning; Odoo 18 removes event
handlers even when `sanitize_attributes` is false.

`fields_get` does not say whether a field removes form controls or conditional
comments, so by default the function does not mention them. If you know the field's
definition, add `sanitize_form: true` or `sanitize_conditional_comments: true` to
get those warnings. An empty result does not prove that Odoo keeps the markup; a
fresh plan after apply does.

## Apply and failure handling

Apply checks the saved digest, re-plans the complete saved intent and compares
all observations/operations against the reviewed plan before writing. Changed
schema, bindings, lookup results, record values, server version or target
require a new reviewed plan. The initial check cannot exclude concurrent writers
or provide a whole-run transaction. Each mutation also checks the connection's
`url` and `database`. XML-ID registration rechecks for a concurrent identity collision.

<!-- atlas: base/web-document-read-save -->

TypeScript plans group a record's base values, added links and requested
unlinks into one operation. Apply sends those values in a single `web_save`.
If Odoo rejects a relation command, the entire save rolls back. Earlier
documents may already have committed. Review the commands in `values` even
on a create or update. Regenerate saved plans whose operations have changed.

Each managed XML ID identifies its own record. If a child needs a new
parent's ID, Stateman saves the parent first, then the child, then the
parent's link to the child. Each save commits separately. XML-ID registration,
company and language changes, cron toggles and deletion also
have separate transaction boundaries. A direct field object with a
`$commands` key is reserved by the client and rejected during planning.

The [Python reference](python-reference.md) uses `OdooClient.document_save()`
for creates, updates and archives. Its many-to-many commands replace the
entire set of links.

```ts
const result = await apply(reviewed, connection, { journal, stopOnError: true });
if (!result.ok) {
  // Retain result.recovery; inspect original structured result.results[].error.
  // Some RPCs may already have committed even when an operation failed.
}
```

Results report `committed`, `failed`, `skipped` counts, per-operation results,
retained receipts and a fresh `drift` plan or `verificationError`. `ok` requires
no failure/skip and an empty fresh plan. Each save must return a single valid
record ID matching the target on updates. A false delete result is a failure.
Safety errors remain original structured errors in API results; no guard override
is requested. `stopOnError:false` allows independent work but skips failed
execution dependencies and all activation following failures. An operation marked
`partial` may have committed an earlier RPC. Check recovery and drift before
retrying.

Managed crons are initially inactive. Existing running managed crons pause before changes, including when the requested
final state is disabled. Omitted `active` preserves the observed state on success;
new crons without it remain inactive. Failures leave paused crons inactive. Activation is final, after mutation success and a fresh plan
confirms dependency readiness. Server-action code is configuration only.

## Recovery journal

Creates require `journal.save(RecoveryReceipt)`. The caller must durably persist
before resolving each save. Receipts are keyed by target (`url` and `database`) and
XML ID and include model, reviewed create intent digest, state and optional record ID.

1. `pending` is saved before the create RPC. A crash, timeout, transport,
   protocol or other ambiguous error leaves its outcome uncertain; retry blocks
   until investigated.
2. `refused` replaces `pending` when Odoo returns a definite application refusal
   for the create (`OdooValidationError`, `OdooAccessError`, `OdooMissingError`,
   `OdooAuthError`, or an `OdooRpcError` with code `'200'` (Odoo 18) or `'0'`
   (Odoo 19) and an allowlisted
   Odoo/PostgreSQL constraint exception in `data.name`), proving the transaction
   rolled back. Unclassified or ambiguous RPC errors (such as rate-limit,
   upstream proxy, `psycopg2.OperationalError`, or generic Python exceptions
   like `builtins.TypeError`) remain `pending`. A `refused` receipt without an
   ID does not block subsequent planning or retry.
3. `record-created` with the returned ID is saved before the XML-ID write or any
   further mutation. Identity-write failure preserves that ID for adoption.
4. `complete` follows identity registration. Keep it across failed/finished runs.

Pass all retained receipts as `PlanOptions.recovery` on retry. They are checked
against target/model/XML ID, and recovered record existence is re-read. A pending
receipt without an ID never authorizes another create. After investigating an
uncertain outcome, supply the verified ID or deliberately retire the receipt only
when no record was created. Losing or omitting receipts forfeits this protection.
A journal save failure halts progress; return receipts can preserve a known ID
that was not durably saved.

`openRecoveryJournal(absolutePath)` returns `{receipts,save,close}` using a private
file, exclusive `.lock`, atomic rename and file/directory fsync. The directory must
exist. Hold it throughout apply; investigate stale locks rather than expiring them.
`readRecoveryJournal(path)` reads without writing. CLI apply compares retained
receipts with the reviewed plan and refuses stale journal replay.
The lock coordinates only cooperating users of that journal, not the Odoo server.

## Explicit cleanup

```ts
const owned = [{ externalId: 'example.obsolete', model: 'project.project', id: 123 }];
const reviewed = await plan(currentResources, connection, {
  owned,
  removals: [{ ...owned[0], action: 'archive' }],
  unlink: [{ externalId: 'example.project', field: 'type_ids', ids: [456] }],
});
```

IDs above are illustrative; enumerate the actual reviewed environment IDs.
Archive/delete requires exact equality with `owned` and the current XML-ID/model/
record binding. Other visible XML-ID aliases protect the record even if an allowlist
claims it. Archive requires a boolean `active` field. A removal cannot target a
desired selected resource.

<!-- atlas: base/relations-rpc-commands -->

Unlink removes only enumerated M2M links and keeps the target record.
Stateman refuses O2M unlink because a cascading inverse can delete the child.
Desired links cannot simultaneously be unlinked. Broad model orphan policies fail;
legacy `removeUnmanaged` emits an ignored diagnostic and authorizes nothing.
Alias visibility is limited by permissions/record rules; no global ownership proof
is claimed from relation membership or a successful read.

## Fixtures and development

The parent delivery owns bounded rendered offline fixtures and the Python CLI/file
interop path. Broad live export/import is outside this core. Source, tests and
packaging for the incomplete prior Python implementation remain unchanged; see
[Python reference](python-reference.md). The tarball includes TS corresponding
source and source notices. Run the README checks, then verify the installed API/
CLI independently of sibling imports. Full consumer/disposable Odoo evidence is
separate from source typechecks and fake-CRUD acceptance.

## Reusable state and addon stages

See [portable fixtures and seeding](fixtures.md) and [explicit addon stages](modules.md).
These compose the same planning/recovery engine with explicitly selected targets.

## Exact relation sets and company-dependent values

These additions are source behavior for the next candidate; they are not part of
published 0.1.0. Qualify artifacts with the native installed-package and disposable
Odoo 18 checks before use.

`exact([targets])` opts one M2M field into exact membership across an explicitly
supplied `context.allowed_company_ids` containing all companies authorized for the
connection user. Other companies remain outside that owned scope. Planning must
reject restricted visibility it cannot establish, including unrecognized target
record rules and unqualified field context overrides. Apply reviews
concrete positive links and enumerated unlinks; it never deletes shared targets.
Ordinary lists remain additive and `exact([])` declares an empty owned set.

<!-- atlas: modules/accounting-tax-type-name-context -->
<!-- atlas: modules/accounting-tax-append-fields-context -->

The standard `account.account.tax_ids` field, targeting `account.tax`, may declare
exactly the context its Odoo version ships:

- Odoo 18: `{ append_type_to_tax_name: true }`
- Odoo 19: `{ append_fields: ['type_tax_use', 'company_id'] }`

This display-label context is supported for `exact([])` and nonempty sets with the
same company, rule, domain, hidden-link and stale-plan checks. It is not a general
context allowlist: other fields/models, values, mixed keys and the other version's
context remain refused. Custom server overrides require instance-specific
verification.

<!-- atlas: base/multi-company-allowed-company-ids -->

`companyValues([{ company: lookup('res.company', { name: 'Company A' }), value }])`
declares effective values of a company-dependent field on one resource. Companies
must already exist and be authorized; relation values can refer to newly created
managed resources. Each company is selected first in `allowed_company_ids`, while
retaining the base visibility context. Omitted companies remain unmanaged;
`false` is an explicit effective false value, not removal of an Odoo fallback.
Translated company-dependent fields and nested company/exact markers are rejected.
Ordinary translated fields can coexist on the same resource. Company observations
and scoped mutations participate in the reviewed digest and readiness graph.


```ts
import { companyValues, exact, lookup, ref, resource } from '@godoo-dev/stateman';

const service = resource('product.template', 'example.service', {
  name: 'Shared service',
  taxes_id: exact([lookup('account.tax', { name: 'Example sale tax' })]),
  property_account_income_id: companyValues([
    { company: lookup('res.company', { name: 'Company A' }), value: ref('example.incomeA') },
    { company: lookup('res.company', { name: 'Company B' }), value: ref('example.incomeB') },
  ]),
});
```

Include the managed account definitions in the same input. The example requires
those company/tax identities to exist and be unambiguous and accessible. Supply
`context: { allowed_company_ids: [/* every authorized company ID */], lang: 'en_US' }`
to `plan`. This visibility list is the owned exact-set scope; ordinary field
translations retain its company order, while each company-value operation moves
its declared company to the first position. Base custom context keys are retained.
Do not use competing `force_company` or `company_id` context keys with these markers.

Exact sets support writable stored M2M fields, including explicit empty intent,
lookup/managed/numeric targets and targets created earlier in the same plan.
For a new resource, the create explicitly starts its exact M2M fields empty to
suppress server defaults, then ordered positive links establish the requested set.
Existing records use only enumerated link/unlink commands.
Membership is owned across all authorized companies and shared targets;
visible target records whose ordinary `company_id` lies outside that scope remain
unmanaged. Company subsets are refused, as are unqualified field context overrides,
unsupported company partitions, incomplete relation
reads and arbitrary target read rules. The audit requires read access to the
user's company authorization, companies and `ir.rule`. Recognized rules are empty,
constant true, and `company_id in company_ids` or `company_id parent_of company_ids`
predicates, optionally including shared (`company_id = False`) records. Other rules are rejected even
when their group might not apply to this user. This is intentionally conservative.

<!-- atlas: base/field-types-many2many-filtered-membership -->

The planner audits at most 10,000 visible target records and uses numeric-ID M2M
membership searches to discover links hidden by relation-field read filtering.
If these searches discover links hidden by a field domain, planning refuses with
the concrete target IDs. Odoo 18 can omit hidden links from the cached set
it uses to compute removals, so an unlink command may leave them in place.
Stateman supports visible product sale-tax sets. Operators must investigate
links hidden by a domain separately.

<!-- atlas: base/field-types-many2many-membership-domain-filter -->

On Odoo 19 those searches apply the field's own domain too, so nothing shows whether
a target outside it is linked. There `exact()` refuses with `EXACT_VISIBILITY` while
any visible target in the company scope that is not already in the set falls
outside a domain the server applies, or while any target-model record created in the
same plan cannot be proven to match that domain (only core `product.template.taxes_id`
-> `account.tax` with domain `[['type_tax_use', '=', 'sale']]` and authored
`type_tax_use: 'sale'` is proven locally; other server-applied domains fail closed
until the target exists in an earlier stage). For example, `product.template.taxes_id` is
limited to sale taxes, so `exact()` on it is refused on Odoo 19 when the scope has
visible purchase taxes, archived ones included, as with a standard chart of
accounts, or when the same plan creates a tax whose authored values do not prove it
is a sale tax. With any unseen or same-plan target, it also refuses when the field description lacks
domain metadata, or its domain is a string that joins parts with ` + ` and does not end in an empty
or always-true domain. Odoo describes company-checked fields that way, and the
last part may be applied by the server.
Ordinary additive lists are unaffected.

Larger target universes fail before writes. These checks establish the
supported standard ORM scope, not completeness for custom model/search overrides.
The reviewed observations include the audit universe and rules, so changes to
these also require a fresh plan.

<!-- atlas: base/relations-rpc-commands -->

Exact removals become enumerated `[3,id,0]`
commands following additions in the same save. Applying that plan authorizes
only those links. They never authorize target archive/delete. Do not combine
`exact()` and `PlanOptions.unlink` for the same field.

Company values support non-translated writable scalar fields whose fresh metadata
reports `company_dependent`, including many2one references. Companies must already
exist and be authorized; new companies need a separate earlier stage. Duplicate
company entries, malformed or nested markers, company-dependent translations,
x2many/JSON company values, and creating a resource with a required company-value
field are refused. A translated ordinary field may coexist on the same resource.
Without a base company list, each declared value uses that company alone; an
explicit base list must be authorized and include every declared company.

<!-- atlas: modules/accounting-account-code-company-context -->

Stateman keeps captured account IDs when applying a company change. To re-resolve
an account in another company, treat it as a new lookup and review the resulting
reference before applying it.

<!-- atlas: base/company-dependent-value-fallback -->

Values describe Odoo's **effective** per-company read, including its fallback; they do not
assert that an explicit JSONB override exists. If the fallback already matches, there is
no write. A declared value cannot be pinned while it equals the company's current default:
Odoo does not keep it as an override, even when Stateman writes it. If that default
changes later, the effective value changes with it, and the next plan reports the
difference as drift. Without a default, the same applies to a numeric `0`: a default set
later replaces it. `false` requests an effective false for relation, boolean and
string/date fields; numeric fields require a number (use `0`, not `false`). `null` and an
explicit override removal operation are unsupported. Omitted companies keep their
effective values. Contextual writes are deferred until resource identity and referenced
resources are ready. Every operation shows `companyId`, record/XML ID, field, effective
`before` value, desired `values` and full context; fresh company reads participate in
stale checks. Partial failure uses the same retained create receipts and ordinary
re-plan/review/retry path.

## Computed fields and MIS Builder

See the [computed-field and MIS guide](computed-fields-mis.md) for authoring, adoption, scope and verification limits.

## Install-free Owl apps

`@godoo-dev/stateman/app` compiles an Owl + Actions app into a `godoo-state-fixture`
with fixed asset slots, compile-time primitive guards, a rollback fixture and
read-only orphan detection. See the [Owl app guide](owl-apps.md).

## Policy, lint and reports

### Field-value validation

<!-- atlas: base/introspect-fields-get -->
<!-- atlas: base/field-types-taxonomy -->
<!-- atlas: base/manual-field-create-and-write -->

Planning rejects values that cannot be written as authored before any write:
`READONLY_FIELD` for non-stored fields that `fields_get` reports as readonly
(`readonly: true` and `store !== true`; stored readonly fields remain allowed, see below),
`INVALID_SELECTION` for selection values other than `false`, `null` or a key from
the observed selection metadata (selection metadata must be present), and
`INVALID_FIELD_TYPE` for mismatched shapes. Booleans need a boolean, integers a
safe integer and floats/monetary a finite number. Char, text, HTML, date, datetime
and binary take a string, `false` or `null`
(except `ir.actions.client.params`, below). Scalar fields reject `ref()` and
lookups. Many2one takes `false`, `null`, a positive ID, `ref()` or a lookup;
x2many takes a list or, for eligible many2many fields, `exact()`. Each
`companyValues()` entry follows the same scalar or selection contract. The one
readonly exception is `computedField()`'s `state: 'manual'` on `ir.model.fields`,
which Odoo 18 and 19 report as readonly. Offline lint applies the same rules
against a schema snapshot.

<!-- atlas: base/client-action-params-encoding -->

`ir.actions.client.params` reports type `binary` but takes a plain JSON object.
Planning and lint reject a string with `INVALID_FIELD_TYPE`: Odoo 18 stores it
unchecked and evaluates it as Python on every read, so JSON text containing
`true` or `null` makes every later read of `params` fail. Write the object itself.

<!-- atlas: base/readonly-stored-field-write -->

`readonly: true` on a stored field does not tell whether Odoo 18 keeps a written
value. Except for system fields, planning allows these fields and leaves the
choice to you:

- Odoo saves `account.tax.company_id`, but still runs the model's own checks.
  Moving a tax to a new company fails when that company has no parent and no tax
  group.
- Odoo saves a stored computed field such as `res.partner.complete_name`, then
  replaces the value when it recomputes the field.
- Odoo ignores values written to `create_date` and `create_uid` without an error.
  Planning rejects these and the other system fields (`id`, `write_date`,
  `write_uid`, `__last_update`) with `SYSTEM_FIELD`.

The check after apply reports a value that Odoo has not kept by then. A value
that Odoo replaces later shows up only in a later `drift`.

### Authorized-company context

```ts
readAuthorizedCompanyContext(connection, { companies?: number[], baseContext?: Row })
  : Promise<{ authorizedCompanies: number[]; context: Row }>
```

<!-- atlas: base/multi-company-allowed-company-ids -->
<!-- atlas: base/multi-company-field-shape-gotcha -->

Reads the authenticated user's `company_ids` and returns `baseContext` with
`allowed_company_ids`. The default is the full authorized set, which `exact()`
requires. An explicit `companies` list keeps its order (the first is the current
company) and must be nonempty, duplicate-free and authorized. `force_company` and
`company_id` in `baseContext` are rejected. Pass the result's `context` as
`PlanOptions.context`; planning still records its own authorization read in the
plan digest.

### Policy gate

```ts
type PolicyFn = (input: PolicyInput) => PolicyDecision | Promise<PolicyDecision>;
interface PolicyInput { command: 'plan' | 'drift' | 'apply'; input: Inspection; options: PlanOptions; plan?: Plan }
interface PolicyDecision { allowed: boolean; reason?: string }
evaluatePolicy(policy, input): Promise<PolicyDecision>
loadPolicy(path): Promise<PolicyFn>
```

`evaluatePolicy` passes a detached copy and throws `POLICY_DENIED` or
`POLICY_INVALID`; errors thrown by the policy propagate. `loadPolicy` imports a
trusted module (export `default` or `policy`) with ordinary Node privileges, like a
connection module. The CLI's `--policy` order is: load input, merge `--journal`
recovery, consult the policy, then load the connection. For `apply` it parses the
saved plan, verifies kind, version and digest, opens the journal and checks its
receipts before the policy; live revalidation still follows an allowed decision.
A policy decides on the supplied evidence only. It is not a sandbox.

### Lint (`@godoo-dev/stateman/lint`)

```ts
lintInspection(inspection, { schema?: SchemaSnapshot }): LintDiagnostic[]
validateAgainstSchema(inspection, snapshot): LintDiagnostic[]
captureSchemaSnapshot(plan, { capturedAt? }) | captureSchemaSnapshot({ odooMajor, schema, requiredAddons?, capturedAt? })
parseSchemaSnapshot(json): SchemaSnapshot
lintSafeEval(inspection, { python?, odooMajor?: 18 | 19, timeoutMs?, maxInputBytes?, maxOutputBytes? }): Promise<LintDiagnostic[]>
```

<!-- atlas: base/safe-eval-bytecode -->
<!-- atlas: base/safe-eval-dunder-names -->

`lintSafeEval` is the only asynchronous, non-pure lint function and is opt-in
(`stateman lint --python <executable> [--odoo-major 18|19]`). It collects
`ir.actions.server.code` and `ir.model.fields.compute` strings (both `exec` mode)
and, only when there are any, runs the bundled `bin/safe-eval-check.py` with
`<python> -I` (no shell) and sends the snippets on stdin. The verifier compiles and
disassembles; it never executes or imports snippet code. It walks every nested code
object and reports `SAFE_EVAL_SYNTAX` (does not compile, including hostile nesting),
`SAFE_EVAL_OPCODE` (an opcode outside Odoo's allowlist, such as `IMPORT_NAME` or
`STORE_ATTR`) and `SAFE_EVAL_NAME` (a name containing `__` or an unsafe attribute
such as `f_globals` or `mro`), all errors. Bytecode depends on the CPython version,
so use the interpreter your Odoo runs on. `odooMajor` defaults to 18 and other
values are rejected with `USAGE`. A missing interpreter, a timeout (default 10 s),
a non-zero exit, output over `maxOutputBytes` (default 4 MiB) or malformed output
yields one `SAFE_EVAL_UNCHECKED` warning per snippet; a request over
`maxInputBytes` (default 10 MiB) throws `SAFE_EVAL_INPUT_TOO_LARGE`.

A `LintDiagnostic` has `code`, `severity` (`error`, `warning` or `info`),
`externalId` and a `message`, plus optional `field` and `path`. All synchronous
lint functions are pure: no evaluation, network or filesystem access. A `SchemaSnapshot` (format
`godoo-schema-snapshot`, version 1) holds `odooMajor`, optional `requiredAddons`,
an optional caller-supplied `capturedAt` (capture never reads the clock) and the
`fields_get` metadata a plan observed.

<!-- atlas: base/domains-logical-prefix -->
<!-- atlas: base/domains-relational-traversal -->

- **Domains** in `ir.rule.domain_force` and the `domain` of window actions, filters
  and MIS queries are parsed as Python literals or JSON lists. Implicit `&` between
  top-level expressions (also inside `any`/`not any`) is normalized before prefix
  arity is checked. A leading `"|"` followed by further implicit terms warns with
  `DOMAIN_IMPLICIT_AND_HAZARD`. With a snapshot, dotted paths resolve against the
  domain's target model. An unknown target model reports `DOMAIN_TARGET_UNRESOLVED`;
  runtime operands such as `company_ids` report `DOMAIN_OPERAND_UNCHECKED`.
- **MIS expressions** (KPI expressions and style expressions) are parsed
  structurally. Accounting terms such as `balp[70%]` are opaque. Syntax errors and
  `env.ref()`/`ref()` are errors. Names that are not a KPI, sub-KPI or query of the
  same report, nor a MIS builtin, are warnings.
- **QWeb views** (`arch_db`/`arch`) must be well formed with one root. DOCTYPE and
  entity declarations are rejected, never resolved. `t-esc` warns in favor of
  `t-out`. `t-elif`/`t-else` must directly follow a `t-if`/`t-elif` sibling.
  `<xpath>` needs a valid XPath 1.0 `expr` and a `position` of `inside`,
  `replace`, `before`, `after`, `attributes` or `move`.
- **Schema** checks report `SCHEMA_MODEL_UNOBSERVED`/`SCHEMA_FIELD_UNOBSERVED` for
  evidence the snapshot lacks, separately from confirmed `READONLY_FIELD`,
  `INVALID_SELECTION`, `INVALID_FIELD_TYPE` and `INVALID_RELATION_TARGET`.

### Reports (`@godoo-dev/stateman/report`)

```ts
diffInspections(before, after, { select?: string[] }): InspectionDiff
renderPlanMarkdown(plan): string
renderPlanHtml(plan): string
```

`diffInspections` reports added, removed, changed and unchanged resources. Changes
cover values, `ref`, parent scope, dependencies, other options and translations.
With `select`, each side's closure is computed from the roots present on that side
and their union is compared. The renderers escape all authored content. They show
operations with their company and language context, requested removals and
unlinks, and diagnostics. A before value the planner did not record is shown as
`(unobserved)`. The HTML is self-contained, has no scripts or external resources
and follows the viewer's light or dark preference. Reports are review aids; apply
still consumes only the saved plan JSON.
