import "phaser";
import {
  FullGameState,
  GridPoint,
  Point,
  TerrainType,
  TrackSegment,
  PlayerTrackState,
} from "../../shared/types/GameTypes";
import { MovementCostCalculator, MovementSegment } from "./MovementCostCalculator";
import { mapConfig } from "../config/mapConfig";
import { getFerryEdges, getMajorCityGroups } from "../../shared/services/majorCityGroups";
import { config } from "../config/apiConfig";
import { authenticatedFetch } from "../services/authenticatedFetch";

export class TrainMovementManager {
  private gameState: FullGameState;
  private playerTracks: Map<string, PlayerTrackState> = new Map();
  private movementCalculator: MovementCostCalculator;

  constructor(gameState: FullGameState) {
    this.gameState = gameState;
    this.movementCalculator = new MovementCostCalculator();
  }

  private isTestEnv(): boolean {
    return (
      typeof process !== "undefined" &&
      typeof process.env !== "undefined" &&
      process.env.NODE_ENV === "test"
    );
  }

  private warn(message: string): void {
    if (this.isTestEnv()) return;
    console.warn(message);
  }

  /**
   * Look up a GridPoint by its row and column coordinates
   * This is used to get the actual terrain type at a position
   */
  private getGridPointAtPosition(row: number, col: number): GridPoint | null {
    return mapConfig.points.find(
      (point) => point.row === row && point.col === col
    ) || null;
  }

  public async loadTrackData(): Promise<void> {
    try {
      const response = await authenticatedFetch(`${config.apiBaseUrl}/api/tracks/${this.gameState.id}`);
      if (!response.ok) {
        const errorText = await response.text();
        console.error("[TrainMovementManager] Track data fetch failed:", errorText);
        throw new Error(errorText);
      }

      const tracks: PlayerTrackState[] = await response.json();
      // Initialize playerTracks Map with loaded data
      tracks.forEach(trackState => {
        this.playerTracks.set(trackState.playerId, trackState);
      });
    } catch (error) {
      console.error("[TrainMovementManager] Failed to load track data:", error);
      // Continue without track data - will fall back to direct distance
    }
  }

  public updateTrackData(playerTracks: Map<string, PlayerTrackState>): void {
    this.playerTracks = playerTracks;
  }

  public getAllTrackStates(): PlayerTrackState[] {
    return Array.from(this.playerTracks.values());
  }

  /**
   * Union-of-tracks "selection set" for picking a destination milepost.
   * We treat any endpoint of any track segment as being "on track".
   */
  public getUnionTrackPointKeys(): Set<string> {
    const keys = new Set<string>();
    for (const t of this.playerTracks.values()) {
      for (const seg of t.segments || []) {
        keys.add(`${seg.from.row},${seg.from.col}`);
        keys.add(`${seg.to.row},${seg.to.col}`);
      }
    }
    return keys;
  }

  /**
   * The mileposts a player may pick as a destination: every milepost on any
   * player's track, plus every milepost (center and outer) of each major city
   * that track reaches.
   *
   * No track is ever built inside a major city's red area, so its center, and
   * any outer milepost nobody has built to, is not on any track segment. They
   * are still mileposts a train rides over and may stop on: each one counts
   * toward movement, so a train whose last milepost of the turn falls inside
   * the red area has to be able to end the turn there.
   *
   * Likewise the far port of every ferry line that track reaches: a ferry line
   * is not a track segment, so a port nobody has built onward from (Belfast or
   * Dublin reached only to deliver there) is on no track. A train standing on
   * the near port crosses by a direct move to the far one, so it has to be
   * pickable; the server decides whether the crossing is allowed now.
   */
  public getSelectableMilepostKeys(): Set<string> {
    const keys = this.getUnionTrackPointKeys();
    for (const city of getMajorCityGroups()) {
      this.addAllIfAnyOnTrack(keys, [city.center, ...city.outposts]);
    }
    for (const ferry of getFerryEdges()) {
      this.addAllIfAnyOnTrack(keys, [ferry.pointA, ferry.pointB]);
    }
    return keys;
  }

  /** Add every milepost of the group to `keys` when at least one is already in it. */
  private addAllIfAnyOnTrack(
    keys: Set<string>,
    group: ReadonlyArray<{ row: number; col: number }>
  ): void {
    const groupKeys = group.map((p) => `${p.row},${p.col}`);
    if (groupKeys.some((key) => keys.has(key))) {
      groupKeys.forEach((key) => keys.add(key));
    }
  }

  private getUnionTrackState(): PlayerTrackState | null {
    const all = this.getAllTrackStates();
    if (all.length === 0) return null;
    const currentPlayer =
      this.gameState.players && this.gameState.players.length > 0
        ? this.gameState.players[this.gameState.currentPlayerIndex]
        : null;
    const playerId = currentPlayer?.id || all[0].playerId;
    const gameId = this.gameState.id || all[0].gameId;
    return {
      playerId,
      gameId,
      segments: all.flatMap((t) => t.segments || []),
      totalCost: 0,
      turnBuildCost: 0,
      lastBuildTimestamp: new Date(),
    };
  }

  private isTerrainCityOrFerry(terrain: TerrainType): boolean {
    return [
      TerrainType.MajorCity,
      TerrainType.MediumCity,
      TerrainType.SmallCity,
      TerrainType.FerryPort,
    ].includes(terrain);
  }

  /**
   * Check if the destination is the other side of a ferry from the current position.
   * Used to allow movement back across a ferry that was just crossed.
   */
  private isMovingBackAcrossFerry(from: Point, to: GridPoint): boolean {
    // Check if current position is a ferry port
    const fromGridPoint = this.getGridPointAtPosition(from.row, from.col);
    if (!fromGridPoint?.ferryConnection) return false;

    // Check if destination is the other side of this ferry
    const [pointA, pointB] = fromGridPoint.ferryConnection.connections;
    const isDestOtherSide =
      (pointA.row === to.row && pointA.col === to.col) ||
      (pointB.row === to.row && pointB.col === to.col);

    // Make sure we're not already at the destination (same ferry port)
    const isCurrentEnd =
      (pointA.row === from.row && pointA.col === from.col) ||
      (pointB.row === from.row && pointB.col === from.col);

    return isDestOtherSide && isCurrentEnd;
  }

  private sameGridPosition(a: Point, b: Point): boolean {
    return a.row === b.row && a.col === b.col;
  }

  /**
   * Reversal check for when path segments can't be computed (no track data).
   *
   * A reversal is going back along the edge the train just arrived on. Without
   * a path, that can only be recognised when the proposed target is the
   * milepost the last move came from. Anything else is left to the server,
   * which validates every move against the real route.
   *
   * This deliberately compares mileposts, not directions: on the hex grid a
   * legal 120-degree turn points "backwards" in row/col terms (issue #320, D15).
   */
  private isReturnToLastMoveOrigin(
    priorPosition: Point,
    proposedTarget: Point,
    lastMove: TrackSegment
  ): boolean {
    return this.sameGridPosition(priorPosition, lastMove.to) &&
           this.sameGridPosition(proposedTarget, lastMove.from);
  }

  private getMovementCostSegments(from: Point, to: Point, playerId: string): MovementSegment[] | null {
    const playerTrackState = this.getUnionTrackState();
    const result = this.movementCalculator.calculateMovementCost(
      from,
      to,
      playerTrackState || null,
      mapConfig.points
    );
    if (!result.isValid) return null;
    return result.segments;
  }

  /**
   * Movement points cost for a move. If track data is missing/invalid, falls back to direct distance.
   */
  private calculateDistance(from: Point, to: Point): number {
    // Defensive fallback for basic distance when no game state available
    if (!this.gameState.players || this.gameState.players.length === 0 ||
        this.gameState.currentPlayerIndex >= this.gameState.players.length) {
      this.warn("[TrainMovementManager] No players available, using direct distance");
      const dx = Math.abs(to.col - from.col);
      const dy = Math.abs(to.row - from.row);
      return Math.max(dx, dy);
    }

    // Get union track data (across all players)
    const currentPlayer = this.gameState.players[this.gameState.currentPlayerIndex];
    if (!currentPlayer || !currentPlayer.id) {
      this.warn("[TrainMovementManager] Invalid current player, using direct distance");
      const dx = Math.abs(to.col - from.col);
      const dy = Math.abs(to.row - from.row);
      return Math.max(dx, dy);
    }

    const playerTrackState = this.getUnionTrackState();

    const result = this.movementCalculator.calculateMovementCost(
      from,
      to,
      playerTrackState || null,
      mapConfig.points
    );

    if (!result.isValid) {
      this.warn(`[TrainMovementManager] Invalid movement: ${result.errorMessage}, using direct distance`);
      const dx = Math.abs(to.col - from.col);
      const dy = Math.abs(to.row - from.row);
      return Math.max(dx, dy);
    }

    return result.totalCost;
  }


  private hasEnoughMovement(currentPlayer: any, proposedPoint: Point): boolean {
    if (!currentPlayer.trainState.position) return true; // First move is always allowed
    
    const distance = this.calculateDistance(
      currentPlayer.trainState.position,
      proposedPoint
    );
    
    let maxMovement = currentPlayer.trainState.remainingMovement;
    // console.log("Checking movement - Distance:", distance, "Max Movement:", maxMovement);

    // Remove ferry port halving here; already handled at turn start
    
    return distance <= maxMovement;
  }

  private deductMovement(currentPlayer: any, distance: number): void {
    currentPlayer.trainState.remainingMovement -= distance;
    // console.log("Deducted movement points:", distance, "Remaining:", currentPlayer.trainState.remainingMovement);
  }

  canMoveTo(point: GridPoint): { canMove: boolean; endMovement: boolean; message?: string; distance?: number } {
    // Get current player
    const currentPlayer =
      this.gameState.players[this.gameState.currentPlayerIndex];
    if (!currentPlayer || !currentPlayer.trainState) {
      // console.log("Current player or train state is undefined");
      return { canMove: false, endMovement: false, message: "Current player or train state is undefined", distance: 0 };
    }

    // Initialize movement history if needed
    if (!currentPlayer.trainState.movementHistory) {
      currentPlayer.trainState.movementHistory = [];
    }

    // Check ferry state - if just arrived at ferry, no movement allowed
    if (currentPlayer.trainState.ferryState?.status === 'just_arrived') {
      // console.log("Cannot move - just arrived at ferry this turn");
      return { canMove: false, endMovement: false, message: "Cannot move - just arrived at ferry this turn", distance: 0 };
    }

    // If this is the first move, only check if it's a valid starting point
    if (!currentPlayer.trainState.position) {
      const isStartingCity = point.terrain == TerrainType.MajorCity;
      if (!isStartingCity) {
        // console.log(
        //   "Invalid starting point - must start first move from a major city"
        // );
      }
      return { canMove: isStartingCity, endMovement: false, message: "Invalid starting point - must start first move from a major city", distance: 0 };
    }

    // Convert current position to GridPoint
    const priorPosition = currentPlayer.trainState.position;

    // A move to the milepost the train stands on is not a move. Without this, a
    // click that resolves to the train's own ferry port would be taken as a new
    // arrival there: movement zeroed and the crossing put off another turn.
    if (this.sameGridPosition(priorPosition, point)) {
      return { canMove: false, endMovement: false, message: "The train is already here", distance: 0 };
    }

    // Check for ferry return trip FIRST - ferry crossings have special movement rules
    // When moving back across a ferry, the move costs 0 (you're just initiating the crossing)
    const isMovingBackAcrossFerryEarly = this.isMovingBackAcrossFerry(priorPosition, point);

    // Calculate distance for this move (0 for ferry crossings)
    const distance = isMovingBackAcrossFerryEarly ? 0 : this.calculateDistance(
      currentPlayer.trainState.position,
      point
    );
    // Check movement points (ferry crossings bypass this check since distance is 0)
    if (!isMovingBackAcrossFerryEarly && !this.hasEnoughMovement(currentPlayer, point)) {
      console.log("Not enough movement points remaining");
      return { canMove: false, endMovement: false, message: "Not enough movement points remaining", distance };
    }

    // Check if this is a valid track connection
    // TODO: Implement track connectivity check using MapRenderer or TrackManager
    const lastTrackSegment =
      currentPlayer.trainState.movementHistory.length > 0
        ? currentPlayer.trainState.movementHistory[
            currentPlayer.trainState.movementHistory.length - 1
          ]
        : currentPlayer.trainState.lastTraversedEdge || null;
    // console.debug("lastTrackSegment", lastTrackSegment);

    // Check reversal rules:
    // If the first segment of the proposed path traverses the most recently-traversed edge backwards,
    // then this is a reversal and is only allowed at a city or ferry port.
    //
    // Special case: If we just crossed a ferry, skip reversal detection entirely.
    // The movementHistory may contain stale data from before the ferry crossing,
    // and we should allow the player to move freely at the new ferry destination.
    const justCrossedFerry = currentPlayer.trainState.justCrossedFerry === true;

    // Use already-computed ferry return trip check from above
    if (lastTrackSegment && !justCrossedFerry && !isMovingBackAcrossFerryEarly) {
      const proposedSegments = this.getMovementCostSegments(priorPosition, point, currentPlayer.id);
      const lastMoveSegments = this.getMovementCostSegments(
        lastTrackSegment.from,
        lastTrackSegment.to,
        currentPlayer.id
      );

      const proposedFirst = proposedSegments && proposedSegments.length > 0 ? proposedSegments[0] : null;
      const lastTraversed = lastMoveSegments && lastMoveSegments.length > 0 ? lastMoveSegments[lastMoveSegments.length - 1] : null;

      // A reversal is traversing the most recently-traversed edge backwards
      // (A->B then B->A). Turning onto a different edge, however sharply, is not
      // a reversal.
      let isReversal = false;

      if (proposedFirst && lastTraversed) {
        isReversal = this.sameGridPosition(proposedFirst.from, lastTraversed.to) &&
                     this.sameGridPosition(proposedFirst.to, lastTraversed.from);
      } else {
        isReversal = this.isReturnToLastMoveOrigin(priorPosition, point, lastTrackSegment);
      }

      if (isReversal) {
        const currentGridPoint = this.getGridPointAtPosition(
          priorPosition.row,
          priorPosition.col
        );

        if (!currentGridPoint) {
          this.warn(
            `[TrainMovementManager] Could not find GridPoint at (${priorPosition.row}, ${priorPosition.col})`
          );
          return { canMove: false, endMovement: false, message: "Invalid direction change - can only reverse at cities or ferry ports", distance };
        }

        const canReverse = this.isTerrainCityOrFerry(currentGridPoint.terrain);
        if (!canReverse) {
          return { canMove: false, endMovement: false, message: "Invalid direction change - can only reverse at cities or ferry ports", distance };
        }
      }
    }

    // If we got here, the move is valid - deduct the movement points
    this.deductMovement(currentPlayer, distance);

    // If arriving at a ferry port, set up ferry state and end movement
    if (point.terrain === TerrainType.FerryPort) {
      // Check if this is a ferry return trip (crossing from one ferry port to the other)
      // In that case, we should NOT set up a new ferry crossing - the player has
      // completed their crossing and should stay at this ferry port
      // Use the already-computed value from early in the method
      const isReturnTrip = isMovingBackAcrossFerryEarly;

      if (isReturnTrip) {
        // A direct crossing. The server accepts it only as the first move of the
        // turn and then holds the turn to half rate; MovementExecutor takes the
        // movement left from the server's answer.
        return { canMove: true, endMovement: false, message: "Ferry crossed - moving at half rate", distance };
      }
      currentPlayer.trainState.remainingMovement = 0;

      // Set ferry state if ferry connection exists AND this is NOT a return trip
      if (point.ferryConnection && !isReturnTrip) {
        const [from, to] = point.ferryConnection.connections;
        // Determine which end is the current point and which is the other side
        const isCurrentFrom = from.row === point.row && from.col === point.col;
        currentPlayer.trainState.ferryState = {
          status: 'just_arrived',
          ferryConnection: point.ferryConnection,
          currentSide: isCurrentFrom ? from : to,
          otherSide: isCurrentFrom ? to : from,
        };
      }
      return { canMove: true, endMovement: true, message: "Ferry port reached - ending movement", distance };
    }

    return { canMove: true, endMovement: false, message: "Move completed successfully", distance };
  }
}
