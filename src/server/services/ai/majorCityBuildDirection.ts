/**
 * Direction of the track sections a bot builds at a major city (issue #223).
 *
 * A section is charged for the milepost it is built *to*, and a player may
 * start building from any major city milepost. So the section that joins the
 * bot's track to a major city is cheaper drawn out of the city (paying for the
 * neighbouring milepost) than into it (paying the 5M city cost).
 *
 * The planners all describe a build as a chain running from the bot's network
 * toward its target, and read the end of that chain as "where the build got
 * to". So the two halves are kept apart: planners keep that direction but
 * price a city-entering section at what it will cost
 * ({@link computeBotSegmentBuildCost}), and the section is redrawn only when
 * the build is submitted ({@link drawOutOfMajorCities}).
 */

import {
  computeSegmentBuildCost,
  createConfigSegmentCostContext,
  FerryChargeMode,
  SegmentCostContext,
  TrackCostCoord,
  TrackCostPoint,
  TrackCostSegment,
} from '../../../shared/services/trackBuildCost';
import { TrackSegment } from '../../../shared/types/GameTypes';

function coordKey(coord: TrackCostCoord): string {
  return `${coord.row},${coord.col}`;
}

/**
 * What a bot pays for one new section from `from` to `to`: the shared build
 * cost, except that a section entering a major city milepost from outside is
 * priced in whichever direction is cheaper, because that is the direction
 * {@link drawOutOfMajorCities} will draw it in.
 *
 * The planners price with this so the budget they plan against is the price
 * the bot is charged. With a context that under-reports the bot's track (one
 * that leaves out sections planned earlier in the same build) it can only
 * over-estimate, never under.
 */
export function computeBotSegmentBuildCost<P extends TrackCostPoint>(
  from: P,
  to: P,
  context: SegmentCostContext<P>,
): number {
  const inwardCost = computeSegmentBuildCost(from, to, context);
  if (!context.isMajorCityPoint(to) || context.isMajorCityPoint(from)) return inwardCost;
  return Math.min(inwardCost, computeSegmentBuildCost(to, from, context));
}

/**
 * Return `segments` with every section that enters a major city milepost from
 * outside redrawn out of the city instead, when that is strictly cheaper.
 *
 * Costs are the ones the server charges (`planTrackBuild`): the bot's existing
 * track plus the sections earlier in the list count as its network. Sections
 * that are not redrawn are returned unchanged, in the same order.
 *
 * @param segments - The sections the bot is about to build, in build order.
 * @param existingSegments - The bot's track before this build.
 */
export function drawOutOfMajorCities(
  segments: readonly TrackSegment[],
  existingSegments: readonly TrackCostSegment[],
): TrackSegment[] {
  const builderNodes = new Set<string>();
  for (const segment of existingSegments) {
    builderNodes.add(coordKey(segment.from));
    builderNodes.add(coordKey(segment.to));
  }
  const costContext: SegmentCostContext<TrackCostPoint> = {
    ...createConfigSegmentCostContext([], FerryChargeMode.FirstConnectionOnly),
    // Live view of the network, so sections earlier in this build count.
    hasBuilderTrackAt: (coord: TrackCostCoord): boolean => builderNodes.has(coordKey(coord)),
  };

  return segments.map((segment: TrackSegment): TrackSegment => {
    let result = segment;
    const inwardCost = computeSegmentBuildCost(segment.from, segment.to, costContext);
    const cheapestCost = computeBotSegmentBuildCost(segment.from, segment.to, costContext);
    if (cheapestCost < inwardCost) {
      result = { from: segment.to, to: segment.from, cost: cheapestCost };
    }
    builderNodes.add(coordKey(segment.from));
    builderNodes.add(coordKey(segment.to));
    return result;
  });
}
