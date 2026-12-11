import { computeBotSegmentBuildCost, drawOutOfMajorCities } from '../../services/ai/majorCityBuildDirection';
import { createConfigSegmentCostContext, FerryChargeMode } from '../../../shared/services/trackBuildCost';
import { planTrackBuild } from '../../services/trackBuild';
import { gridToPixel, loadGridPoints } from '../../services/MapTopology';
import { TerrainType, TrackSegment } from '../../../shared/types/GameTypes';

type Coord = [row: number, col: number];

/** A section between two real mileposts, priced as the planners would (inward). */
function section(from: Coord, to: Coord, cost: number): TrackSegment {
  const grid = loadGridPoints();
  const end = ([row, col]: Coord): TrackSegment['from'] => {
    const point = grid.get(`${row},${col}`);
    if (!point) throw new Error(`No milepost at ${row},${col}`);
    return { ...gridToPixel(row, col), row, col, terrain: point.terrain };
  };
  return { from: end(from), to: end(to), cost };
}

function coords(segment: TrackSegment): { from: Coord; to: Coord } {
  return {
    from: [segment.from.row, segment.from.col],
    to: [segment.to.row, segment.to.col],
  };
}

// Real mileposts next to major city outposts (configuration/gridPoints.json).
const PARIS_WEST: Coord = [30, 32];
const CLEAR_BY_PARIS: Coord = [29, 31];
const PARIS_SOUTH: Coord = [30, 33];
const CLEAR_ACROSS_RIVER_FROM_PARIS: Coord = [31, 32];
const MILANO_WEST: Coord = [41, 41];
const MOUNTAIN_BY_MILANO: Coord = [40, 42];
const MILANO_EAST: Coord = [41, 42];
const ALPINE_BY_MILANO: Coord = [40, 43];
const HOLLAND_NORTH: Coord = [20, 38];
const FERRY_PORT_BY_HOLLAND: Coord = [19, 38];

describe('drawOutOfMajorCities', () => {
  it('uses the terrain the fixtures are named for', () => {
    const grid = loadGridPoints();
    const terrainAt = ([row, col]: Coord): TerrainType | undefined => grid.get(`${row},${col}`)?.terrain;
    expect(terrainAt(CLEAR_BY_PARIS)).toBe(TerrainType.Clear);
    expect(terrainAt(CLEAR_ACROSS_RIVER_FROM_PARIS)).toBe(TerrainType.Clear);
    expect(terrainAt(MOUNTAIN_BY_MILANO)).toBe(TerrainType.Mountain);
    expect(terrainAt(ALPINE_BY_MILANO)).toBe(TerrainType.Alpine);
    expect(terrainAt(FERRY_PORT_BY_HOLLAND)).toBe(TerrainType.FerryPort);
  });

  it('redraws a section into a major city out of the city, paying for the clear milepost', () => {
    const inward = section(CLEAR_BY_PARIS, PARIS_WEST, 5);

    const [result] = drawOutOfMajorCities([inward], []);

    expect(coords(result)).toEqual({ from: PARIS_WEST, to: CLEAR_BY_PARIS });
    expect(result.cost).toBe(1);
    expect(result.from).toEqual(inward.to);
    expect(result.to).toEqual(inward.from);
  });

  it('pays the mountain cost when the neighbouring milepost is a mountain', () => {
    const [result] = drawOutOfMajorCities([section(MOUNTAIN_BY_MILANO, MILANO_WEST, 5)], []);

    expect(coords(result)).toEqual({ from: MILANO_WEST, to: MOUNTAIN_BY_MILANO });
    expect(result.cost).toBe(2);
  });

  it('keeps the river surcharge on the redrawn section', () => {
    const [result] = drawOutOfMajorCities([section(CLEAR_ACROSS_RIVER_FROM_PARIS, PARIS_SOUTH, 7)], []);

    expect(coords(result)).toEqual({ from: PARIS_SOUTH, to: CLEAR_ACROSS_RIVER_FROM_PARIS });
    expect(result.cost).toBe(3);
  });

  it('leaves the section alone when drawing it out of the city is no cheaper', () => {
    const inward = section(ALPINE_BY_MILANO, MILANO_EAST, 5);

    expect(drawOutOfMajorCities([inward], [])).toEqual([inward]);
  });

  it('redraws for free out of the city to a ferry port the bot already has track at', () => {
    const [portRow, portCol] = FERRY_PORT_BY_HOLLAND;
    const existing = { from: { row: portRow, col: portCol - 1 }, to: { row: portRow, col: portCol } };

    const [result] = drawOutOfMajorCities([section(FERRY_PORT_BY_HOLLAND, HOLLAND_NORTH, 5)], [existing]);

    expect(coords(result)).toEqual({ from: HOLLAND_NORTH, to: FERRY_PORT_BY_HOLLAND });
    expect(result.cost).toBe(0);
  });

  it('redraws only the section that touches the city, keeping the order of the build', () => {
    const approach = section([29, 30], CLEAR_BY_PARIS, 1);
    const entry = section(CLEAR_BY_PARIS, PARIS_WEST, 5);

    const result = drawOutOfMajorCities([approach, entry], []);

    expect(result).toHaveLength(2);
    expect(result[0]).toBe(approach);
    expect(coords(result[1])).toEqual({ from: PARIS_WEST, to: CLEAR_BY_PARIS });
  });

  it('leaves sections that already start at a major city or do not touch one', () => {
    const outward = section(PARIS_WEST, CLEAR_BY_PARIS, 1);
    const elsewhere = section([29, 30], [29, 29], 1);

    expect(drawOutOfMajorCities([outward, elsewhere], [])).toEqual([outward, elsewhere]);
  });

  it('does not mutate the planned sections', () => {
    const inward = section(CLEAR_BY_PARIS, PARIS_WEST, 5);
    const before = JSON.parse(JSON.stringify(inward));

    drawOutOfMajorCities([inward], []);

    expect(inward).toEqual(before);
  });

  it('produces a build the server accepts and charges the lower price for', () => {
    const existing = section([29, 30], CLEAR_BY_PARIS, 1);
    const inward = section(CLEAR_BY_PARIS, PARIS_WEST, 5);
    const plan = (segments: TrackSegment[]): ReturnType<typeof planTrackBuild> =>
      planTrackBuild({
        edges: segments.map((s: TrackSegment) => ({
          from: { row: s.from.row, col: s.from.col },
          to: { row: s.to.row, col: s.to.col },
        })),
        ownSegments: [existing],
        otherPlayersSegments: [],
        money: 50,
        turnSpent: 0,
        unsettledCost: 0,
        majorCityStartsThisTurn: [],
      });

    const redrawn = drawOutOfMajorCities([inward], [existing]);
    const serverPlan = plan(redrawn);

    expect(plan([inward]).cost).toBe(5);
    expect(serverPlan.cost).toBe(1);
    expect(serverPlan.cost).toBe(redrawn[0].cost);
    // The far end is already on the bot's track, so this is not one of the two
    // sections a turn may build out of a major city milepost.
    expect(serverPlan.segments[0].majorCityStart).toBeUndefined();
  });
});

describe('computeBotSegmentBuildCost', () => {
  const context = createConfigSegmentCostContext([], FerryChargeMode.FirstConnectionOnly);
  const cost = (from: Coord, to: Coord): number => {
    const planned = section(from, to, 0);
    return computeBotSegmentBuildCost(planned.from, planned.to, context);
  };

  it('prices a section into a major city at the milepost it comes from', () => {
    expect(cost(CLEAR_BY_PARIS, PARIS_WEST)).toBe(1);
    expect(cost(MOUNTAIN_BY_MILANO, MILANO_WEST)).toBe(2);
    expect(cost(CLEAR_ACROSS_RIVER_FROM_PARIS, PARIS_SOUTH)).toBe(3);
  });

  it('never prices a section into a major city above the city cost', () => {
    expect(cost(ALPINE_BY_MILANO, MILANO_EAST)).toBe(5);
  });

  it('prices every other section at the milepost it is built to', () => {
    expect(cost(PARIS_WEST, CLEAR_BY_PARIS)).toBe(1);
    expect(cost(MILANO_WEST, MOUNTAIN_BY_MILANO)).toBe(2);
    expect(cost(MILANO_EAST, ALPINE_BY_MILANO)).toBe(5);
  });

  it('agrees with the cost of the section drawOutOfMajorCities submits', () => {
    const planned = section(CLEAR_BY_PARIS, PARIS_WEST, cost(CLEAR_BY_PARIS, PARIS_WEST));

    expect(drawOutOfMajorCities([planned], [])[0].cost).toBe(planned.cost);
  });
});
