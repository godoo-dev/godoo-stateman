import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { register } from 'tsx/esm/api';
import type { Inspection } from './inspect.js';
import { StateError } from './state-types.js';
import { checkPlanOptions, copy } from './state-utils.js';
import type { Plan, PlanOptions } from './state-types.js';

/** What a policy sees before any connection module is loaded. Always a detached copy. */
export interface PolicyInput {
  command: 'plan' | 'drift' | 'apply';
  /** Rendered input: loaded resources for plan/drift, the reviewed plan's input for apply. */
  input: Inspection;
  /** Planning options from the command or the reviewed plan. */
  options: PlanOptions;
  /** The verified saved plan, for apply only. */
  plan?: Plan;
}
export interface PolicyDecision {
  allowed: boolean;
  reason?: string;
}
export type PolicyFn = (input: PolicyInput) => PolicyDecision | Promise<PolicyDecision>;

/** Runs a policy on a detached clone. Denials and malformed decisions throw StateError; policy errors propagate. */
export async function evaluatePolicy(policy: PolicyFn, input: PolicyInput): Promise<PolicyDecision> {
  checkPlanOptions(input.options);
  if (input.plan) checkPlanOptions(input.plan.options, 'INVALID_PLAN');
  const decision: unknown = await policy(copy(input));
  if (!decision || typeof decision !== 'object' || typeof (decision as PolicyDecision).allowed !== 'boolean')
    throw new StateError('POLICY_INVALID', 'Policy must return an object with a boolean allowed property');
  const { allowed, reason } = decision as PolicyDecision;
  if (!allowed) throw new StateError('POLICY_DENIED', `Policy denied ${input.command}${typeof reason === 'string' && reason ? `: ${reason}` : ''}`);
  return { allowed, ...(typeof reason === 'string' ? { reason } : {}) };
}

/** Loads a trusted policy module (default or policy export) with the same trust model as --connection. */
export async function loadPolicy(path: string): Promise<PolicyFn> {
  const loader = register({ namespace: randomUUID() });
  try {
    const module = (await loader.import(pathToFileURL(resolve(path)).href, import.meta.url)) as { default?: unknown; policy?: unknown };
    const policy = module.default ?? module.policy;
    if (typeof policy !== 'function') throw new StateError('INVALID_POLICY_MODULE', 'Policy module must export a policy function as default or policy');
    return policy as PolicyFn;
  } finally {
    await loader.unregister();
  }
}
