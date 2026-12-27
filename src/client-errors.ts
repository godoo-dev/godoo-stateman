import { types } from 'node:util';
import { OdooAccessError, OdooAuthError, OdooMissingError, OdooNetworkError, OdooProtocolError, OdooRpcError, OdooValidationError } from '@godoo-dev/client';
import { record } from './state-utils.js';

export type OdooRpcErrorKind = 'OdooValidationError' | 'OdooAccessError' | 'OdooMissingError' | 'OdooAuthError' | 'OdooRpcError';

export interface ClassifiedOdooRpcError {
  kind: OdooRpcErrorKind;
  code?: string;
  exceptionName?: string;
  firstArgument?: unknown;
}

const rpcErrorJsonTag: Record<OdooRpcErrorKind, string> = {
  OdooValidationError: 'VALIDATION_ERROR',
  OdooAccessError: 'ACCESS_ERROR',
  OdooMissingError: 'MISSING_ERROR',
  OdooAuthError: 'AUTH_ERROR',
  OdooRpcError: 'RPC_ERROR',
};

function sameRealmKind(error: unknown): OdooRpcErrorKind | undefined {
  if (error instanceof OdooValidationError) return 'OdooValidationError';
  if (error instanceof OdooAccessError) return 'OdooAccessError';
  if (error instanceof OdooMissingError) return 'OdooMissingError';
  if (error instanceof OdooAuthError) return 'OdooAuthError';
  if (error instanceof OdooRpcError) return 'OdooRpcError';
  return undefined;
}

function hasRpcErrorShape(error: Error): error is Error & { code?: string; data?: Record<string, unknown>; toJSON: () => unknown } {
  if (!Object.hasOwn(error, 'code') || !Object.hasOwn(error, 'data')) return false;
  const { code, data } = error as { code?: unknown; data?: unknown };
  if (code !== undefined && typeof code !== 'string') return false;
  if (data !== undefined && !record(data)) return false;
  return !Object.hasOwn(error, 'toJSON') && typeof (error as { toJSON?: unknown }).toJSON === 'function';
}

function extractMetadata(kind: OdooRpcErrorKind, code: unknown, data: unknown): ClassifiedOdooRpcError {
  const safeCode = typeof code === 'string' ? code : undefined;
  if (!record(data)) return { kind, code: safeCode };
  const exceptionName = typeof data.name === 'string' ? data.name : undefined;
  const firstArgument = Array.isArray(data.arguments) ? data.arguments[0] : undefined;
  return { kind, code: safeCode, exceptionName, firstArgument };
}

/**
 * Classifies `@godoo-dev/client` RPC errors across ESM namespaces and duplicate
 * package copies (e.g. `tsx`'s isolated loader in `cli.ts`), failing closed on
 * transport/protocol errors, generic `Error`s and unrecognized shapes.
 */
export function classifyOdooRpcError(error: unknown): ClassifiedOdooRpcError | undefined {
  try {
    if (error instanceof OdooNetworkError || error instanceof OdooProtocolError) return undefined;
    const direct = sameRealmKind(error);
    if (direct) {
      const rpc = error as OdooRpcError;
      return extractMetadata(direct, rpc.code, rpc.data);
    }
    if (!types.isNativeError(error) || Object.getPrototypeOf(error) === Error.prototype) return undefined;
    if (typeof error.name !== 'string' || !Object.hasOwn(rpcErrorJsonTag, error.name)) return undefined;
    const kind = error.name as OdooRpcErrorKind;
    if (!hasRpcErrorShape(error)) return undefined;
    const json: unknown = error.toJSON();
    if (!record(json) || json.error !== rpcErrorJsonTag[kind] || json.message !== error.message) return undefined;
    return extractMetadata(kind, error.code, error.data);
  } catch {
    return undefined;
  }
}
