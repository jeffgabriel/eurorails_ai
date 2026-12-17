/**
 * trainPurchaseInjection — adds a pending train purchase to a planned turn.
 *
 * A full upgrade (20M) takes the place of building, so the turn's track is
 * dropped. A crossgrade (5M) shares the turn's 20M with track, so the planned
 * track is kept, trimmed to what the rules and the bot's cash leave for it
 * (issue #378). Pure synchronous logic — no DB, no LLM calls.
 */

import {
  AIActionType,
  GameContext,
  TrackSegment,
  TurnPlan,
  TurnPlanUpgradeTrain,
  WorldSnapshot,
} from '../../../shared/types/GameTypes';
import { ActiveEffect, BuildRestriction } from '../../../shared/types/EventCard';
import { CROSSGRADE_COST, CROSSGRADE_TRACK_LIMIT } from '../../../shared/constants/gameRules';
import { isBuildBlockedForSection } from '../restrictionPredicates';
import { TurnValidator } from './TurnValidator';

/**
 * Return `plan` with `purchase` added after the turn's movement: the server
 * refuses a move once a train has been bought (PlayerService.moveTrainForUser).
 * Track kept on a crossgrade turn goes last, so a refused build cannot cost the
 * bot its crossgrade.
 */
export function injectTrainPurchase(
  plan: TurnPlan,
  purchase: TurnPlanUpgradeTrain,
  context: GameContext,
  snapshot: WorldSnapshot,
): TurnPlan {
  const steps = plan.type === 'MultiAction' ? plan.steps : [plan];
  const withoutTrack = toPlan([
    ...steps.filter((step: TurnPlan): boolean => step.type !== AIActionType.BuildTrack),
    purchase,
  ]);
  if (purchase.cost !== CROSSGRADE_COST) return withoutTrack;

  const budget = Math.min(
    CROSSGRADE_TRACK_LIMIT - context.turnBuildCost,
    cashAfterMovement(steps, snapshot) - purchase.cost,
  );
  const track = trimTrack(steps, budget, snapshot);
  if (track.length === 0) return withoutTrack;

  const withTrack = toPlan([
    ...(withoutTrack.type === 'MultiAction' ? withoutTrack.steps : [withoutTrack]),
    ...track,
  ]);
  // A hard-gate violation strips the purchase along with the track, so track
  // that breaks a rule is dropped here instead.
  return TurnValidator.validate(withTrack, context, snapshot).valid ? withTrack : withoutTrack;
}

function toPlan(steps: TurnPlan[]): TurnPlan {
  return steps.length === 1 ? steps[0] : { type: 'MultiAction', steps };
}

/**
 * The bot's cash once the plan's moves and deliveries are done. Steps already
 * executed during planning are skipped: the snapshot's money includes them.
 */
function cashAfterMovement(steps: TurnPlan[], snapshot: WorldSnapshot): number {
  let cash = snapshot.bot.money;
  for (const step of steps) {
    if ((step as { preExecuted?: boolean }).preExecuted) continue;
    if (step.type === AIActionType.MoveTrain) cash -= step.totalFee;
    if (step.type === AIActionType.DeliverLoad) cash += step.payout;
  }
  return cash;
}

/**
 * The plan's build steps, cut at the first section that does not fit `budget` or
 * that an active event card (Rail Strike, Snow) forbids: GuardrailEnforcer turns
 * a whole plan holding such a section into a pass, crossgrade included. Sections
 * are in build order, so what is kept still connects.
 */
function trimTrack(steps: TurnPlan[], budget: number, snapshot: WorldSnapshot): TurnPlan[] {
  const restrictions = (snapshot.activeEffects ?? []).flatMap(
    (effect: ActiveEffect): BuildRestriction[] => effect.restrictions.build,
  );
  const kept: TurnPlan[] = [];
  let remaining = budget;
  for (const step of steps) {
    if (step.type !== AIActionType.BuildTrack) continue;
    const segments: TrackSegment[] = [];
    for (const segment of step.segments) {
      if (segment.cost > remaining) break;
      if (isBuildBlockedForSection(restrictions, segment, snapshot.bot.playerId).blocked) break;
      segments.push(segment);
      remaining -= segment.cost;
    }
    if (segments.length > 0) kept.push({ ...step, segments });
    if (segments.length < step.segments.length) break;
  }
  return kept;
}
