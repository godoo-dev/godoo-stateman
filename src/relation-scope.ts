import { assertId, equal, fail, record } from './state-utils.js';
import type { FieldMetadata, Row } from './state-types.js';

export type ObservedSearch = (model: string, domain: unknown[], fields: string[], limit?: number, context?: Row) => Promise<Row[]>;

/** Conservative read-only audit: arbitrary record rules cannot prove exact membership.
 * Odoo 18 Many2many.read applies target rules and field domains. The caller
 * audits numeric-ID membership independently of the filtered field read.
 * @see atlas:base/field-types-many2many-filtered-membership
 */
export async function validateExactScope(
  field: FieldMetadata,
  context: Row,
  ownUser: () => Promise<Row[]>,
  search: ObservedSearch,
  source: { externalId: string; model: string; field: string; major: number },
): Promise<number[]> {
  if (field.type !== 'many2many' || !field.relation || field.readonly || field.store !== true || field.company_dependent)
    fail('EXACT_UNSUPPORTED', 'exact() requires a writable stored ordinary M2M field');
  checkFieldContext(field, source);
  const companies = explicitCompanies(context);
  const users = await ownUser();
  const authorized = users[0]?.company_ids;
  if (
    users.length !== 1 ||
    !Array.isArray(authorized) ||
    !equal(
      [...companies].sort((a, b) => a - b),
      [...authorized].sort((a, b) => a - b),
    )
  )
    fail('EXACT_VISIBILITY', 'exact() requires the complete authorized company set, not a company-filtered subset');
  const visible = await search('res.company', [['id', 'in', companies]], []);
  if (visible.length !== companies.length) fail('EXACT_VISIBILITY', 'Exact company scope contains missing or inaccessible companies');
  // Audit all read rules, including group rules. Rejecting an irrelevant custom
  // group rule is conservative; silently missing a relevant rule is unsafe.
  const rules = await search(
    'ir.rule',
    [
      ['model_id.model', '=', field.relation],
      ['active', '=', true],
      ['perm_read', '=', true],
    ],
    ['name', 'domain_force'],
  );
  for (const rule of rules) {
    if (!completeCompanyRule(rule.domain_force, field.relation))
      fail('EXACT_VISIBILITY', `Cannot prove complete relation visibility under rule ${String(rule.name)} on ${field.relation}`);
  }
  return [...companies].sort((a, b) => a - b);
}

type ExactSource = { externalId: string; model: string; field: string; major: number };
/** Context that core `account.account.tax_ids` declares on each qualified Odoo major. */
const STANDARD_TAX_CONTEXT = new Map<number, Row>([
  // atlas: modules/accounting-tax-type-name-context
  [18, { append_type_to_tax_name: true }],
  // atlas: modules/accounting-tax-append-fields-context
  [19, { append_fields: ['type_tax_use', 'company_id'] }],
]);

function checkFieldContext(field: FieldMetadata, source: ExactSource): void {
  if (field.context && !record(field.context))
    fail('EXACT_VISIBILITY', `${source.externalId} (${source.model}.${source.field}): unsupported non-object relation field context`);
  if (field.context && Object.keys(field.context).length) {
    // Core account.tax reads either key only in _compute_display_name.
    // Qualify the complete version/source/target tuple and exact value, never the
    // key alone. Metadata stays in schema observations for stale-plan validation.
    const standard = STANDARD_TAX_CONTEXT.get(source.major);
    const standardDisplay =
      standard !== undefined &&
      source.model === 'account.account' &&
      source.field === 'tax_ids' &&
      field.relation === 'account.tax' &&
      equal(field.context, standard);
    if (!standardDisplay) {
      // Report keys and the supported display flag's scalar value, not arbitrary
      // context payloads (which can contain private application data).
      const details = Object.keys(field.context)
        .sort()
        .map(
          key =>
            `${key}=${key === 'append_type_to_tax_name' && ['boolean', 'number'].includes(typeof field.context![key]) ? String(field.context![key]) : '<redacted>'}`,
        )
        .join(', ');
      fail(
        'EXACT_VISIBILITY',
        `${source.externalId} (${source.model}.${source.field}): unsupported relation field context {${details}} on Odoo ${source.major}; only account.account.tax_ids -> account.tax is qualified, with exactly append_type_to_tax_name=true on Odoo 18 or append_fields=[type_tax_use, company_id] on Odoo 19`,
      );
    }
  }
}

export type PlannedTarget = { externalId: string; values: Row };

/** Refuse when an unseen or same-plan target may be a link the server hides.
 * Odoo 19 applies the field's own domain to numeric-ID membership searches as
 * well as to reads, so no read shows whether a target outside it is linked.
 * Odoo 18's searches ignore that domain and need no such refusal.
 * @see atlas:base/field-types-many2many-membership-domain-filter
 */
export async function refuseUnprovableLinks(
  field: FieldMetadata,
  unseen: number[],
  planned: PlannedTarget[],
  targetMeta: Record<string, FieldMetadata>,
  search: ObservedSearch,
  source: ExactSource,
): Promise<void> {
  if (source.major < 19 || (!unseen.length && !planned.length)) return;
  const label = `${source.externalId} (${source.model}.${source.field})`;
  if (typeof field.domain === 'string') {
    if (!mayEmbedServerDomain(field.domain)) return;
    fail('EXACT_VISIBILITY', `${label}: Odoo ${source.major} may hide links: the joined field domain description does not show which part the server applies`);
  }
  // Odoo reports [] when a field has no domain; missing metadata proves nothing.
  if (!Array.isArray(field.domain)) fail('EXACT_VISIBILITY', `${label}: missing field domain metadata`);
  if (!field.domain.length) return;
  if (unseen.length) {
    const matching = new Set((await search(field.relation!, field.domain, [])).map(row => row.id));
    const unprovable = unseen.filter(id => !matching.has(id));
    if (unprovable.length)
      fail(
        'EXACT_VISIBILITY',
        `${label}: Odoo ${source.major} does not reveal links to ${field.relation} records outside the field's domain, so exact() cannot rule out ${unprovable.length} of them: IDs ${unprovable.slice(0, 20).join(', ')}${unprovable.length > 20 ? ', ...' : ''}`,
      );
  }
  if (!planned.length) return;
  const unprovablePlanned = planned.filter(target => !provesSamePlanTarget(field, target, targetMeta, source));
  if (unprovablePlanned.length)
    fail(
      'EXACT_VISIBILITY',
      `${label}: Odoo ${source.major} does not reveal links to ${field.relation} records outside the field's domain, so exact() cannot prove same-plan targets match it: ${unprovablePlanned
        .slice(0, 20)
        .map(target => target.externalId)
        .join(', ')}${unprovablePlanned.length > 20 ? ', ...' : ''}`,
    );
}

/** Domain-bounded same-plan target check qualified for core Odoo 19
 * `product.template.taxes_id`. Odoo's RPC metadata does not expose
 * Python-defined `compute` methods or server-side create defaults and
 * normalizations, so general client-side domain evaluation cannot prove a
 * same-plan created target will match an arbitrary field domain. Only the
 * qualified core tuple is proven locally; every other server-applied domain
 * fails closed until the target exists in an earlier stage.
 */
function provesSamePlanTarget(field: FieldMetadata, target: PlannedTarget, targetMeta: Record<string, FieldMetadata>, source: ExactSource): boolean {
  if (
    source.major !== 19 ||
    source.model !== 'product.template' ||
    source.field !== 'taxes_id' ||
    field.relation !== 'account.tax' ||
    !equal(field.domain, [['type_tax_use', '=', 'sale']])
  )
    return false;
  const meta = targetMeta.type_tax_use;
  return (
    meta?.type === 'selection' &&
    meta.store === true &&
    meta.readonly === false &&
    meta.company_dependent === false &&
    !meta.translate &&
    Array.isArray(meta.selection) &&
    meta.selection.some(entry => Array.isArray(entry) && entry[0] === 'sale') &&
    target.values.type_tax_use === 'sale'
  );
}

/** The server ignores string domains, but check_company fields are described as
 * "<company domain> + <field domain>", whose last part it may apply. A list and
 * a string holding the same text look alike there, so only an empty or
 * always-true last part is safe. Odoo joins the parts with a top-level " + ".
 * Any string with one is treated as combined, even if it may be client-only:
 * a wrong refusal is visible, a hidden link is not.
 */
function mayEmbedServerDomain(domain: string): boolean {
  let topLevel = domain.replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g, '');
  for (let previous = ''; previous !== topLevel;) {
    previous = topLevel;
    topLevel = topLevel.replace(/\([^()[\]]*\)|\[[^()[\]]*\]/g, '');
  }
  return topLevel.includes(' + ') && !/\+ (?:\[\]|\(\[\]\)|\[\(1, '=', 1\)\]|\(\[\(1, '=', 1\)\]\))$/.test(domain);
}

function explicitCompanies(context: Row): number[] {
  if ('force_company' in context || 'company_id' in context)
    fail('EXACT_VISIBILITY', 'exact() requires allowed_company_ids without competing company context keys');
  const companies = context.allowed_company_ids;
  if (!Array.isArray(companies) || !companies.length)
    fail('EXACT_VISIBILITY', 'exact() requires explicit context.allowed_company_ids containing all authorized companies');
  companies.forEach(id => assertId(id, 'Exact company scope'));
  if (new Set(companies).size !== companies.length) fail('EXACT_VISIBILITY', 'Duplicate allowed_company_ids');
  return companies;
}

function completeCompanyRule(value: unknown, relation?: string): boolean {
  if (typeof value !== 'string') return false;
  const expression = value.replace(/\s/g, '').replace(/"/g, "'");
  if (['[]', "[(1,'=',1)]"].includes(expression)) return true;
  // Core res.company rules expose exactly the fully authorized set audited above.
  if (relation === 'res.company' && expression === "[('id','in',company_ids)]") return true;
  // Core accounting uses parent_of: every authorized company is included, plus
  // ancestors. The caller preserves any ancestor outside the explicit scope.
  return ['in', 'parent_of'].some(operator => {
    const company = `('company_id','${operator}',company_ids)`;
    return [`[${company}]`, `['|',('company_id','=',False),${company}]`, `['|',${company},('company_id','=',False)]`].includes(expression);
  });
}
