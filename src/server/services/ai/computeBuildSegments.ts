/**
 * computeBuildSegments — Multi-source Dijkstra for AI track building.
 *
 * Finds the cheapest contiguous set of track segments a bot can build
 * within a given budget, starting from existing track endpoints or
 * a major city when no track exists.
 */

import { TrackSegment, TerrainType } from '../../../shared/types/GameTypes';
import { findBuildPath } from './pathfinding/findBuildPath';
import {
  getHexNeighbors,
  getTerrainCost,
  gridToPixel,
  loadGridPoints,
  hexDistance,
  computeLandmass,
  computeFerryRouteInfo,
  GridCoord,
  GridPointData,
} from '../MapTopology';
import { getMajorCityLookup, getMajorCityGroups, getFerryEdges, isIntraCityEdge } from '../../../shared/services/majorCityGroups';
import { getWaterCrossingExtraCost } from '../../../shared/config/waterCrossings';
import {
  isNewSectionBlockedByCityLimit,
  isSectionLimitedCityType,
} from '../../../shared/services/cityEntryLimits';
import { computeBotSegmentBuildCost } from './majorCityBuildDirection';
import {
  createBuilderTrackIndex,
  FerryChargeMode,
  SegmentCostContext,
  SegmentCostFerry,
} from '../../../shared/services/trackBuildCost';

/** Cost multiplier applied to edges near existing track to discourage parallel building. */
const PARALLEL_COST_MULTIPLIER = 2;

/** Internal node for Dijkstra's priority queue */
interface DijkstraNode {
  row: number;
  col: number;
  cost: number;
  /** Chain of grid coords from start to this node (inclusive) */
  path: GridCoord[];
}

function makeKey(row: number, col: number): string {
  return `${row},${col}`;
}

/**
 * Check if a grid position is within 1 hex hop of existing track
 * (but not ON existing track). Used during Dijkstra expansion to
 * apply a proximity penalty that discourages parallel building.
 * @internal Exported for unit testing only.
 */
export function isNearExistingTrack(row: number, col: number, existingTrackIndex: Set<string>): boolean {
  if (existingTrackIndex.size === 0) return false;
  const neighbors = getHexNeighbors(row, col);
  for (const nb of neighbors) {
    if (existingTrackIndex.has(makeKey(nb.row, nb.col))) return true;
  }
  return false;
}

/**
 * Simple min-heap keyed on `cost`.
 * Good enough for the ~2000-node hex grid; avoids external deps.
 */
class MinHeap {
  private data: DijkstraNode[] = [];

  get size(): number {
    return this.data.length;
  }

  push(node: DijkstraNode): void {
    this.data.push(node);
    this.bubbleUp(this.data.length - 1);
  }

  pop(): DijkstraNode | undefined {
    if (this.data.length === 0) return undefined;
    const top = this.data[0];
    const last = this.data.pop()!;
    if (this.data.length > 0) {
      this.data[0] = last;
      this.sinkDown(0);
    }
    return top;
  }

  private bubbleUp(i: number): void {
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.data[i].cost >= this.data[parent].cost) break;
      [this.data[i], this.data[parent]] = [this.data[parent], this.data[i]];
      i = parent;
    }
  }

  private sinkDown(i: number): void {
    const n = this.data.length;
    while (true) {
      let smallest = i;
      const left = 2 * i + 1;
      const right = 2 * i + 2;
      if (left < n && this.data[left].cost < this.data[smallest].cost) smallest = left;
      if (right < n && this.data[right].cost < this.data[smallest].cost) smallest = right;
      if (smallest === i) break;
      [this.data[i], this.data[smallest]] = [this.data[smallest], this.data[i]];
      i = smallest;
    }
  }
}

/**
 * Extract the frontier (endpoints) of existing track that can be extended.
 * An endpoint is any grid position that appears as `from` or `to` in the
 * segment list. We collect all unique positions.
 */
function extractTrackEndpoints(segments: TrackSegment[]): GridCoord[] {
  const seen = new Set<string>();
  const endpoints: GridCoord[] = [];

  for (const seg of segments) {
    const fromKey = makeKey(seg.from.row, seg.from.col);
    if (!seen.has(fromKey)) {
      seen.add(fromKey);
      endpoints.push({ row: seg.from.row, col: seg.from.col });
    }
    const toKey = makeKey(seg.to.row, seg.to.col);
    if (!seen.has(toKey)) {
      seen.add(toKey);
      endpoints.push({ row: seg.to.row, col: seg.to.col });
    }
  }

  return endpoints;
}

/**
 * Build a TrackSegment between two grid positions, populating pixel
 * coordinates and the build cost from the shared track-cost module.
 */
function buildSegment(
  fromCoord: GridCoord,
  toCoord: GridCoord,
  grid: Map<string, GridPointData>,
  costContext: SegmentCostContext<GridPointData>,
): TrackSegment | null {
  const fromData = grid.get(makeKey(fromCoord.row, fromCoord.col));
  const toData = grid.get(makeKey(toCoord.row, toCoord.col));
  if (!fromData || !toData) return null;

  const fromPixel = gridToPixel(fromCoord.row, fromCoord.col);
  const toPixel = gridToPixel(toCoord.row, toCoord.col);

  return {
    from: {
      x: fromPixel.x,
      y: fromPixel.y,
      row: fromCoord.row,
      col: fromCoord.col,
      terrain: fromData.terrain,
    },
    to: {
      x: toPixel.x,
      y: toPixel.y,
      row: toCoord.row,
      col: toCoord.col,
      terrain: toData.terrain,
    },
    cost: computeBotSegmentBuildCost(fromData, toData, costContext),
  };
}

/**
 * Compute the optimal set of track segments a bot should build this turn.
 *
 * Uses multi-source Dijkstra starting from every existing track position
 * (or the provided `startPositions` when the bot has no track yet).
 * Expands outward by terrain cost, then selects the best contiguous path
 * of up to `maxSegments` new segments within the given `budget`.
 *
 * @param startPositions - Grid coords to start from when no track exists
 *                         (typically major city positions).
 * @param existingSegments - The bot's current track network.
 * @param budget - Maximum total cost in ECU millions for this turn's build.
 * @param maxSegments - Maximum number of segments to return (default: budget,
 *                      i.e. only limited by cost). The per-turn build cost
 *                      in EuroRails is ECU 20M, and cheapest terrain is 1 ECU,
 *                      so the practical max is ~20.
 * @returns An array of TrackSegment with full grid + pixel coordinates.
 */
/**
 * Wall-clock cap for the whole computeBuildSegments call. Caps the cumulative
 * time spent in findBuildPath iterations (targeted) + the multi-source
 * Dijkstra (untargeted/fallback). Set well above typical builds (which
 * complete in <100ms) but below the multi-minute pathological cases observed
 * on dense late-game networks (smoke-game T85: 17 minutes in this function).
 * Once the budget is exhausted, callers see the best path found so far —
 * or an empty array if nothing has been computed yet.
 */
export const COMPUTE_BUILD_WALL_CLOCK_BUDGET_MS = 5000;

export function computeBuildSegments(
  startPositions: GridCoord[],
  existingSegments: TrackSegment[],
  budget: number,
  maxSegments: number = budget,
  /** Edges owned by other players — these cannot be built on (Right of Way rule). */
  occupiedEdges?: Set<string>,
  /** Target positions to build toward (demand card cities). When provided,
   *  path selection prefers routes that get closest to a target over raw segment count. */
  targetPositions?: GridCoord[],
  /** Already-built segments to treat as existing for edge dedup and free traversal,
   *  but NOT used as Dijkstra sources. Used by continuation builds to avoid
   *  duplicating the bot's existing track while starting from a specific point. */
  knownSegments?: TrackSegment[],
  /** Set of grid keys ("row,col") for the bot's existing track nodes.
   *  When provided, edges near existing track (within 1 hex) incur a cost
   *  penalty to discourage building parallel to the bot's own network. */
  existingTrackIndex?: Set<string>,
  /** JIRA-203: Set of grid keys ("row,col") for small/medium cities that are at their player
   *  cap. Dijkstra treats these as completely blocked — paths will not pass through them. */
  saturatedCityKeys?: Set<string>,
): TrackSegment[] {
  const tag = '[computeBuild]';
  if (budget <= 0) {
    return [];
  }

  // Wall-clock deadline shared between the findBuildPath outer loop (targeted
  // builds) and the multi-source Dijkstra (untargeted / fallback). See
  // COMPUTE_BUILD_WALL_CLOCK_BUDGET_MS doc above.
  const buildStartMs = Date.now();
  const buildDeadlineMs = buildStartMs + COMPUTE_BUILD_WALL_CLOCK_BUDGET_MS;

  const grid = loadGridPoints();
  const majorCityLookup = getMajorCityLookup();

  // Build ferry port cost lookup: grid coord → connection cost (4–16M).
  // Per game rules, building TO a ferry port costs the ferry connection cost,
  // not the base terrain cost (which getTerrainCost incorrectly returns as 1).
  const ferryPortCosts = new Map<string, number>();
  const ferryByPortKey = new Map<string, SegmentCostFerry>();
  const ferryEdges = getFerryEdges();
  for (const ferry of ferryEdges) {
    const costFerry: SegmentCostFerry = { cost: ferry.cost, ports: [ferry.pointA, ferry.pointB] };
    for (const port of costFerry.ports) {
      const portKey = makeKey(port.row, port.col);
      ferryPortCosts.set(portKey, ferry.cost);
      ferryByPortKey.set(portKey, costFerry);
    }
  }

  // Inputs for the shared segment-cost function (cost assigned to built segments).
  // A ferry line is paid for once, on the builder's first connection to either
  // port — the mode the server charges with (#308), so the budget the bot plans
  // against is the price it will pay. Segments planned earlier in the same run
  // are not in this index, so a run can only over-estimate, never under.
  const costContext: SegmentCostContext<GridPointData> = {
    isMajorCityPoint: (point: GridPointData): boolean => majorCityLookup.has(makeKey(point.row, point.col)),
    getFerryAt: (point: GridPointData): SegmentCostFerry | undefined =>
      ferryByPortKey.get(makeKey(point.row, point.col)),
    hasBuilderTrackAt: createBuilderTrackIndex([...existingSegments, ...(knownSegments ?? [])]),
    ferryChargeMode: FerryChargeMode.FirstConnectionOnly,
  };

  // Ferry adjacency: when Dijkstra reaches a ferry port, it can cross to the
  // partner port for free (the cost to build TO the port was already paid;
  // the crossing itself is a public edge per game rules).
  const ferryAdjacency = new Map<string, GridCoord[]>();
  const ferryEdgeKeys = new Set<string>();
  for (const ferry of ferryEdges) {
    const aKey = makeKey(ferry.pointA.row, ferry.pointA.col);
    const bKey = makeKey(ferry.pointB.row, ferry.pointB.col);
    if (!ferryAdjacency.has(aKey)) ferryAdjacency.set(aKey, []);
    if (!ferryAdjacency.has(bKey)) ferryAdjacency.set(bKey, []);
    ferryAdjacency.get(aKey)!.push({ row: ferry.pointB.row, col: ferry.pointB.col });
    ferryAdjacency.get(bKey)!.push({ row: ferry.pointA.row, col: ferry.pointA.col });
    ferryEdgeKeys.add(`${aKey}-${bKey}`);
    ferryEdgeKeys.add(`${bKey}-${aKey}`);
  }


  // Determine starting frontier
  const trackEndpoints = extractTrackEndpoints(existingSegments);
  const rawSources = trackEndpoints.length > 0 ? trackEndpoints : startPositions;

  // Major City red area: if any source is a Major City outpost, add ALL
  // outposts of that city as sources. Game rule: all mileposts within a
  // major city are connected via the red area, so building FROM any outpost
  // is valid when the bot has track at any other outpost of that city.
  const majorCityGroups = getMajorCityGroups();
  const cityGroupMap = new Map(majorCityGroups.map(g => [g.cityName, g]));
  const sources = [...rawSources];
  const sourceKeys = new Set(rawSources.map(s => makeKey(s.row, s.col)));
  for (const src of rawSources) {
    const cityName = majorCityLookup.get(makeKey(src.row, src.col));
    if (!cityName) continue;
    const group = cityGroupMap.get(cityName);
    if (!group) continue;
    for (const point of [group.center, ...group.outposts]) {
      const key = makeKey(point.row, point.col);
      if (!sourceKeys.has(key)) {
        sourceKeys.add(key);
        sources.push({ row: point.row, col: point.col });
      }
    }
  }

  if (sources.length === 0) {
    return [];
  }

  // Build a set of already-built edges so we don't duplicate
  const builtEdges = new Set<string>();
  for (const seg of existingSegments) {
    const a = makeKey(seg.from.row, seg.from.col);
    const b = makeKey(seg.to.row, seg.to.col);
    builtEdges.add(`${a}-${b}`);
    builtEdges.add(`${b}-${a}`);
  }
  // Merge knownSegments into builtEdges (for continuation builds)
  for (const seg of (knownSegments ?? [])) {
    const a = makeKey(seg.from.row, seg.from.col);
    const b = makeKey(seg.to.row, seg.to.col);
    builtEdges.add(`${a}-${b}`);
    builtEdges.add(`${b}-${a}`);
  }

  // The bot's sections at each milepost, for the three-per-city limit. Counted
  // once here: the search below asks for every edge it considers.
  const ownSectionCounts = new Map<string, number>();
  for (const seg of [...existingSegments, ...(knownSegments ?? [])]) {
    for (const end of [seg.from, seg.to]) {
      const endKey = makeKey(end.row, end.col);
      ownSectionCounts.set(endKey, (ownSectionCounts.get(endKey) ?? 0) + 1);
    }
  }

  // Also track which positions are already on the player's network
  const onNetwork = new Set<string>();
  for (const src of sources) {
    onNetwork.add(makeKey(src.row, src.col));
  }
  // Merge knownSegments positions into onNetwork (for free traversal)
  for (const seg of (knownSegments ?? [])) {
    onNetwork.add(makeKey(seg.from.row, seg.from.col));
    onNetwork.add(makeKey(seg.to.row, seg.to.col));
  }

  // Build target key set for dead-end pruning (O(1) lookup).
  // Dead-end mileposts (≤1 non-water hex neighbor) are skipped during expansion
  // unless they are a target city — this avoids wasting budget on ocean peninsulas.
  const targetKeys = new Set<string>();
  if (targetPositions) {
    for (const tp of targetPositions) {
      targetKeys.add(makeKey(tp.row, tp.col));
    }
  }

  // Targeted builds: delegate per-target path-finding to shared findBuildPath utility
  // (BE-003). The orchestration logic (ferry waypoints, target filtering) remains here.
  // Untargeted builds retain the multi-source Dijkstra since findBuildPath is single-target.
  const hasTargets = targetKeys.size > 0;
  let earlyTermPath: DijkstraNode | null = null;

  // ── Pre-compute effectiveTargets (with ferry waypoint redirect) ────────────
  // Moved before path-finding so both targeted (findBuildPath) and fallback
  // (Dijkstra hex-distance) paths can use the same effective target list.
  let effectiveTargets: GridCoord[] = [];
  if (hasTargets) {
    // Filter out targets already on the bot's track — building toward an
    // already-reachable city wastes budget and creates star-shaped building.
    const unreachedTargets = targetPositions!.filter(
      t => !onNetwork.has(makeKey(t.row, t.col))
    );
    effectiveTargets = unreachedTargets.length > 0
      ? unreachedTargets
      : targetPositions!;  // fallback if ALL targets are connected

    // ── Ferry waypoint: redirect cross-water targets to departure ferry ports ──
    const sourceLandmass = computeLandmass(sources, grid);
    const crossWaterTargets = effectiveTargets.filter(
      t => !sourceLandmass.has(makeKey(t.row, t.col))
    );
    if (crossWaterTargets.length > 0) {
      const ferryInfo = computeFerryRouteInfo(sourceLandmass, onNetwork, ferryEdges);
      if (!ferryInfo.canCrossFerry) {
        if (ferryInfo.departurePorts.length > 0) {
          const localTargets = effectiveTargets.filter(
            t => sourceLandmass.has(makeKey(t.row, t.col))
          );
          effectiveTargets = [...localTargets, ...ferryInfo.departurePorts];
        }
      }
    }
  }

  // ── Targeted builds: use findBuildPath for each source→target pair ────────
  // For targeted builds, find the cheapest path from any source to any effective
  // target by calling findBuildPath across all (source, target) pairs.
  // The occupiedEdges (opponent track, Right of Way rule) and builtEdges (own
  // network free traversal) are passed directly. existingTrackIndex controls
  // the parallel-build penalty.
  let bestPaths: Map<string, DijkstraNode> = new Map();

  if (hasTargets && effectiveTargets.length > 0) {
    // Call findBuildPath for each (source, effectiveTarget) pair and pick
    // the cheapest result. This replaces the multi-source Dijkstra early-termination.
    let cheapestCost = Infinity;
    let wallClockHit = false;
    outer: for (const src of sources) {
      for (const target of effectiveTargets) {
        const result = findBuildPath(
          src, target,
          builtEdges,
          existingTrackIndex ?? new Set<string>(),
          occupiedEdges ?? new Set<string>(),
          // No cost budget cap for targeted builds (truncation happens in
          // extractSegments). Pass the shared wall-clock deadline so a single
          // pathological Dijkstra (dense graph, distant target) can't burn the
          // entire turn.
          { budget: null, deadlineMs: buildDeadlineMs },
        );
        if (result.path.length > 0 && result.totalCost < cheapestCost) {
          cheapestCost = result.totalCost;
          earlyTermPath = {
            row: result.path[result.path.length - 1].row,
            col: result.path[result.path.length - 1].col,
            cost: result.totalCost,
            path: result.path,
          };
        }
        // Break out of both loops if the cumulative wall-clock cap was hit —
        // remaining (source, target) pairs aren't worth waiting for; we have
        // the best path found so far.
        if (Date.now() > buildDeadlineMs) {
          wallClockHit = true;
          break outer;
        }
      }
    }

    if (wallClockHit) {
      console.warn(`${tag} wall-clock cap hit during findBuildPath sweep — using best-of-${cheapestCost === Infinity ? 'none' : `${cheapestCost}M`}`);
    } else if (!earlyTermPath) {
      // All findBuildPath calls returned empty — fall back to Dijkstra hex-distance
      console.warn(`${tag} target unreachable via findBuildPath, falling back to hex-distance Dijkstra`);
    }
  }

  // ── Untargeted builds + fallback: multi-source Dijkstra ───────────────────
  // Used for: (1) untargeted budget-walk, (2) fallback when findBuildPath found
  // no path to any target.
  if (!hasTargets || (hasTargets && !earlyTermPath)) {
    const heap = new MinHeap();
    const minCost = new Map<string, number>();

    for (const src of sources) {
      const key = makeKey(src.row, src.col);
      heap.push({ row: src.row, col: src.col, cost: 0, path: [{ row: src.row, col: src.col }] });
      minCost.set(key, 0);
    }

    while (heap.size > 0) {
      const current = heap.pop()!;
      const currentKey = makeKey(current.row, current.col);

      // Skip if we've already found a cheaper way here
      const recorded = minCost.get(currentKey);
      if (recorded !== undefined && current.cost > recorded) continue;

      // Record this as a reachable destination if cost > 0 (not a start node)
      if (current.cost > 0) {
        bestPaths.set(currentKey, current);
      }

      // Expand neighbors
      const neighbors = getHexNeighbors(current.row, current.col);
      for (const nb of neighbors) {
        const nbKey = makeKey(nb.row, nb.col);
        const nbData = grid.get(nbKey);
        if (!nbData) continue;

        // Dead-end pruning: skip mileposts with ≤1 non-water neighbor unless
        // they are a target city. Prevents Dijkstra from wasting budget exploring
        // ocean peninsulas and coastal dead-ends.
        if (!targetKeys.has(nbKey) && !onNetwork.has(nbKey)) {
          const nbNeighborCount = getHexNeighbors(nb.row, nb.col).length;
          if (nbNeighborCount <= 1) continue;
        }

        // JIRA-203: Saturated-city exclusion — skip small/medium cities that are at
        // their player cap. Treating them as blocked ensures the resolver never proposes
        // paths that the validator would reject with CITY_ENTRY_LIMIT.
        if (saturatedCityKeys?.has(nbKey)) continue;

        // Intra-city edge: free traversal through major city red area (no track built).
        if (isIntraCityEdge(currentKey, nbKey, majorCityLookup)) {
          const newCost = current.cost; // zero cost
          const existingCost = minCost.get(nbKey);
          if (existingCost === undefined || newCost < existingCost) {
            minCost.set(nbKey, newCost);
            heap.push({
              row: nb.row,
              col: nb.col,
              cost: newCost,
              path: [...current.path, { row: nb.row, col: nb.col }],
            });
          }
          continue;
        }

        // Ferry ports use their connection cost (4–16M) instead of terrain cost
        let terrainCost = ferryPortCosts.get(nbKey) ?? getTerrainCost(nbData.terrain);
        if (terrainCost === Infinity) continue; // water

        // A section into a major city is drawn out of the city when that is
        // cheaper, so it costs the milepost it comes from (issue #223).
        if (majorCityLookup.has(nbKey) && !majorCityLookup.has(currentKey)) {
          const leftData = grid.get(currentKey);
          if (leftData) {
            terrainCost = Math.min(terrainCost, ferryPortCosts.get(currentKey) ?? getTerrainCost(leftData.terrain));
          }
        }

        // Don't traverse edges owned by other players (Right of Way rule)
        const edgeKey = `${currentKey}-${nbKey}`;
        if (occupiedEdges?.has(edgeKey)) continue;

        // Don't traverse already-built edges (own network)
        if (builtEdges.has(edgeKey)) {
          // But we can pass through existing network nodes for free
          if (onNetwork.has(nbKey)) {
            const newCost = current.cost; // zero cost to traverse own network
            const existingCost = minCost.get(nbKey);
            if (existingCost === undefined || newCost < existingCost) {
              minCost.set(nbKey, newCost);
              heap.push({
                row: nb.row,
                col: nb.col,
                cost: newCost,
                path: [...current.path, { row: nb.row, col: nb.col }],
              });
            }
          }
          continue;
        }

        // City section limit (issue #320, D17): a new section may not be the
        // bot's fourth at a small or medium city. At the city being left, the
        // section this path arrived on counts too when it is new track.
        const currentData = grid.get(currentKey);
        const previous = current.path.length >= 2 ? current.path[current.path.length - 2] : null;
        const previousKey = previous ? makeKey(previous.row, previous.col) : null;
        const arrivedOnNewTrack =
          previousKey !== null &&
          !builtEdges.has(`${previousKey}-${currentKey}`) &&
          !isIntraCityEdge(previousKey, currentKey, majorCityLookup) &&
          !(ferryAdjacency.get(previousKey) ?? []).some(
            (partner) => partner.row === current.row && partner.col === current.col,
          );
        if (isNewSectionBlockedByCityLimit(
          {
            isLimitedCity: !!currentData && isSectionLimitedCityType(currentData.terrain),
            sections: ownSectionCounts.get(currentKey) ?? 0,
          },
          {
            isLimitedCity: isSectionLimitedCityType(nbData.terrain),
            sections: ownSectionCounts.get(nbKey) ?? 0,
          },
          arrivedOnNewTrack,
        )) {
          continue;
        }

        // Proximity penalty: if this neighbor is near existing track but not ON
        // the network, multiply terrain cost to discourage parallel building.
        const effectiveTerrainCost = (
          existingTrackIndex && existingTrackIndex.size > 0 &&
          !onNetwork.has(nbKey) &&
          isNearExistingTrack(nb.row, nb.col, existingTrackIndex)
        ) ? terrainCost * PARALLEL_COST_MULTIPLIER : terrainCost;

        const waterExtra = getWaterCrossingExtraCost(current, nb);
        const newCost = current.cost + effectiveTerrainCost + waterExtra;
        if (!hasTargets && newCost > budget) continue; // over budget (only for untargeted builds)

        const existingCost = minCost.get(nbKey);
        if (existingCost === undefined || newCost < existingCost) {
          minCost.set(nbKey, newCost);
          heap.push({
            row: nb.row,
            col: nb.col,
            cost: newCost,
            path: [...current.path, { row: nb.row, col: nb.col }],
          });
        }
      }

      // Ferry crossing: if current node is a ferry port, expand to partner port(s).
      const ferryPartners = ferryAdjacency.get(currentKey);
      if (ferryPartners) {
        for (const partner of ferryPartners) {
          const partnerKey = makeKey(partner.row, partner.col);
          const newCost = current.cost; // free crossing
          if (!hasTargets && newCost > budget) continue;
          const existingCost = minCost.get(partnerKey);
          if (existingCost === undefined || newCost < existingCost) {
            minCost.set(partnerKey, newCost);
            heap.push({
              row: partner.row,
              col: partner.col,
              cost: newCost,
              path: [...current.path, { row: partner.row, col: partner.col }],
            });
          }
        }
      }
    }
  }

  // ── Path selection ─────────────────────────────────────────────────────────
  let bestPath: DijkstraNode | null = null;

  if (hasTargets) {
    if (earlyTermPath) {
      // findBuildPath found cheapest route to target — use directly.
      bestPath = earlyTermPath;
    } else {
      // Fallback: target unreachable via findBuildPath, use hex-distance scoring
      // against Dijkstra-explored destinations (already populated in bestPaths above).
      let bestTargetDist = Infinity;

      for (const node of bestPaths.values()) {
        const newSteps = countNewSegments(node.path, onNetwork, builtEdges, ferryEdgeKeys, majorCityLookup);
        if (newSteps === 0) continue;

        const endpoint = node.path[node.path.length - 1];
        let minDist = Infinity;
        for (const target of effectiveTargets) {
          const dist = hexDistance(endpoint.row, endpoint.col, target.row, target.col);
          if (dist < minDist) minDist = dist;
        }

        if (
          minDist < bestTargetDist ||
          (minDist === bestTargetDist && node.cost < (bestPath?.cost ?? Infinity))
        ) {
          bestPath = node;
          bestTargetDist = minDist;
        }
      }

    }
  } else {
    // Original untargeted selection: most new segments, then cheapest
    for (const node of bestPaths.values()) {
      const newSteps = countNewSegments(node.path, onNetwork, builtEdges, ferryEdgeKeys, majorCityLookup);
      if (newSteps === 0) continue;

      const bestNewSteps = bestPath
        ? countNewSegments(bestPath.path, onNetwork, builtEdges, ferryEdgeKeys, majorCityLookup)
        : 0;

      if (
        newSteps > bestNewSteps ||
        (newSteps === bestNewSteps && node.cost < (bestPath?.cost ?? Infinity))
      ) {
        bestPath = node;
      }
    }
  }

  if (!bestPath) {
    return [];
  }

  // Valid cold-start positions: major cities + any explicitly provided startPositions.
  // JIRA-80: When startPositions include non-major city coords (e.g., Small City),
  // they must be valid cold-start origins.
  const validColdStartKeys = new Set<string>();
  for (const g of majorCityGroups) {
    validColdStartKeys.add(makeKey(g.center.row, g.center.col));
    for (const op of g.outposts) validColdStartKeys.add(makeKey(op.row, op.col));
  }
  for (const sp of startPositions) {
    validColdStartKeys.add(makeKey(sp.row, sp.col));
  }

  // Extract up to maxSegments new segments from the path.
  // For targeted builds with a direct path, pick the first valid run (start of optimal route).
  const pickFirstRun = hasTargets && earlyTermPath !== null;
  return extractSegments(bestPath.path, onNetwork, builtEdges, grid, budget, maxSegments, costContext, ferryEdgeKeys, validColdStartKeys, majorCityLookup, pickFirstRun);
}

/**
 * Count segments in a path that are genuinely new (not already built).
 * Skips intra-city edges (public red area, no track built) and ferry crossings.
 */
function countNewSegments(
  path: GridCoord[],
  onNetwork: Set<string>,
  builtEdges: Set<string>,
  ferryEdgeKeys: Set<string>,
  majorCityLookup?: Map<string, string>,
): number {
  let count = 0;
  for (let i = 0; i < path.length - 1; i++) {
    const fromKey = makeKey(path[i].row, path[i].col);
    const toKey = makeKey(path[i + 1].row, path[i + 1].col);
    if (ferryEdgeKeys.has(`${fromKey}-${toKey}`)) continue; // public ferry crossing, not buildable
    if (majorCityLookup && isIntraCityEdge(fromKey, toKey, majorCityLookup)) continue; // intra-city, not buildable
    if (!builtEdges.has(`${fromKey}-${toKey}`)) {
      count++;
    }
  }
  return Math.min(count, path.length - 1);
}

/**
 * Convert a grid-coord path into TrackSegment[], limited by maxSegments and budget.
 * Skips edges that already exist on the network, are ferry crossings, or are
 * intra-city hops (public red area, no track built).
 *
 * Collects multiple contiguous runs of new segments (separated by built edges,
 * ferry crossings, or intra-city hops).
 *
 * When `pickFirstRun` is true (targeted builds), returns the first valid run
 * — the start of the optimal path to the target.
 * When false (untargeted builds), returns the longest valid run.
 */
function extractSegments(
  path: GridCoord[],
  onNetwork: Set<string>,
  builtEdges: Set<string>,
  grid: Map<string, GridPointData>,
  budget: number,
  maxSegments: number,
  costContext: SegmentCostContext<GridPointData>,
  ferryEdgeKeys: Set<string>,
  validColdStartKeys: Set<string>,
  majorCityLookup: Map<string, string>,
  pickFirstRun: boolean = false,
): TrackSegment[] {
  // Collect all contiguous runs of new (buildable) segments.
  // Each run has a startKey: the grid coord we started building from.
  // Only runs whose startKey is in onNetwork are valid (connected to our track or a major city).
  // Runs after a ferry crossing start from the far-side ferry port — not in onNetwork — and would be orphaned.
  const runs: { segments: TrackSegment[]; cost: number; startKey: string }[] = [];
  let currentRun: TrackSegment[] = [];
  let currentCost = 0;
  let runStartKey: string | null = null;

  for (let i = 0; i < path.length - 1; i++) {
    const fromKey = makeKey(path[i].row, path[i].col);
    const toKey = makeKey(path[i + 1].row, path[i + 1].col);

    // Skip already-built edges, ferry crossings, or intra-city hops — don't break the run
    if (builtEdges.has(`${fromKey}-${toKey}`) || ferryEdgeKeys.has(`${fromKey}-${toKey}`) || isIntraCityEdge(fromKey, toKey, majorCityLookup)) {
      if (currentRun.length > 0 && runStartKey !== null) {
        runs.push({ segments: currentRun, cost: currentCost, startKey: runStartKey });
        currentRun = [];
        currentCost = 0;
        runStartKey = null;
      }
      continue;
    }

    const seg = buildSegment(path[i], path[i + 1], grid, costContext);
    if (!seg) {
      // Can't build this segment — finalize current run
      if (currentRun.length > 0 && runStartKey !== null) {
        runs.push({ segments: currentRun, cost: currentCost, startKey: runStartKey });
        currentRun = [];
        currentCost = 0;
        runStartKey = null;
      }
      break;
    }

    if (currentCost + seg.cost > budget) {
      // Over budget — finalize current run without this segment
      if (currentRun.length > 0 && runStartKey !== null) {
        runs.push({ segments: currentRun, cost: currentCost, startKey: runStartKey });
        currentRun = [];
        currentCost = 0;
        runStartKey = null;
      }
      break;
    }

    if (currentRun.length === 0) runStartKey = fromKey;
    currentCost += seg.cost;
    currentRun.push(seg);

    if (currentRun.length >= maxSegments && runStartKey !== null) {
      runs.push({ segments: currentRun, cost: currentCost, startKey: runStartKey });
      currentRun = [];
      currentCost = 0;
      runStartKey = null;
      break;
    }
  }

  // Don't forget the last run
  if (currentRun.length > 0 && runStartKey !== null) {
    runs.push({ segments: currentRun, cost: currentCost, startKey: runStartKey });
  }

  if (runs.length === 0) return [];

  // Build set of nodes reachable from path[0] by traversing built edges or intra-city edges.
  const connectedViaBuilt = new Set<string>();
  connectedViaBuilt.add(makeKey(path[0].row, path[0].col));
  for (let i = 0; i < path.length - 1; i++) {
    const fromKey = makeKey(path[i].row, path[i].col);
    const toKey = makeKey(path[i + 1].row, path[i + 1].col);
    const edgeKey = `${fromKey}-${toKey}`;
    if (connectedViaBuilt.has(fromKey) && (builtEdges.has(edgeKey) || isIntraCityEdge(fromKey, toKey, majorCityLookup))) {
      connectedViaBuilt.add(toKey);
    }
  }
  // Per game rules, we can build from the far side of a ferry only if we have track to the near side.
  // When builtEdges is empty (no track), we cannot legally build from a ferry port.
  const connectedFromPath = new Set(connectedViaBuilt);
  if (builtEdges.size > 0) {
    for (let i = 0; i < path.length - 1; i++) {
      const fromKey = makeKey(path[i].row, path[i].col);
      const toKey = makeKey(path[i + 1].row, path[i + 1].col);
      const edgeKey = `${fromKey}-${toKey}`;
      if (ferryEdgeKeys.has(edgeKey) && connectedViaBuilt.has(fromKey)) {
        connectedFromPath.add(toKey);
      }
    }
  }

  // When no track: only allow runs from major cities (game rule). When we have track: allow
  // runs from path-connected nodes (including far-side ferry port when we have track to near side).
  const validRuns = builtEdges.size === 0
    ? runs.filter(r => validColdStartKeys.has(r.startKey))
    : runs.filter(r => connectedFromPath.has(r.startKey));
  if (validRuns.length === 0) return [];

  if (pickFirstRun) {
    // Targeted builds: first valid run is the start of the optimal path to target.
    return validRuns[0].segments;
  }

  // Untargeted builds: longest valid run (most new segments within budget).
  let bestRun = validRuns[0];
  for (let i = 1; i < validRuns.length; i++) {
    if (validRuns[i].segments.length > bestRun.segments.length) {
      bestRun = validRuns[i];
    }
  }

  return bestRun.segments;
}
