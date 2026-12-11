import { computeBuildSegments } from '../services/ai/computeBuildSegments';
import { findBuildPath } from '../services/ai/pathfinding/findBuildPath';
import { drawOutOfMajorCities } from '../services/ai/majorCityBuildDirection';
import { _resetCache, getHexNeighbors, loadGridPoints } from '../services/MapTopology';
import { planTrackBuild, TrackBuildEdge, TrackBuildPlan } from '../services/trackBuild';
import { getFerryEdges, getMajorCityGroups } from '../../shared/services/majorCityGroups';
import { TerrainType, TrackSegment } from '../../shared/types/GameTypes';

/**
 * Bots build through the same validation as humans (#308). The executor tests
 * mock `PlayerService.buildTrackForPlayer`, so this file checks the other half
 * on the real map: what the bot's segment builder produces is something the
 * server rules accept, and the server never charges more than the bot budgeted.
 */
describe('bot-built segments pass the server build rules', () => {
  beforeEach(() => _resetCache());

  const groups = getMajorCityGroups();
  const BOT_MONEY = 50;

  const toEdges = (segments: TrackSegment[]): TrackBuildEdge[] =>
    segments.map((seg: TrackSegment): TrackBuildEdge => ({
      from: { row: seg.from.row, col: seg.from.col },
      to: { row: seg.to.row, col: seg.to.col },
    }));

  const botCost = (segments: TrackSegment[]): number =>
    segments.reduce((sum: number, seg: TrackSegment): number => sum + seg.cost, 0);

  /** Validate a bot build against the server rules, as the bot's only build this turn. */
  function serverPlan(segments: TrackSegment[], existing: TrackSegment[]): TrackBuildPlan {
    return planTrackBuild({
      // As the executor submits them: sections into a major city drawn out of it (#223).
      edges: toEdges(drawOutOfMajorCities(segments, existing)),
      ownSegments: existing,
      otherPlayersSegments: [],
      turnSpent: 0,
      unsettledCost: 0,
      money: BOT_MONEY,
      majorCityStartsThisTurn: [],
    });
  }

  function describeBuild(label: string, segments: TrackSegment[]): string {
    return `${label}: ${segments.map(s => `${s.from.row},${s.from.col}->${s.to.row},${s.to.col}`).join(' ')}`;
  }

  /** Returns a description of what went wrong, or null when the server accepts the build. */
  function check(label: string, segments: TrackSegment[], existing: TrackSegment[]): string | null {
    if (segments.length === 0) return null;
    try {
      const plan = serverPlan(segments, existing);
      if (plan.cost > botCost(segments)) {
        return `${describeBuild(label, segments)} — server charges ${plan.cost}, bot budgeted ${botCost(segments)}`;
      }
      return null;
    } catch (error) {
      return `${describeBuild(label, segments)} — ${(error as Error).message}`;
    }
  }

  describe('three sections per player at a small or medium city (#320)', () => {
    type Coord = { row: number; col: number };
    const key = (p: Coord): string => `${p.row},${p.col}`;
    const adjacent = (a: Coord, b: Coord): boolean =>
      getHexNeighbors(a.row, a.col).some(n => n.row === b.row && n.col === b.col);

    /**
     * A city of the given terrain where the bot holds three sections, plus a
     * fourth neighbour (`target`) that touches the bot's track only at the
     * city and at one of the three held neighbours.
     */
    function findFullCity(terrain: TerrainType): { city: Coord; existing: TrackSegment[]; target: Coord } {
      const grid = loadGridPoints();
      const majorCityKeys = new Set<string>(
        groups.flatMap(g => [g.center, ...g.outposts].map(p => `${p.row},${p.col}`)),
      );
      const ferryKeys = new Set<string>(getFerryEdges().flatMap(f => [key(f.pointA), key(f.pointB)]));
      const isPlain = (p: Coord): boolean => {
        const point = grid.get(key(p));
        return !!point && point.terrain === TerrainType.Clear && !majorCityKeys.has(key(p)) && !ferryKeys.has(key(p));
      };
      for (const point of grid.values()) {
        if (point.terrain !== terrain || ferryKeys.has(key(point))) continue;
        const city: Coord = { row: point.row, col: point.col };
        const neighbors = getHexNeighbors(city.row, city.col).filter(isPlain);
        if (neighbors.length < 4) continue;
        for (const target of neighbors) {
          const beside = neighbors.find(n => n !== target && adjacent(n, target));
          if (!beside) continue;
          const others = neighbors.filter(n => n !== target && n !== beside).slice(0, 2);
          const end = (p: Coord, t: TerrainType): TrackSegment['from'] => ({ x: 0, y: 0, row: p.row, col: p.col, terrain: t });
          const existing = [beside, ...others].map((n: Coord): TrackSegment => ({
            from: end(n, TerrainType.Clear),
            to: end(city, terrain),
            cost: 3,
          }));
          return { city, existing, target };
        }
      }
      throw new Error(`No ${TerrainType[terrain]} fits this test`);
    }

    const touches = (seg: TrackSegment, p: Coord): boolean =>
      (seg.from.row === p.row && seg.from.col === p.col) || (seg.to.row === p.row && seg.to.col === p.col);

    for (const terrain of [TerrainType.SmallCity, TerrainType.MediumCity]) {
      it(`the bot's builder routes around a full ${TerrainType[terrain]} and the server accepts the build`, () => {
        const { city, existing, target } = findFullCity(terrain);

        const segments = computeBuildSegments([], existing, 20, 20, undefined, [target]);

        expect(segments.length).toBeGreaterThan(0);
        expect(segments.some(seg => touches(seg, city))).toBe(false);
        expect(segments[segments.length - 1].to).toMatchObject(target);
        expect(check('around a full city', segments, existing)).toBeNull();
      });

      it(`the shared path-finder does not leave a full ${TerrainType[terrain]} on new track`, () => {
        const { city, existing, target } = findFullCity(terrain);
        const existingEdges = new Set<string>();
        const existingNodes = new Set<string>();
        for (const seg of existing) {
          existingEdges.add(`${key(seg.from)}-${key(seg.to)}`);
          existingEdges.add(`${key(seg.to)}-${key(seg.from)}`);
          existingNodes.add(key(seg.from));
          existingNodes.add(key(seg.to));
        }

        const result = findBuildPath(city, target, existingEdges, existingNodes, new Set<string>(), {
          applyParallelPenalty: false,
        });

        expect(result.path.length).toBeGreaterThan(2);
        expect(result.segments.some(seg => touches(seg, city))).toBe(false);
      });
    }

    it('the server refuses a fourth section the bot might otherwise send', () => {
      const { city, existing, target } = findFullCity(TerrainType.SmallCity);
      const direct: TrackSegment = {
        from: { x: 0, y: 0, row: city.row, col: city.col, terrain: TerrainType.SmallCity },
        to: { x: 0, y: 0, row: target.row, col: target.col, terrain: TerrainType.Clear },
        cost: 1,
      };

      expect(check('fourth section', [direct], existing)).toMatch(/3 track sections/);
    });
  });

  it('cold-start builds from every major city, untargeted and targeted', () => {
    const problems: string[] = [];
    let builds = 0;
    for (let i = 0; i < groups.length; i++) {
      const start = groups[i];
      const target = groups[(i + 1) % groups.length].center;
      for (const [label, segments] of [
        [`${start.cityName} untargeted`, computeBuildSegments([start.center], [], 20)],
        [`${start.cityName} -> ${groups[(i + 1) % groups.length].cityName}`,
          computeBuildSegments([start.center], [], 20, 20, undefined, [target])],
      ] as Array<[string, TrackSegment[]]>) {
        if (segments.length > 0) builds++;
        const problem = check(label, segments, []);
        if (problem) problems.push(problem);
      }
    }
    expect(problems).toEqual([]);
    expect(builds).toBeGreaterThan(groups.length);
  });

  it('follow-up builds that extend the bot\'s own track over several turns', () => {
    const problems: string[] = [];
    let followUps = 0;
    for (let i = 0; i < groups.length; i++) {
      const start = groups[i];
      const target = groups[(i + 3) % groups.length].center;
      const existing: TrackSegment[] = [];
      for (let turn = 0; turn < 4; turn++) {
        const segments = computeBuildSegments(
          existing.length === 0 ? [start.center] : [], existing, 20, 20, undefined, [target],
        );
        if (segments.length === 0) break;
        if (turn > 0) followUps++;
        const problem = check(`${start.cityName} turn ${turn + 1}`, segments, existing);
        if (problem) {
          problems.push(problem);
          break;
        }
        // Carry the track forward exactly as the server would store it.
        existing.push(...serverPlan(segments, existing).segments.map(planned => planned.segment));
      }
    }
    expect(problems).toEqual([]);
    expect(followUps).toBeGreaterThan(groups.length);
  });

  it('builds to a ferry port, then on from the far port, paying for the line once', () => {
    const problems: string[] = [];
    let farSideBuilds = 0;
    for (const ferry of getFerryEdges()) {
      for (const [near, far] of [[ferry.pointA, ferry.pointB], [ferry.pointB, ferry.pointA]]) {
        const start = groups.find(group => {
          const toPort = computeBuildSegments([group.center], [], 300, 300, undefined, [near]);
          const last = toPort[toPort.length - 1];
          return last !== undefined && last.to.row === near.row && last.to.col === near.col;
        });
        if (!start) continue;

        // The bot's track to the near port (budget lifted: this is several turns of building).
        const toPort = computeBuildSegments([start.center], [], 300, 300, undefined, [near]);
        const existing = toPort.map(seg => ({ ...seg }));

        // Next turn: build toward a city, starting anywhere on the network — the far port included.
        for (const group of groups.slice(0, 6)) {
          const next = computeBuildSegments([], existing, 20, 20, undefined, [group.center]);
          if (next.length === 0) continue;
          if (next[0].from.row === far.row && next[0].from.col === far.col) farSideBuilds++;
          const problem = check(`${ferry.name} from ${start.cityName} toward ${group.cityName}`, next, existing);
          if (problem) problems.push(problem);
        }

        // Build into the far port itself: the bot has reached the line, so the server charges no ferry.
        const intoFar = computeBuildSegments([], existing, 20, 20, undefined, [far]);
        const last = intoFar[intoFar.length - 1];
        if (last && last.to.row === far.row && last.to.col === far.col) {
          const problem = check(`${ferry.name} into far port`, intoFar, existing);
          if (problem) problems.push(problem);
        }
      }
    }
    expect(problems).toEqual([]);
    expect(farSideBuilds).toBeGreaterThan(0);
  });
});
