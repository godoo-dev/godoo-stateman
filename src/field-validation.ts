import { isLookupRef, isResourceRef } from './dsl/types.js';
import { isCompanyValues, isExact } from './dsl/scoped-values.js';
import type { CompanyValues } from './dsl/scoped-values.js';
import type { FieldMetadata } from './state-types.js';

/** A field-value contract violation, shared by live planning and offline lint. */
export interface FieldValueIssue {
  code: 'READONLY_FIELD' | 'INVALID_SELECTION' | 'INVALID_FIELD_TYPE' | 'EXACT_UNSUPPORTED' | 'COMPANY_VALUE_UNSUPPORTED' | 'COMPANY_VALUE_INVALID';
  message: string;
}

const stringTypes = new Set(['char', 'text', 'html', 'date', 'datetime', 'binary']);
export const companyValueTypes = ['many2one', 'char', 'text', 'html', 'boolean', 'integer', 'float', 'monetary', 'selection', 'date', 'datetime'];
const scalarTypes = new Set(['boolean', 'integer', 'float', 'monetary', ...stringTypes]);

// atlas: base/manual-field-create-and-write
/** computedField() declares state='manual'; Odoo 18/19 report ir.model.fields.state as readonly. */
function nativeReadonlyWrite(model: string, name: string, raw: unknown): boolean {
  return model === 'ir.model.fields' && name === 'state' && raw === 'manual';
}

const describe = (value: unknown): string =>
  isResourceRef(value) ? 'a managed ref' : isLookupRef(value) ? 'a lookup' : Array.isArray(value) ? 'a list' : value === null ? 'null' : typeof value;

/** Shared eligibility and entry-shape rules for companyValues(); used by the live planner and offline lint. */
export function companyValuesIssue(label: string, field: FieldMetadata, raw: CompanyValues): FieldValueIssue | undefined {
  if (!field.company_dependent || field.translate || field.readonly || !companyValueTypes.includes(field.type))
    return { code: 'COMPANY_VALUE_UNSUPPORTED', message: `${label}: companyValues() requires a writable non-translated scalar company-dependent field` };
  const isEntry = (entry: unknown): boolean =>
    !!entry && typeof entry === 'object' && !Array.isArray(entry) && 'company' in entry && 'value' in entry && (entry as { company: unknown }).company != null;
  if (!Array.isArray(raw.entries) || !raw.entries.length || !raw.entries.every(isEntry))
    return { code: 'COMPANY_VALUE_INVALID', message: `${label}: expected explicit company/value entries` };
  return undefined;
}

/** Checks the authored shape of one direct field value against its observed metadata. */
export function fieldValueIssue(model: string, name: string, field: FieldMetadata, raw: unknown): FieldValueIssue | undefined {
  const label = `${model}.${name}`;
  if (isCompanyValues(raw)) {
    const shape = companyValuesIssue(label, field, raw);
    if (shape) return shape;
  }
  // atlas: base/readonly-stored-field-write
  // readonly=true, store=true does not tell whether Odoo keeps a written value: it saves
  // account.tax.company_id but ignores create_date (which plan() refuses as a system field).
  // Allow stored fields here; reject non-stored readonly fields.
  if (field.readonly === true && field.store !== true && !nativeReadonlyWrite(model, name, raw))
    return { code: 'READONLY_FIELD', message: `${label} is readonly in the observed schema; writes are rejected` };
  if (isExact(raw)) {
    if (field.type !== 'many2many' || !field.relation || field.store !== true || field.company_dependent)
      return { code: 'EXACT_UNSUPPORTED', message: `${label}: exact() requires a writable stored ordinary M2M field` };
    return undefined;
  }
  if (isCompanyValues(raw)) {
    for (const entry of Array.isArray(raw.entries) ? raw.entries : []) {
      const issue = entry && typeof entry === 'object' && 'value' in entry ? scalarIssue(label, field, entry.value) : undefined;
      if (issue) return { ...issue, message: `${issue.message} (companyValues entry)` };
    }
    return undefined;
  }
  return directValueIssue(model, name, field, raw);
}

/** Odoo 18/19 declare ir.actions.client.params as binary, while its inverse accepts a plain JSON object. */
function directValueIssue(model: string, name: string, field: FieldMetadata, raw: unknown): FieldValueIssue | undefined {
  const label = `${model}.${name}`;
  if (model === 'ir.actions.client' && name === 'params') {
    // atlas: base/client-action-params-encoding
    // Odoo stores a string unchecked and evaluates it as Python on every read, so JSON text with true or null breaks reads.
    if (typeof raw === 'string') return { code: 'INVALID_FIELD_TYPE', message: `${label}: expects a plain object, not a string` };
    if (!!raw && typeof raw === 'object' && !Array.isArray(raw) && !isResourceRef(raw) && !isLookupRef(raw)) return undefined;
  }
  return valueIssue(label, field, raw);
}

function valueIssue(label: string, field: FieldMetadata, raw: unknown): FieldValueIssue | undefined {
  if (field.type === 'many2one') {
    if (raw === false || raw === null || isResourceRef(raw) || isLookupRef(raw) || (Number.isSafeInteger(raw) && (raw as number) > 0)) return undefined;
    return { code: 'INVALID_FIELD_TYPE', message: `${label}: many2one expects false, null, a positive ID, a managed ref or a lookup, not ${describe(raw)}` };
  }
  if (field.type === 'one2many' || field.type === 'many2many') {
    if (Array.isArray(raw)) return undefined;
    return { code: 'INVALID_FIELD_TYPE', message: `${label}: ${field.type} expects a list or exact(), not ${describe(raw)}` };
  }
  return scalarIssue(label, field, raw);
}

function scalarIssue(label: string, field: FieldMetadata, raw: unknown): FieldValueIssue | undefined {
  if (field.type === 'selection') return selectionIssue(label, field, raw);
  if (field.type === 'many2one') return valueIssue(label, field, raw);
  if (!scalarTypes.has(field.type)) return undefined;
  if (isResourceRef(raw) || isLookupRef(raw)) return { code: 'INVALID_FIELD_TYPE', message: `${label}: ${field.type} fields do not accept ${describe(raw)}` };
  const valid =
    field.type === 'boolean'
      ? typeof raw === 'boolean'
      : field.type === 'integer'
        ? Number.isSafeInteger(raw)
        : field.type === 'float' || field.type === 'monetary'
          ? typeof raw === 'number' && Number.isFinite(raw)
          : typeof raw === 'string' || raw === false || raw === null;
  return valid ? undefined : { code: 'INVALID_FIELD_TYPE', message: `${label}: ${field.type} does not accept ${describe(raw)}` };
}

function selectionIssue(label: string, field: FieldMetadata, raw: unknown): FieldValueIssue | undefined {
  if (raw === false || raw === null) return undefined;
  if (typeof raw !== 'string') return { code: 'INVALID_SELECTION', message: `${label}: selection expects a key string, false or null, not ${describe(raw)}` };
  if (!Array.isArray(field.selection)) return { code: 'INVALID_SELECTION', message: `${label}: selection metadata is unavailable; ${raw} cannot be checked` };
  if (!field.selection.some(pair => Array.isArray(pair) && pair[0] === raw))
    return { code: 'INVALID_SELECTION', message: `${label}: ${JSON.stringify(raw)} is not an allowed selection key` };
  return undefined;
}
