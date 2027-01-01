/**
 * Plan steps carried out ahead of the turn's plan (a move, pickup, delivery
 * or drop stored mid-planning so the next decision reads the real position).
 *
 * A step marked here is skipped when the turn's plan is executed; its saved
 * result still counts toward the turn's totals (cost, action, path).
 */

import type { TurnPlan } from '../../../shared/types/GameTypes';
import type { ExecutionResult } from './TurnExecutor';

/** Kept off the step itself so a result is never written out with the plan. */
const results = new WeakMap<TurnPlan, ExecutionResult>();

/** Mark a step as already carried out, and keep its result. */
export function markPreExecuted(step: TurnPlan, result: ExecutionResult): void {
  (step as { preExecuted?: boolean }).preExecuted = true;
  results.set(step, result);
}

/** True when the step has already been carried out. */
export function isPreExecuted(step: TurnPlan): boolean {
  return (step as { preExecuted?: boolean }).preExecuted === true;
}

/** The saved result of a step carried out early, if one was kept. */
export function preExecutedResultOf(step: TurnPlan): ExecutionResult | undefined {
  return results.get(step);
}
