import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  OdooAccessError,
  OdooAuthError,
  OdooMissingError,
  OdooNetworkError,
  OdooProtocolError,
  OdooRpcError,
  OdooTimeoutError,
  OdooValidationError,
} from '@godoo-dev/client';
import { main } from '../src/cli.js';
import { classifyOdooRpcError } from '../src/client-errors.js';
import { readRecoveryJournal } from '../src/journal.js';
import { FakeClient } from './fake-client.js';

type FaultSpec =
  | { kind: 'validation' }
  | { kind: 'access' }
  | { kind: 'missing' }
  | { kind: 'auth' }
  | { kind: 'rpc'; code?: string; data?: Record<string, unknown> }
  | { kind: 'network' }
  | { kind: 'timeout' }
  | { kind: 'protocol' }
  | { kind: 'generic' };

type SharedHarness = {
  client?: FakeClient;
  createFault?: FaultSpec;
  schemaFault?: FaultSpec;
  lastError?: unknown;
};

const shared = globalThis as { __statemanCrossRealmTest?: SharedHarness };
const stateman = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const clientModuleUrl = import.meta.resolve('@godoo-dev/client');
let area = '';

async function runCli(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    const code = await main(args);
    return {
      code,
      out: log.mock.calls.map(call => String(call[0])).join('\n'),
      err: error.mock.calls.map(call => String(call[0])).join('\n'),
    };
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
}

beforeAll(async () => {
  area = await mkdtemp(join(tmpdir(), 'stateman-cross-realm-'));
  await writeFile(
    join(area, 'resources.mts'),
    `import { resource } from ${JSON.stringify(stateman)};\nexport const item = resource('x', 'cli.item', { name: 'Item' });\n`,
  );
  // Imports @godoo-dev/client inside tsx's isolated namespace so thrown errors
  // have distinct constructors from Stateman's own @godoo-dev/client import.
  await writeFile(
    join(area, 'connection.mts'),
    `import {
  OdooAccessError,
  OdooAuthError,
  OdooMissingError,
  OdooNetworkError,
  OdooProtocolError,
  OdooRpcError,
  OdooTimeoutError,
  OdooValidationError,
} from ${JSON.stringify(clientModuleUrl)};

function makeError(spec: { kind: string; code?: string; data?: Record<string, unknown> }): Error {
  let err: Error;
  switch (spec.kind) {
    case 'validation':
      err = new OdooValidationError('missing required field');
      break;
    case 'access':
      err = new OdooAccessError('permission denied');
      break;
    case 'missing':
      err = new OdooMissingError('referenced record missing');
      break;
    case 'auth':
      err = new OdooAuthError('access denied');
      break;
    case 'rpc':
      err = new OdooRpcError('server rpc error', { code: spec.code, data: spec.data });
      break;
    case 'network':
      err = new OdooNetworkError('connection reset', new Error('ECONNRESET'));
      break;
    case 'timeout':
      err = new OdooTimeoutError('timed out', new Error('ETIMEDOUT'));
      break;
    case 'protocol':
      err = new OdooProtocolError('malformed jsonrpc response');
      break;
    default:
      err = new Error('unexpected client error');
      break;
  }
  harness.lastError = err;
  return err;
}

const harness = (globalThis as { __statemanCrossRealmTest?: any }).__statemanCrossRealmTest!;
const client = harness.client;
client.failure = harness.createFault
  ? (method: string, model: string) => (method === 'create' && model === 'x' ? makeError(harness.createFault) : undefined)
  : undefined;
client.schemaError = harness.schemaFault ? makeError(harness.schemaFault) : undefined;
export default client.connection();
`,
  );
});

afterAll(async () => {
  await rm(area, { recursive: true, force: true });
  delete shared.__statemanCrossRealmTest;
});

describe('cross-realm @godoo-dev/client errors through CLI tsx namespace', () => {
  it.each<[string, FaultSpec, new (...args: never[]) => Error]>([
    ['OdooValidationError', { kind: 'validation' }, OdooValidationError],
    ['OdooAccessError', { kind: 'access' }, OdooAccessError],
    ['OdooMissingError', { kind: 'missing' }, OdooMissingError],
    ['OdooAuthError', { kind: 'auth' }, OdooAuthError],
    ['OdooRpcError (200 UniqueViolation)', { kind: 'rpc', code: '200', data: { name: 'psycopg2.errors.UniqueViolation' } }, OdooRpcError],
    ['OdooRpcError (0 UniqueViolation)', { kind: 'rpc', code: '0', data: { name: 'psycopg2.errors.UniqueViolation' } }, OdooRpcError],
  ])('CLI apply marks cross-namespace %s create refusal as refused', async (label, fault, LocalCtor) => {
    const slug = label.replace(/[^a-z0-9]+/gi, '-').toLowerCase();
    const planPath = join(area, `plan-${slug}.json`);
    const journalPath = join(area, `journal-${slug}.json`);
    const resultPath = join(area, `result-${slug}.json`);

    shared.__statemanCrossRealmTest = { client: new FakeClient() };
    const planned = await runCli(['plan', join(area, 'resources.mts'), '--connection', join(area, 'connection.mts'), '--out', planPath]);
    expect(planned.code).toBe(0);

    shared.__statemanCrossRealmTest.createFault = fault;
    const applied = await runCli(['apply', planPath, '--connection', join(area, 'connection.mts'), '--journal', journalPath, '--out', resultPath]);
    expect(applied.code).toBe(1);
    // Prove the error genuinely crossed tsx's isolated namespace boundary.
    expect(shared.__statemanCrossRealmTest.lastError).toBeInstanceOf(Error);
    expect(shared.__statemanCrossRealmTest.lastError instanceof LocalCtor).toBe(false);

    const result = JSON.parse(await readFile(resultPath, 'utf8'));
    expect(result.ok).toBe(false);
    expect(result.results[0]).toMatchObject({ status: 'failed', partial: false });
    expect(result.recovery).toEqual([expect.objectContaining({ externalId: 'cli.item', state: 'refused' })]);
    expect(await readRecoveryJournal(journalPath)).toEqual([expect.objectContaining({ externalId: 'cli.item', state: 'refused' })]);

    // Subsequent plan with the journal is not blocked by RECOVERY_REQUIRED.
    shared.__statemanCrossRealmTest.createFault = undefined;
    const replan = await runCli(['plan', join(area, 'resources.mts'), '--connection', join(area, 'connection.mts'), '--journal', journalPath]);
    expect(replan.code).toBe(0);
  });

  it.each<[string, FaultSpec, new (...args: never[]) => Error]>([
    ['OdooNetworkError', { kind: 'network' }, OdooNetworkError],
    ['OdooTimeoutError', { kind: 'timeout' }, OdooTimeoutError],
    ['OdooProtocolError', { kind: 'protocol' }, OdooProtocolError],
    ['OdooRpcError (429 rate_limited)', { kind: 'rpc', code: 'rate_limited', data: { retryAfterSeconds: 5 } }, OdooRpcError],
    ['OdooRpcError (proxy -32000)', { kind: 'rpc', code: '-32000', data: { name: 'psycopg2.errors.UniqueViolation' } }, OdooRpcError],
    ['OdooRpcError (psycopg2.OperationalError)', { kind: 'rpc', code: '200', data: { name: 'psycopg2.OperationalError' } }, OdooRpcError],
    ['generic Error', { kind: 'generic' }, OdooRpcError],
  ])('CLI apply keeps cross-namespace %s create failure pending and fail-closed', async (label, fault, LocalCtor) => {
    const slug = label.replace(/[^a-z0-9]+/gi, '-').toLowerCase();
    const planPath = join(area, `pending-plan-${slug}.json`);
    const journalPath = join(area, `pending-journal-${slug}.json`);
    const resultPath = join(area, `pending-result-${slug}.json`);

    shared.__statemanCrossRealmTest = { client: new FakeClient() };
    expect((await runCli(['plan', join(area, 'resources.mts'), '--connection', join(area, 'connection.mts'), '--out', planPath])).code).toBe(0);

    shared.__statemanCrossRealmTest.createFault = fault;
    const applied = await runCli(['apply', planPath, '--connection', join(area, 'connection.mts'), '--journal', journalPath, '--out', resultPath]);
    expect(applied.code).toBe(1);
    expect(shared.__statemanCrossRealmTest.lastError instanceof LocalCtor).toBe(false);

    const result = JSON.parse(await readFile(resultPath, 'utf8'));
    expect(result.results[0]).toMatchObject({ status: 'failed', partial: true });
    expect(result.recovery).toEqual([expect.objectContaining({ externalId: 'cli.item', state: 'pending' })]);

    shared.__statemanCrossRealmTest.createFault = undefined;
    const blocked = await runCli(['plan', join(area, 'resources.mts'), '--connection', join(area, 'connection.mts'), '--journal', journalPath]);
    expect(blocked.code).toBe(1);
    expect(JSON.parse(blocked.err)).toMatchObject({ code: 'RECOVERY_REQUIRED' });
  });

  it('CLI plan translates cross-namespace OdooAccessError and OdooRpcError KeyError but leaves network errors raw', async () => {
    shared.__statemanCrossRealmTest = { client: new FakeClient(), schemaFault: { kind: 'access' } };
    const denied = await runCli(['plan', join(area, 'resources.mts'), '--connection', join(area, 'connection.mts')]);
    expect(denied.code).toBe(1);
    expect(shared.__statemanCrossRealmTest.lastError instanceof OdooAccessError).toBe(false);
    expect(JSON.parse(denied.err)).toMatchObject({ code: 'METADATA_INACCESSIBLE' });

    shared.__statemanCrossRealmTest = {
      client: new FakeClient(),
      schemaFault: { kind: 'rpc', code: '200', data: { name: 'builtins.KeyError', arguments: ['x'] } },
    };
    const missing = await runCli(['plan', join(area, 'resources.mts'), '--connection', join(area, 'connection.mts')]);
    expect(missing.code).toBe(1);
    expect(shared.__statemanCrossRealmTest.lastError instanceof OdooRpcError).toBe(false);
    expect(JSON.parse(missing.err)).toMatchObject({ code: 'MODEL_MISSING' });

    shared.__statemanCrossRealmTest = { client: new FakeClient(), schemaFault: { kind: 'network' } };
    const network = await runCli(['plan', join(area, 'resources.mts'), '--connection', join(area, 'connection.mts')]);
    expect(network.code).toBe(1);
    expect(shared.__statemanCrossRealmTest.lastError instanceof OdooNetworkError).toBe(false);
    expect(JSON.parse(network.err)).toMatchObject({ code: 'ERROR' });
  });
});

describe('classifyOdooRpcError anti-spoofing and fail-closed guards', () => {
  it('rejects generic Errors, plain objects, mismatched or throwing toJSON, and transport subclasses', () => {
    const renamed = new Error('spoofed');
    renamed.name = 'OdooValidationError';
    expect(classifyOdooRpcError(renamed)).toBeUndefined();

    const decorated = Object.assign(new Error('spoofed'), {
      name: 'OdooValidationError',
      code: undefined,
      data: undefined,
      toJSON: () => ({ error: 'VALIDATION_ERROR', message: 'spoofed' }),
    });
    expect(classifyOdooRpcError(decorated)).toBeUndefined();

    const plainObject = {
      name: 'OdooValidationError',
      message: 'spoofed',
      code: undefined,
      data: undefined,
      toJSON: () => ({ error: 'VALIDATION_ERROR', message: 'spoofed' }),
    };
    expect(classifyOdooRpcError(plainObject)).toBeUndefined();

    class WrongTagError extends Error {
      code?: string = undefined;
      data?: Record<string, unknown> = undefined;
      constructor(message: string) {
        super(message);
        this.name = 'OdooValidationError';
      }
      toJSON() {
        return { error: 'NETWORK_ERROR', message: this.message };
      }
    }
    expect(classifyOdooRpcError(new WrongTagError('spoofed'))).toBeUndefined();

    class ThrowingToJsonError extends Error {
      code?: string = undefined;
      data?: Record<string, unknown> = undefined;
      constructor(message: string) {
        super(message);
        this.name = 'OdooValidationError';
      }
      toJSON(): never {
        throw new Error('boom');
      }
    }
    expect(classifyOdooRpcError(new ThrowingToJsonError('spoofed'))).toBeUndefined();

    const renamedNetwork = new OdooNetworkError('reset', new Error('ECONNRESET'));
    renamedNetwork.name = 'OdooRpcError';
    expect(classifyOdooRpcError(renamedNetwork)).toBeUndefined();

    class NonStringNameError extends Error {
      code?: string = '-32000';
      data?: Record<string, unknown> = undefined;
      constructor(message: string) {
        super(message);
        (this as { name: unknown }).name = ['OdooRpcError'];
      }
      toJSON() {
        return { error: 'RPC_ERROR', message: this.message };
      }
    }
    expect(classifyOdooRpcError(new NonStringNameError('proxy'))).toBeUndefined();

    class ThrowingGetterError extends Error {
      code?: string = undefined;
      data?: Record<string, unknown> = undefined;
      override get name(): string {
        throw new Error('name getter boom');
      }
      get toJSON(): () => unknown {
        throw new Error('toJSON getter boom');
      }
    }
    expect(classifyOdooRpcError(new ThrowingGetterError('boom'))).toBeUndefined();

    const throwingDataName = new OdooRpcError('boom', {
      code: '200',
      data: Object.defineProperty({}, 'name', {
        enumerable: true,
        get() {
          throw new Error('data.name boom');
        },
      }),
    });
    expect(classifyOdooRpcError(throwingDataName)).toBeUndefined();

    const throwingDataArgs = new OdooRpcError('boom', {
      code: '200',
      data: Object.defineProperty({ name: 'builtins.KeyError' }, 'arguments', {
        enumerable: true,
        get() {
          throw new Error('data.arguments boom');
        },
      }),
    });
    expect(classifyOdooRpcError(throwingDataArgs)).toBeUndefined();
  });
});
