/**
 * City entry limits shared by the client, the server and the bots.
 *
 * Rule: no player may build more than three track sections to a medium or
 * small city (issue #320, D17). A section counts toward a city when either of
 * its ends is the city's milepost, so track running through a city uses two.
 *
 * Whether a milepost IS a small or medium city is the caller's question: the
 * client retypes the Dublin and Belfast mileposts as ferry ports, so it reads
 * the city data, while the server reads the terrain.
 */

import { TrackCostCoord, TrackCostSegment } from "./trackBuildCost";

/** The most track sections one player may have at a small or medium city. */
export const MAX_SECTIONS_PER_PLAYER_AT_CITY = 3;

/** How many of the given sections have an end on the milepost. */
export function countSectionsAtMilepost(
  segments: readonly TrackCostSegment[],
  milepost: TrackCostCoord,
): number {
  let count = 0;
  for (const segment of segments) {
    const touches =
      (segment.from.row === milepost.row && segment.from.col === milepost.col) ||
      (segment.to.row === milepost.row && segment.to.col === milepost.col);
    if (touches) count++;
  }
  return count;
}

/**
 * Whether one more section at the milepost would take the player past the
 * limit, given the sections they already have there.
 */
export function wouldExceedCitySectionLimit(
  segments: readonly TrackCostSegment[],
  milepost: TrackCostCoord,
): boolean {
  return countSectionsAtMilepost(segments, milepost) >= MAX_SECTIONS_PER_PLAYER_AT_CITY;
}
