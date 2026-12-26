import {
  OdooAccessError,
  OdooAuthError,
  OdooMissingError,
  OdooNetworkError,
  OdooProtocolError,
  OdooRpcError,
  OdooValidationError,
  documentSave,
} from '@godoo-dev/client';
import { plan } from './plan.js';
import { isResourceRef } from './dsl/types.js';
import { assertId, copy, digest, equal, fail, planTarget, resolveRefs, xmlid } from './state-utils.js';
import { StateError } from './state-types.js';
import type { ApplyOptions, ApplyResult, Mutation, OperationResult, Plan, RecoveryReceipt, Row, StateConnection } from './state-types.js';

/** Apply only the reviewed plan after fresh read-only validation. Each document save commits independently. */
export async function apply(reviewed: Plan, connection: StateConnection, options: ApplyOptions = {}): Promise<ApplyResult> {
  verifyReviewedPlan(reviewed);
  const original = copy(reviewed);
  const fresh = await plan(original.input, connection, original.options);
  if (!equal(original.target, fresh.target) || fresh.digest !== original.digest)
    fail('STALE_PLAN', 'Target or observed state changed; produce and review a fresh plan before applying');
  if (original.operations.some(op => op.type === 'create') && !options.journal)
    fail('RECOVERY_JOURNAL_REQUIRED', 'Creates require a durable RecoveryJournal.save callback before any writes');
  const run = new ApplyRun(original, connection, options);
  for (const operation of original.operations) await run.step(operation);
  return run.finish();
}

/** Offline integrity check of a saved plan: kind, version and digest. Not a freshness check. */
export function verifyReviewedPlan(reviewed: unknown): asserts reviewed is Plan {
  const candidate = reviewed as Plan | undefined;
  if (candidate?.kind !== 'stateman-plan' || candidate.version !== 2) fail('INVALID_PLAN', 'Apply requires a reviewed version-2 Stateman plan');
  const { digest: checksum, ...body } = candidate;
  if (digest(body) !== checksum) fail('PLAN_MODIFIED', 'Plan contents do not match the reviewed digest');
}

const definiteRefusalExceptions = new Set([
  'odoo.exceptions.RedirectWarning',
  'psycopg2.IntegrityError',
  'psycopg2.errors.CheckViolation',
  'psycopg2.errors.ExclusionViolation',
  'psycopg2.errors.ForeignKeyViolation',
  'psycopg2.errors.InvalidTextRepresentation',
  'psycopg2.errors.NotNullViolation',
  'psycopg2.errors.NumericValueOutOfRange',
  'psycopg2.errors.StringDataRightTruncation',
  'psycopg2.errors.UniqueViolation',
]);

// atlas: base/rpc-error-data-keys
// Odoo 18 returns JSON-RPC error.code 200 and Odoo 19 returns 0 (stringified by @godoo-dev/client).
function isDefiniteCreateRefusal(error: unknown): boolean {
  if (error instanceof OdooValidationError || error instanceof OdooAccessError || error instanceof OdooMissingError || error instanceof OdooAuthError)
    return true;
  if (!(error instanceof OdooRpcError) || error instanceof OdooNetworkError || error instanceof OdooProtocolError) return false;
  return (error.code === '200' || error.code === '0') && typeof error.data?.name === 'string' && definiteRefusalExceptions.has(error.data.name);
}

class ApplyRun {
  private readonly bindings: Record<string, number>;
  private readonly models: Map<string, string>;
  private readonly recovery: Map<string, RecoveryReceipt>;
  private readonly results: OperationResult[] = [];
  private readonly statuses = new Map<string, OperationResult['status']>();
  private halted = false;

  constructor(
    private readonly original: Plan,
    private readonly connection: StateConnection,
    private readonly options: ApplyOptions,
  ) {
    this.bindings = { ...original.bindings };
    this.models = new Map(original.resources.map(resource => [resource.externalId, resource.model]));
    this.recovery = new Map((original.options.recovery ?? []).map(receipt => [receipt.externalId, copy(receipt)]));
  }

  async step(operation: Mutation): Promise<void> {
    if (this.blocked(operation)) {
      this.record({ operation, status: 'skipped', message: 'Earlier required work did not commit' });
      return;
    }
    const attempt = { id: operation.id ?? this.bindings[operation.externalId], partial: false };
    try {
      await this.execute(operation, attempt);
      this.record({ operation, status: 'committed', id: attempt.id });
    } catch (error) {
      this.record({
        operation,
        status: 'failed',
        ...(attempt.id ? { id: attempt.id } : {}),
        error,
        message: error instanceof Error ? error.message : String(error),
        partial: attempt.partial,
      });
      if (this.options.stopOnError !== false) this.halted = true;
    }
  }

  async finish(): Promise<ApplyResult> {
    const results = this.results;
    const result: ApplyResult = {
      ok: false,
      committed: results.filter(r => r.status === 'committed').length,
      failed: results.filter(r => r.status === 'failed').length,
      skipped: results.filter(r => r.status === 'skipped').length,
      results,
      recovery: [...this.recovery.values()],
    };
    try {
      result.drift = await this.replan(result.recovery);
    } catch (error) {
      result.verificationError = error;
    }
    result.ok = result.failed === 0 && result.skipped === 0 && !!result.drift && result.drift.operations.length === 0;
    return result;
  }

  private blocked(operation: Mutation): boolean {
    return (
      this.halted ||
      operation.dependsOn.some(key => this.statuses.get(key) !== 'committed') ||
      (operation.type === 'activate' && this.results.some(result => result.status !== 'committed'))
    );
  }
  private record(result: OperationResult): void {
    this.results.push(result);
    this.statuses.set(result.operation.key, result.status);
  }

  private async execute(operation: Mutation, attempt: { id: number | undefined; partial: boolean }): Promise<void> {
    if (!equal(planTarget(await this.connection.identity()), this.original.target))
      fail('TARGET_CHANGED', 'Authenticated connection identity changed during apply');
    const values = this.resolvedValues(operation);
    if (operation.type === 'create') await this.create(operation, values, attempt);
    else if (operation.type === 'adopt') await this.adopt(operation, attempt);
    else await this.write(operation, values, attempt);
    if (operation.model === 'ir.model.fields') await this.checkFieldReady(operation, attempt.id);
  }

  private resolvedValues(operation: Mutation): Row {
    const values = resolveRefs(operation.values, this.bindings) as Row;
    // New Reference targets retain the ordinary symbolic marker in the saved
    // operation. Its exact model lives in the reviewed resource definitions.
    for (const [name, value] of Object.entries(operation.values)) {
      if (this.original.schema[operation.model]?.[name]?.type !== 'reference' || !isResourceRef(value)) continue;
      const model = this.models.get(value.externalId);
      if (!model) fail('UNRESOLVED_REFERENCE', `No managed model for ${value.externalId}`);
      values[name] = `${model},${values[name]}`;
    }
    return values;
  }

  private async create(operation: Mutation, values: Row, attempt: { id: number | undefined; partial: boolean }): Promise<void> {
    const target = this.original.target;
    const receipt: RecoveryReceipt = {
      version: 1,
      target,
      externalId: operation.externalId,
      model: operation.model,
      intent: digest({ model: operation.model, values, target }),
      state: 'pending',
    };
    // A crash between RPC commit and returned ID leaves an explicit uncertain
    // receipt instead of silently allowing a duplicate on the next run.
    await this.save(receipt);
    attempt.partial = true;
    let id: number;
    try {
      id = await this.saveDocument(operation, values);
    } catch (error) {
      if (isDefiniteCreateRefusal(error)) {
        await this.saveRefused({ ...receipt, state: 'refused' }, error);
        attempt.partial = false;
      }
      throw error;
    }
    attempt.id = id;
    this.bindings[operation.externalId] = id;
    await this.save({ ...receipt, state: 'record-created', id });
    await this.register(operation, id);
    await this.save({ ...receipt, state: 'complete', id });
  }

  private async adopt(operation: Mutation, attempt: { id: number | undefined; partial: boolean }): Promise<void> {
    const id = attempt.id;
    assertId(id, operation.externalId);
    attempt.partial = true;
    await this.register(operation, id);
    const receipt = this.recovery.get(operation.externalId);
    if (receipt) await this.save({ ...receipt, state: 'complete', id });
  }

  private async write(operation: Mutation, values: Row, attempt: { id: number | undefined; partial: boolean }): Promise<void> {
    const id = attempt.id;
    assertId(id, operation.externalId);
    // Activation is final, including after actual post-write reads of all
    // dependencies. Exclude only other pending active=true differences.
    if (operation.type === 'activate') await this.checkActivationReady();
    attempt.partial = true;
    if (operation.type !== 'delete') {
      await this.saveDocument(operation, values, id);
      return;
    }
    if ((await this.connection.client.unlink(operation.model, [id])) !== true) fail('WRITE_REJECTED', `${operation.key}: Odoo returned a non-success result`);
  }

  private async saveDocument(operation: Mutation, values: Row, id?: number): Promise<number> {
    // atlas: base/web-document-read-save
    const rows = await documentSave(this.connection.client, operation.model, values, { id, context: operation.context });
    const saved = Array.isArray(rows) && rows.length === 1 ? rows[0]?.id : undefined;
    if (id !== undefined && saved !== id) fail('WRITE_REJECTED', `${operation.key}: Odoo returned a non-success result`);
    assertId(saved, operation.externalId);
    return saved;
  }

  private async replan(recovery: RecoveryReceipt[]): Promise<Plan> {
    const fresh = await plan(this.original.input, this.connection, { ...this.original.options, recovery });
    if (!equal(fresh.target, this.original.target)) fail('TARGET_CHANGED', 'Authenticated connection identity changed during apply');
    return fresh;
  }

  private async checkActivationReady(): Promise<void> {
    const check = await this.replan([...this.recovery.values()]);
    const remaining = check.operations.filter(op => op.type !== 'activate' && op.type !== 'deactivate');
    if (remaining.length) fail('DEPENDENCIES_NOT_READY', `Refusing cron activation: fresh plan still needs ${remaining.map(op => op.key).join(', ')}`);
  }

  private async checkFieldReady(operation: Mutation, id: number | undefined): Promise<void> {
    const client = this.connection.client;
    const rows = await client.searchRead('ir.model.fields', [['id', '=', id]], { fields: ['model', 'name'], context: operation.context });
    if (rows.length !== 1) fail('FIELD_NOT_READY', `${operation.externalId}: created/updated metadata is not visible`);
    const metadata = await client.call<Record<string, { type: string; store?: boolean; readonly?: boolean }>>(String(rows[0].model), 'fields_get', [], {
      attributes: ['type', 'store', 'readonly'],
      context: operation.context,
    });
    const field = metadata[String(rows[0].name)];
    if (!field || field.type !== 'json' || field.store !== false || field.readonly !== true)
      fail('FIELD_NOT_READY', `${operation.externalId}: fresh target-model metadata is not ready; dependent operations are blocked`);
  }

  private async save(receipt: RecoveryReceipt): Promise<void> {
    this.recovery.set(receipt.externalId, copy(receipt));
    if (!this.options.journal) return;
    try {
      await this.options.journal.save(copy(receipt));
    } catch (error) {
      this.halted = true;
      throw error;
    }
  }

  private async saveRefused(receipt: RecoveryReceipt, refusal: unknown): Promise<void> {
    if (this.options.journal) {
      try {
        await this.options.journal.save(copy(receipt));
      } catch (journalError) {
        this.halted = true;
        const refusedMessage = refusal instanceof Error ? refusal.message : String(refusal);
        const journalMessage = journalError instanceof Error ? journalError.message : String(journalError);
        throw new StateError('RECOVERY_JOURNAL_FAILED', `Create refused by Odoo (${refusedMessage}), and saving refused receipt failed: ${journalMessage}`, {
          cause: { refusal, journalError },
        });
      }
    }
    this.recovery.set(receipt.externalId, copy(receipt));
  }

  private async register(operation: Mutation, id: number): Promise<void> {
    const { module, name } = xmlid(operation.externalId);
    const rows = await this.connection.client.searchRead(
      'ir.model.data',
      [
        ['module', '=', module],
        ['name', '=', name],
      ],
      {
        fields: ['id', 'model', 'res_id'],
        limit: 2,
        order: 'id',
        context: operation.context,
      },
    );
    if (rows.length) {
      if (rows.length !== 1 || rows[0].model !== operation.model || rows[0].res_id !== id)
        fail('IDENTITY_COLLISION', `Concurrent XML-ID collision for ${operation.externalId}`);
      return;
    }
    const bindingId = await this.connection.client.create(
      'ir.model.data',
      { module, name, model: operation.model, res_id: id, noupdate: true },
      operation.context,
    );
    assertId(bindingId, `XML ID ${operation.externalId}`);
  }
}
