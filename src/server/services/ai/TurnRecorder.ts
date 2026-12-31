/**
 * TurnRecorder — collects what a bot turn actually executed, for the game log.
 *
 * The plan a bot composes is not a record of its turn: a build is redrawn and
 * re-priced by the server, a deliver or drop is skipped when the train is not
 * at a city, some deliveries run before the plan exists, and a plan can be
 * replaced after part of it has already been executed. This module records
 * each action as TurnExecutor runs it, with the result the server returned.
 *
 * The record lives in AsyncLocalStorage for the duration of one
 * `AIStrategyEngine.takeTurn` call, so turns of different games running at the
 * same time never share it. Outside such a call every function here is a no-op.
 *
 * Read-only with respect to the game: nothing here feeds back into a decision.
 */

import { AsyncLocalStorage } from 'async_hooks';
import {
  AIActionType,
  StrategicRoute,
  TrackSegment,
  TurnPlan,
  WorldSnapshot,
} from '../../../shared/types/GameTypes';
import type { ExecutionResult } from './TurnExecutor';

/** A built track section, as logged. */
export interface LoggedSegment {
  from: { row: number; col: number };
  to: { row: number; col: number };
  cost: number;
}

/** Fields shared by every logged step. Present only when the step failed. */
interface LoggedStepOutcome {
  outcome?: 'rejected';
  rejectionCode?: string;
  /** The error text of a failed step. */
  error?: string;
}

/**
 * One executed step of a bot turn, as written to the game log. A superset of
 * the client's `TimelineStep` (which is built from the plan, for animation).
 * Card ids in `drawn` use the `deck_draw_pile` encoding: a demand card is its
 * id, an event card is minus its id.
 */
export type LoggedTimelineStep = LoggedStepOutcome & (
  | { type: 'move'; path: { row: number; col: number }[]; fee?: number }
  | { type: 'deliver'; loadType: string; city: string; payment: number; cardId: number; drawn?: number[]; loadsLost?: string[] }
  | { type: 'pickup'; loadType: string; city: string }
  | { type: 'drop'; loadType: string; city: string }
  | { type: 'build'; segmentsBuilt: number; cost: number; segments?: LoggedSegment[] }
  | { type: 'upgrade'; trainType: string; cost?: number; kind?: 'upgrade' | 'crossgrade' }
  | { type: 'discard'; discarded?: number[]; drawn?: number[] }
);

/** The route a turn set out to follow, as logged. */
export interface LoggedRoute {
  stops: Array<{ action: string; loadType: string; city: string; cardId?: number | null }>;
  currentStopIndex: number;
}

/** One action TurnExecutor ran: the plan step, and what came back. */
export interface ExecutedStep {
  step: TurnPlan;
  /** Null when the action threw instead of returning a result. */
  result: ExecutionResult | null;
  error?: string;
}

/** Everything recorded for one bot turn. */
export interface TurnRecord {
  executed: ExecutedStep[];
  /** The steps of the plan the turn ended with, in plan order. */
  finalSteps: TurnPlan[] | null;
  routePlanned: LoggedRoute | null;
}

const storage = new AsyncLocalStorage<TurnRecord>();

/** Run `fn` with a fresh turn record; the record is handed to `fn` as well. */
export function runWithTurnRecord<T>(fn: (record: TurnRecord) => Promise<T>): Promise<T> {
  const record: TurnRecord = { executed: [], finalSteps: null, routePlanned: null };
  return storage.run(record, () => fn(record));
}

/** Record one action TurnExecutor ran. No-op outside a bot turn. */
export function recordExecutedStep(step: TurnPlan, result: ExecutionResult | null, error?: string): void {
  const record = storage.getStore();
  if (!record) return;
  record.executed.push({ step, result, error });
}

/** Record the steps of the plan the turn ended with. No-op outside a bot turn. */
export function recordFinalSteps(steps: TurnPlan[]): void {
  const record = storage.getStore();
  if (!record) return;
  record.finalSteps = steps;
}

/**
 * Record the route the turn sets out to follow, before any of it is carried
 * out. Only the first call of a turn counts: a route re-planned later in the
 * same turn (after a delivery) does not replace it. No-op outside a bot turn.
 */
export function recordRoutePlanned(route: StrategicRoute, snapshot: WorldSnapshot): void {
  const record = storage.getStore();
  if (!record || record.routePlanned) return;
  try {
    record.routePlanned = toLoggedRoute(route, snapshot);
  } catch (err) {
    console.error('[TurnRecorder] Failed to record the planned route:', err instanceof Error ? err.message : err);
  }
}

/**
 * The route as logged. A deliver stop carries the demand card it will be
 * delivered against: the best-paying card in hand for that load and city (the
 * rule ActionResolver delivers by), else the card the planner named, else null.
 */
export function toLoggedRoute(route: StrategicRoute, snapshot: WorldSnapshot): LoggedRoute {
  return {
    stops: route.stops.map(stop => {
      const base = { action: stop.action, loadType: stop.loadType, city: stop.city };
      if (stop.action !== 'deliver') return base;
      let cardId: number | null = null;
      let bestPayout = 0;
      for (const rd of snapshot.bot.resolvedDemands ?? []) {
        for (const demand of rd.demands) {
          if (demand.loadType === stop.loadType && demand.city === stop.city && demand.payment > bestPayout) {
            bestPayout = demand.payment;
            cardId = rd.cardId;
          }
        }
      }
      return { ...base, cardId: cardId ?? stop.demandCardId ?? null };
    }),
    currentStopIndex: route.currentStopIndex,
  };
}

function toLoggedSegments(segments: TrackSegment[]): LoggedSegment[] {
  return segments.map(seg => ({
    from: { row: seg.from.row, col: seg.from.col },
    to: { row: seg.to.row, col: seg.to.col },
    cost: seg.cost,
  }));
}

/** The logged step for one executed action, or null for an action with no step (PassTurn). */
function toLoggedStep(executed: ExecutedStep): LoggedTimelineStep | null {
  const { step, result } = executed;
  const failed = !result || !result.success;
  const outcome: LoggedStepOutcome = failed
    ? {
      outcome: 'rejected',
      rejectionCode: result?.rejectionReason?.code,
      error: result?.error ?? executed.error,
    }
    : {};

  switch (step.type) {
    case AIActionType.MoveTrain:
      return {
        type: 'move',
        path: step.path.map(p => ({ row: p.row, col: p.col })),
        ...(result && result.success && result.cost > 0 ? { fee: result.cost } : {}),
        ...outcome,
      };
    case AIActionType.DeliverLoad:
      return {
        type: 'deliver',
        loadType: step.load,
        city: step.city,
        payment: result?.payment ?? step.payout,
        cardId: step.cardId,
        ...(result?.drawnCards ? { drawn: result.drawnCards } : {}),
        ...(result?.loadsLostToEvents && result.loadsLostToEvents.length > 0 ? { loadsLost: result.loadsLostToEvents } : {}),
        ...outcome,
      };
    case AIActionType.PickupLoad:
      return { type: 'pickup', loadType: step.load, city: step.city, ...outcome };
    case AIActionType.DropLoad:
      return { type: 'drop', loadType: step.load, city: step.city, ...outcome };
    case AIActionType.BuildTrack:
      return {
        type: 'build',
        segmentsBuilt: result?.segmentsBuilt ?? 0,
        cost: result?.cost ?? 0,
        ...(result?.builtSegments ? { segments: toLoggedSegments(result.builtSegments) } : {}),
        ...outcome,
      };
    case AIActionType.UpgradeTrain:
      return {
        type: 'upgrade',
        trainType: step.targetTrain,
        ...(result && result.success ? { cost: result.cost } : {}),
        ...(result?.upgradeKind ? { kind: result.upgradeKind } : {}),
        ...outcome,
      };
    case AIActionType.DiscardHand:
      return {
        type: 'discard',
        ...(result?.discardedCards ? { discarded: result.discardedCards } : {}),
        ...(result?.drawnCards ? { drawn: result.drawnCards } : {}),
        ...outcome,
      };
    default:
      return null;
  }
}

/**
 * The turn's executed steps, in the order they apply to the game.
 *
 * That is the order of the final plan, not the order of the database writes:
 * a pickup or delivery along a route is committed while the route is still
 * being planned, before the moves that lead to it are. Each plan step is
 * listed with its last execution; a step that was never run (skipped, or after
 * a failed step) is left out. Actions that are not in the final plan — the
 * deliveries made before a new route is planned, or steps of a plan that was
 * replaced after they ran — come first, in the order they ran.
 */
export function buildExecutedTimeline(record: Pick<TurnRecord, 'executed' | 'finalSteps'>): LoggedTimelineStep[] {
  const lastExecution = new Map<TurnPlan, ExecutedStep>();
  for (const executed of record.executed) {
    lastExecution.set(executed.step, executed);
  }

  const inPlan = new Set<TurnPlan>(record.finalSteps ?? []);
  const ordered: ExecutedStep[] = [];
  const seen = new Set<TurnPlan>();
  for (const executed of record.executed) {
    if (inPlan.has(executed.step) || seen.has(executed.step)) continue;
    seen.add(executed.step);
    ordered.push(lastExecution.get(executed.step)!);
  }
  for (const step of record.finalSteps ?? []) {
    const executed = lastExecution.get(step);
    if (executed) ordered.push(executed);
  }

  const timeline: LoggedTimelineStep[] = [];
  for (const executed of ordered) {
    const logged = toLoggedStep(executed);
    if (logged) timeline.push(logged);
  }
  return timeline;
}
