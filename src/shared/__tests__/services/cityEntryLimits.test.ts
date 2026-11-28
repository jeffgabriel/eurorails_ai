import {
  countSectionsAtMilepost,
  isCitySectionLimitReached,
  isNewSectionBlockedByCityLimit,
  isSectionLimitedCityType,
  MAX_SECTIONS_PER_PLAYER_AT_CITY,
} from '../../services/cityEntryLimits';
import { TrackCostSegment } from '../../services/trackBuildCost';
import { TerrainType } from '../../types/GameTypes';

const section = (from: [number, number], to: [number, number]): TrackCostSegment => ({
  from: { row: from[0], col: from[1] },
  to: { row: to[0], col: to[1] },
});

describe('cityEntryLimits', () => {
  const city = { row: 5, col: 5 };
  const plain = { isLimitedCity: false, sections: 0 };
  const cityWith = (sections: number) => ({ isLimitedCity: true, sections });

  it('applies to small and medium cities only', () => {
    expect(isSectionLimitedCityType(TerrainType.SmallCity)).toBe(true);
    expect(isSectionLimitedCityType(TerrainType.MediumCity)).toBe(true);
    for (const type of [TerrainType.MajorCity, TerrainType.Clear, TerrainType.Mountain, TerrainType.FerryPort]) {
      expect(isSectionLimitedCityType(type)).toBe(false);
    }
  });

  it('counts a section at either end, and ignores sections elsewhere', () => {
    const segments = [
      section([5, 4], [5, 5]),
      section([5, 5], [5, 6]),
      section([4, 4], [4, 5]),
    ];
    expect(countSectionsAtMilepost(segments, city)).toBe(2);
    expect(countSectionsAtMilepost([], city)).toBe(0);
  });

  it('is reached at three sections', () => {
    expect(MAX_SECTIONS_PER_PLAYER_AT_CITY).toBe(3);
    expect(isCitySectionLimitReached(2)).toBe(false);
    expect(isCitySectionLimitReached(3)).toBe(true);
    expect(isCitySectionLimitReached(4)).toBe(true);
  });

  describe('isNewSectionBlockedByCityLimit', () => {
    it('allows the third section into or out of a city and blocks the fourth', () => {
      expect(isNewSectionBlockedByCityLimit(plain, cityWith(2), false)).toBe(false);
      expect(isNewSectionBlockedByCityLimit(plain, cityWith(3), false)).toBe(true);
      expect(isNewSectionBlockedByCityLimit(cityWith(2), plain, false)).toBe(false);
      expect(isNewSectionBlockedByCityLimit(cityWith(3), plain, false)).toBe(true);
    });

    it('counts the new section a path arrived on when it leaves the city', () => {
      // Two sections already, one more to arrive, so leaving would be the fourth.
      expect(isNewSectionBlockedByCityLimit(cityWith(2), plain, true)).toBe(true);
      expect(isNewSectionBlockedByCityLimit(cityWith(1), plain, true)).toBe(false);
    });

    it('does not count the arrival against the milepost being built to', () => {
      expect(isNewSectionBlockedByCityLimit(plain, cityWith(2), true)).toBe(false);
    });

    it('never blocks a section between mileposts that are not small or medium cities', () => {
      expect(isNewSectionBlockedByCityLimit(
        { isLimitedCity: false, sections: 6 },
        { isLimitedCity: false, sections: 6 },
        true,
      )).toBe(false);
    });
  });
});
