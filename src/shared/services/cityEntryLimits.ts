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

import { TerrainType } from "../types/GameTypes";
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

/** Whether the limit applies to a milepost of this type: small and medium cities only. */
export function isSectionLimitedCityType(type: TerrainType): boolean {
  return type === TerrainType.SmallCity || type === TerrainType.MediumCity;
}

/**
 * Whether a player who already has `sections` sections at a small or medium
 * city may not add another.
 */
export function isCitySectionLimitReached(sections: number): boolean {
  return sections >= MAX_SECTIONS_PER_PLAYER_AT_CITY;
}

/** One end of a candidate section, as the limit sees it. */
export interface CitySectionLimitEnd {
  /** Whether this milepost is a small or medium city. */
  isLimitedCity: boolean;
  /** The player's sections already at this milepost. */
  sections: number;
}

/**
 * Whether a path-finder may not extend a path with a new section from `from`
 * to `to`. The player's existing sections count at both ends. At `from`, the
 * section the path arrived on counts too when it is itself new track: a path
 * through a city adds two sections there.
 *
 * The client preview and both bot path-finders share this, so they cannot
 * drift apart on what the server will accept.
 */
export function isNewSectionBlockedByCityLimit(
  from: CitySectionLimitEnd,
  to: CitySectionLimitEnd,
  arrivedAtFromOnNewTrack: boolean,
): boolean {
  if (to.isLimitedCity && isCitySectionLimitReached(to.sections)) return true;
  return (
    from.isLimitedCity &&
    isCitySectionLimitReached(from.sections + (arrivedAtFromOnNewTrack ? 1 : 0))
  );
}
