import type { Schema } from './state-types.js';

export interface LintDiagnostic {
  readonly code: string;
  readonly severity: 'error' | 'warning' | 'info';
  readonly externalId: string;
  readonly field?: string;
  readonly message: string;
  readonly path?: string;
}

/** Portable fields_get evidence for offline lint. Absence is not proof that a model or field does not exist. */
export interface SchemaSnapshot {
  format: 'godoo-schema-snapshot';
  version: 1;
  odooMajor: number;
  requiredAddons?: string[];
  /** Caller-supplied; capture never reads the clock. */
  capturedAt?: string;
  schema: Schema;
}
