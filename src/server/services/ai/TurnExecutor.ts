/**
 * TurnExecutor — Executes a validated AI bot plan against the database.
 *
 * Handles BuildTrack, MoveTrain (via PlayerService), and PassTurn.
 * Critical DB ops happen in transactions; audit INSERTs are best-effort post-commit.
 */

import { db } from '../../db/index';
import {
  FeasibleOption,
  WorldSnapshot,
  AIActionType,
  TrainType,
  TrackSegment,
  TurnPlan,
} from '../../../shared/types/GameTypes';
import { LoadType } from '../../../shared/types/LoadTypes';
import { emitToGame, emitStatePatch } from '../socketService';
import { PlayerService, ActionRestrictionError, ActionRestrictionErrorCode } from '../playerService';
import { LoadService } from '../loadService';
import { DemandDeckService } from '../demandDeckService';
import { gridToPixel, loadGridPoints } from '../MapTopology';
import { getTrainCapacity, getTrainSpeed } from '../../../shared/services/trainProperties';
import { getCityNameAtPosition } from '../../../shared/services/cityPositionResolver';
import { capture as captureSnapshot } from './WorldSnapshotService';
import { drawOutOfMajorCities } from './majorCityBuildDirection';
import { recordExecutedStep } from './TurnRecorder';
import { preExecutedResultOf } from './preExecutedSteps';

export interface ExecutionResult {
  success: boolean;
  action: AIActionType;
  cost: number;
  segmentsBuilt: number;
  remainingMoney: number;
  durationMs: number;
  error?: string;
  payment?: number;
  newCardId?: number;
  movementPath?: { row: number; col: number }[];
  /** Populated when an ActionRestrictionError was caught — provides typed rejection info for logging */
  rejectionReason?: { code: ActionRestrictionErrorCode; message: string };
  /**
   * Number of demand cards drawn as a result of this action.
   * Non-zero values trigger a mid-turn re-snapshot so the bot sees any event
   * cards drawn during card replacement.
   */
  cardsDrawnDuringAction?: number;
  /**
   * Loads an event card (Derailment) removed from the bot's train while this
   * action drew its replacement card. Already removed from `snapshot.bot.loads`;
   * planners holding their own cargo list must remove them too.
   */
  loadsLostToEvents?: string[];
  /**
   * JIRA-258: Index of the step that failed within the executed plan's step list.
   * For single-action plans this is always 0 when success === false; for
   * MultiAction plans it points to the first failing step (subsequent steps were
   * not attempted). Undefined when success === true.
   * Consumed by AIStrategyEngine's log builder to avoid stamping a "delivery
   * happened" log line for an action the rule layer rejected.
   */
  failedStepIndex?: number;
  /** Game log only: the track sections a build stored, in the order built. */
  builtSegments?: TrackSegment[];
  /**
   * Game log only: every card this action turned over, in order, in the
   * `deck_draw_pile` encoding (an event card is minus its id).
   */
  drawnCards?: number[];
  /** Game log only: the hand a discard gave up. */
  discardedCards?: number[];
  /** Game log only: whether a train purchase was an upgrade or a crossgrade. */
  upgradeKind?: 'upgrade' | 'crossgrade';
}

export class TurnExecutor {
  /**
   * Execute the chosen plan for the bot's turn.
   * Runs all DB mutations in a transaction; emits socket events after commit.
   */
  static async execute(
    plan: FeasibleOption,
    snapshot: WorldSnapshot,
  ): Promise<ExecutionResult> {
    const startTime = Date.now();

    switch (plan.action) {
      case AIActionType.BuildTrack:
        return TurnExecutor.handleBuildTrack(plan, snapshot, startTime);
      case AIActionType.MoveTrain:
        return TurnExecutor.handleMoveTrain(plan, snapshot, startTime);
      case AIActionType.PickupLoad:
        return TurnExecutor.handlePickupLoad(plan, snapshot, startTime);
      case AIActionType.DeliverLoad:
        return TurnExecutor.handleDeliverLoad(plan, snapshot, startTime);
      case AIActionType.DropLoad:
        return TurnExecutor.handleDropLoad(plan, snapshot, startTime);
      case AIActionType.UpgradeTrain:
        return TurnExecutor.handleUpgradeTrain(plan, snapshot, startTime);
      case AIActionType.DiscardHand:
        return TurnExecutor.handleDiscardHand(snapshot, startTime);
      case AIActionType.PassTurn:
        return TurnExecutor.handlePassTurn(snapshot, startTime);
      default:
        return {
          success: true,
          action: plan.action,
          cost: 0,
          segmentsBuilt: 0,
          remainingMoney: snapshot.bot.money,
          durationMs: Date.now() - startTime,
        };
    }
  }

  /**
   * Execute a TurnPlan (v6.3 pipeline).
   *
   * Converts the discriminated-union TurnPlan into a FeasibleOption and delegates
   * to the existing execute() method. For MultiAction plans, executes each step
   * sequentially and returns the aggregate result.
   */
  static async executePlan(
    plan: TurnPlan,
    snapshot: WorldSnapshot,
  ): Promise<ExecutionResult> {
    if (plan.type === 'MultiAction') {
      return TurnExecutor.executeMultiAction(plan.steps, snapshot);
    }

    // JIRA-173: Skip plans that were already executed during TurnExecutorPlanner's
    // early delivery path (preExecuted=true prevents double-execution).
    if ((plan as { preExecuted?: boolean }).preExecuted) {
      const stored = preExecutedResultOf(plan);
      if (stored) return stored;
      return {
        success: true,
        action: plan.type as AIActionType,
        cost: 0,
        segmentsBuilt: 0,
        remainingMoney: snapshot.bot.money,
        durationMs: 0,
      };
    }

    const result = await TurnExecutor.executeRecorded(plan, snapshot);

    // JIRA-258: tag single-action failures with the (only) step's index so the
    // log builder can tell apart "delivery happened" from "delivery attempted
    // and rejected." MultiAction sets failedStepIndex in executeMultiAction.
    if (!result.success && result.failedStepIndex === undefined) {
      result.failedStepIndex = 0;
    }

    // Mid-turn re-snapshot: when an action draws new cards (e.g., a delivery), the
    // active event effects may have changed because event cards can be drawn as part
    // of the card replacement.  Re-capture the snapshot so subsequent planner
    // invocations (MovementPhasePlanner, BuildPhasePlanner) see the updated
    // restriction state.  Hard guard: only once per executePlan call.
    if (result.success && (result as { cardsDrawnDuringAction?: number }).cardsDrawnDuringAction) {
      try {
        const freshSnapshot = await captureSnapshot(snapshot.gameId, snapshot.bot.playerId);
        // Mutate the caller's snapshot reference so downstream consumers within
        // the same turn see the refreshed activeEffects and pendingFloodRebuilds.
        snapshot.activeEffects = freshSnapshot.activeEffects;
        snapshot.bot.pendingFloodRebuilds = freshSnapshot.bot.pendingFloodRebuilds;
        console.info(
          `[TurnExecutor] Mid-turn re-snapshot after ${plan.type} (cardsDrawn=${(result as any).cardsDrawnDuringAction}): refreshed activeEffects count=${freshSnapshot.activeEffects?.length ?? 0}`,
        );
      } catch (snapshotError) {
        // Best-effort: a failed re-snapshot does not undo the executed action
        console.warn(
          `[TurnExecutor] Mid-turn re-snapshot failed (non-fatal):`,
          snapshotError instanceof Error ? snapshotError.message : snapshotError,
        );
      }
    }

    return result;
  }

  /**
   * Run one plan step through execute() and note the outcome in the turn's
   * record for the game log. The result, or the error thrown, is passed on
   * unchanged.
   */
  private static async executeRecorded(
    step: TurnPlan,
    snapshot: WorldSnapshot,
  ): Promise<ExecutionResult> {
    const option = TurnExecutor.planToOption(step);
    let result: ExecutionResult;
    try {
      result = await TurnExecutor.execute(option, snapshot);
    } catch (stepError) {
      recordExecutedStep(step, null, stepError instanceof Error ? stepError.message : String(stepError));
      throw stepError;
    }
    recordExecutedStep(step, result);
    return result;
  }

  /**
   * Convert a TurnPlan discriminated union into a FeasibleOption for the existing handlers.
   */
  private static planToOption(plan: TurnPlan): FeasibleOption {
    switch (plan.type) {
      case AIActionType.BuildTrack:
        return {
          action: AIActionType.BuildTrack,
          feasible: true,
          reason: 'v6.3 plan',
          segments: plan.segments,
          estimatedCost: plan.segments.reduce((s, seg) => s + seg.cost, 0),
        };
      case AIActionType.MoveTrain:
        return {
          action: AIActionType.MoveTrain,
          feasible: true,
          reason: 'v6.3 plan',
          movementPath: plan.path,
          mileposts: plan.path.length > 0 ? plan.path.length - 1 : 0,
        };
      case AIActionType.DeliverLoad:
        return {
          action: AIActionType.DeliverLoad,
          feasible: true,
          reason: 'v6.3 plan',
          loadType: plan.load as LoadType,
          targetCity: plan.city,
          cardId: plan.cardId,
          payment: plan.payout,
        };
      case AIActionType.PickupLoad:
        return {
          action: AIActionType.PickupLoad,
          feasible: true,
          reason: 'v6.3 plan',
          loadType: plan.load as LoadType,
          targetCity: plan.city,
        };
      case AIActionType.DropLoad:
        return {
          action: AIActionType.DropLoad,
          feasible: true,
          reason: 'v6.3 plan',
          loadType: plan.load as LoadType,
          targetCity: plan.city,
        };
      case AIActionType.UpgradeTrain: {
        // Determine upgrade kind based on cost
        const upgradeKind = plan.cost === 5 ? 'crossgrade' : 'upgrade';
        return {
          action: AIActionType.UpgradeTrain,
          feasible: true,
          reason: 'v6.3 plan',
          targetTrainType: plan.targetTrain as TrainType,
          upgradeKind,
          estimatedCost: plan.cost,
        };
      }
      case AIActionType.DiscardHand:
        return {
          action: AIActionType.DiscardHand,
          feasible: true,
          reason: 'v6.3 plan',
        };
      case AIActionType.PassTurn:
        return {
          action: AIActionType.PassTurn,
          feasible: true,
          reason: 'v6.3 plan',
        };
      default:
        return {
          action: AIActionType.PassTurn,
          feasible: true,
          reason: 'v6.3 plan (unknown type)',
        };
    }
  }

  /**
   * Execute a MultiAction plan: run each step sequentially.
   * Returns aggregate cost/segments. Stops on first failure.
   * Updates snapshot state between steps so subsequent steps see correct position/loads.
   */
  private static async executeMultiAction(
    steps: TurnPlan[],
    snapshot: WorldSnapshot,
  ): Promise<ExecutionResult> {
    const startTime = Date.now();
    let totalCost = 0;
    let totalSegments = 0;
    let lastAction = AIActionType.PassTurn;
    let lastResult: ExecutionResult | null = null;
    const concatenatedPath: { row: number; col: number }[] = [];
    // Collect movement path for animation (deduplicate shared endpoints)
    const appendMovementPath = (stepPath: { row: number; col: number }[] | undefined): void => {
      if (!stepPath || stepPath.length === 0) return;
      const last = concatenatedPath[concatenatedPath.length - 1];
      const first = stepPath[0];
      const startIndex = (last && last.row === first.row && last.col === first.col) ? 1 : 0;
      concatenatedPath.push(...stepPath.slice(startIndex));
    };

    for (let stepIndex = 0; stepIndex < steps.length; stepIndex++) {
      const step = steps[stepIndex];
      // JIRA-173: Skip plans that were already executed during TurnExecutorPlanner's
      // early delivery path. The delivery has already been committed to DB and the
      // plan carries preExecuted=true to prevent double-execution here.
      // Its saved result still counts toward the turn's totals.
      if ((step as { preExecuted?: boolean }).preExecuted) {
        const stored = preExecutedResultOf(step);
        if (stored) {
          totalCost += stored.cost;
          totalSegments += stored.segmentsBuilt;
          lastAction = stored.action;
          lastResult = stored;
          appendMovementPath(stored.movementPath);
        }
        continue;
      }

      // JIRA-83: Skip DELIVER/DROP steps when bot is not at a named city.
      // Earlier steps (MOVE) already committed to DB, so failing the entire turn
      // would misrepresent what happened. Warn and continue instead.
      if (step.type === AIActionType.DeliverLoad || step.type === AIActionType.DropLoad) {
        const grid = loadGridPoints();
        const posKey = snapshot.bot.position
          ? `${snapshot.bot.position.row},${snapshot.bot.position.col}`
          : '';
        const currentPoint = posKey ? grid.get(posKey) : undefined;
        if (!currentPoint?.name) {
          console.warn(`[TurnExecutor] JIRA-83: Skipping ${step.type} — bot not at named city (pos=${posKey})`);
          continue;
        }
      }

      let result: ExecutionResult;
      try {
        result = await TurnExecutor.executeRecorded(step, snapshot);
      } catch (stepError) {
        // Catch thrown errors from individual steps (e.g., PlayerService.deliverLoadForUser
        // throwing "Demand does not match delivery"). Return a failure result instead of
        // letting the error propagate — earlier steps' DB changes are already committed.
        console.error(`[TurnExecutor] MultiAction step ${step.type} threw:`, stepError instanceof Error ? stepError.message : stepError);
        return {
          success: false,
          action: step.type as AIActionType,
          cost: totalCost,
          segmentsBuilt: totalSegments,
          remainingMoney: snapshot.bot.money,
          durationMs: Date.now() - startTime,
          error: stepError instanceof Error ? stepError.message : String(stepError),
          // JIRA-258: report which step in the MultiAction list failed.
          failedStepIndex: stepIndex,
        };
      }

      if (!result.success) {
        return {
          ...result,
          cost: totalCost + result.cost,
          segmentsBuilt: totalSegments + result.segmentsBuilt,
          durationMs: Date.now() - startTime,
          // JIRA-258: report which step in the MultiAction list failed.
          failedStepIndex: stepIndex,
        };
      }

      totalCost += result.cost;
      totalSegments += result.segmentsBuilt;
      lastAction = result.action;
      snapshot.bot.money = result.remainingMoney;
      lastResult = result;

      appendMovementPath(result.movementPath);

      // Update snapshot.bot.position so subsequent steps see the new position.
      // Loads mutations now live inside the per-action handlers
      // (handlePickupLoad / handleDeliverLoad / handleDropLoad), so they fire
      // both on the multi-action path and on the early-execution path used by
      // MovementPhasePlanner's post-delivery replan. JIRA-220 follow-up —
      // see analysis on game e437ce9b for why orchestrator-level mutations
      // were incorrect.
      if (step.type === AIActionType.MoveTrain && step.path.length > 0) {
        const dest = step.path[step.path.length - 1];
        snapshot.bot.position = { row: dest.row, col: dest.col };
      }
    }

    return {
      success: true,
      action: lastAction,
      cost: totalCost,
      segmentsBuilt: totalSegments,
      remainingMoney: snapshot.bot.money,
      durationMs: Date.now() - startTime,
      payment: lastResult?.payment,
      newCardId: lastResult?.newCardId,
      movementPath: concatenatedPath.length > 0 ? concatenatedPath : undefined,
    };
  }

  /**
   * BuildTrack: delegate to PlayerService.buildTrackForPlayer, which validates
   * the segments against the build rules, recomputes their cost, and does the
   * UPSERT player_tracks and UPDATE money in one transaction (issue #308).
   * The plan's own cost is only an estimate; the result carries what was charged.
   * Audit INSERT and socket emit are best-effort post-commit.
   */
  private static async handleBuildTrack(
    plan: FeasibleOption,
    snapshot: WorldSnapshot,
    startTime: number,
  ): Promise<ExecutionResult> {
    // A section into a major city is drawn out of the city when that is
    // cheaper (issue #223). Done here, after planning, because the planners
    // read the end of a build as the milepost it reached.
    const plannedSegments = drawOutOfMajorCities(plan.segments ?? [], snapshot.bot.existingSegments);
    const plannedCost = plan.estimatedCost ?? plannedSegments.reduce((s, seg) => s + seg.cost, 0);

    // Delegate to PlayerService — validation, pricing, UPSERT + money deduction in a transaction
    let buildResult: Awaited<ReturnType<typeof PlayerService.buildTrackForPlayer>>;
    try {
      buildResult = await PlayerService.buildTrackForPlayer(
        snapshot.gameId,
        snapshot.bot.playerId,
        plannedSegments,
      );
    } catch (buildError) {
      if (buildError instanceof ActionRestrictionError) {
        console.warn(
          `[TurnExecutor] BuildTrack rejected by event card restriction: code=${buildError.code} message=${buildError.message}`,
        );
        return {
          success: false,
          action: AIActionType.BuildTrack,
          cost: 0,
          segmentsBuilt: 0,
          remainingMoney: snapshot.bot.money,
          durationMs: Date.now() - startTime,
          error: buildError.message,
          rejectionReason: { code: buildError.code, message: buildError.message },
        };
      }
      throw buildError;
    }
    const { remainingMoney } = buildResult;
    // What the server charged and stored. It can be below the plan's estimate
    // (a ferry line is paid for once), never above it. The fallbacks only
    // matter to callers that stub the service with a partial result.
    const cost = buildResult.cost ?? plannedCost;
    const newSegments = buildResult.segments ?? plannedSegments;

    // 3. Post-commit: audit record (best-effort — don't let a missing table
    //    undo a successful track build)
    try {
      const auditDurationMs = Date.now() - startTime;
      await db.query(
        `INSERT INTO bot_turn_audits (game_id, player_id, turn_number, action, segments_built, cost, remaining_money, duration_ms)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          snapshot.gameId,
          snapshot.bot.playerId,
          snapshot.turnNumber,
          AIActionType.BuildTrack,
          JSON.stringify(newSegments),
          cost,
          remainingMoney,
          auditDurationMs,
        ],
      );
    } catch (auditError) {
      console.error('[TurnExecutor] BuildTrack audit insert failed (track was saved):', auditError instanceof Error ? auditError.message : auditError);
    }

    // 4. Emit socket events AFTER successful commit (best-effort — don't let
    //    socket errors undo a successful DB write)
    try {
      emitToGame(snapshot.gameId, 'track:updated', {
        gameId: snapshot.gameId,
        playerId: snapshot.bot.playerId,
        timestamp: Date.now(),
      });

      await emitStatePatch(snapshot.gameId, {
        players: [{ id: snapshot.bot.playerId, money: remainingMoney } as any],
      });
    } catch (emitError) {
      console.error('[TurnExecutor] Post-commit emit failed (track was saved):', emitError instanceof Error ? emitError.message : emitError);
    }

    const durationMs = Date.now() - startTime;
    return {
      success: true,
      action: AIActionType.BuildTrack,
      cost,
      segmentsBuilt: newSegments.length,
      remainingMoney,
      durationMs,
      builtSegments: newSegments,
    };
  }

  /**
   * MoveTrain: move the bot to the final position in the movement path.
   * Delegates to PlayerService.moveTrainForUser which handles track usage fees.
   * Audit INSERT is best-effort post-commit.
   */
  private static async handleMoveTrain(
    plan: FeasibleOption,
    snapshot: WorldSnapshot,
    startTime: number,
  ): Promise<ExecutionResult> {
    const movePath = plan.movementPath ?? [];
    if (movePath.length === 0) {
      return {
        success: false,
        action: AIActionType.MoveTrain,
        cost: 0,
        segmentsBuilt: 0,
        remainingMoney: snapshot.bot.money,
        durationMs: Date.now() - startTime,
        error: 'Empty movement path',
      };
    }

    // Get final destination from the movement path
    const destination = movePath[movePath.length - 1];
    const pixel = gridToPixel(destination.row, destination.col);

    // Call PlayerService.moveTrainForUser (handles track usage fees in its own transaction)
    let moveResult: Awaited<ReturnType<typeof PlayerService.moveTrainForUser>>;
    try {
      moveResult = await PlayerService.moveTrainForUser({
        gameId: snapshot.gameId,
        userId: snapshot.bot.userId,
        to: { row: destination.row, col: destination.col, x: pixel.x, y: pixel.y },
      });
    } catch (moveError) {
      if (moveError instanceof ActionRestrictionError) {
        console.warn(
          `[TurnExecutor] MoveTrain rejected by event card restriction: code=${moveError.code} message=${moveError.message}`,
        );
        return {
          success: false,
          action: AIActionType.MoveTrain,
          cost: 0,
          segmentsBuilt: 0,
          remainingMoney: snapshot.bot.money,
          durationMs: Date.now() - startTime,
          error: moveError.message,
          rejectionReason: { code: moveError.code, message: moveError.message },
        };
      }
      throw moveError;
    }

    const cost = moveResult?.feeTotal ?? 0;
    const remainingMoney = moveResult?.updatedMoney ?? 0;

    // Post-commit: audit record (best-effort)
    try {
      const auditDurationMs = Date.now() - startTime;
      await db.query(
        `INSERT INTO bot_turn_audits (game_id, player_id, turn_number, action, cost, remaining_money, duration_ms)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          snapshot.gameId,
          snapshot.bot.playerId,
          snapshot.turnNumber,
          AIActionType.MoveTrain,
          cost,
          remainingMoney,
          auditDurationMs,
        ],
      );
    } catch (auditError) {
      console.error('[TurnExecutor] MoveTrain audit insert failed (move was executed):', auditError instanceof Error ? auditError.message : auditError);
    }

    // Emit socket events with full player data (matches human movement route pattern)
    try {
      const publicPlayers = await PlayerService.getPlayers(snapshot.gameId, '');
      const patchedPlayers = publicPlayers
        .filter((p: any) => moveResult.affectedPlayerIds.includes(p.id));
      if (patchedPlayers.length > 0) {
        await emitStatePatch(snapshot.gameId, { players: patchedPlayers } as any);
      }
    } catch (emitError) {
      console.error('[TurnExecutor] MoveTrain post-commit emit failed:', emitError instanceof Error ? emitError.message : emitError);
    }

    const durationMs = Date.now() - startTime;
    return {
      success: true,
      action: AIActionType.MoveTrain,
      cost,
      segmentsBuilt: 0,
      remainingMoney,
      durationMs,
      movementPath: movePath,
    };
  }

  /**
   * PickupLoad: delegate to PlayerService.pickupLoadForPlayer which handles
   * capacity validation, array_append, and dropped-load clearing in a transaction.
   * Audit INSERT, turn_actions INSERT, and socket emit are best-effort post-commit.
   */
  private static async handlePickupLoad(
    plan: FeasibleOption,
    snapshot: WorldSnapshot,
    startTime: number,
  ): Promise<ExecutionResult> {
    const loadType = plan.loadType;
    if (!loadType) {
      return {
        success: false,
        action: AIActionType.PickupLoad,
        cost: 0,
        segmentsBuilt: 0,
        remainingMoney: snapshot.bot.money,
        durationMs: Date.now() - startTime,
        error: 'No loadType specified',
      };
    }

    // Resolve city name for dropped load check
    const cityName = snapshot.bot.position
      ? getCityNameAtPosition(snapshot.bot.position.row, snapshot.bot.position.col, loadGridPoints()) ?? ''
      : '';

    // Delegate to PlayerService — handles capacity check, array_append, dropped-load clear
    let pickupResult: Awaited<ReturnType<typeof PlayerService.pickupLoadForPlayer>>;
    try {
      pickupResult = await PlayerService.pickupLoadForPlayer(
        snapshot.gameId,
        snapshot.bot.playerId,
        loadType as LoadType,
        cityName,
      );
    } catch (pickupError) {
      if (pickupError instanceof ActionRestrictionError) {
        console.warn(
          `[TurnExecutor] PickupLoad rejected by event card restriction: code=${pickupError.code} message=${pickupError.message}`,
        );
        return {
          success: false,
          action: AIActionType.PickupLoad,
          cost: 0,
          segmentsBuilt: 0,
          remainingMoney: snapshot.bot.money,
          durationMs: Date.now() - startTime,
          error: pickupError.message,
          rejectionReason: { code: pickupError.code, message: pickupError.message },
        };
      }
      throw pickupError;
    }
    const { updatedLoads } = pickupResult;

    // Update snapshot so subsequent steps see the correct loads (JIRA-220 follow-up
    // game e437ce9b — keep snapshot in sync with DB for mid-turn consumers like
    // MovementPhasePlanner's JIRA-165 demand refresh).
    snapshot.bot.loads = updatedLoads;

    // Post-commit: audit record (best-effort)
    try {
      await db.query(
        `INSERT INTO bot_turn_audits (game_id, player_id, turn_number, action, cost, remaining_money, duration_ms)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [snapshot.gameId, snapshot.bot.playerId, snapshot.turnNumber, AIActionType.PickupLoad, 0, snapshot.bot.money, Date.now() - startTime],
      );
    } catch (auditError) {
      console.error('[TurnExecutor] PickupLoad audit insert failed (load was picked up):', auditError instanceof Error ? auditError.message : auditError);
    }

    // Post-commit: record in turn_actions for traceability (best-effort)
    try {
      const pickupAction = { kind: 'pickup', city: cityName, loadType };
      await db.query(
        `INSERT INTO turn_actions (player_id, game_id, turn_number, actions)
         VALUES ($1, $2, $3, $4::jsonb)
         ON CONFLICT (player_id, game_id, turn_number)
         DO UPDATE SET actions = turn_actions.actions || $4::jsonb, updated_at = CURRENT_TIMESTAMP`,
        [snapshot.bot.playerId, snapshot.gameId, snapshot.turnNumber, JSON.stringify([pickupAction])],
      );
    } catch (turnActionError) {
      console.error('[TurnExecutor] PickupLoad turn_actions insert failed (load was picked up):', turnActionError instanceof Error ? turnActionError.message : turnActionError);
    }

    // Post-commit: socket emit (best-effort)
    try {
      const publicPlayers = await PlayerService.getPlayers(snapshot.gameId, '');
      const botPlayer = publicPlayers.find((p: any) => p.id === snapshot.bot.playerId);
      if (botPlayer) {
        await emitStatePatch(snapshot.gameId, { players: [botPlayer] } as any);
      }
    } catch (emitError) {
      console.error('[TurnExecutor] PickupLoad post-commit emit failed:', emitError instanceof Error ? emitError.message : emitError);
    }

    return {
      success: true,
      action: AIActionType.PickupLoad,
      cost: 0,
      segmentsBuilt: 0,
      remainingMoney: snapshot.bot.money,
      durationMs: Date.now() - startTime,
    };
  }

  /**
   * DeliverLoad: delegate to PlayerService.deliverLoadForUser which handles
   * validation, payment, debt repayment, card replacement, and DB update.
   * Audit INSERT and socket emit are best-effort post-commit.
   */
  private static async handleDeliverLoad(
    plan: FeasibleOption,
    snapshot: WorldSnapshot,
    startTime: number,
  ): Promise<ExecutionResult> {
    const loadType = plan.loadType;
    const cardId = plan.cardId;

    if (!loadType || cardId == null) {
      return {
        success: false,
        action: AIActionType.DeliverLoad,
        cost: 0,
        segmentsBuilt: 0,
        remainingMoney: snapshot.bot.money,
        durationMs: Date.now() - startTime,
        error: 'DeliverLoad requires loadType and cardId',
      };
    }

    // Resolve city name from bot position
    const cityName = snapshot.bot.position
      ? getCityNameAtPosition(snapshot.bot.position.row, snapshot.bot.position.col, loadGridPoints()) ?? ''
      : '';

    if (!cityName) {
      return {
        success: false,
        action: AIActionType.DeliverLoad,
        cost: 0,
        segmentsBuilt: 0,
        remainingMoney: snapshot.bot.money,
        durationMs: Date.now() - startTime,
        error: 'Bot is not at a named city',
      };
    }

    // Delegate to PlayerService — handles validation, payment, debt, card draw, DB update
    let deliverResult: Awaited<ReturnType<typeof PlayerService.deliverLoadForUser>>;
    try {
      deliverResult = await PlayerService.deliverLoadForUser(
        snapshot.gameId,
        snapshot.bot.userId,
        cityName,
        loadType as LoadType,
        cardId,
      );
    } catch (deliverError) {
      if (deliverError instanceof ActionRestrictionError) {
        console.warn(
          `[TurnExecutor] DeliverLoad rejected by event card restriction: code=${deliverError.code} message=${deliverError.message}`,
        );
        return {
          success: false,
          action: AIActionType.DeliverLoad,
          cost: 0,
          segmentsBuilt: 0,
          remainingMoney: snapshot.bot.money,
          durationMs: Date.now() - startTime,
          error: deliverError.message,
          rejectionReason: { code: deliverError.code, message: deliverError.message },
        };
      }
      console.error(
        `[TurnExecutor.handleDeliverLoad] JIRA-188 delivery error:`,
        JSON.stringify({
          loadType: plan.loadType,
          cardId: plan.cardId,
          targetCity: plan.targetCity,
          derivedCityName: cityName,
          position: snapshot.bot.position,
          loads: snapshot.bot.loads,
          resolvedDemandCardIds: snapshot.bot.resolvedDemands.map(r => r.cardId),
          errorMessage: deliverError instanceof Error ? deliverError.message : String(deliverError),
        }),
      );
      throw deliverError;
    }

    // Handle game-state restrictions (e.g. active Strike blocking delivery)
    if ('restricted' in deliverResult && deliverResult.restricted) {
      return {
        success: false,
        action: AIActionType.DeliverLoad,
        cost: 0,
        segmentsBuilt: 0,
        remainingMoney: snapshot.bot.money,
        durationMs: Date.now() - startTime,
        error: deliverResult.reason,
      };
    }

    const payment = deliverResult.payment;
    const newCardId = deliverResult.newCard.id;
    const remainingMoney = deliverResult.updatedMoney;

    // Mirror the DB mutation onto the in-memory snapshot so subsequent
    // mid-turn consumers (e.g., MovementPhasePlanner's JIRA-165 demand
    // refresh after a delivery) see the correct loads. Without this,
    // a stale snapshot.bot.loads gets copied onto the freshly-captured
    // snapshot at MovementPhasePlanner.ts:256, which propagates wrong
    // isLoadOnTrain flags into the post-delivery replan and causes the
    // deterministic algorithm to emit deliver-only routes for fresh
    // demands of the just-delivered loadType. JIRA-220 follow-up — see
    // analysis on game e437ce9b. Removes ONE occurrence of the load
    // (delivery is per-instance, not per-loadType-class).
    const idx = snapshot.bot.loads.indexOf(loadType);
    if (idx >= 0) {
      snapshot.bot.loads = [
        ...snapshot.bot.loads.slice(0, idx),
        ...snapshot.bot.loads.slice(idx + 1),
      ];
    }

    // A Derailment drawn as the replacement card may have taken another load.
    // Drop those from the snapshot too, or the bot keeps planning deliveries
    // for cargo it no longer carries.
    const loadsLostToEvents: string[] = deliverResult.loadsLostToEvents ?? [];
    for (const lost of loadsLostToEvents) {
      const lostIdx = snapshot.bot.loads.indexOf(lost);
      if (lostIdx >= 0) {
        snapshot.bot.loads = [
          ...snapshot.bot.loads.slice(0, lostIdx),
          ...snapshot.bot.loads.slice(lostIdx + 1),
        ];
      }
    }

    // Post-commit: audit record (best-effort)
    try {
      const auditDurationMs = Date.now() - startTime;
      await db.query(
        `INSERT INTO bot_turn_audits (game_id, player_id, turn_number, action, cost, remaining_money, duration_ms)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          snapshot.gameId,
          snapshot.bot.playerId,
          snapshot.turnNumber,
          AIActionType.DeliverLoad,
          0,
          remainingMoney,
          auditDurationMs,
        ],
      );
    } catch (auditError) {
      console.error('[TurnExecutor] DeliverLoad audit insert failed (delivery was executed):', auditError instanceof Error ? auditError.message : auditError);
    }

    // Post-commit: socket emit (best-effort)
    try {
      const publicPlayers = await PlayerService.getPlayers(snapshot.gameId, '');
      const botPlayer = publicPlayers.find((p: any) => p.id === snapshot.bot.playerId);
      if (botPlayer) {
        await emitStatePatch(snapshot.gameId, { players: [botPlayer] } as any);
      }
    } catch (emitError) {
      console.error('[TurnExecutor] DeliverLoad post-commit emit failed:', emitError instanceof Error ? emitError.message : emitError);
    }

    // Post-delivery: emit refreshed demand ranking for debug overlay (FE-001, JIRA-78)
    // Use fresh player data from DB (same source as emitStatePatch) to stay in sync with Cards tab
    try {
      const freshPlayers = await PlayerService.getPlayers(snapshot.gameId, '');
      const freshBot = freshPlayers.find((p: any) => p.id === snapshot.bot.playerId);
      const freshHand: number[] = freshBot?.hand?.map((c: any) => c.id) ?? [];
      const loadSvc = LoadService.getInstance();
      const ranking: Array<{ loadType: string; supplyCity: string; deliveryCity: string; payout: number; score: number; rank: number }> = [];
      for (const cid of freshHand) {
        const card = DemandDeckService.getCard(cid);
        if (!card) continue;
        for (const d of card.demands) {
          const sourceCities = loadSvc.getSourceCitiesForLoad(d.resource);
          ranking.push({
            loadType: d.resource,
            supplyCity: sourceCities[0] ?? '?',
            deliveryCity: d.city,
            payout: d.payment,
            score: d.payment, // simplified score (full re-score on next turn)
            rank: 0,
          });
        }
      }
      ranking.sort((a, b) => b.score - a.score);
      ranking.forEach((r, i) => { r.rank = i + 1; });
      emitToGame(snapshot.gameId, 'bot:demandRankingUpdate', {
        botPlayerId: snapshot.bot.playerId,
        demandRanking: ranking,
      });
    } catch (rankErr) {
      console.error('[TurnExecutor] DeliverLoad demand ranking emit failed:', rankErr instanceof Error ? rankErr.message : rankErr);
    }

    return {
      success: true,
      action: AIActionType.DeliverLoad,
      cost: 0,
      segmentsBuilt: 0,
      remainingMoney,
      durationMs: Date.now() - startTime,
      payment,
      newCardId,
      // Delivery always draws exactly one demand card (plus any event cards processed)
      cardsDrawnDuringAction: deliverResult.cardsDrawnDuringAction,
      loadsLostToEvents,
      drawnCards: deliverResult.drawnCardKeys,
    };
  }

  /**
   * DropLoad: delegate to PlayerService.dropLoadForPlayer which handles
   * single-load removal and city placement (LoadService) in a transaction.
   * Per game rules: "Any load may be dropped at any city without a payoff."
   * Audit INSERT and socket emit are best-effort post-commit.
   */
  private static async handleDropLoad(
    plan: FeasibleOption,
    snapshot: WorldSnapshot,
    startTime: number,
  ): Promise<ExecutionResult> {
    const loadType = plan.loadType;
    if (!loadType) {
      return {
        success: false,
        action: AIActionType.DropLoad,
        cost: 0,
        segmentsBuilt: 0,
        remainingMoney: snapshot.bot.money,
        durationMs: Date.now() - startTime,
        error: 'No loadType specified',
      };
    }

    // Resolve city name
    const cityName = snapshot.bot.position
      ? getCityNameAtPosition(snapshot.bot.position.row, snapshot.bot.position.col, loadGridPoints()) ?? ''
      : '';

    console.warn(`[TurnExecutor] DropLoad: dropping "${loadType}" at "${cityName || 'unknown'}" (turn ${snapshot.turnNumber})`);

    if (!cityName) {
      return {
        success: false,
        action: AIActionType.DropLoad,
        cost: 0,
        segmentsBuilt: 0,
        remainingMoney: snapshot.bot.money,
        durationMs: Date.now() - startTime,
        error: 'Bot is not at a named city',
      };
    }

    // Delegate to PlayerService — handles single-load removal and city placement
    await PlayerService.dropLoadForPlayer(
      snapshot.gameId,
      snapshot.bot.playerId,
      loadType as LoadType,
      cityName,
    );

    // Update snapshot so subsequent steps see the correct loads
    snapshot.bot.loads = snapshot.bot.loads.filter(l => l !== loadType);

    // Post-commit: audit record (best-effort)
    try {
      await db.query(
        `INSERT INTO bot_turn_audits (game_id, player_id, turn_number, action, cost, remaining_money, duration_ms)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [snapshot.gameId, snapshot.bot.playerId, snapshot.turnNumber, AIActionType.DropLoad, 0, snapshot.bot.money, Date.now() - startTime],
      );
    } catch (auditError) {
      console.error('[TurnExecutor] DropLoad audit insert failed:', auditError instanceof Error ? auditError.message : auditError);
    }

    // Post-commit: socket emit (best-effort)
    try {
      const publicPlayers = await PlayerService.getPlayers(snapshot.gameId, '');
      const botPlayer = publicPlayers.find((p: any) => p.id === snapshot.bot.playerId);
      if (botPlayer) {
        await emitStatePatch(snapshot.gameId, { players: [botPlayer] } as any);
      }
    } catch (emitError) {
      console.error('[TurnExecutor] DropLoad post-commit emit failed:', emitError instanceof Error ? emitError.message : emitError);
    }

    return {
      success: true,
      action: AIActionType.DropLoad,
      cost: 0,
      segmentsBuilt: 0,
      remainingMoney: snapshot.bot.money,
      durationMs: Date.now() - startTime,
    };
  }

  /**
   * UpgradeTrain: delegate to PlayerService.purchaseTrainType which handles
   * validation, cost deduction, and DB update in a transaction.
   * Audit INSERT and socket emit are best-effort post-commit.
   */
  private static async handleUpgradeTrain(
    plan: FeasibleOption,
    snapshot: WorldSnapshot,
    startTime: number,
  ): Promise<ExecutionResult> {
    const targetType = plan.targetTrainType;
    const kind = plan.upgradeKind;
    if (!targetType || !kind) {
      return {
        success: false,
        action: AIActionType.UpgradeTrain,
        cost: 0,
        segmentsBuilt: 0,
        remainingMoney: snapshot.bot.money,
        durationMs: Date.now() - startTime,
        error: 'UpgradeTrain requires targetTrainType and upgradeKind',
      };
    }

    // Delegate to PlayerService — handles validation, cost calculation, and DB update
    const updatedPlayer = await PlayerService.purchaseTrainType(
      snapshot.gameId,
      snapshot.bot.userId,
      kind,
      targetType,
    );

    const cost = kind === 'upgrade' ? 20 : 5;
    const remainingMoney = updatedPlayer.money;

    // Update snapshot so subsequent steps see the correct train type
    snapshot.bot.trainType = targetType;

    // Audit (best-effort)
    try {
      await db.query(
        `INSERT INTO bot_turn_audits (game_id, player_id, turn_number, action, cost, remaining_money, duration_ms)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [snapshot.gameId, snapshot.bot.playerId, snapshot.turnNumber, AIActionType.UpgradeTrain, cost, remainingMoney, Date.now() - startTime],
      );
    } catch (auditError) {
      console.error('[TurnExecutor] UpgradeTrain audit insert failed:', auditError instanceof Error ? auditError.message : auditError);
    }

    // Socket emit (best-effort)
    try {
      await emitStatePatch(snapshot.gameId, { players: [updatedPlayer] } as any);
    } catch (emitError) {
      console.error('[TurnExecutor] UpgradeTrain post-commit emit failed:', emitError instanceof Error ? emitError.message : emitError);
    }

    return {
      success: true,
      action: AIActionType.UpgradeTrain,
      cost,
      segmentsBuilt: 0,
      remainingMoney,
      durationMs: Date.now() - startTime,
      upgradeKind: kind,
    };
  }

  /**
   * DiscardHand: delegate to PlayerService.discardHandForPlayer which handles
   * deck discard/draw and DB update in a transaction.
   * Audit INSERT and socket emit are best-effort post-commit.
   */
  private static async handleDiscardHand(
    snapshot: WorldSnapshot,
    startTime: number,
  ): Promise<ExecutionResult> {
    console.warn(`[TurnExecutor] DiscardHand: discarding ${snapshot.bot.demandCards.length} demand cards (turn ${snapshot.turnNumber})`);

    // Delegate to PlayerService — handles discard, draw, and DB update
    const { newHandIds, discardedHandIds, drawnCardKeys } = await PlayerService.discardHandForPlayer(
      snapshot.gameId,
      snapshot.bot.playerId,
    );

    // Update snapshot so subsequent steps see the correct hand
    snapshot.bot.demandCards = newHandIds;

    // Audit (best-effort)
    try {
      await db.query(
        `INSERT INTO bot_turn_audits (game_id, player_id, turn_number, action, cost, remaining_money, duration_ms)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [snapshot.gameId, snapshot.bot.playerId, snapshot.turnNumber, AIActionType.DiscardHand, 0, snapshot.bot.money, Date.now() - startTime],
      );
    } catch (auditError) {
      console.error('[TurnExecutor] DiscardHand audit insert failed:', auditError instanceof Error ? auditError.message : auditError);
    }

    // Socket emit (best-effort)
    try {
      const publicPlayers = await PlayerService.getPlayers(snapshot.gameId, '');
      const botPlayer = publicPlayers.find((p: any) => p.id === snapshot.bot.playerId);
      if (botPlayer) {
        await emitStatePatch(snapshot.gameId, { players: [botPlayer] } as any);
      }
    } catch (emitError) {
      console.error('[TurnExecutor] DiscardHand post-commit emit failed:', emitError instanceof Error ? emitError.message : emitError);
    }

    return {
      success: true,
      action: AIActionType.DiscardHand,
      cost: 0,
      segmentsBuilt: 0,
      remainingMoney: snapshot.bot.money,
      durationMs: Date.now() - startTime,
      discardedCards: discardedHandIds,
      drawnCards: drawnCardKeys,
    };
  }

  /**
   * PassTurn: insert audit record only, no track or money changes.
   */
  private static async handlePassTurn(
    snapshot: WorldSnapshot,
    startTime: number,
  ): Promise<ExecutionResult> {
    const durationMs = Date.now() - startTime;

    // Audit insert is best-effort — don't let a missing table crash the turn
    try {
      await db.query(
        `INSERT INTO bot_turn_audits (game_id, player_id, turn_number, action, cost, remaining_money, duration_ms)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          snapshot.gameId,
          snapshot.bot.playerId,
          snapshot.turnNumber,
          AIActionType.PassTurn,
          0,
          snapshot.bot.money,
          durationMs,
        ],
      );
    } catch (auditError) {
      console.error('[TurnExecutor] PassTurn audit insert failed:', auditError instanceof Error ? auditError.message : auditError);
    }

    return {
      success: true,
      action: AIActionType.PassTurn,
      cost: 0,
      segmentsBuilt: 0,
      remainingMoney: snapshot.bot.money,
      durationMs,
    };
  }
}
