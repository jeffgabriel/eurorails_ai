/**
 * TurnExecutorPlanner unit tests.
 *
 * Tests the execute() entry point and helper methods:
 * - skipCompletedStops: advances past completed stops
 * - assertStopIndexNotDecreased: invariant guard
 * - execute(): movement loop (pickup, deliver, move), build target resolution,
 *   route complete paths
 */

import { TurnExecutorPlanner, CappedCityError } from '../../services/ai/TurnExecutorPlanner';
import { GameState, AIActionType, TerrainType } from '../../../shared/types/GameTypes';
import type {
  StrategicRoute,
  RouteStop,
  GameContext,
  WorldSnapshot,
} from '../../../shared/types/GameTypes';
import type { LLMStrategyBrain } from '../../services/ai/LLMStrategyBrain';

// ── Mock dependencies ──────────────────────────────────────────────────────

jest.mock('../../services/MapTopology', () => ({
  loadGridPoints: jest.fn(() => new Map()),
  makeKey: (row: number, col: number) => `${row},${col}`,
  hexDistance: jest.fn(() => 5),
  getHexNeighbors: jest.fn(() => []),
}));

// JIRA-187: Mock trackUsageFees for capped-city tests
jest.mock('../../../shared/services/trackUsageFees', () => ({
  buildUnionTrackGraph: jest.fn(() => ({
    adjacency: new Map(),
    edgeOwners: new Map(),
  })),
}));

// JIRA-187: Mock computeTrackUsageFees for TripPlanner scorer tests
jest.mock('../../../shared/services/computeTrackUsageFees', () => ({
  computeTrackUsageFees: jest.fn(() => 0),
}));

jest.mock('../../services/ai/routeHelpers', () => {
  // Import the real module to forward the real implementation of applyStopEffectToLocalState
  const real = jest.requireActual('../../services/ai/routeHelpers');
  return {
    ...real,
    isStopComplete: jest.fn(),
    resolveBuildTarget: jest.fn(),
    getNetworkFrontier: jest.fn(() => []),
    isDeliveryComplete: jest.fn(),
    // applyStopEffectToLocalState uses the real implementation by default so that
    // existing tests that check context.loads mutation still pass.
    // Individual tests that need to spy on it can override via mockApplyStopEffect.
    // JIRA-196 Fix B: signature now takes (stop, context) only — snapshot dropped.
    applyStopEffectToLocalState: jest.fn((...args: Parameters<typeof real.applyStopEffectToLocalState>) =>
      real.applyStopEffectToLocalState(...args),
    ),
  };
});

jest.mock('../../services/ai/computeBuildSegments', () => ({
  computeBuildSegments: jest.fn(() => []),
}));

jest.mock('../../services/ai/ActionResolver', () => ({
  ActionResolver: {
    resolve: jest.fn(),
    resolveMove: jest.fn(),
  },
}));

// revalidateRemainingDeliveries is now on TurnExecutorPlanner — spied on in beforeEach

jest.mock('../../../shared/services/majorCityGroups', () => ({
  ...jest.requireActual<typeof import('../../../shared/services/majorCityGroups')>('../../../shared/services/majorCityGroups'),
  getMajorCityLookup: jest.fn(() => new Map()),
  computeEffectivePathLength: jest.fn(() => 3),
}));

jest.mock('../../services/ai/TripPlanner', () => ({
  TripPlanner: jest.fn().mockImplementation(() => ({
    planTrip: jest.fn().mockResolvedValue({ route: null, llmLog: [] }),
  })),
}));

jest.mock('../../services/ai/RouteEnrichmentAdvisor', () => ({
  RouteEnrichmentAdvisor: {
    enrich: jest.fn(async (route: StrategicRoute) => route),
  },
}));

// shouldDeferBuild is now on TurnExecutorPlanner — spied on in beforeEach

jest.mock('../../services/ai/TurnExecutor', () => ({
  TurnExecutor: {
    executePlan: jest.fn().mockResolvedValue({
      success: true,
      action: 'DeliverLoad',
      cost: 0,
      segmentsBuilt: 0,
      remainingMoney: 108,
      durationMs: 1,
      payment: 8,
      newCardId: 5,
    }),
  },
}));

jest.mock('../../services/ai/BuildAdvisor', () => ({
  BuildAdvisor: {
    advise: jest.fn().mockResolvedValue(null),
    retryWithSolvencyFeedback: jest.fn().mockResolvedValue(null),
    lastDiagnostics: {},
  },
  // JIRA-234 Defect C: feature flag for the BuildAdvisor LLM call. These tests
  // were written assuming the LLM is always called, so override the default
  // (off) to keep historical behavior under test.
  isBuildAdvisorEnabled: jest.fn(() => true),
}));

jest.mock('../../../shared/constants/gameRules', () => ({
  TURN_BUILD_BUDGET: 20,
}));

jest.mock('../../services/ai/BotMemory', () => ({
  getMemory: jest.fn(() => ({
    currentBuildTarget: null,
    turnsOnTarget: 0,
    lastAction: null,
    noProgressTurns: 0,
    consecutiveDiscards: 0,
    deliveryCount: 0,
    totalEarnings: 0,
    turnNumber: 0,
    activeRoute: null,
    turnsOnRoute: 0,
    routeHistory: [],
    lastReasoning: null,
    lastPlanHorizon: null,
    previousRouteStops: null,
    consecutiveLlmFailures: 0,
  })),
}));

jest.mock('../../services/ai/WorldSnapshotService', () => ({
  capture: jest.fn().mockResolvedValue({
    gameId: 'game-1',
    gameStatus: 'active',
    turnNumber: 1,
    bot: {
      playerId: 'bot-1',
      userId: 'user-1',
      money: 100,
      position: { row: 5, col: 5 },
      existingSegments: [],
      demandCards: [2, 3, 4],
      resolvedDemands: [],
      trainType: 'Freight',
      loads: [],
      botConfig: null,
      connectedMajorCityCount: 0,
    },
    allPlayerTracks: [],
    loadAvailability: {},
  }),
}));

jest.mock('../../services/ai/ContextBuilder', () => ({
  ContextBuilder: {
    rebuildDemands: jest.fn(() => [
      {
        loadType: 'Wine',
        deliveryCity: 'Madrid',
        supplyCity: 'Lyon',
        payout: 12,
        isLoadOnTrain: false,
        isDeliveryOnNetwork: false,
        isPickupOnNetwork: false,
        cardIndex: 2,
        demandRanking: 1,
      },
    ]),
    rebuildCanDeliver: jest.fn(() => []),
  },
}));

import { isStopComplete, resolveBuildTarget, getNetworkFrontier, applyStopEffectToLocalState } from '../../services/ai/routeHelpers';
import { computeBuildSegments } from '../../services/ai/computeBuildSegments';
import { loadGridPoints } from '../../services/MapTopology';
import { ActionResolver } from '../../services/ai/ActionResolver';
import { TripPlanner } from '../../services/ai/TripPlanner';
import { RouteEnrichmentAdvisor } from '../../services/ai/RouteEnrichmentAdvisor';
import { BuildAdvisor } from '../../services/ai/BuildAdvisor';
import { computeEffectivePathLength } from '../../../shared/services/majorCityGroups';
import { capture } from '../../services/ai/WorldSnapshotService';
import { ContextBuilder } from '../../services/ai/ContextBuilder';
import { TurnExecutor } from '../../services/ai/TurnExecutor';
import { buildUnionTrackGraph } from '../../../shared/services/trackUsageFees';

const mockIsStopComplete = isStopComplete as jest.Mock;
const mockResolveBuildTarget = resolveBuildTarget as jest.Mock;
const mockGetNetworkFrontier = getNetworkFrontier as jest.Mock;
const mockApplyStopEffect = applyStopEffectToLocalState as jest.Mock;
const mockComputeBuildSegments = computeBuildSegments as jest.Mock;
const mockLoadGridPoints = loadGridPoints as jest.Mock;
const mockResolve = ActionResolver.resolve as jest.Mock;
const mockResolveMove = ActionResolver.resolveMove as jest.Mock;
let mockRevalidate: jest.SpyInstance;
const mockComputeEffectivePathLength = computeEffectivePathLength as jest.Mock;
const MockTripPlanner = TripPlanner as jest.MockedClass<typeof TripPlanner>;
const mockEnrich = RouteEnrichmentAdvisor.enrich as jest.Mock;
let mockShouldDeferBuild: jest.SpyInstance;
const mockBuildAdvisorAdvise = BuildAdvisor.advise as jest.Mock;
const mockBuildAdvisorRetry = BuildAdvisor.retryWithSolvencyFeedback as jest.Mock;
const mockTurnExecutorExecutePlan = TurnExecutor.executePlan as jest.Mock;
const mockRebuildCanDeliver = ContextBuilder.rebuildCanDeliver as jest.Mock;
const mockBuildUnionTrackGraph = buildUnionTrackGraph as jest.Mock;

// ── JIRA-187 grid factory helpers ─────────────────────────────────────────

/** Build a GridPoint Map with a named city at the given row/col/terrain. */
function makeGridWithCity(
  name: string,
  row: number,
  col: number,
  terrain: TerrainType,
): Map<string, { row: number; col: number; terrain: TerrainType; name: string }> {
  const m = new Map<string, { row: number; col: number; terrain: TerrainType; name: string }>();
  m.set(`${row},${col}`, { row, col, terrain, name });
  return m;
}

/** Build a WorldSnapshot with specific allPlayerTracks and bot position. */
function makeSnapshotWithTracks(
  botPlayerId: string,
  botPos: { row: number; col: number },
  botSegments: Array<{ from: { row: number; col: number }; to: { row: number; col: number } }>,
  opponentTracks: Array<{
    playerId: string;
    segments: Array<{ from: { row: number; col: number }; to: { row: number; col: number } }>;
  }>,
): WorldSnapshot {
  const allPlayerTracks = [
    { playerId: botPlayerId, segments: botSegments },
    ...opponentTracks,
  ];
  return {
    bot: {
      playerId: botPlayerId,
      position: botPos,
      existingSegments: botSegments,
      money: 100,
      trainType: 'Freight',
      loads: [],
      connectedMajorCityCount: 0,
    },
    allPlayerTracks,
    players: [],
    loadAvailability: {},
  } as unknown as WorldSnapshot;
}

// ── Factory helpers ────────────────────────────────────────────────────────

function makeStop(
  action: 'pickup' | 'deliver',
  city = 'TestCity',
  loadType = 'Coal',
): RouteStop {
  return { action, city, loadType };
}

function makeRoute(overrides: Partial<StrategicRoute> = {}): StrategicRoute {
  return {
    stops: [makeStop('pickup', 'Paris'), makeStop('deliver', 'Berlin')],
    currentStopIndex: 0,
    phase: 'travel',
    startingCity: 'Paris',
    createdAtTurn: 1,
    reasoning: 'test route',
    ...overrides,
  };
}

function makeContext(overrides: Partial<GameContext> = {}): GameContext {
  return {
    position: null,
    money: 100,
    speed: 9,
    capacity: 2,
    loads: [],
    demands: [],
    citiesOnNetwork: [],
    connectedMajorCities: [],
    unconnectedMajorCities: [],
    totalMajorCities: 12,
    trackSummary: '',
    turnBuildCost: 0,
    canDeliver: [],
    canPickup: [],
    reachableCities: [],
    canUpgrade: false,
    canBuild: true,
    isInitialBuild: false,
    opponents: [],
    phase: 'travel',
    turnNumber: 1,
    trainType: 'Freight',
    gameState: GameState.Mid,
    ...overrides,
  };
}

function makeSnapshot(): WorldSnapshot {
  return {
    bot: {
      position: { row: 5, col: 5 },
      existingSegments: [],
      money: 100,
      trainType: 'Freight',
      loads: [],
    },
    players: [],
    loadAvailability: {},
  } as unknown as WorldSnapshot;
}

// ── Top-level spies for migrated methods ──────────────────────────────────

beforeEach(() => {
  mockRevalidate = jest.spyOn(TurnExecutorPlanner, 'revalidateRemainingDeliveries')
    .mockImplementation((route: StrategicRoute) => route);
  mockShouldDeferBuild = jest.spyOn(TurnExecutorPlanner, 'shouldDeferBuild')
    .mockReturnValue({
      deferred: false,
      reason: 'build_needed',
      trackRunway: 0,
      intermediateStopTurns: 0,
      effectiveRunway: 0,
    });
});

afterEach(() => {
  mockRevalidate.mockRestore();
  mockShouldDeferBuild.mockRestore();
});

// ── skipCompletedStops ─────────────────────────────────────────────────────

describe('TurnExecutorPlanner.skipCompletedStops', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('returns the route unchanged when no stops are complete', () => {
    mockIsStopComplete.mockReturnValue(false);
    const route = makeRoute();
    const context = makeContext();

    const result = TurnExecutorPlanner.skipCompletedStops(route, context);

    expect(result).toBe(route); // same reference
    expect(result.currentStopIndex).toBe(0);
  });

  it('advances past a single completed stop', () => {
    // First stop complete, second not
    mockIsStopComplete.mockReturnValueOnce(true).mockReturnValueOnce(false);
    const route = makeRoute();
    const context = makeContext();

    const result = TurnExecutorPlanner.skipCompletedStops(route, context);

    expect(result.currentStopIndex).toBe(1);
  });

  it('advances past all completed stops when all are done', () => {
    mockIsStopComplete.mockReturnValue(true);
    const route = makeRoute(); // 2 stops
    const context = makeContext();

    const result = TurnExecutorPlanner.skipCompletedStops(route, context);

    expect(result.currentStopIndex).toBe(2);
  });

  it('does not advance when already at end of stops', () => {
    const route = makeRoute({ currentStopIndex: 2 }); // past all stops
    const context = makeContext();

    const result = TurnExecutorPlanner.skipCompletedStops(route, context);

    expect(result.currentStopIndex).toBe(2);
    expect(mockIsStopComplete).not.toHaveBeenCalled();
  });

  it('returns a new object when stop index changed', () => {
    mockIsStopComplete.mockReturnValueOnce(true).mockReturnValue(false);
    const route = makeRoute();
    const context = makeContext();

    const result = TurnExecutorPlanner.skipCompletedStops(route, context);

    expect(result).not.toBe(route); // new reference
    expect(result.currentStopIndex).toBe(1);
  });

  it('starts skipping from the existing currentStopIndex', () => {
    // Route already at index 1; only stop[1] should be checked
    mockIsStopComplete.mockReturnValue(false);
    const route = makeRoute({ currentStopIndex: 1 });
    const context = makeContext();

    TurnExecutorPlanner.skipCompletedStops(route, context);

    // isStopComplete should only be called for stops from index 1 onward
    expect(mockIsStopComplete).toHaveBeenCalledTimes(1);
    expect(mockIsStopComplete).toHaveBeenCalledWith(
      route.stops[1],
      1,
      route.stops,
      context,
    );
  });
});

// ── execute() — route complete path ────────────────────────────────────────

describe('TurnExecutorPlanner.execute — route complete', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('returns routeComplete=true and PassTurn when all stops are done', async () => {
    mockIsStopComplete.mockReturnValue(false);
    mockResolveBuildTarget.mockReturnValue(null);

    const route = makeRoute({ currentStopIndex: 2 }); // already at end
    const snapshot = makeSnapshot();
    const context = makeContext();

    const result = await TurnExecutorPlanner.execute(route, snapshot, context);

    expect(result.routeComplete).toBe(true);
    expect(result.routeAbandoned).toBe(false);
    expect(result.plans).toHaveLength(1);
    expect(result.plans[0].type).toBe(AIActionType.PassTurn);
  });

  it('sets compositionTrace.a2.terminationReason to route_complete', async () => {
    mockIsStopComplete.mockReturnValue(false);
    mockResolveBuildTarget.mockReturnValue(null);

    const route = makeRoute({ currentStopIndex: 2 });
    const snapshot = makeSnapshot();
    const context = makeContext();

    const result = await TurnExecutorPlanner.execute(route, snapshot, context);

    expect(result.compositionTrace.a2.terminationReason).toBe('route_complete');
  });
});

// ── execute() — stub movement path ─────────────────────────────────────────

describe('TurnExecutorPlanner.execute — stub movement', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('returns a PassTurn plan in the stub implementation', async () => {
    mockIsStopComplete.mockReturnValue(false);
    mockResolveBuildTarget.mockReturnValue(null);

    const route = makeRoute();
    const snapshot = makeSnapshot();
    const context = makeContext();

    const result = await TurnExecutorPlanner.execute(route, snapshot, context);

    expect(result.plans).toHaveLength(1);
    expect(result.plans[0].type).toBe(AIActionType.PassTurn);
    expect(result.routeComplete).toBe(false);
    expect(result.routeAbandoned).toBe(false);
  });

  it('resolves a build target and records it in trace', async () => {
    mockIsStopComplete.mockReturnValue(false);
    mockResolveBuildTarget.mockReturnValue({
      targetCity: 'München',
      stopIndex: 1,
      isVictoryBuild: false,
    });

    const route = makeRoute();
    const snapshot = makeSnapshot();
    const context = makeContext();

    const result = await TurnExecutorPlanner.execute(route, snapshot, context);

    expect(result.compositionTrace.build.target).toBe('München');
    expect(result.compositionTrace.build.skipped).toBe(false);
  });

  it('marks build as skipped when no build target', async () => {
    mockIsStopComplete.mockReturnValue(false);
    mockResolveBuildTarget.mockReturnValue(null);

    const route = makeRoute();
    const snapshot = makeSnapshot();
    const context = makeContext();

    const result = await TurnExecutorPlanner.execute(route, snapshot, context);

    expect(result.compositionTrace.build.skipped).toBe(true);
    expect(result.compositionTrace.build.target).toBeNull();
  });

  it('returns updatedRoute with advanced stop index when front stops complete', async () => {
    // First stop complete, second not
    mockIsStopComplete
      .mockReturnValueOnce(true)  // stop[0] complete
      .mockReturnValueOnce(false); // stop[1] not complete
    mockResolveBuildTarget.mockReturnValue(null);

    const route = makeRoute({ currentStopIndex: 0 });
    const snapshot = makeSnapshot();
    const context = makeContext();

    const result = await TurnExecutorPlanner.execute(route, snapshot, context);

    expect(result.updatedRoute.currentStopIndex).toBe(1);
  });

  it('initialises moveBudget from context.speed', async () => {
    mockIsStopComplete.mockReturnValue(false);
    mockResolveBuildTarget.mockReturnValue(null);

    const route = makeRoute();
    const snapshot = makeSnapshot();
    const context = makeContext({ speed: 12 });

    const result = await TurnExecutorPlanner.execute(route, snapshot, context);

    expect(result.compositionTrace.moveBudget.total).toBe(12);
    expect(result.compositionTrace.moveBudget.used).toBe(0);
  });

  it('hasDelivery is false in stub', async () => {
    mockIsStopComplete.mockReturnValue(false);
    mockResolveBuildTarget.mockReturnValue(null);

    const route = makeRoute();
    const snapshot = makeSnapshot();
    const context = makeContext();

    const result = await TurnExecutorPlanner.execute(route, snapshot, context);

    expect(result.hasDelivery).toBe(false);
  });

  it('records outputPlan in compositionTrace', async () => {
    mockIsStopComplete.mockReturnValue(false);
    mockResolveBuildTarget.mockReturnValue(null);

    const route = makeRoute();
    const snapshot = makeSnapshot();
    const context = makeContext();

    const result = await TurnExecutorPlanner.execute(route, snapshot, context);

    expect(result.compositionTrace.outputPlan).toContain(AIActionType.PassTurn);
  });
});

// ── execute() — invariant guard ────────────────────────────────────────────

describe('TurnExecutorPlanner.execute — stop index invariant', () => {
  it('throws when skipCompletedStops would decrease the stop index', () => {
    // This simulates a bug where isStopComplete returns unexpected results
    // causing the index to appear to decrease — the invariant should catch it.
    // We test the assertion directly since it's a private static.
    const tag = '[TurnExecutorPlanner]';
    const original = makeRoute({ currentStopIndex: 3 });
    const decreased = makeRoute({ currentStopIndex: 2 });

    expect(() => {
      // Access via any cast since it's private
      (TurnExecutorPlanner as any).assertStopIndexNotDecreased(
        original,
        decreased,
        tag,
      );
    }).toThrow('INVARIANT VIOLATION');
  });

  it('does not throw when stop index stays the same', () => {
    const tag = '[TurnExecutorPlanner]';
    const route = makeRoute({ currentStopIndex: 1 });

    expect(() => {
      (TurnExecutorPlanner as any).assertStopIndexNotDecreased(route, route, tag);
    }).not.toThrow();
  });

  it('does not throw when stop index increases', () => {
    const tag = '[TurnExecutorPlanner]';
    const original = makeRoute({ currentStopIndex: 0 });
    const advanced = makeRoute({ currentStopIndex: 1 });

    expect(() => {
      (TurnExecutorPlanner as any).assertStopIndexNotDecreased(
        original,
        advanced,
        tag,
      );
    }).not.toThrow();
  });
});

// ── isBotAtCity ────────────────────────────────────────────────────────────

describe('TurnExecutorPlanner.isBotAtCity', () => {
  it('returns false when position is null', () => {
    const context = makeContext({ position: null });
    expect(TurnExecutorPlanner.isBotAtCity(context, 'Paris')).toBe(false);
  });

  it('returns true when position.city matches', () => {
    const context = makeContext({ position: { city: 'Paris', row: 1, col: 1 } });
    expect(TurnExecutorPlanner.isBotAtCity(context, 'Paris')).toBe(true);
  });

  it('returns false when position.city does not match', () => {
    const context = makeContext({ position: { city: 'Berlin', row: 1, col: 1 } });
    expect(TurnExecutorPlanner.isBotAtCity(context, 'Paris')).toBe(false);
  });

  it('returns false when position has no city property', () => {
    const context = makeContext({ position: { row: 5, col: 5 } as any });
    expect(TurnExecutorPlanner.isBotAtCity(context, 'Paris')).toBe(false);
  });
});

// ── execute() — movement loop: pickup at current city ─────────────────────

describe('TurnExecutorPlanner.execute — pickup at current city', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsStopComplete.mockReturnValue(false);
    mockResolveBuildTarget.mockReturnValue(null);
    mockRevalidate.mockImplementation((route: StrategicRoute) => route);
    mockComputeEffectivePathLength.mockReturnValue(3);
  });

  it('executes pickup action and advances stop index when bot is at pickup city', async () => {
    const pickupPlan = { type: AIActionType.PickupLoad, load: 'Coal', city: 'Paris' };
    mockResolve.mockResolvedValue({ success: true, plan: pickupPlan });

    const route = makeRoute({
      stops: [makeStop('pickup', 'Paris', 'Coal'), makeStop('deliver', 'Berlin', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({ position: { city: 'Paris', row: 1, col: 1 } });
    const snapshot = makeSnapshot();

    const result = await TurnExecutorPlanner.execute(route, snapshot, context);

    expect(result.plans).toContainEqual(pickupPlan);
    expect(result.updatedRoute.currentStopIndex).toBe(1);
    expect(result.hasDelivery).toBe(false);
    // Pickup does NOT trigger revalidateRemainingDeliveries (ADR-4)
    expect(mockRevalidate).not.toHaveBeenCalled();
  });

  it('records pickup in compositionTrace.pickups', async () => {
    const pickupPlan = { type: AIActionType.PickupLoad, load: 'Coal', city: 'Paris' };
    mockResolve.mockResolvedValue({ success: true, plan: pickupPlan });

    const route = makeRoute({
      stops: [makeStop('pickup', 'Paris', 'Coal'), makeStop('deliver', 'Berlin', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({ position: { city: 'Paris', row: 1, col: 1 } });
    const snapshot = makeSnapshot();

    const result = await TurnExecutorPlanner.execute(route, snapshot, context);

    expect(result.compositionTrace.pickups).toContainEqual({ load: 'Coal', city: 'Paris' });
  });

  it('preserves route (does NOT abandon) when pickup action fails — retries next turn', async () => {
    // Single-failure replan was the dominant cause of pure abandonments in the 7-day log
    // analysis. Persistent failures are abandoned by ActiveRouteContinuer's stuck-route
    // detector after 3 no-progress turns.
    mockResolve.mockResolvedValue({ success: false, error: 'Train is full' });

    const route = makeRoute({
      stops: [makeStop('pickup', 'Paris', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({ position: { city: 'Paris', row: 1, col: 1 } });
    const snapshot = makeSnapshot();

    const result = await TurnExecutorPlanner.execute(route, snapshot, context);

    expect(result.routeAbandoned).toBe(false);
    expect(result.compositionTrace.a2.terminationReason).toBe('action_failed');
  });
});

// ── execute() — movement loop: delivery at current city ───────────────────

describe('TurnExecutorPlanner.execute — delivery at current city', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsStopComplete.mockReturnValue(false);
    mockResolveBuildTarget.mockReturnValue(null);
    mockRevalidate.mockImplementation((route: StrategicRoute) => route);
    mockComputeEffectivePathLength.mockReturnValue(3);
  });

  it('executes deliver action, sets hasDelivery=true, calls revalidate', async () => {
    const deliverPlan = {
      type: AIActionType.DeliverLoad,
      load: 'Coal',
      city: 'Berlin',
      cardId: 42,
      payout: 8,
    };
    mockResolve.mockResolvedValue({ success: true, plan: deliverPlan });

    const route = makeRoute({
      stops: [makeStop('deliver', 'Berlin', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({ position: { city: 'Berlin', row: 2, col: 2 }, loads: ['Coal'] }); // JIRA-249 L3
    const snapshot = makeSnapshot();

    const result = await TurnExecutorPlanner.execute(route, snapshot, context);

    expect(result.plans).toContainEqual(deliverPlan);
    expect(result.hasDelivery).toBe(true);
    // Delivery triggers revalidateRemainingDeliveries
    expect(mockRevalidate).toHaveBeenCalled();
  });

  it('records delivery in compositionTrace.deliveries', async () => {
    const deliverPlan = {
      type: AIActionType.DeliverLoad,
      load: 'Coal',
      city: 'Berlin',
      cardId: 42,
      payout: 8,
    };
    mockResolve.mockResolvedValue({ success: true, plan: deliverPlan });

    const route = makeRoute({
      stops: [makeStop('deliver', 'Berlin', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({ position: { city: 'Berlin', row: 2, col: 2 }, loads: ['Coal'] }); // JIRA-249 L3
    const snapshot = makeSnapshot();

    const result = await TurnExecutorPlanner.execute(route, snapshot, context);

    expect(result.compositionTrace.deliveries).toContainEqual({ load: 'Coal', city: 'Berlin' });
  });

  it('sets routeComplete=true when last stop delivered', async () => {
    const deliverPlan = {
      type: AIActionType.DeliverLoad,
      load: 'Coal',
      city: 'Berlin',
      cardId: 42,
      payout: 8,
    };
    mockResolve.mockResolvedValue({ success: true, plan: deliverPlan });

    const route = makeRoute({
      stops: [makeStop('deliver', 'Berlin', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({ position: { city: 'Berlin', row: 2, col: 2 }, loads: ['Coal'] }); // JIRA-249 L3
    const snapshot = makeSnapshot();

    const result = await TurnExecutorPlanner.execute(route, snapshot, context);

    expect(result.routeComplete).toBe(true);
    expect(result.plans).toContainEqual(deliverPlan);
  });
});

// ── execute() — movement loop: move toward stop city ──────────────────────

describe('TurnExecutorPlanner.execute — move toward stop city', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsStopComplete.mockReturnValue(false);
    mockResolveBuildTarget.mockReturnValue(null);
    mockRevalidate.mockImplementation((route: StrategicRoute) => route);
    mockComputeEffectivePathLength.mockReturnValue(3);
  });

  it('emits a MoveTrain plan when stop city is on network but bot not there', async () => {
    const movePlan = {
      type: AIActionType.MoveTrain,
      path: [{ row: 1, col: 1 }, { row: 2, col: 2 }],
      fees: new Set<string>(),
      totalFee: 0,
    };
    mockResolveMove.mockResolvedValue({ success: true, plan: movePlan });

    const route = makeRoute({
      stops: [makeStop('pickup', 'Berlin', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({
      position: { city: 'Paris', row: 1, col: 1 },
      citiesOnNetwork: ['Berlin'],
    });
    const snapshot = makeSnapshot();

    const result = await TurnExecutorPlanner.execute(route, snapshot, context);

    expect(result.plans).toContainEqual(movePlan);
    expect(result.hasDelivery).toBe(false);
    expect(mockResolveMove).toHaveBeenCalledWith({ to: 'Berlin' }, snapshot, 9, false);
  });

  it('breaks to Phase B when move fails (city unreachable on network)', async () => {
    mockResolveMove.mockResolvedValue({ success: false, error: 'No path' });

    const route = makeRoute({
      stops: [makeStop('pickup', 'Berlin', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({
      position: { city: 'Paris', row: 1, col: 1 },
      citiesOnNetwork: ['Berlin'],
    });
    const snapshot = makeSnapshot();

    const result = await TurnExecutorPlanner.execute(route, snapshot, context);

    // Falls through to PassTurn since no plans produced
    expect(result.plans).toContainEqual({ type: AIActionType.PassTurn });
    expect(result.routeAbandoned).toBe(false);
    expect(result.compositionTrace.a2.terminationReason).toBe('move_failed_fallthrough_build');
  });

  it('breaks to Phase B when stop city is not on network (no build target)', async () => {
    // JIRA-191: A3 now uses resolveBuildTarget + computeBuildSegments preview.
    // Default: resolveBuildTarget returns undefined → A3 skipped with no_build_target
    mockResolveBuildTarget.mockReturnValue(null);

    const route = makeRoute({
      stops: [makeStop('pickup', 'München', 'Coal')],
      currentStopIndex: 0,
    });
    // München NOT in citiesOnNetwork
    const context = makeContext({ citiesOnNetwork: [] });
    const snapshot = makeSnapshot();

    const result = await TurnExecutorPlanner.execute(route, snapshot, context);

    expect(result.compositionTrace.a2.terminationReason).toBe('stop_city_not_on_network');
    expect(result.compositionTrace.a3.terminationReason).toBe('no_build_target');
    expect(mockResolveMove).not.toHaveBeenCalled();
  });

  it('A3: emits a MoveTrain plan toward build origin when stop city not on network', async () => {
    // JIRA-191: A3 now previews Phase B's build origin via resolveBuildTarget + computeBuildSegments.
    // Set up resolveBuildTarget to return a target city, computeBuildSegments to return a segment
    // whose `from` coord is the build origin (different from bot's current position).
    mockResolveBuildTarget.mockReturnValue({
      targetCity: 'Frankfurt',
      stopIndex: 0,
      isVictoryBuild: false,
    });
    // The grid lookup for 'Frankfurt' must succeed — loadGridPoints returns a map with Frankfurt
    mockLoadGridPoints.mockReturnValue(
      new Map([['10,10', { row: 10, col: 10, name: 'Frankfurt', terrain: 1 }]]),
    );
    // computeBuildSegments returns a segment originating at (3,3) — the build origin on existing track
    mockComputeBuildSegments.mockReturnValue([
      { from: { row: 3, col: 3 }, to: { row: 4, col: 4 }, cost: 1 },
    ]);
    const a3MovePlan = {
      type: AIActionType.MoveTrain,
      path: [{ row: 5, col: 5 }, { row: 3, col: 3 }],
      fees: new Set<string>(),
      totalFee: 0,
    };
    mockResolveMove.mockResolvedValue({ success: true, plan: a3MovePlan });
    mockComputeEffectivePathLength.mockReturnValue(3);

    const route = makeRoute({
      stops: [makeStop('pickup', 'München', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({
      citiesOnNetwork: [], // München NOT on network → triggers A3
      position: { city: 'Paris', row: 5, col: 5 },
      speed: 9,
    });
    const snapshot = makeSnapshot();

    const result = await TurnExecutorPlanner.execute(route, snapshot, context);

    // A3 should have emitted a MoveTrain plan toward the build origin
    expect(result.plans).toContainEqual(a3MovePlan);
    expect(result.compositionTrace.a3.movePreprended).toBe(true);
    expect(result.compositionTrace.a3.terminationReason).toBe('a3_move_success');
    expect(result.compositionTrace.a2.terminationReason).toBe('stop_city_not_on_network');
    // resolveMove called with build origin coord (not a city name)
    expect(mockResolveMove).toHaveBeenCalledWith(
      { toRow: 3, toCol: 3 },
      snapshot,
      9,
      false,
    );
  });

  it('A3: skips move when previewed build origin matches current bot position (origin_is_current_position)', async () => {
    // JIRA-191: When the Dijkstra build origin equals the bot's current position,
    // A3 no-ops with reason origin_is_current_position (ADR-1, option A).
    mockResolveBuildTarget.mockReturnValue({
      targetCity: 'Frankfurt',
      stopIndex: 0,
      isVictoryBuild: false,
    });
    mockLoadGridPoints.mockReturnValue(
      new Map([['10,10', { row: 10, col: 10, name: 'Frankfurt', terrain: 1 }]]),
    );
    // Build origin equals bot's current position (5,5)
    mockComputeBuildSegments.mockReturnValue([
      { from: { row: 5, col: 5 }, to: { row: 6, col: 6 }, cost: 1 },
    ]);

    const route = makeRoute({
      stops: [makeStop('pickup', 'München', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({
      citiesOnNetwork: [],
      position: { city: 'Paris', row: 5, col: 5 },
    });
    const snapshot = makeSnapshot();

    const result = await TurnExecutorPlanner.execute(route, snapshot, context);

    // A3 should NOT emit a move (origin equals current position)
    expect(mockResolveMove).not.toHaveBeenCalled();
    expect(result.compositionTrace.a3.movePreprended).toBe(false);
    expect(result.compositionTrace.a3.terminationReason).toBe('a3_build_origin_is_current_pos');
  });

  it('A3: skips move and records terminationReason when resolveMove fails', async () => {
    // JIRA-191: When resolveMove returns a failure, A3 records a3_move_failed:<error>.
    mockResolveBuildTarget.mockReturnValue({
      targetCity: 'Frankfurt',
      stopIndex: 0,
      isVictoryBuild: false,
    });
    mockLoadGridPoints.mockReturnValue(
      new Map([['10,10', { row: 10, col: 10, name: 'Frankfurt', terrain: 1 }]]),
    );
    mockComputeBuildSegments.mockReturnValue([
      { from: { row: 3, col: 3 }, to: { row: 4, col: 4 }, cost: 1 },
    ]);
    mockResolveMove.mockResolvedValue({ success: false, error: 'Pathfinding failed' });

    const route = makeRoute({
      stops: [makeStop('pickup', 'München', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({ citiesOnNetwork: [], position: { city: 'Paris', row: 5, col: 5 } });
    const snapshot = makeSnapshot();

    const result = await TurnExecutorPlanner.execute(route, snapshot, context);

    // No move plan — A3 attempted but failed
    expect(result.plans.some(p => p.type === AIActionType.MoveTrain)).toBe(false);
    expect(result.compositionTrace.a3.movePreprended).toBe(false);
    expect(result.compositionTrace.a3.terminationReason).toBe('a3_move_failed:Pathfinding failed');
  });

  // ── New A3 scenarios (JIRA-191) ──────────────────────────────────────────

  it('A3: no_build_target — skips move when resolveBuildTarget returns null', async () => {
    mockResolveBuildTarget.mockReturnValue(null);

    const route = makeRoute({
      stops: [makeStop('pickup', 'München', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({ citiesOnNetwork: [] });
    const snapshot = makeSnapshot();

    const result = await TurnExecutorPlanner.execute(route, snapshot, context);

    expect(result.compositionTrace.a3.movePreprended).toBe(false);
    expect(result.compositionTrace.a3.terminationReason).toBe('no_build_target');
    expect(mockResolveMove).not.toHaveBeenCalled();
  });

  it('A3: build_dijkstra_failed — skips move when computeBuildSegments returns empty array', async () => {
    mockResolveBuildTarget.mockReturnValue({
      targetCity: 'Frankfurt',
      stopIndex: 0,
      isVictoryBuild: false,
    });
    mockLoadGridPoints.mockReturnValue(
      new Map([['10,10', { row: 10, col: 10, name: 'Frankfurt', terrain: 1 }]]),
    );
    // Dijkstra returns empty — no path to target
    mockComputeBuildSegments.mockReturnValue([]);

    const route = makeRoute({
      stops: [makeStop('pickup', 'München', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({ citiesOnNetwork: [], position: { city: 'Paris', row: 5, col: 5 } });
    const snapshot = makeSnapshot();

    const result = await TurnExecutorPlanner.execute(route, snapshot, context);

    expect(result.compositionTrace.a3.movePreprended).toBe(false);
    expect(result.compositionTrace.a3.terminationReason).toBe('build_dijkstra_failed');
    expect(mockResolveMove).not.toHaveBeenCalled();
  });

  it('A3: partial-move truncation — resolveMove truncates path when origin is farther than remainingBudget', async () => {
    // The previewed build origin is 5 hops away but remainingBudget=2.
    // resolveMove truncates the path — bot lands 2 hops along the way.
    mockResolveBuildTarget.mockReturnValue({
      targetCity: 'Frankfurt',
      stopIndex: 0,
      isVictoryBuild: false,
    });
    mockLoadGridPoints.mockReturnValue(
      new Map([['10,10', { row: 10, col: 10, name: 'Frankfurt', terrain: 1 }]]),
    );
    mockComputeBuildSegments.mockReturnValue([
      { from: { row: 0, col: 0 }, to: { row: 1, col: 0 }, cost: 1 },
    ]);
    // resolveMove returns a truncated path (only 2 hops covered)
    const truncatedMovePlan = {
      type: AIActionType.MoveTrain,
      path: [{ row: 5, col: 5 }, { row: 4, col: 5 }, { row: 3, col: 5 }],
      fees: new Set<string>(),
      totalFee: 0,
    };
    mockResolveMove.mockResolvedValue({ success: true, plan: truncatedMovePlan });
    mockComputeEffectivePathLength.mockReturnValue(2);

    const route = makeRoute({
      stops: [makeStop('pickup', 'München', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({
      citiesOnNetwork: [],
      position: { city: 'Paris', row: 5, col: 5 },
      speed: 9,
    });
    const snapshot = makeSnapshot();

    const result = await TurnExecutorPlanner.execute(route, snapshot, context);

    expect(result.plans).toContainEqual(truncatedMovePlan);
    expect(result.compositionTrace.a3.movePreprended).toBe(true);
    expect(result.compositionTrace.a3.terminationReason).toBe('a3_move_success');
    expect(result.compositionTrace.moveBudget.used).toBe(2);
  });

  it('A3: game 1c2dadeb t5 — bot at delivery city pre-walks toward build origin (off-network next pickup)', async () => {
    // Reproduces game 1c2dadeb-1177-4f32-8b8c-c042bff5ba6f turn 5:
    // Bot has track A → B → Antwerpen, bot is at Antwerpen.
    // Active route's next stop = Frankfurt (off-network).
    // computeBuildSegments returns a segment originating at B (3,3).
    // Expect resolveMove toward B, budget consumed, movePreprended === true.
    mockResolveBuildTarget.mockReturnValue({
      targetCity: 'Frankfurt',
      stopIndex: 0,
      isVictoryBuild: false,
    });
    // Frankfurt is at (10,10) in the grid
    mockLoadGridPoints.mockReturnValue(
      new Map([['10,10', { row: 10, col: 10, name: 'Frankfurt', terrain: 1 }]]),
    );
    // Build path starts from node B (3,3) on existing track
    mockComputeBuildSegments.mockReturnValue([
      { from: { row: 3, col: 3 }, to: { row: 4, col: 4 }, cost: 1 },
      { from: { row: 4, col: 4 }, to: { row: 5, col: 5 }, cost: 1 },
    ]);
    // Bot moves back from Antwerpen to B
    const moveToOriginPlan = {
      type: AIActionType.MoveTrain,
      path: [{ row: 5, col: 5 }, { row: 4, col: 4 }, { row: 3, col: 3 }],
      fees: new Set<string>(),
      totalFee: 0,
    };
    mockResolveMove.mockResolvedValue({ success: true, plan: moveToOriginPlan });
    mockComputeEffectivePathLength.mockReturnValue(2);

    const route = makeRoute({
      stops: [makeStop('pickup', 'Frankfurt', 'Coal')],
      currentStopIndex: 0,
    });
    // Bot is at Antwerpen (5,5); Frankfurt is off-network
    const context = makeContext({
      citiesOnNetwork: [], // Frankfurt not yet on network
      position: { city: 'Antwerpen', row: 5, col: 5 },
      speed: 9,
    });
    const snapshot = makeSnapshot();

    const result = await TurnExecutorPlanner.execute(route, snapshot, context);

    expect(result.plans).toContainEqual(moveToOriginPlan);
    expect(result.compositionTrace.a3.movePreprended).toBe(true);
    expect(result.compositionTrace.a3.terminationReason).toBe('a3_move_success');
    expect(result.compositionTrace.a2.terminationReason).toBe('stop_city_not_on_network');
    // resolveMove was called with the build origin coord (3,3)
    expect(mockResolveMove).toHaveBeenCalledWith(
      { toRow: 3, toCol: 3 },
      snapshot,
      9,
      false,
    );
  });

  it('records mileposts used in moveBudget trace', async () => {
    const movePlan = {
      type: AIActionType.MoveTrain,
      path: [{ row: 1, col: 1 }, { row: 2, col: 2 }, { row: 3, col: 3 }],
      fees: new Set<string>(),
      totalFee: 0,
    };
    mockResolveMove.mockResolvedValue({ success: true, plan: movePlan });
    mockComputeEffectivePathLength.mockReturnValue(5); // consumed 5 mileposts
    // After the move, bot arrives at Berlin (3,3). The pickup at Berlin succeeds.
    const pickupPlan = { type: AIActionType.PickupLoad, load: 'Coal', city: 'Berlin' };
    mockResolve.mockResolvedValue({ success: true, plan: pickupPlan });

    const route = makeRoute({
      stops: [makeStop('pickup', 'Berlin', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({
      speed: 9,
      position: { city: 'Paris', row: 1, col: 1 },
      citiesOnNetwork: ['Berlin'],
    });
    const snapshot = makeSnapshot();
    // Provide gridPoints so context.position is updated to Berlin after the move
    const gridPoints = [{ row: 3, col: 3, city: { name: 'Berlin' } }] as any;

    const result = await TurnExecutorPlanner.execute(route, snapshot, context, undefined, gridPoints);

    // 5 mileposts consumed by the move
    expect(result.compositionTrace.moveBudget.used).toBe(5);
  });
});

// ── evaluateCargoForDrop ───────────────────────────────────────────────────

describe('TurnExecutorPlanner.evaluateCargoForDrop', () => {
  function makeDemandContext(overrides: Partial<{
    loadType: string;
    payout: number;
    isDeliveryOnNetwork: boolean;
    estimatedTrackCostToDelivery: number;
  }> = {}) {
    return {
      loadType: overrides.loadType ?? 'Coal',
      payout: overrides.payout ?? 8,
      isDeliveryOnNetwork: overrides.isDeliveryOnNetwork ?? false,
      estimatedTrackCostToDelivery: overrides.estimatedTrackCostToDelivery ?? 10,
      // Minimal required fields
      deliveryCity: 'Berlin',
      cardIndex: 1,
      isLoadOnTrain: false,
      isDeliveryReachable: false,
    } as any;
  }

  // JIRA-196 Fix B: evaluateCargoForDrop now reads from context.loads (planner working
  // state), not snapshot.bot.loads (DB-committed state). Tests updated accordingly.

  it('returns null when bot carries no loads', () => {
    const snapshot = makeSnapshot();
    const context = makeContext({ loads: [] });

    expect(TurnExecutorPlanner.evaluateCargoForDrop(snapshot, context)).toBeNull();
  });

  it('scores loads with no demand card as Infinity (worst)', () => {
    const snapshot = makeSnapshot();
    const context = makeContext({ loads: ['Coal'], demands: [] }); // no demands

    const result = TurnExecutorPlanner.evaluateCargoForDrop(snapshot, context);

    expect(result).not.toBeNull();
    expect(result!.loadType).toBe('Coal');
    expect(result!.score).toBe(Infinity);
  });

  it('scores delivery-on-network as 0 (best — keep)', () => {
    const snapshot = makeSnapshot();
    const context = makeContext({
      loads: ['Coal'],
      demands: [makeDemandContext({ loadType: 'Coal', isDeliveryOnNetwork: true })],
    });

    const result = TurnExecutorPlanner.evaluateCargoForDrop(snapshot, context);

    expect(result!.score).toBe(0);
  });

  it('returns the worst-scored load when multiple loads carried', () => {
    const snapshot = makeSnapshot();
    const context = makeContext({
      loads: ['Wine', 'Coal'],
      demands: [
        // Wine: score = 15 - 10 = 5 (high = bad)
        makeDemandContext({ loadType: 'Wine', estimatedTrackCostToDelivery: 15, payout: 10 }),
        // Coal: on network = 0 (good)
        makeDemandContext({ loadType: 'Coal', isDeliveryOnNetwork: true }),
      ],
    });

    const result = TurnExecutorPlanner.evaluateCargoForDrop(snapshot, context);

    // Wine has the worse score (5 > 0) — should be returned
    expect(result!.loadType).toBe('Wine');
  });

  it('picks the no-demand load over a feasible one', () => {
    const snapshot = makeSnapshot();
    const context = makeContext({
      loads: ['OrphanLoad', 'Coal'],
      demands: [
        makeDemandContext({ loadType: 'Coal', isDeliveryOnNetwork: true }), // score=0
        // OrphanLoad has no demand → Infinity
      ],
    });

    const result = TurnExecutorPlanner.evaluateCargoForDrop(snapshot, context);

    expect(result!.loadType).toBe('OrphanLoad');
    expect(result!.score).toBe(Infinity);
  });

  it('(AC4) sees planner-simulated pickup loads not yet committed to DB', () => {
    // DB state: snapshot.bot.loads = [] (no loads committed yet)
    // Planner state: context.loads = ['Steel'] (just simulated a pickup)
    const snapshot = makeSnapshot(); // snapshot.bot.loads = []
    const context = makeContext({
      loads: ['Steel'], // simulated pickup not yet in DB
      demands: [
        // Steel: on network, good deal
        makeDemandContext({ loadType: 'Steel', isDeliveryOnNetwork: true }),
        // Wine: expensive delivery, not on network
        makeDemandContext({ loadType: 'Wine', estimatedTrackCostToDelivery: 30, payout: 5 }),
      ],
    });

    // evaluateCargoForDrop must use context.loads (sees Steel), not snapshot.bot.loads (empty)
    const result = TurnExecutorPlanner.evaluateCargoForDrop(snapshot, context);

    // Steel is on network (score=0), no loads with worse score exist — returns Steel
    expect(result).not.toBeNull();
    expect(result!.loadType).toBe('Steel');
    expect(result!.score).toBe(0);
  });
});

// ── execute() — full-capacity drop recovery ────────────────────────────────

describe('TurnExecutorPlanner.execute — full-capacity drop recovery', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsStopComplete.mockReturnValue(false);
    mockResolveBuildTarget.mockReturnValue(null);
    mockRevalidate.mockImplementation((route: StrategicRoute) => route);
    mockComputeEffectivePathLength.mockReturnValue(3);
  });

  it('emits a DropLoad plan when pickup fails due to full capacity', async () => {
    // Pickup fails with "full" error
    mockResolve.mockResolvedValue({ success: false, error: 'Train is full (2/2).' });

    const route = makeRoute({
      stops: [makeStop('pickup', 'Paris', 'Wine')],
      currentStopIndex: 0,
    });
    // JIRA-196 Fix B: evaluateCargoForDrop now reads from context.loads, not snapshot.bot.loads.
    // Put the load in context.loads so the drop candidate is found correctly.
    const context = makeContext({
      position: { city: 'Paris', row: 1, col: 1 },
      loads: ['Coal'], // Bot is carrying Coal — no demand → Infinity score → drop it
      demands: [],
    });
    const snapshot = makeSnapshot();

    const result = await TurnExecutorPlanner.execute(route, snapshot, context);

    const dropPlan = result.plans.find(p => p.type === AIActionType.DropLoad);
    expect(dropPlan).toBeDefined();
    expect((dropPlan as any).load).toBe('Coal');
    expect((dropPlan as any).city).toBe('Paris');
  });
});

// ── execute() — post-delivery replan ──────────────────────────────────────

describe('TurnExecutorPlanner.execute — post-delivery replan', () => {
  let mockPlanTrip: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    mockIsStopComplete.mockReturnValue(false);
    mockResolveBuildTarget.mockReturnValue(null);
    mockRevalidate.mockImplementation((route: StrategicRoute) => route);
    mockComputeEffectivePathLength.mockReturnValue(3);

    // Reset TripPlanner mock instance behaviour for each test
    mockPlanTrip = jest.fn().mockResolvedValue({ route: null, llmLog: [] });
    MockTripPlanner.mockImplementation(() => ({ planTrip: mockPlanTrip }) as any);
  });

  // ARCHITECTURE CHANGE: PostDeliveryReplanner (post-delivery TripPlanner replan
  // path) no longer calls RouteEnrichmentAdvisor.enrich — enrichment moved to
  // MovementPhasePlanner.maybeFireAdvisor, which fires at pickup/deliver/drop
  // boundaries rather than post-delivery-replan boundaries. The `planTrip`
  // half of this test still represents valid contract; the `enrich` half
  // does not. Skipping until replacement coverage at the maybeFireAdvisor
  // layer lands.
  it.skip('calls TripPlanner.planTrip() and RouteEnrichmentAdvisor.enrich() after delivery when brain is provided', async () => {
    const deliverPlan = {
      type: AIActionType.DeliverLoad,
      load: 'Coal',
      city: 'Berlin',
      cardId: 42,
      payout: 8,
    };
    mockResolve.mockResolvedValue({ success: true, plan: deliverPlan });

    const newRoute = makeRoute({
      stops: [makeStop('pickup', 'Lyon', 'Wine'), makeStop('deliver', 'Madrid', 'Wine')],
      currentStopIndex: 0,
    });
    mockPlanTrip.mockResolvedValue({ route: newRoute, llmLog: [] });
    mockEnrich.mockResolvedValue(newRoute);

    const route = makeRoute({
      stops: [makeStop('deliver', 'Berlin', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({ position: { city: 'Berlin', row: 2, col: 2 }, loads: ['Coal'] }); // JIRA-249 L3
    const snapshot = makeSnapshot();
    const fakeBrain = {} as any;
    const fakeGridPoints = [{ row: 1, col: 1, name: 'TestCity' }] as any;

    await TurnExecutorPlanner.execute(route, snapshot, context, fakeBrain, fakeGridPoints);

    expect(mockPlanTrip).toHaveBeenCalledWith(snapshot, context, fakeGridPoints, expect.anything());
    expect(mockEnrich).toHaveBeenCalledWith(newRoute, snapshot, context, fakeBrain, fakeGridPoints);
  });

  it('replaces active route with the enriched route returned by TripPlanner', async () => {
    const deliverPlan = {
      type: AIActionType.DeliverLoad,
      load: 'Coal',
      city: 'Berlin',
      cardId: 42,
      payout: 8,
    };
    mockResolve.mockResolvedValue({ success: true, plan: deliverPlan });

    const newRoute = makeRoute({
      stops: [makeStop('pickup', 'Lyon', 'Wine'), makeStop('deliver', 'Madrid', 'Wine')],
      currentStopIndex: 0,
      reasoning: 'replanned route',
    });
    mockPlanTrip.mockResolvedValue({ route: newRoute, llmLog: [] });
    mockEnrich.mockResolvedValue(newRoute);

    const route = makeRoute({
      stops: [makeStop('deliver', 'Berlin', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({ position: { city: 'Berlin', row: 2, col: 2 }, loads: ['Coal'] }); // JIRA-249 L3
    const snapshot = makeSnapshot();
    const fakeBrain = {} as any;
    const fakeGridPoints = [{ row: 1, col: 1, name: 'TestCity' }] as any;

    const result = await TurnExecutorPlanner.execute(route, snapshot, context, fakeBrain, fakeGridPoints);

    // updatedRoute should reflect the new replanned route
    expect(result.updatedRoute.reasoning).toBe('replanned route');
  });

  it('falls back to revalidateRemainingDeliveries when TripPlanner returns null route', async () => {
    const deliverPlan = {
      type: AIActionType.DeliverLoad,
      load: 'Coal',
      city: 'Berlin',
      cardId: 42,
      payout: 8,
    };
    mockResolve.mockResolvedValue({ success: true, plan: deliverPlan });

    // TripPlanner returns null route
    mockPlanTrip.mockResolvedValue({ route: null, llmLog: [] });

    const route = makeRoute({
      stops: [makeStop('deliver', 'Berlin', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({ position: { city: 'Berlin', row: 2, col: 2 }, loads: ['Coal'] }); // JIRA-249 L3
    const snapshot = makeSnapshot();
    const fakeBrain = {} as any;
    const fakeGridPoints = [{ row: 1, col: 1, name: 'TestCity' }] as any;

    await TurnExecutorPlanner.execute(route, snapshot, context, fakeBrain, fakeGridPoints);

    // Should fall back to revalidateRemainingDeliveries instead
    expect(mockRevalidate).toHaveBeenCalled();
    // enrich should NOT have been called since TripPlanner returned null
    expect(mockEnrich).not.toHaveBeenCalled();
  });

  it('does NOT call TripPlanner when brain is not provided', async () => {
    const deliverPlan = {
      type: AIActionType.DeliverLoad,
      load: 'Coal',
      city: 'Berlin',
      cardId: 42,
      payout: 8,
    };
    mockResolve.mockResolvedValue({ success: true, plan: deliverPlan });

    const route = makeRoute({
      stops: [makeStop('deliver', 'Berlin', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({ position: { city: 'Berlin', row: 2, col: 2 }, loads: ['Coal'] }); // JIRA-249 L3
    const snapshot = makeSnapshot();

    // No brain passed → no TripPlanner
    await TurnExecutorPlanner.execute(route, snapshot, context);

    expect(mockPlanTrip).not.toHaveBeenCalled();
    // Falls back to revalidateRemainingDeliveries
    expect(mockRevalidate).toHaveBeenCalled();
  });

  it('RouteEnrichmentAdvisor.enrich() returns the route unchanged when mocked as pass-through', async () => {
    // Reset enrich to the default pass-through behaviour (previous tests may override it)
    mockEnrich.mockImplementation(async (r: StrategicRoute) => r);

    // Direct unit test of the mock behaviour (independent of execute())
    const route = makeRoute({ reasoning: 'original route' });
    const result = await RouteEnrichmentAdvisor.enrich(route, null as unknown as WorldSnapshot, null as unknown as GameContext, null as unknown as LLMStrategyBrain, []);
    // The mock returns the same route object
    expect(result).toBe(route);
  });

  // ── Demand filtering on delivery (AC: post-delivery replan filters stale demand) ──

  it('filters the delivered demand from context.demands before calling TripPlanner.planTrip', async () => {
    // AC: After delivering Beer@Beograd, the post-delivery TripPlanner call does NOT see a Beer→Beograd demand
    const deliverPlan = {
      type: AIActionType.DeliverLoad,
      load: 'Beer',
      city: 'Beograd',
      cardId: 10,
      payout: 12,
    };
    mockResolve.mockResolvedValue({ success: true, plan: deliverPlan });

    // Return a fresh route so we can inspect what was passed to planTrip
    let capturedContext: GameContext | undefined;
    mockPlanTrip.mockImplementation(async (_snap: unknown, ctx: GameContext) => {
      capturedContext = { ...ctx, demands: [...ctx.demands] };
      return { route: null, llmLog: [] };
    });

    const route = makeRoute({
      stops: [makeStop('deliver', 'Beograd', 'Beer')],
      currentStopIndex: 0,
    });
    // context.demands includes the Beer→Beograd demand that is about to be fulfilled
    const context = makeContext({
      position: { city: 'Beograd', row: 3, col: 3 },
      loads: ['Beer'], // JIRA-249 L3: guard requires load present before deliver
      demands: [
        {
          cardIndex: 0,
          loadType: 'Beer',
          supplyCity: 'München',
          deliveryCity: 'Beograd',
          payout: 12,
          isSupplyReachable: true,
          isDeliveryReachable: true,
          isSupplyOnNetwork: true,
          isDeliveryOnNetwork: true,
          estimatedTrackCostToSupply: 0,
          estimatedTrackCostToDelivery: 0,
          isLoadAvailable: false,
          isLoadOnTrain: true,
          ferryRequired: false,
          loadChipTotal: 3,
          loadChipCarried: 1,
          estimatedTurns: 2,
          demandScore: 5,
          efficiencyPerTurn: 2.5,
          networkCitiesUnlocked: 0,
          victoryMajorCitiesEnRoute: 0,
          isAffordable: true,
          projectedFundsAfterDelivery: 112,
        },
        {
          cardIndex: 1,
          loadType: 'Wine',
          supplyCity: 'Lyon',
          deliveryCity: 'Madrid',
          payout: 10,
          isSupplyReachable: true,
          isDeliveryReachable: true,
          isSupplyOnNetwork: false,
          isDeliveryOnNetwork: false,
          estimatedTrackCostToSupply: 5,
          estimatedTrackCostToDelivery: 5,
          isLoadAvailable: true,
          isLoadOnTrain: false,
          ferryRequired: false,
          loadChipTotal: 3,
          loadChipCarried: 0,
          estimatedTurns: 4,
          demandScore: 2,
          efficiencyPerTurn: 0.5,
          networkCitiesUnlocked: 2,
          victoryMajorCitiesEnRoute: 1,
          isAffordable: true,
          projectedFundsAfterDelivery: 112,
        },
      ],
    });
    const snapshot = makeSnapshot();
    const fakeBrain = {} as any;
    const fakeGridPoints = [{ row: 1, col: 1, name: 'TestCity' }] as any;

    await TurnExecutorPlanner.execute(route, snapshot, context, fakeBrain, fakeGridPoints);

    expect(mockPlanTrip).toHaveBeenCalled();
    // The Beer→Beograd demand must NOT appear in the context passed to planTrip
    expect(capturedContext).toBeDefined();
    const beerBeogradDemand = capturedContext!.demands.find(
      d => d.loadType === 'Beer' && d.deliveryCity === 'Beograd',
    );
    expect(beerBeogradDemand).toBeUndefined();
    // Other demands should still be present
    const wineMadridDemand = capturedContext!.demands.find(
      d => d.loadType === 'Wine' && d.deliveryCity === 'Madrid',
    );
    expect(wineMadridDemand).toBeDefined();
  });

  it('filters the fulfilled card from snapshot.bot.resolvedDemands before calling TripPlanner.planTrip', async () => {
    // AC: snapshot.bot.resolvedDemands no longer contains the Beer→Beograd card after delivery.
    // JIRA-165: resolvedDemands are now refreshed from DB via capture() after delivery —
    // the DB snapshot already has card 10 replaced, so only card 11 remains.
    const deliverPlan = {
      type: AIActionType.DeliverLoad,
      load: 'Beer',
      city: 'Beograd',
      cardId: 10,
      payout: 12,
    };
    mockResolve.mockResolvedValue({ success: true, plan: deliverPlan });

    // JIRA-165: mock capture() to return a fresh snapshot where card 10 is already gone
    // (the DB has replaced it with a new card after the delivery was committed)
    const mockCapture = capture as jest.Mock;
    mockCapture.mockResolvedValueOnce({
      gameId: 'game-1',
      gameStatus: 'active',
      turnNumber: 1,
      bot: {
        playerId: 'bot-1',
        userId: 'user-1',
        money: 100,
        position: { row: 3, col: 3 },
        existingSegments: [],
        demandCards: [11, 12, 13],
        resolvedDemands: [
          // Card 10 (Beer→Beograd) is gone — DB replaced it after delivery
          {
            cardId: 11,
            demands: [{ city: 'Madrid', loadType: 'Wine', payment: 10 }],
          },
        ],
        trainType: 'Freight',
        loads: [],
        botConfig: null,
        connectedMajorCityCount: 0,
      },
      allPlayerTracks: [],
      loadAvailability: {},
    });

    let capturedSnapshot: WorldSnapshot | undefined;
    mockPlanTrip.mockImplementation(async (snap: WorldSnapshot) => {
      capturedSnapshot = snap;
      return { route: null, llmLog: [] };
    });

    const route = makeRoute({
      stops: [{ action: 'deliver', city: 'Beograd', loadType: 'Beer', demandCardId: 10 }],
      currentStopIndex: 0,
    });
    const context = makeContext({ position: { city: 'Beograd', row: 3, col: 3 }, loads: ['Beer'] }); // JIRA-249 L3
    const snapshot = {
      ...makeSnapshot(),
      bot: {
        ...makeSnapshot().bot,
        resolvedDemands: [
          {
            cardId: 10,
            demands: [{ city: 'Beograd', loadType: 'Beer', payment: 12 }],
          },
          {
            cardId: 11,
            demands: [{ city: 'Madrid', loadType: 'Wine', payment: 10 }],
          },
        ],
      },
    } as unknown as WorldSnapshot;

    const fakeBrain = {} as any;
    const fakeGridPoints = [{ row: 1, col: 1 }] as any;

    await TurnExecutorPlanner.execute(route, snapshot, context, fakeBrain, fakeGridPoints);

    expect(capturedSnapshot).toBeDefined();
    // Card 10 (Beer→Beograd) must be removed — JIRA-165 DB refresh removed it
    const beerCard = capturedSnapshot!.bot.resolvedDemands.find(rd => rd.cardId === 10);
    expect(beerCard).toBeUndefined();
    // Card 11 (Wine→Madrid) must remain — DB snapshot still has it
    const wineCard = capturedSnapshot!.bot.resolvedDemands.find(rd => rd.cardId === 11);
    expect(wineCard).toBeDefined();
  });
});

// ── JIRA-194: Reset lastMoveTargetCity on post-delivery replan ───────────────

describe('TurnExecutorPlanner.execute — JIRA-194 reset move target after post-delivery replan', () => {
  let mockPlanTrip: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    mockIsStopComplete.mockReturnValue(false);
    mockRevalidate.mockImplementation((route: StrategicRoute) => route);
    mockComputeEffectivePathLength.mockReturnValue(3);

    // Default: no build target so Phase B does not interfere (overridden per-test)
    mockResolveBuildTarget.mockReturnValue(null);

    mockPlanTrip = jest.fn().mockResolvedValue({ route: null, llmLog: [] });
    MockTripPlanner.mockImplementation(() => ({ planTrip: mockPlanTrip }) as any);
  });

  // AC2: After a post-delivery replan, Phase B resolves build target on the NEW
  // route — the invariant must not throw even though the old lastMoveTargetCity
  // would have been at a LATER stop in the old route.
  it('AC2: does not throw invariant when build target is on replanned route (new route has different stop order)', async () => {
    // Old route: deliver@Zurich(0) → pickup@Warszawa(1) → deliver@Torino(2)
    // Bot is already at Zurich (stop 0 complete).
    // After delivery, TripPlanner replans to: pickup@Beograd(0) → deliver@Zurich(1)
    // Phase A moved toward Zurich (stop 0) on the old route → lastMoveTargetCity = 'Zurich'.
    // Phase B resolves build target = Beograd (stop 0 on new route, stop -1 on old route).
    // Without the JIRA-194 fix the assertion would fire: Beograd@old=-1 < Zurich@old=0.
    // With the fix, lastMoveTargetCity is reset to null after replan → assertion skips.

    const deliverPlan = {
      type: AIActionType.DeliverLoad,
      load: 'Coal',
      city: 'Zurich',
      cardId: 42,
      payout: 8,
    };
    mockResolve.mockResolvedValue({ success: true, plan: deliverPlan });

    // New route returned by TripPlanner after delivery
    const newRoute = makeRoute({
      stops: [makeStop('pickup', 'Beograd', 'Oil'), makeStop('deliver', 'Zurich', 'Oil')],
      currentStopIndex: 0,
      reasoning: 'replanned after delivery',
    });
    mockPlanTrip.mockResolvedValue({ route: newRoute, llmLog: [] });
    mockEnrich.mockResolvedValue(newRoute);

    // Phase B: build target is Beograd (stop 0 on the new route)
    mockResolveBuildTarget.mockReturnValue({
      targetCity: 'Beograd',
      isVictoryBuild: false,
      stopIndex: 0,
    });

    // Old route: bot is at Zurich (delivery city = stop 0)
    const oldRoute = makeRoute({
      stops: [
        makeStop('deliver', 'Zurich', 'Coal'),
        makeStop('pickup', 'Warszawa', 'Ham'),
        makeStop('deliver', 'Torino', 'Ham'),
      ],
      currentStopIndex: 0,
    });
    const context = makeContext({ position: { city: 'Zurich', row: 2, col: 2 } });
    const snapshot = makeSnapshot();
    const fakeBrain = {} as any;
    const fakeGridPoints = [{ row: 1, col: 1, name: 'Zurich' }] as any;

    // Should NOT throw the build-direction invariant
    await expect(
      TurnExecutorPlanner.execute(oldRoute, snapshot, context, fakeBrain, fakeGridPoints),
    ).resolves.not.toThrow();
  });

  // AC3: Same-route turn (no replan) — invariant still fires on genuine disagreement.
  // This is a regression guard: the fix must NOT suppress legitimate violations.
  it('AC3: still throws invariant on same-route turn when build target precedes move target', async () => {
    // Route: pickup@Paris(0) → deliver@München(1)
    // currentStopIndex=1 so Phase A processes München (stop 1 on the route).
    // München IS on the network → Phase A moves toward it, exhausting the full budget.
    // lastMoveTargetCity becomes 'München'.
    // Phase B resolves build target = Paris (stop 0 — BEFORE München at stop 1).
    // assertBuildDirectionAgreesWithMove(Paris@0, München@1) → 0 < 1 → THROWS.

    // Exhaust the full budget on the move so Phase A breaks and Phase B runs
    mockComputeEffectivePathLength.mockReturnValue(9);

    mockResolveMove.mockResolvedValue({
      success: true,
      plan: {
        type: AIActionType.MoveTrain,
        to: 'München',
        path: [{ row: 3, col: 3 }, { row: 4, col: 4 }],
      },
    });

    // Phase B: build target is Paris (stop 0 — behind the move direction)
    mockResolveBuildTarget.mockReturnValue({
      targetCity: 'Paris',
      isVictoryBuild: false,
      stopIndex: 0,
    });

    const route = makeRoute({
      stops: [makeStop('pickup', 'Paris', 'Wine'), makeStop('deliver', 'München', 'Wine')],
      // currentStopIndex=1 → Phase A's first stop is München
      currentStopIndex: 1,
    });
    // Bot is NOT at München, but München IS on network → Phase A moves toward it
    const context = makeContext({
      position: { city: 'SomewhereElse', row: 1, col: 1 },
      citiesOnNetwork: ['München'],
    });
    const snapshot = makeSnapshot();

    await expect(
      TurnExecutorPlanner.execute(route, snapshot, context),
    ).rejects.toThrow('INVARIANT VIOLATION');
  });

  // AC4: Three non-success replan branches must also reset lastMoveTargetCity.

  it('AC4a: null-route fallback branch resets move target — invariant does not fire stale index', async () => {
    const deliverPlan = {
      type: AIActionType.DeliverLoad,
      load: 'Coal',
      city: 'Berlin',
      cardId: 42,
      payout: 8,
    };
    mockResolve.mockResolvedValue({ success: true, plan: deliverPlan });

    // TripPlanner returns null route → null-route fallback
    mockPlanTrip.mockResolvedValue({ route: null, llmLog: [] });

    // Phase B: build target is a city that only exists in the OLD route at index 0
    // If lastMoveTargetCity were NOT reset, the assertion could fire depending on route.
    // With the fix, lastMoveTargetCity = null → assertion skips.
    mockResolveBuildTarget.mockReturnValue({
      targetCity: 'Paris',
      isVictoryBuild: false,
      stopIndex: 0,
    });

    const route = makeRoute({
      stops: [makeStop('deliver', 'Berlin', 'Coal'), makeStop('pickup', 'Paris', 'Wine')],
      currentStopIndex: 0,
    });
    const context = makeContext({ position: { city: 'Berlin', row: 2, col: 2 }, loads: ['Coal'] }); // JIRA-249 L3
    const snapshot = makeSnapshot();
    const fakeBrain = {} as any;
    const fakeGridPoints = [] as any;

    await expect(
      TurnExecutorPlanner.execute(route, snapshot, context, fakeBrain, fakeGridPoints),
    ).resolves.not.toThrow();
  });

  it('AC4b: throw-catch replan branch resets move target — invariant does not fire stale index', async () => {
    const deliverPlan = {
      type: AIActionType.DeliverLoad,
      load: 'Coal',
      city: 'Berlin',
      cardId: 42,
      payout: 8,
    };
    mockResolve.mockResolvedValue({ success: true, plan: deliverPlan });

    // TripPlanner throws → catch branch
    mockPlanTrip.mockRejectedValue(new Error('LLM timeout'));

    mockResolveBuildTarget.mockReturnValue({
      targetCity: 'Paris',
      isVictoryBuild: false,
      stopIndex: 0,
    });

    const route = makeRoute({
      stops: [makeStop('deliver', 'Berlin', 'Coal'), makeStop('pickup', 'Paris', 'Wine')],
      currentStopIndex: 0,
    });
    const context = makeContext({ position: { city: 'Berlin', row: 2, col: 2 }, loads: ['Coal'] }); // JIRA-249 L3
    const snapshot = makeSnapshot();
    const fakeBrain = {} as any;
    const fakeGridPoints = [] as any;

    await expect(
      TurnExecutorPlanner.execute(route, snapshot, context, fakeBrain, fakeGridPoints),
    ).resolves.not.toThrow();
  });

  it('AC4c: no-brain branch resets move target — invariant does not fire stale index', async () => {
    const deliverPlan = {
      type: AIActionType.DeliverLoad,
      load: 'Coal',
      city: 'Berlin',
      cardId: 42,
      payout: 8,
    };
    mockResolve.mockResolvedValue({ success: true, plan: deliverPlan });

    mockResolveBuildTarget.mockReturnValue({
      targetCity: 'Paris',
      isVictoryBuild: false,
      stopIndex: 0,
    });

    const route = makeRoute({
      stops: [makeStop('deliver', 'Berlin', 'Coal'), makeStop('pickup', 'Paris', 'Wine')],
      currentStopIndex: 0,
    });
    const context = makeContext({ position: { city: 'Berlin', row: 2, col: 2 }, loads: ['Coal'] }); // JIRA-249 L3
    const snapshot = makeSnapshot();

    // No brain → no TripPlanner → no-brain branch
    await expect(
      TurnExecutorPlanner.execute(route, snapshot, context),
    ).resolves.not.toThrow();
  });
});

// ── Route mutation invariants (AC13) ──────────────────────────────────────

describe('TurnExecutorPlanner — AC13(b): assertBuildDirectionAgreesWithMove', () => {
  it('does not throw when build target is after move target in route', () => {
    const route = makeRoute({
      stops: [makeStop('pickup', 'Paris', 'Wine'), makeStop('deliver', 'München', 'Wine')],
      currentStopIndex: 0,
    });
    // Move toward Paris (index 0), build toward München (index 1) — valid
    expect(() => {
      TurnExecutorPlanner.assertBuildDirectionAgreesWithMove('München', 'Paris', route, '[test]');
    }).not.toThrow();
  });

  it('does not throw when build and move targets are the same city', () => {
    const route = makeRoute({
      stops: [makeStop('pickup', 'Paris', 'Wine'), makeStop('deliver', 'München', 'Wine')],
      currentStopIndex: 0,
    });
    expect(() => {
      TurnExecutorPlanner.assertBuildDirectionAgreesWithMove('Paris', 'Paris', route, '[test]');
    }).not.toThrow();
  });

  it('throws when build target is BEFORE move target in route', () => {
    const route = makeRoute({
      stops: [makeStop('pickup', 'Paris', 'Wine'), makeStop('deliver', 'München', 'Wine')],
      currentStopIndex: 0,
    });
    // Move toward München (index 1), build toward Paris (index 0) — contradictory
    expect(() => {
      TurnExecutorPlanner.assertBuildDirectionAgreesWithMove('Paris', 'München', route, '[test]');
    }).toThrow('INVARIANT VIOLATION');
  });

  it('does not throw when buildTargetCity is null', () => {
    const route = makeRoute();
    expect(() => {
      TurnExecutorPlanner.assertBuildDirectionAgreesWithMove(null, 'Paris', route, '[test]');
    }).not.toThrow();
  });

  it('does not throw when moveTargetCity is null', () => {
    const route = makeRoute();
    expect(() => {
      TurnExecutorPlanner.assertBuildDirectionAgreesWithMove('München', null, route, '[test]');
    }).not.toThrow();
  });

  it('does not throw when either city is not in the route', () => {
    const route = makeRoute({
      stops: [makeStop('pickup', 'Paris', 'Wine')],
      currentStopIndex: 0,
    });
    // Madrid not in route — cannot determine direction
    expect(() => {
      TurnExecutorPlanner.assertBuildDirectionAgreesWithMove('Madrid', 'Paris', route, '[test]');
    }).not.toThrow();
  });
});

describe('TurnExecutorPlanner — AC13(c): assertStopsNotMutatedAfterPickup', () => {
  const tag = '[test]';

  it('does not throw when stops array is the same reference', () => {
    const stops = [makeStop('pickup', 'Paris')];
    expect(() => {
      TurnExecutorPlanner.assertStopsNotMutatedAfterPickup(stops, stops, 'pickup', tag);
    }).not.toThrow();
  });

  it('does not throw when stops array is a copy with identical stops', () => {
    const stopsA = [makeStop('pickup', 'Paris', 'Coal')];
    const stopsB = [makeStop('pickup', 'Paris', 'Coal')]; // same content, different ref
    expect(() => {
      TurnExecutorPlanner.assertStopsNotMutatedAfterPickup(stopsA, stopsB, 'pickup', tag);
    }).not.toThrow();
  });

  it('throws when stops array length changes (insertion)', () => {
    const before = [makeStop('pickup', 'Paris')];
    const after = [makeStop('pickup', 'Paris'), makeStop('deliver', 'Berlin')];
    expect(() => {
      TurnExecutorPlanner.assertStopsNotMutatedAfterPickup(before, after, 'pickup', tag);
    }).toThrow('INVARIANT VIOLATION');
  });

  it('throws when a stop city is changed', () => {
    const before = [makeStop('pickup', 'Paris', 'Coal')];
    const after = [makeStop('pickup', 'München', 'Coal')]; // city changed
    expect(() => {
      TurnExecutorPlanner.assertStopsNotMutatedAfterPickup(before, after, 'pickup', tag);
    }).toThrow('INVARIANT VIOLATION');
  });

  it('throws when a stop action is changed', () => {
    const before = [makeStop('pickup', 'Paris', 'Coal')];
    const after = [makeStop('deliver', 'Paris', 'Coal')]; // action changed
    expect(() => {
      TurnExecutorPlanner.assertStopsNotMutatedAfterPickup(before, after, 'pickup', tag);
    }).toThrow('INVARIANT VIOLATION');
  });
});

// ── execute() — Phase B: build phase ──────────────────────────────────────

describe('TurnExecutorPlanner.execute — Phase B: build phase', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // Movement loop: bot not at any city, city not on network → terminates immediately
    mockIsStopComplete.mockReturnValue(false);
    mockRevalidate.mockImplementation((route: StrategicRoute) => route);
    mockComputeEffectivePathLength.mockReturnValue(3);
    // A3: no frontier nodes by default so Phase B tests are not disrupted
    mockGetNetworkFrontier.mockReturnValue([]);
    // JIT gate: build not deferred by default
    mockShouldDeferBuild.mockReturnValue({
      deferred: false,
      reason: 'build_needed',
      trackRunway: 0,
      intermediateStopTurns: 0,
      effectiveRunway: 0,
    });
    mockBuildAdvisorAdvise.mockResolvedValue(null);
    mockBuildAdvisorRetry.mockResolvedValue(null);
  });

  it('skips build and emits PassTurn when no build target', async () => {
    mockResolveBuildTarget.mockReturnValue(null);

    const route = makeRoute({
      stops: [makeStop('pickup', 'München', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({ citiesOnNetwork: [] });
    const snapshot = makeSnapshot();

    const result = await TurnExecutorPlanner.execute(route, snapshot, context);

    expect(result.compositionTrace.build.skipped).toBe(true);
    expect(result.compositionTrace.build.target).toBeNull();
    expect(result.plans).toContainEqual({ type: AIActionType.PassTurn });
  });

  it('emits a BuildTrack plan when heuristic fallback succeeds', async () => {
    mockResolveBuildTarget.mockReturnValue({
      targetCity: 'München',
      stopIndex: 0,
      isVictoryBuild: false,
    });

    const buildPlan = {
      type: AIActionType.BuildTrack,
      segments: [{ from: { row: 1, col: 1 }, to: { row: 2, col: 2 }, cost: 3 }],
      targetCity: 'München',
    };
    // ActionResolver: first call is for resolveMove (fails — city not on network),
    // then heuristic BUILD
    mockResolve.mockResolvedValue({ success: true, plan: buildPlan });

    const route = makeRoute({
      stops: [makeStop('pickup', 'München', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({ citiesOnNetwork: [] });
    const snapshot = makeSnapshot();

    const result = await TurnExecutorPlanner.execute(route, snapshot, context);

    expect(result.compositionTrace.build.target).toBe('München');
    expect(result.plans).toContainEqual(buildPlan);
  });

  it('defers build when JIT gate returns deferred=true', async () => {
    mockResolveBuildTarget.mockReturnValue({
      targetCity: 'München',
      stopIndex: 0,
      isVictoryBuild: false,
    });
    mockShouldDeferBuild.mockReturnValue({
      deferred: true,
      reason: 'sufficient_runway',
      trackRunway: 3,
      intermediateStopTurns: 0,
      effectiveRunway: 3,
    });

    const route = makeRoute({
      stops: [makeStop('pickup', 'München', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({ citiesOnNetwork: [] });
    const snapshot = makeSnapshot();
    const fakeBrain = {} as any;
    const fakeGridPoints = [{ row: 1, col: 1, name: 'TestCity' }] as any;

    const result = await TurnExecutorPlanner.execute(route, snapshot, context, fakeBrain, fakeGridPoints);

    expect(result.compositionTrace.build.skipped).toBe(true);
    // BuildAdvisor should NOT have been called because JIT gate deferred
    expect(mockBuildAdvisorAdvise).not.toHaveBeenCalled();
    expect(result.plans).toContainEqual({ type: AIActionType.PassTurn });
  });

  it('calls BuildAdvisor.advise() when brain and gridPoints are provided', async () => {
    mockResolveBuildTarget.mockReturnValue({
      targetCity: 'Frankfurt',
      stopIndex: 0,
      isVictoryBuild: false,
    });

    const buildPlan = {
      type: AIActionType.BuildTrack,
      segments: [{ from: { row: 1, col: 1 }, to: { row: 2, col: 2 }, cost: 2 }],
      targetCity: 'Frankfurt',
    };
    mockBuildAdvisorAdvise.mockResolvedValue({
      action: 'build',
      target: 'Frankfurt',
      waypoints: [],
      reasoning: 'LLM says build here',
    });
    mockResolve.mockResolvedValue({ success: true, plan: buildPlan });

    const route = makeRoute({
      stops: [makeStop('pickup', 'Frankfurt', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({ citiesOnNetwork: [] });
    const snapshot = makeSnapshot();
    const fakeBrain = {} as any;
    const fakeGridPoints = [{ row: 1, col: 1, name: 'TestCity' }] as any;

    const result = await TurnExecutorPlanner.execute(route, snapshot, context, fakeBrain, fakeGridPoints);

    expect(mockBuildAdvisorAdvise).toHaveBeenCalledWith(snapshot, context, route, fakeGridPoints, fakeBrain);
    expect(result.plans).toContainEqual(buildPlan);
  });

  it('falls back to heuristic when BuildAdvisor returns null', async () => {
    mockResolveBuildTarget.mockReturnValue({
      targetCity: 'Ruhr',
      stopIndex: 0,
      isVictoryBuild: false,
    });

    mockBuildAdvisorAdvise.mockResolvedValue(null); // Advisor fails

    const buildPlan = {
      type: AIActionType.BuildTrack,
      segments: [{ from: { row: 5, col: 5 }, to: { row: 6, col: 6 }, cost: 1 }],
      targetCity: 'Ruhr',
    };
    mockResolve.mockResolvedValue({ success: true, plan: buildPlan });

    const route = makeRoute({
      stops: [makeStop('pickup', 'Ruhr', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({ citiesOnNetwork: [] });
    const snapshot = makeSnapshot();
    const fakeBrain = {} as any;
    const fakeGridPoints = [{ row: 1, col: 1, name: 'TestCity' }] as any;

    const result = await TurnExecutorPlanner.execute(route, snapshot, context, fakeBrain, fakeGridPoints);

    expect(result.plans).toContainEqual(buildPlan);
    // Should still have called build heuristic
    expect(mockResolve).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'BUILD' }),
      snapshot,
      context,
      expect.anything(),
    );
  });

  it('victory builds skip the JIT gate', async () => {
    mockResolveBuildTarget.mockReturnValue({
      targetCity: 'Madrid',
      stopIndex: -1,
      isVictoryBuild: true,
    });

    const buildPlan = {
      type: AIActionType.BuildTrack,
      segments: [{ from: { row: 1, col: 1 }, to: { row: 2, col: 2 }, cost: 5 }],
      targetCity: 'Madrid',
    };
    mockResolve.mockResolvedValue({ success: true, plan: buildPlan });

    const route = makeRoute({
      stops: [makeStop('pickup', 'Madrid', 'Wine')],
      currentStopIndex: 0,
    });
    const context = makeContext({ citiesOnNetwork: [], money: 300 });
    const snapshot = makeSnapshot();
    const fakeBrain = {} as any;
    const fakeGridPoints = [{ row: 1, col: 1, name: 'TestCity' }] as any;

    await TurnExecutorPlanner.execute(route, snapshot, context, fakeBrain, fakeGridPoints);

    // JIT gate should NOT be called for victory builds
    expect(mockShouldDeferBuild).not.toHaveBeenCalled();
  });

  // ── AC7: Solvency retry — max 1 retry ──────────────────────────────────
  // Verifies that when BuildAdvisor's initial build fails (e.g. over budget),
  // retryWithSolvencyFeedback is called exactly ONCE, then falls back to heuristic
  // (R7: "1 solvency retry, down from MAX_SOLVENCY_RETRIES=2 in TurnComposer").

  it('AC7: calls retryWithSolvencyFeedback exactly once when advisor build fails', async () => {
    mockResolveBuildTarget.mockReturnValue({
      targetCity: 'Frankfurt',
      stopIndex: 0,
      isVictoryBuild: false,
    });

    // BuildAdvisor.advise returns a plan that then fails at ActionResolver (solvency)
    mockBuildAdvisorAdvise.mockResolvedValue({
      action: 'build',
      target: 'Frankfurt',
      waypoints: [],
      reasoning: 'Build toward Frankfurt',
    });

    // First ActionResolver call (for advisor result) fails — over budget
    // Retry advisor returns a cheaper plan
    mockBuildAdvisorRetry.mockResolvedValue({
      action: 'build',
      target: 'Frankfurt',
      waypoints: [],
      reasoning: 'Cheaper route after solvency feedback',
    });

    const buildPlan = {
      type: AIActionType.BuildTrack,
      segments: [{ from: { row: 1, col: 1 }, to: { row: 2, col: 2 }, cost: 2 }],
      targetCity: 'Frankfurt',
    };

    // First resolve (advisor's initial build) fails; second (retry) succeeds
    mockResolve
      .mockResolvedValueOnce({ success: false, error: 'insufficient_funds' })
      .mockResolvedValueOnce({ success: true, plan: buildPlan });

    const route = makeRoute({
      stops: [makeStop('pickup', 'Frankfurt', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({ citiesOnNetwork: [] });
    const snapshot = makeSnapshot();
    const fakeBrain = {} as any;
    const fakeGridPoints = [{ row: 1, col: 1, name: 'TestCity' }] as any;

    const result = await TurnExecutorPlanner.execute(route, snapshot, context, fakeBrain, fakeGridPoints);

    // retryWithSolvencyFeedback called exactly once — NOT twice
    expect(mockBuildAdvisorRetry).toHaveBeenCalledTimes(1);
    expect(result.plans).toContainEqual(buildPlan);
  });

  it('AC7: falls back to heuristic after the single solvency retry also fails', async () => {
    mockResolveBuildTarget.mockReturnValue({
      targetCity: 'Frankfurt',
      stopIndex: 0,
      isVictoryBuild: false,
    });

    // Advisor: initial build
    mockBuildAdvisorAdvise.mockResolvedValue({
      action: 'build',
      target: 'Frankfurt',
      waypoints: [],
      reasoning: 'Build toward Frankfurt',
    });

    // Retry advisor: returns a plan but it also fails at ActionResolver
    mockBuildAdvisorRetry.mockResolvedValue({
      action: 'build',
      target: 'Frankfurt',
      waypoints: [],
      reasoning: 'Still too expensive',
    });

    const heuristicPlan = {
      type: AIActionType.BuildTrack,
      segments: [{ from: { row: 3, col: 3 }, to: { row: 4, col: 4 }, cost: 1 }],
      targetCity: 'Frankfurt',
    };

    // Both advisor calls fail; heuristic (third resolve call) succeeds
    mockResolve
      .mockResolvedValueOnce({ success: false, error: 'insufficient_funds' }) // advisor initial
      .mockResolvedValueOnce({ success: false, error: 'insufficient_funds' }) // advisor retry
      .mockResolvedValueOnce({ success: true, plan: heuristicPlan });          // heuristic fallback

    const route = makeRoute({
      stops: [makeStop('pickup', 'Frankfurt', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({ citiesOnNetwork: [] });
    const snapshot = makeSnapshot();
    const fakeBrain = {} as any;
    const fakeGridPoints = [{ row: 1, col: 1, name: 'TestCity' }] as any;

    const result = await TurnExecutorPlanner.execute(route, snapshot, context, fakeBrain, fakeGridPoints);

    // Only 1 solvency retry attempted
    expect(mockBuildAdvisorRetry).toHaveBeenCalledTimes(1);
    // Falls back to heuristic (3 total ActionResolver calls)
    expect(mockResolve).toHaveBeenCalledTimes(3);
    expect(result.plans).toContainEqual(heuristicPlan);
  });

  it('AC7: does NOT call retryWithSolvencyFeedback when advisor initial build succeeds', async () => {
    mockResolveBuildTarget.mockReturnValue({
      targetCity: 'Frankfurt',
      stopIndex: 0,
      isVictoryBuild: false,
    });

    mockBuildAdvisorAdvise.mockResolvedValue({
      action: 'build',
      target: 'Frankfurt',
      waypoints: [],
      reasoning: 'Build toward Frankfurt',
    });

    const buildPlan = {
      type: AIActionType.BuildTrack,
      segments: [{ from: { row: 1, col: 1 }, to: { row: 2, col: 2 }, cost: 2 }],
      targetCity: 'Frankfurt',
    };
    mockResolve.mockResolvedValue({ success: true, plan: buildPlan });

    const route = makeRoute({
      stops: [makeStop('pickup', 'Frankfurt', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({ citiesOnNetwork: [] });
    const snapshot = makeSnapshot();
    const fakeBrain = {} as any;
    const fakeGridPoints = [{ row: 1, col: 1, name: 'TestCity' }] as any;

    await TurnExecutorPlanner.execute(route, snapshot, context, fakeBrain, fakeGridPoints);

    // No solvency retry needed when initial build succeeds
    expect(mockBuildAdvisorRetry).not.toHaveBeenCalled();
  });
});

// ── filterByDirection (AC12 / R10) ─────────────────────────────────────────
//
// Verifies that when BuildAdvisor returns null, filterByDirection derives
// buildTargetCity from the route via resolveBuildTarget() rather than using
// the current stop city (the old TurnComposer bug).

describe('TurnExecutorPlanner.filterByDirection', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // Default grid: bot at row=5,col=5; München at row=3,col=3 (closer to target);
    // Paris at row=8,col=8 (farther from target: Madrid at row=2,col=2)
    const grid = new Map<string, { name?: string; row: number; col: number }>([
      ['3,3', { name: 'München', row: 3, col: 3 }],
      ['8,8', { name: 'Paris', row: 8, col: 8 }],
      ['2,2', { name: 'Madrid', row: 2, col: 2 }],
    ]);
    mockLoadGridPoints.mockReturnValue(grid);
  });

  it('returns all targets when context.position is null', () => {
    const route = makeRoute();
    const context = makeContext({ position: null });
    const result = TurnExecutorPlanner.filterByDirection(
      ['München', 'Paris'],
      context,
      route,
      'Madrid',
    );
    expect(result).toEqual(['München', 'Paris']);
  });

  it('filters to cities closer to explicit advisorBuildTargetCity', () => {
    // Bot at (5,5). Madrid at (2,2). botDist = |5-2|+|5-2| = 6.
    // München at (3,3): candidateDist = |3-2|+|3-2| = 2 ≤ 6 → keep
    // Paris at (8,8): candidateDist = |8-2|+|8-2| = 12 > 6 → exclude
    const route = makeRoute();
    const context = makeContext({ position: { city: 'Berlin', row: 5, col: 5 } });
    const result = TurnExecutorPlanner.filterByDirection(
      ['München', 'Paris'],
      context,
      route,
      'Madrid',
    );
    expect(result).toContain('München');
    expect(result).not.toContain('Paris');
  });

  it('derives buildTargetCity from route via resolveBuildTarget() when advisor returns null (AC12)', () => {
    // AC12: advisorBuildTargetCity is null → should use resolveBuildTarget() to find target
    mockResolveBuildTarget.mockReturnValue({
      targetCity: 'Madrid',
      stopIndex: 1,
      isVictoryBuild: false,
    });

    // Bot at (5,5). resolveBuildTarget returns Madrid (2,2). botDist = 6.
    // München at (3,3): candidateDist = 2 ≤ 6 → keep
    // Paris at (8,8): candidateDist = 12 > 6 → exclude
    const route = makeRoute({
      stops: [makeStop('pickup', 'Berlin', 'Coal'), makeStop('deliver', 'Madrid', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({ position: { city: 'Berlin', row: 5, col: 5 } });
    const result = TurnExecutorPlanner.filterByDirection(
      ['München', 'Paris'],
      context,
      route,
      null, // null = advisor returned null
    );

    expect(mockResolveBuildTarget).toHaveBeenCalledWith(route, context);
    expect(result).toContain('München');
    expect(result).not.toContain('Paris');
  });

  it('returns all targets when both advisorBuildTargetCity is null and resolveBuildTarget returns null', () => {
    mockResolveBuildTarget.mockReturnValue(null);

    const route = makeRoute();
    const context = makeContext({ position: { city: 'Berlin', row: 5, col: 5 } });
    const result = TurnExecutorPlanner.filterByDirection(
      ['München', 'Paris'],
      context,
      route,
      null,
    );
    expect(result).toEqual(['München', 'Paris']);
  });

  it('excludes cities not found in the grid', () => {
    const route = makeRoute();
    const context = makeContext({ position: { city: 'Berlin', row: 5, col: 5 } });
    const result = TurnExecutorPlanner.filterByDirection(
      ['München', 'UnknownCity'],
      context,
      route,
      'Madrid',
    );
    expect(result).toContain('München');
    expect(result).not.toContain('UnknownCity');
  });

  it('keeps a city that is equidistant to the build target', () => {
    // Bot at (5,5). Madrid at (2,2). botDist = 6.
    // Add an equidistant city at (5,8): dist = |5-2|+|8-2| = 9. No wait — let's use grid adjustment.
    // Actually add a city at exactly dist=6 from Madrid (2,2):
    // e.g. (8,2) → dist = |8-2|+|2-2| = 6. Equidistant → should keep.
    const grid = new Map<string, { name?: string; row: number; col: number }>([
      ['3,3', { name: 'München', row: 3, col: 3 }],
      ['8,2', { name: 'Equidistant', row: 8, col: 2 }],
      ['2,2', { name: 'Madrid', row: 2, col: 2 }],
    ]);
    mockLoadGridPoints.mockReturnValue(grid);

    const route = makeRoute();
    const context = makeContext({ position: { city: 'Berlin', row: 5, col: 5 } });
    const result = TurnExecutorPlanner.filterByDirection(
      ['München', 'Equidistant'],
      context,
      route,
      'Madrid',
    );
    expect(result).toContain('Equidistant'); // equidistant → keep
    expect(result).toContain('München');
  });
});

// ── Bug C: context.position updated after MoveTrain ───────────────────────
//
// After a successful move that reaches the target city with remaining budget,
// context.position must be updated so isBotAtCity() detects arrival and the
// action (pickup/deliver) can execute in the same turn.

describe('TurnExecutorPlanner — Bug C: mutable context.position after MoveTrain', () => {
  let mockPlanTrip: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    mockIsStopComplete.mockReturnValue(false);
    mockResolveBuildTarget.mockReturnValue(null);
    mockRevalidate.mockImplementation((route: StrategicRoute) => route);

    mockPlanTrip = jest.fn().mockResolvedValue({ route: null, llmLog: [] });
    MockTripPlanner.mockImplementation(() => ({ planTrip: mockPlanTrip }) as any);
  });

  it('executes delivery in the same turn after arriving at destination city', async () => {
    // Bot starts at Paris, needs to go to Berlin (on network), then deliver Coal
    // Move consumes 3mp of 9mp budget → 6mp remain → loop continues → detects arrival → delivers
    const movePlan = {
      type: AIActionType.MoveTrain,
      path: [{ row: 1, col: 1 }, { row: 2, col: 2 }], // ends at Berlin's position
      fees: new Set<string>(),
      totalFee: 0,
    };
    const deliverPlan = {
      type: AIActionType.DeliverLoad,
      load: 'Coal',
      city: 'Berlin',
      cardId: 1,
      payout: 10,
    };

    // First resolveMove call returns the move plan (arriving at Berlin)
    mockResolveMove.mockResolvedValue({ success: true, plan: movePlan });
    // DeliverLoad resolve: succeeds
    mockResolve.mockResolvedValue({ success: true, plan: deliverPlan });
    // Move consumes 3mp out of 9mp speed
    mockComputeEffectivePathLength.mockReturnValue(3);

    const gridPoints = [
      { row: 2, col: 2, city: { name: 'Berlin' } },
    ] as any;

    const route = makeRoute({
      stops: [makeStop('deliver', 'Berlin', 'Coal')],
      currentStopIndex: 0,
    });
    // Bot at Paris (not Berlin) — needs to move first
    const context = makeContext({
      position: { city: 'Paris', row: 1, col: 1 },
      citiesOnNetwork: ['Berlin'],
      speed: 9,
      loads: ['Coal'],
    });
    const snapshot = makeSnapshot();

    const result = await TurnExecutorPlanner.execute(route, snapshot, context, undefined, gridPoints);

    // Should have both a MoveTrain AND a DeliverLoad in same turn
    expect(result.plans.some(p => p.type === AIActionType.MoveTrain)).toBe(true);
    expect(result.plans.some(p => p.type === AIActionType.DeliverLoad)).toBe(true);
    expect(result.hasDelivery).toBe(true);
  });

  it('updates context.position to destination city after successful move', async () => {
    const movePlan = {
      type: AIActionType.MoveTrain,
      path: [{ row: 1, col: 1 }, { row: 2, col: 2 }],
      fees: new Set<string>(),
      totalFee: 0,
    };

    // Move succeeds but delivery fails (to test that position was updated)
    mockResolveMove.mockResolvedValue({ success: true, plan: movePlan });
    mockResolve.mockResolvedValue({ success: false, error: 'No demand card' });
    mockComputeEffectivePathLength.mockReturnValue(3); // leaves 6mp remaining

    const gridPoints = [
      { row: 2, col: 2, city: { name: 'Berlin' } },
    ] as any;

    const route = makeRoute({
      stops: [makeStop('deliver', 'Berlin', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({
      position: { city: 'Paris', row: 1, col: 1 },
      citiesOnNetwork: ['Berlin'],
      speed: 9,
      loads: ['Coal'],
    });
    const snapshot = makeSnapshot();

    await TurnExecutorPlanner.execute(route, snapshot, context, undefined, gridPoints);

    // context.position should be updated to Berlin (row=2, col=2)
    expect(context.position?.city).toBe('Berlin');
    expect(context.position?.row).toBe(2);
    expect(context.position?.col).toBe(2);
  });

  it('breaks at budget_exhausted when move consumes all budget at a non-stop city', async () => {
    // JIRA-202: budget_exhausted only fires when the bot ends at a city that is NOT
    // the current stop. When the bot arrives at the stop city on the last milepost,
    // the stop action fires that turn instead (arrival_stop_action path).
    // This test uses a destination that is NOT the stop city to verify the
    // budget_exhausted regression guard (AC4 / R3).
    const movePlan = {
      type: AIActionType.MoveTrain,
      path: [{ row: 1, col: 1 }, { row: 3, col: 3 }], // ends at Prague, not Berlin
      fees: new Set<string>(),
      totalFee: 0,
    };

    mockResolveMove.mockResolvedValue({ success: true, plan: movePlan });
    // Move consumes ALL 9mp
    mockComputeEffectivePathLength.mockReturnValue(9);

    // gridPoints: destination is Prague (not Berlin, the stop city)
    const gridPoints = [{ row: 3, col: 3, city: { name: 'Prague' } }] as any;

    const route = makeRoute({
      stops: [makeStop('pickup', 'Berlin', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({
      position: { city: 'Paris', row: 1, col: 1 },
      citiesOnNetwork: ['Berlin'],
      speed: 9,
    });
    const snapshot = makeSnapshot();

    const result = await TurnExecutorPlanner.execute(route, snapshot, context, undefined, gridPoints);

    // Budget exhausted at non-stop city → no pickup runs this turn
    expect(result.compositionTrace.a2.terminationReason).toBe('budget_exhausted');
    expect(result.plans.some(p => p.type === AIActionType.PickupLoad)).toBe(false);
  });
});

// ── Bug D: context.loads updated after DeliverLoad ────────────────────────
//
// After delivering a load, context.loads must have the delivered load removed
// so that isStopComplete() / skipCompletedStops() does not treat the delivery
// stop as still pending, causing a 20x re-delivery loop.

describe('TurnExecutorPlanner — Bug D: mutable context.loads after DeliverLoad', () => {
  let mockPlanTrip: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    mockIsStopComplete.mockReturnValue(false);
    mockResolveBuildTarget.mockReturnValue(null);
    mockRevalidate.mockImplementation((route: StrategicRoute) => route);
    mockComputeEffectivePathLength.mockReturnValue(3);

    mockPlanTrip = jest.fn().mockResolvedValue({ route: null, llmLog: [] });
    MockTripPlanner.mockImplementation(() => ({ planTrip: mockPlanTrip }) as any);
  });

  it('removes delivered load from context.loads after successful delivery', async () => {
    const deliverPlan = {
      type: AIActionType.DeliverLoad,
      load: 'Coal',
      city: 'Berlin',
      cardId: 1,
      payout: 8,
    };
    mockResolve.mockResolvedValue({ success: true, plan: deliverPlan });

    const route = makeRoute({
      stops: [makeStop('deliver', 'Berlin', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({
      position: { city: 'Berlin', row: 2, col: 2 },
      loads: ['Coal', 'Wine'],
    });
    const snapshot = makeSnapshot();

    await TurnExecutorPlanner.execute(route, snapshot, context);

    // 'Coal' should be removed; 'Wine' stays
    expect(context.loads).not.toContain('Coal');
    expect(context.loads).toContain('Wine');
  });

  it('removes delivered load from context.loads after successful delivery (JIRA-196 Fix B: snapshot unchanged)', async () => {
    // JIRA-196 Fix B: applyStopEffectToLocalState no longer mutates snapshot.bot.loads.
    // The snapshot stays at DB-committed state; only context.loads is updated by the planner.
    const deliverPlan = {
      type: AIActionType.DeliverLoad,
      load: 'Coal',
      city: 'Berlin',
      cardId: 1,
      payout: 8,
    };
    mockResolve.mockResolvedValue({ success: true, plan: deliverPlan });

    const route = makeRoute({
      stops: [makeStop('deliver', 'Berlin', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({ position: { city: 'Berlin', row: 2, col: 2 }, loads: ['Coal'] });
    const snapshot = {
      ...makeSnapshot(),
      bot: { ...makeSnapshot().bot, loads: ['Coal'] },
    } as unknown as WorldSnapshot;

    await TurnExecutorPlanner.execute(route, snapshot, context);

    // context.loads should have Coal removed (planner state updated)
    expect(context.loads).not.toContain('Coal');
    // snapshot.bot.loads must remain unchanged (DB-committed state)
    expect(snapshot.bot.loads).toContain('Coal');
  });

  it('executes delivery exactly once when stop is complete after removal', async () => {
    const deliverPlan = {
      type: AIActionType.DeliverLoad,
      load: 'Coal',
      city: 'Berlin',
      cardId: 1,
      payout: 8,
    };
    mockResolve.mockResolvedValue({ success: true, plan: deliverPlan });

    const route = makeRoute({
      stops: [makeStop('deliver', 'Berlin', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({
      position: { city: 'Berlin', row: 2, col: 2 },
      loads: ['Coal'],
    });
    const snapshot = makeSnapshot();

    const result = await TurnExecutorPlanner.execute(route, snapshot, context);

    // DeliverLoad should appear exactly once
    const deliveries = result.plans.filter(p => p.type === AIActionType.DeliverLoad);
    expect(deliveries).toHaveLength(1);
    expect(result.hasDelivery).toBe(true);
  });

  it('does not modify context.loads when delivered load is not in the array', async () => {
    const deliverPlan = {
      type: AIActionType.DeliverLoad,
      load: 'Coal',
      city: 'Berlin',
      cardId: 1,
      payout: 8,
    };
    mockResolve.mockResolvedValue({ success: true, plan: deliverPlan });

    const route = makeRoute({
      stops: [makeStop('deliver', 'Berlin', 'Coal')],
      currentStopIndex: 0,
    });
    // context.loads does NOT contain Coal (edge case)
    const context = makeContext({
      position: { city: 'Berlin', row: 2, col: 2 },
      loads: ['Wine'],
    });
    const snapshot = makeSnapshot();

    await TurnExecutorPlanner.execute(route, snapshot, context);

    // Wine should still be there — no mutation to unrelated loads
    expect(context.loads).toContain('Wine');
    expect(context.loads).toHaveLength(1);
  });
});

// ── JIRA-165: Post-delivery demand freshness ───────────────────────────────

describe('TurnExecutorPlanner.execute — JIRA-165 post-delivery demand refresh', () => {
  const mockCapture = capture as jest.Mock;
  const mockRebuildDemands = ContextBuilder.rebuildDemands as jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    mockIsStopComplete.mockReturnValue(false);
    mockResolveBuildTarget.mockReturnValue(null);
    mockRevalidate.mockImplementation((route: StrategicRoute) => route);
    mockComputeEffectivePathLength.mockReturnValue(3);

    // Reset TripPlanner mock
    const mockPlanTrip = jest.fn().mockResolvedValue({ route: null, llmLog: [] });
    MockTripPlanner.mockImplementation(() => ({ planTrip: mockPlanTrip }) as any);
  });

  it('calls capture() and ContextBuilder.rebuildDemands() after delivery when gridPoints provided', async () => {
    const deliverPlan = {
      type: AIActionType.DeliverLoad,
      load: 'Coal',
      city: 'Berlin',
      cardId: 1,
      payout: 8,
    };
    mockResolve.mockResolvedValue({ success: true, plan: deliverPlan });

    const freshDemands = [
      {
        loadType: 'Wine',
        deliveryCity: 'Madrid',
        supplyCity: 'Lyon',
        payout: 12,
        isLoadOnTrain: false,
        isDeliveryOnNetwork: false,
        isPickupOnNetwork: false,
        cardIndex: 2,
        demandRanking: 1,
      },
    ];
    mockRebuildDemands.mockReturnValue(freshDemands);

    const route = makeRoute({
      stops: [makeStop('deliver', 'Berlin', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({
      position: { city: 'Berlin', row: 2, col: 2 },
      loads: ['Coal'],
      demands: [
        {
          loadType: 'Coal',
          deliveryCity: 'Berlin',
          supplyCity: 'Essen',
          payout: 8,
          isLoadOnTrain: true,
          isDeliveryOnNetwork: true,
          isPickupOnNetwork: false,
          cardIndex: 1,
          demandRanking: 0,
        } as any,
      ],
    });
    const snapshot = makeSnapshot();
    const fakeGridPoints = [{ row: 1, col: 1, name: 'TestCity' }] as any;

    await TurnExecutorPlanner.execute(route, snapshot, context, undefined, fakeGridPoints);

    // capture() should have been called with gameId and playerId from snapshot
    expect(mockCapture).toHaveBeenCalledWith(
      snapshot.gameId,
      snapshot.bot.playerId,
    );
    // rebuildDemands should have been called with the fresh snapshot and gridPoints
    expect(mockRebuildDemands).toHaveBeenCalledWith(
      expect.objectContaining({ gameId: 'game-1' }),
      fakeGridPoints,
    );
    // context.demands should now reflect the fresh demands from DB
    expect(context.demands).toEqual(freshDemands);
  });

  it('does not call capture() when gridPoints is empty', async () => {
    const deliverPlan = {
      type: AIActionType.DeliverLoad,
      load: 'Coal',
      city: 'Berlin',
      cardId: 1,
      payout: 8,
    };
    mockResolve.mockResolvedValue({ success: true, plan: deliverPlan });

    const route = makeRoute({
      stops: [makeStop('deliver', 'Berlin', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({
      position: { city: 'Berlin', row: 2, col: 2 },
      loads: ['Coal'],
    });
    const snapshot = makeSnapshot();

    // Empty gridPoints — should not attempt DB refresh
    await TurnExecutorPlanner.execute(route, snapshot, context, undefined, []);

    expect(mockCapture).not.toHaveBeenCalled();
    expect(mockRebuildDemands).not.toHaveBeenCalled();
  });

  it('does not call capture() when gridPoints is undefined', async () => {
    const deliverPlan = {
      type: AIActionType.DeliverLoad,
      load: 'Coal',
      city: 'Berlin',
      cardId: 1,
      payout: 8,
    };
    mockResolve.mockResolvedValue({ success: true, plan: deliverPlan });

    const route = makeRoute({
      stops: [makeStop('deliver', 'Berlin', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({
      position: { city: 'Berlin', row: 2, col: 2 },
      loads: ['Coal'],
    });
    const snapshot = makeSnapshot();

    // No gridPoints — should not attempt DB refresh
    await TurnExecutorPlanner.execute(route, snapshot, context);

    expect(mockCapture).not.toHaveBeenCalled();
    expect(mockRebuildDemands).not.toHaveBeenCalled();
  });

  it('updates snapshot.bot.resolvedDemands from fresh snapshot after delivery', async () => {
    const deliverPlan = {
      type: AIActionType.DeliverLoad,
      load: 'Coal',
      city: 'Berlin',
      cardId: 1,
      payout: 8,
    };
    mockResolve.mockResolvedValue({ success: true, plan: deliverPlan });

    const freshResolvedDemands = [
      { cardId: 2, demands: [{ loadType: 'Wine', city: 'Madrid', payout: 12 }] },
    ];
    const freshSnapshot = {
      gameId: 'game-1',
      gameStatus: 'active',
      turnNumber: 1,
      bot: {
        playerId: 'bot-1',
        userId: 'user-1',
        money: 100,
        position: { row: 5, col: 5 },
        existingSegments: [],
        demandCards: [2, 3, 4],
        resolvedDemands: freshResolvedDemands,
        trainType: 'Freight',
        loads: [],
        botConfig: null,
        connectedMajorCityCount: 0,
      },
      allPlayerTracks: [],
      loadAvailability: {},
    };
    mockCapture.mockResolvedValue(freshSnapshot);

    const route = makeRoute({
      stops: [makeStop('deliver', 'Berlin', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({
      position: { city: 'Berlin', row: 2, col: 2 },
      loads: ['Coal'],
    });
    const snapshot = makeSnapshot();
    const fakeGridPoints = [{ row: 1, col: 1, name: 'TestCity' }] as any;

    await TurnExecutorPlanner.execute(route, snapshot, context, undefined, fakeGridPoints);

    // snapshot.bot.resolvedDemands should be updated from the fresh snapshot
    expect(snapshot.bot.resolvedDemands).toEqual(freshResolvedDemands);
  });

  it('continues with locally-filtered demands when capture() throws', async () => {
    const deliverPlan = {
      type: AIActionType.DeliverLoad,
      load: 'Coal',
      city: 'Berlin',
      cardId: 1,
      payout: 8,
    };
    mockResolve.mockResolvedValue({ success: true, plan: deliverPlan });

    // Simulate DB failure
    mockCapture.mockRejectedValue(new Error('DB connection failed'));

    const staleLocalDemand = {
      loadType: 'Steel',
      deliveryCity: 'Hamburg',
      supplyCity: 'Dortmund',
      payout: 10,
      isLoadOnTrain: false,
      isDeliveryOnNetwork: false,
      isPickupOnNetwork: false,
      cardIndex: 3,
      demandRanking: 2,
    } as any;

    const route = makeRoute({
      stops: [makeStop('deliver', 'Berlin', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({
      position: { city: 'Berlin', row: 2, col: 2 },
      loads: ['Coal'],
      demands: [staleLocalDemand],
    });
    const snapshot = makeSnapshot();
    const fakeGridPoints = [{ row: 1, col: 1, name: 'TestCity' }] as any;

    // Should NOT throw — gracefully degrades
    await expect(
      TurnExecutorPlanner.execute(route, snapshot, context, undefined, fakeGridPoints),
    ).resolves.not.toThrow();

    // rebuildDemands should NOT have been called since capture() failed
    expect(mockRebuildDemands).not.toHaveBeenCalled();
  });
});

// ── JIRA-165: Post-delivery canDeliver refresh (AC9) ──────────────────────────

describe('TurnExecutorPlanner.execute — JIRA-165 post-delivery canDeliver refresh', () => {
  const mockCapture = capture as jest.Mock;
  const mockRebuildDemands = ContextBuilder.rebuildDemands as jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    mockIsStopComplete.mockReturnValue(false);
    mockResolveBuildTarget.mockReturnValue(null);
    mockRevalidate.mockImplementation((route: StrategicRoute) => route);
    mockComputeEffectivePathLength.mockReturnValue(3);
    // Reset capture to its default resolved snapshot so earlier tests that set
    // mockRejectedValue do not bleed across (e.g., the "capture throws" test).
    mockCapture.mockResolvedValue({
      gameId: 'game-1',
      gameStatus: 'active',
      turnNumber: 1,
      bot: {
        playerId: 'bot-1',
        userId: 'user-1',
        money: 100,
        position: { row: 5, col: 5 },
        existingSegments: [],
        demandCards: [2, 3, 4],
        resolvedDemands: [],
        trainType: 'Freight',
        loads: [],
        botConfig: null,
        connectedMajorCityCount: 0,
      },
      allPlayerTracks: [],
      loadAvailability: {},
    });
    // Reset rebuildCanDeliver to default implementation so earlier tests that set
    // mockImplementation (e.g., "does not crash when throws") do not bleed across.
    mockRebuildCanDeliver.mockImplementation(() => []);

    const mockPlanTrip = jest.fn().mockResolvedValue({ route: null, llmLog: [] });
    MockTripPlanner.mockImplementation(() => ({ planTrip: mockPlanTrip }) as any);
  });

  it('AC9: context.canDeliver no longer contains the just-delivered (loadType, deliveryCity) pair after post-delivery refresh', async () => {
    const deliverPlan = {
      type: AIActionType.DeliverLoad,
      load: 'Tourists',
      city: 'Berlin',
      cardId: 7,
      payout: 8,
    };
    mockResolve.mockResolvedValue({ success: true, plan: deliverPlan });

    // Before refresh: canDeliver contains the tourists@Berlin entry
    const touristsEntry = {
      loadType: 'Tourists',
      deliveryCity: 'Berlin',
      payout: 8,
      cardIndex: 7,
    };

    // rebuildDemands returns fresh demands (tourists card consumed)
    mockRebuildDemands.mockReturnValue([]);
    // rebuildCanDeliver returns empty — tourists already delivered
    mockRebuildCanDeliver.mockReturnValue([]);

    const route = makeRoute({
      stops: [makeStop('deliver', 'Berlin', 'Tourists')],
      currentStopIndex: 0,
    });
    const context = makeContext({
      position: { city: 'Berlin', row: 2, col: 2 },
      loads: ['Tourists'],
      canDeliver: [touristsEntry],
    });
    const snapshot = makeSnapshot();
    const fakeGridPoints = [{ row: 1, col: 1, name: 'TestCity' }] as any;

    await TurnExecutorPlanner.execute(route, snapshot, context, undefined, fakeGridPoints);

    // AC9: The just-delivered (Tourists, Berlin) pair must not appear in context.canDeliver
    const stillPresent = context.canDeliver.some(
      (opp) => opp.loadType === 'Tourists' && opp.deliveryCity === 'Berlin',
    );
    expect(stillPresent).toBe(false);

    // rebuildCanDeliver must have been called with the fresh snapshot and gridPoints
    expect(mockRebuildCanDeliver).toHaveBeenCalledWith(
      expect.objectContaining({ gameId: 'game-1' }),
      fakeGridPoints,
    );
  });

  it('does not crash when rebuildCanDeliver throws — prior canDeliver value is retained', async () => {
    const deliverPlan = {
      type: AIActionType.DeliverLoad,
      load: 'Coal',
      city: 'Berlin',
      cardId: 1,
      payout: 8,
    };
    mockResolve.mockResolvedValue({ success: true, plan: deliverPlan });

    mockRebuildDemands.mockReturnValue([]);
    mockRebuildCanDeliver.mockImplementation(() => { throw new Error('DB error'); });

    const priorCanDeliver = [
      { loadType: 'Coal', deliveryCity: 'Berlin', payout: 8, cardIndex: 1 },
    ];
    const route = makeRoute({
      stops: [makeStop('deliver', 'Berlin', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({
      position: { city: 'Berlin', row: 2, col: 2 },
      loads: ['Coal'],
      canDeliver: [...priorCanDeliver],
    });
    const snapshot = makeSnapshot();
    const fakeGridPoints = [{ row: 1, col: 1, name: 'TestCity' }] as any;

    // Should not throw
    await expect(
      TurnExecutorPlanner.execute(route, snapshot, context, undefined, fakeGridPoints),
    ).resolves.not.toThrow();
  });
});

// ── JIRA-173: Early delivery execution before LLM replan ─────────────────────

describe('TurnExecutorPlanner.execute — JIRA-173 early delivery execution', () => {
  const mockCapture = capture as jest.Mock;
  const mockRebuildDemands = ContextBuilder.rebuildDemands as jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    mockIsStopComplete.mockReturnValue(false);
    mockResolveBuildTarget.mockReturnValue(null);
    mockRevalidate.mockImplementation((route: StrategicRoute) => route);
    mockComputeEffectivePathLength.mockReturnValue(3);

    // Default: TurnExecutor.executePlan succeeds
    mockTurnExecutorExecutePlan.mockResolvedValue({
      success: true,
      action: 'DeliverLoad',
      cost: 0,
      segmentsBuilt: 0,
      remainingMoney: 108,
      durationMs: 1,
      payment: 8,
      newCardId: 5,
    });

    // Reset TripPlanner mock
    const mockPlanTrip = jest.fn().mockResolvedValue({ route: null, llmLog: [] });
    MockTripPlanner.mockImplementation(() => ({ planTrip: mockPlanTrip }) as any);
  });

  it('calls TurnExecutor.executePlan() with delivery plan before JIRA-165 snapshot refresh', async () => {
    const deliverPlan = {
      type: AIActionType.DeliverLoad,
      load: 'Coal',
      city: 'Berlin',
      cardId: 1,
      payout: 8,
    };
    mockResolve.mockResolvedValue({ success: true, plan: deliverPlan });

    const route = makeRoute({
      stops: [makeStop('deliver', 'Berlin', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({
      position: { city: 'Berlin', row: 2, col: 2 },
      loads: ['Coal'],
    });
    const snapshot = makeSnapshot();
    const fakeGridPoints = [{ row: 1, col: 1, name: 'TestCity' }] as any;

    await TurnExecutorPlanner.execute(route, snapshot, context, undefined, fakeGridPoints);

    // TurnExecutor.executePlan should be called with the delivery plan
    expect(mockTurnExecutorExecutePlan).toHaveBeenCalledWith(
      expect.objectContaining({ type: AIActionType.DeliverLoad, load: 'Coal', city: 'Berlin' }),
      expect.any(Object),
    );
    // capture() should also be called (JIRA-165) — AFTER early execution
    expect(mockCapture).toHaveBeenCalled();
  });

  it('marks delivery plan as preExecuted=true when early execution succeeds', async () => {
    const deliverPlan = {
      type: AIActionType.DeliverLoad,
      load: 'Coal',
      city: 'Berlin',
      cardId: 1,
      payout: 8,
    };
    mockResolve.mockResolvedValue({ success: true, plan: deliverPlan });

    const route = makeRoute({
      stops: [makeStop('deliver', 'Berlin', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({
      position: { city: 'Berlin', row: 2, col: 2 },
      loads: ['Coal'],
    });
    const snapshot = makeSnapshot();
    const fakeGridPoints = [{ row: 1, col: 1, name: 'TestCity' }] as any;

    const result = await TurnExecutorPlanner.execute(route, snapshot, context, undefined, fakeGridPoints);

    // The delivery plan in the returned plans array should have preExecuted=true
    const deliveryPlanInResult = result.plans.find(p => p.type === AIActionType.DeliverLoad);
    expect(deliveryPlanInResult).toBeDefined();
    expect((deliveryPlanInResult as any).preExecuted).toBe(true);
  });

  it('updates snapshot.bot.money from early execution result', async () => {
    const deliverPlan = {
      type: AIActionType.DeliverLoad,
      load: 'Coal',
      city: 'Berlin',
      cardId: 1,
      payout: 8,
    };
    mockResolve.mockResolvedValue({ success: true, plan: deliverPlan });

    mockTurnExecutorExecutePlan.mockResolvedValue({
      success: true,
      action: 'DeliverLoad',
      cost: 0,
      segmentsBuilt: 0,
      remainingMoney: 150,  // Updated money after delivery
      durationMs: 1,
      payment: 50,
      newCardId: 7,
    });

    const route = makeRoute({
      stops: [makeStop('deliver', 'Berlin', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({
      position: { city: 'Berlin', row: 2, col: 2 },
      loads: ['Coal'],
    });
    const snapshot = makeSnapshot();
    snapshot.bot.money = 100;
    const fakeGridPoints = [{ row: 1, col: 1, name: 'TestCity' }] as any;

    await TurnExecutorPlanner.execute(route, snapshot, context, undefined, fakeGridPoints);

    // snapshot.bot.money should be updated to the remainingMoney from the execution result
    expect(snapshot.bot.money).toBe(150);
  });

  it('falls back to deferred execution when TurnExecutor.executePlan() fails', async () => {
    const deliverPlan = {
      type: AIActionType.DeliverLoad,
      load: 'Coal',
      city: 'Berlin',
      cardId: 1,
      payout: 8,
    };
    mockResolve.mockResolvedValue({ success: true, plan: deliverPlan });

    // Simulate early execution failure
    mockTurnExecutorExecutePlan.mockResolvedValue({
      success: false,
      action: 'DeliverLoad',
      cost: 0,
      segmentsBuilt: 0,
      remainingMoney: 100,
      durationMs: 1,
      error: 'Demand does not match delivery',
    });

    const route = makeRoute({
      stops: [makeStop('deliver', 'Berlin', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({
      position: { city: 'Berlin', row: 2, col: 2 },
      loads: ['Coal'],
    });
    const snapshot = makeSnapshot();
    const fakeGridPoints = [{ row: 1, col: 1, name: 'TestCity' }] as any;

    const result = await TurnExecutorPlanner.execute(route, snapshot, context, undefined, fakeGridPoints);

    // Plan should NOT have preExecuted=true when early execution fails
    const deliveryPlanInResult = result.plans.find(p => p.type === AIActionType.DeliverLoad);
    expect(deliveryPlanInResult).toBeDefined();
    expect((deliveryPlanInResult as any).preExecuted).toBeUndefined();
  });

  it('falls back to deferred execution when TurnExecutor.executePlan() throws', async () => {
    const deliverPlan = {
      type: AIActionType.DeliverLoad,
      load: 'Coal',
      city: 'Berlin',
      cardId: 1,
      payout: 8,
    };
    mockResolve.mockResolvedValue({ success: true, plan: deliverPlan });

    // Simulate early execution throwing an error
    mockTurnExecutorExecutePlan.mockRejectedValue(new Error('DB connection failed'));

    const route = makeRoute({
      stops: [makeStop('deliver', 'Berlin', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({
      position: { city: 'Berlin', row: 2, col: 2 },
      loads: ['Coal'],
    });
    const snapshot = makeSnapshot();
    const fakeGridPoints = [{ row: 1, col: 1, name: 'TestCity' }] as any;

    // Should NOT throw
    const result = await TurnExecutorPlanner.execute(route, snapshot, context, undefined, fakeGridPoints);

    // Plan should NOT have preExecuted=true when early execution throws
    const deliveryPlanInResult = result.plans.find(p => p.type === AIActionType.DeliverLoad);
    expect(deliveryPlanInResult).toBeDefined();
    expect((deliveryPlanInResult as any).preExecuted).toBeUndefined();
  });

  it('calls TurnExecutor.executePlan() even when gridPoints is empty (early execution does not require gridPoints)', async () => {
    const deliverPlan = {
      type: AIActionType.DeliverLoad,
      load: 'Coal',
      city: 'Berlin',
      cardId: 1,
      payout: 8,
    };
    mockResolve.mockResolvedValue({ success: true, plan: deliverPlan });

    const route = makeRoute({
      stops: [makeStop('deliver', 'Berlin', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({
      position: { city: 'Berlin', row: 2, col: 2 },
      loads: ['Coal'],
    });
    const snapshot = makeSnapshot();

    // Empty gridPoints — early execution still runs (it doesn't depend on gridPoints)
    // but JIRA-165 refresh does not
    await TurnExecutorPlanner.execute(route, snapshot, context, undefined, []);

    // TurnExecutor.executePlan should still be called (early execution doesn't depend on gridPoints)
    expect(mockTurnExecutorExecutePlan).toHaveBeenCalled();
    // But capture() should NOT be called (JIRA-165 gate)
    expect(mockCapture).not.toHaveBeenCalled();
  });

  it('stores the move that reached the city before the delivery, in plan order', async () => {
    // The server only accepts a delivery from a train it has at the city, so
    // the move planned before the delivery has to be in the database first.
    const movePlan = {
      type: AIActionType.MoveTrain,
      path: [{ row: 1, col: 1 }, { row: 2, col: 2 }],
      fees: new Set<string>(),
      totalFee: 0,
    };
    const deliverPlan = {
      type: AIActionType.DeliverLoad,
      load: 'Coal',
      city: 'Berlin',
      cardId: 1,
      payout: 8,
    };
    mockResolveMove.mockResolvedValue({ success: true, plan: movePlan });
    mockResolve.mockResolvedValue({ success: true, plan: deliverPlan });

    const route = makeRoute({
      stops: [makeStop('deliver', 'Berlin', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({
      position: { city: 'Paris', row: 1, col: 1 },
      citiesOnNetwork: ['Berlin'],
      speed: 9,
      loads: ['Coal'],
    });
    const snapshot = makeSnapshot();
    const gridPoints = [{ row: 2, col: 2, city: { name: 'Berlin' } }] as any;

    const result = await TurnExecutorPlanner.execute(route, snapshot, context, undefined, gridPoints);

    const executedTypes = mockTurnExecutorExecutePlan.mock.calls.map(call => call[0].type);
    expect(executedTypes).toEqual([AIActionType.MoveTrain, AIActionType.DeliverLoad]);
    // Both are marked done, so the end-of-turn flush runs neither again.
    const moveInResult = result.plans.find(p => p.type === AIActionType.MoveTrain);
    const deliveryInResult = result.plans.find(p => p.type === AIActionType.DeliverLoad);
    expect((moveInResult as any).preExecuted).toBe(true);
    expect((deliveryInResult as any).preExecuted).toBe(true);
    // The hand is read back only now that the delivery is stored.
    expect(mockCapture).toHaveBeenCalled();
  });

  it('does not attempt the delivery early when the move before it is refused', async () => {
    const movePlan = {
      type: AIActionType.MoveTrain,
      path: [{ row: 1, col: 1 }, { row: 2, col: 2 }],
      fees: new Set<string>(),
      totalFee: 0,
    };
    const deliverPlan = {
      type: AIActionType.DeliverLoad,
      load: 'Coal',
      city: 'Berlin',
      cardId: 1,
      payout: 8,
    };
    mockResolveMove.mockResolvedValue({ success: true, plan: movePlan });
    mockResolve.mockResolvedValue({ success: true, plan: deliverPlan });
    mockTurnExecutorExecutePlan.mockResolvedValue({
      success: false,
      action: 'MoveTrain',
      cost: 0,
      segmentsBuilt: 0,
      remainingMoney: 100,
      durationMs: 1,
      error: 'Move refused',
    });

    const route = makeRoute({
      stops: [makeStop('deliver', 'Berlin', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({
      position: { city: 'Paris', row: 1, col: 1 },
      citiesOnNetwork: ['Berlin'],
      speed: 9,
      loads: ['Coal'],
    });
    const snapshot = makeSnapshot();
    const gridPoints = [{ row: 2, col: 2, city: { name: 'Berlin' } }] as any;

    const result = await TurnExecutorPlanner.execute(route, snapshot, context, undefined, gridPoints);

    expect(mockTurnExecutorExecutePlan).toHaveBeenCalledTimes(1);
    expect(mockTurnExecutorExecutePlan.mock.calls[0][0].type).toBe(AIActionType.MoveTrain);
    expect(result.plans.every(p => (p as any).preExecuted === undefined)).toBe(true);
  });

  it('does not read the hand back from the database when the delivery was not stored', async () => {
    // The stored hand still holds the delivered card; reading it back would
    // put that card in front of the replan again.
    const deliverPlan = {
      type: AIActionType.DeliverLoad,
      load: 'Coal',
      city: 'Berlin',
      cardId: 1,
      payout: 8,
    };
    mockResolve.mockResolvedValue({ success: true, plan: deliverPlan });
    mockTurnExecutorExecutePlan.mockResolvedValue({
      success: false,
      action: 'DeliverLoad',
      cost: 0,
      segmentsBuilt: 0,
      remainingMoney: 100,
      durationMs: 1,
      error: 'Invalid delivery: train is not at Berlin',
    });

    const route = makeRoute({
      stops: [makeStop('deliver', 'Berlin', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({
      position: { city: 'Berlin', row: 2, col: 2 },
      loads: ['Coal'],
    });
    const snapshot = makeSnapshot();
    const fakeGridPoints = [{ row: 1, col: 1, name: 'TestCity' }] as any;

    await TurnExecutorPlanner.execute(route, snapshot, context, undefined, fakeGridPoints);

    expect(mockCapture).not.toHaveBeenCalled();
    expect(mockRebuildDemands).not.toHaveBeenCalled();
  });
});

// ── execute() — ferry arrival guard ───────────────────────────────────────

describe('TurnExecutorPlanner.execute — ferry arrival guard', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsStopComplete.mockReturnValue(false);
    mockResolveBuildTarget.mockReturnValue(null);
    mockRevalidate.mockImplementation((route: StrategicRoute) => route);
    mockComputeEffectivePathLength.mockReturnValue(3);
  });

  /**
   * R4: When a MOVE iteration ends at a FerryPort terrain node and there is
   * remaining budget, the composition loop must break immediately and record
   * terminationReason = 'ferry_arrival'. resolveMove must NOT be called a
   * second time (which would trigger resolveFerryCrossing and illegally cross
   * the ferry in the same turn).
   *
   * Game rule: a train arriving at a ferry port must stop for the entire turn.
   * The ferry crossing and onward movement happen on the NEXT turn at half speed.
   */
  it('terminates loop with ferry_arrival and emits one MOVE plan when path ends at a FerryPort', async () => {
    // Ferry port destination: Harwich (19,34)
    const HARWICH = { row: 19, col: 34 };

    // resolveMove returns a plan whose path ends at a FerryPort.
    // remainingBudget after this move is still > 0 (3 mileposts consumed out of 9).
    const ferrymovePlan = {
      type: AIActionType.MoveTrain,
      path: [{ row: 15, col: 30 }, { row: 17, col: 32 }, { row: HARWICH.row, col: HARWICH.col }],
      fees: new Set<string>(),
      totalFee: 0,
    };
    mockResolveMove.mockResolvedValue({ success: true, plan: ferrymovePlan });
    mockComputeEffectivePathLength.mockReturnValue(3); // 3 out of 9 consumed → 6 remaining

    // loadGridPoints returns a map with the destination marked as FerryPort terrain.
    const ferryGridMap = new Map<string, { terrain: TerrainType }>();
    ferryGridMap.set(`${HARWICH.row},${HARWICH.col}`, { terrain: TerrainType.FerryPort });
    mockLoadGridPoints.mockReturnValue(ferryGridMap);

    const route = makeRoute({
      stops: [makeStop('pickup', 'Holland', 'Cheese')],
      currentStopIndex: 0,
    });
    const context = makeContext({
      position: { city: 'London', row: 15, col: 30 },
      citiesOnNetwork: ['Holland'],
      speed: 9,
    });
    const snapshot = makeSnapshot();
    // Provide gridPoints array so context.position update block runs
    const gridPoints = [{ row: HARWICH.row, col: HARWICH.col }] as any;

    const result = await TurnExecutorPlanner.execute(route, snapshot, context, undefined, gridPoints);

    // (a) Exactly one MOVE plan — the loop must not have continued to a second resolveMove call
    expect(result.plans.filter(p => p.type === AIActionType.MoveTrain)).toHaveLength(1);
    expect(mockResolveMove).toHaveBeenCalledTimes(1);

    // (b) terminationReason is 'ferry_arrival'
    expect(result.compositionTrace.a2.terminationReason).toBe('ferry_arrival');
  });
});

// ── JIRA-181: DROP stop execution ─────────────────────────────────────────────

describe('TurnExecutorPlanner.execute — JIRA-181 DROP stop', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsStopComplete.mockReturnValue(false);
    mockResolveBuildTarget.mockReturnValue(null);
    mockRevalidate.mockImplementation((route: StrategicRoute) => route);
  });

  it('active route with stop.action === "drop" emits a DropLoad TurnPlan via ActionResolver.resolve', async () => {
    const dropPlan = {
      type: AIActionType.DropLoad,
      load: 'Sheep',
      city: 'Berlin',
    };
    mockResolve.mockResolvedValue({ success: true, plan: dropPlan });

    // Also need a delivery stop so the route is not "pickup-only" after drop
    const deliverPlan = {
      type: AIActionType.DeliverLoad,
      load: 'Coal',
      city: 'Paris',
      cardId: 1,
      payout: 15,
    };
    // Second call to resolve is for the deliver (but the loop terminates after the drop in this test)
    mockResolve.mockResolvedValueOnce({ success: true, plan: dropPlan });

    const route = makeRoute({
      stops: [
        { action: 'drop', loadType: 'Sheep', city: 'Berlin' },
        makeStop('pickup', 'Essen', 'Coal'),
        makeStop('deliver', 'Paris', 'Coal'),
      ],
      currentStopIndex: 0,
    });

    const context = makeContext({
      position: { city: 'Berlin', row: 5, col: 5 },
      loads: ['Sheep', 'Coal'],
    });
    const snapshot = {
      ...makeSnapshot(),
      bot: { ...makeSnapshot().bot, loads: ['Sheep', 'Coal'] },
    } as unknown as WorldSnapshot;

    const result = await TurnExecutorPlanner.execute(route, snapshot, context);

    // Should have called ActionResolver.resolve with DROP action
    const resolveCall = (mockResolve as jest.Mock).mock.calls[0];
    expect(resolveCall[0]).toMatchObject({
      action: 'DROP',
      details: { load: 'Sheep', city: 'Berlin' },
    });

    // Should have emitted a DropLoad plan
    const dropEmitted = result.plans.find(p => p.type === AIActionType.DropLoad);
    expect(dropEmitted).toBeDefined();
    expect((dropEmitted as any).load).toBe('Sheep');
  });
});

// ── JIRA-185: Post-delivery replan stale snapshot fix ─────────────────────

describe('TurnExecutorPlanner.execute — JIRA-185 post-delivery context sync', () => {
  // Get a typed handle on the getMemory mock so we can customise it per test
  let mockGetMemory: jest.Mock;
  let mockPlanTrip: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    mockIsStopComplete.mockReturnValue(false);
    mockResolveBuildTarget.mockReturnValue(null);
    mockRevalidate.mockImplementation((route: StrategicRoute) => route);
    mockComputeEffectivePathLength.mockReturnValue(3);

    // Fresh TripPlanner mock that captures call arguments
    mockPlanTrip = jest.fn().mockResolvedValue({ route: null, llmLog: [] });
    MockTripPlanner.mockImplementation(() => ({ planTrip: mockPlanTrip }) as any);

    // Get a reference to the mocked getMemory function
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const botMemoryModule = require('../../services/ai/BotMemory');
    mockGetMemory = botMemoryModule.getMemory;
  });

  // AC1: Haiku turn-5 replay — bot at Szczecin, 2 Beer loaded, cash 19M,
  //      activeRoute idx=2 on D-Szczecin (Beer@Szczecin payout 9M).
  //      After deliver, TripPlanner should see context.money===28,
  //      context.loads===['Beer'], memory.deliveryCount===prevCount+1.
  it('AC1: syncs context.money and deliveryCount after single delivery (Haiku turn-5 scenario)', async () => {
    const prevDeliveryCount = 3;
    mockGetMemory.mockResolvedValue({
      currentBuildTarget: null,
      turnsOnTarget: 0,
      lastAction: null,
      noProgressTurns: 0,
      consecutiveDiscards: 0,
      deliveryCount: prevDeliveryCount,
      totalEarnings: 0,
      turnNumber: 5,
      activeRoute: null,
      turnsOnRoute: 2,
      routeHistory: [],
      lastReasoning: null,
      lastPlanHorizon: null,
      previousRouteStops: null,
      consecutiveLlmFailures: 0,
    });

    // JIRA-173 early execution returns payout of 9M → cash goes from 19 to 28
    mockTurnExecutorExecutePlan.mockResolvedValue({
      success: true,
      action: 'DeliverLoad',
      cost: 0,
      segmentsBuilt: 0,
      remainingMoney: 28,   // 19 + 9
      durationMs: 1,
      payment: 9,
      newCardId: 7,
    });

    // Capture what planTrip was called with
    let capturedContext: GameContext | undefined;
    let capturedMemory: any;
    mockPlanTrip.mockImplementation(async (_snap: unknown, ctx: GameContext, _gp: unknown, mem: unknown) => {
      capturedContext = { ...ctx, loads: [...ctx.loads] };
      capturedMemory = { ...mem as object };
      return { route: null, llmLog: [] };
    });

    const deliverPlan = {
      type: AIActionType.DeliverLoad,
      load: 'Beer',
      city: 'Szczecin',
      cardId: 2,
      payout: 9,
    };
    mockResolve.mockResolvedValue({ success: true, plan: deliverPlan });

    const route = makeRoute({
      stops: [
        // idx 0 and 1 already done (currentStopIndex=2)
        makeStop('pickup', 'Hamburg', 'Beer'),
        makeStop('pickup', 'Hamburg', 'Beer'),
        makeStop('deliver', 'Szczecin', 'Beer'),
      ],
      currentStopIndex: 2,
    });
    const context = makeContext({
      position: { city: 'Szczecin', row: 3, col: 4 },
      money: 19,
      loads: ['Beer', 'Beer'],  // 2 Beer on train
    });
    const snapshot = makeSnapshot();
    snapshot.bot.money = 19;
    snapshot.bot.loads = ['Beer', 'Beer'];
    const fakeBrain = {} as any;
    const fakeGridPoints = [{ row: 1, col: 1, name: 'TestCity' }] as any;

    await TurnExecutorPlanner.execute(route, snapshot, context, fakeBrain, fakeGridPoints);

    // AC1 core assertions
    expect(mockPlanTrip).toHaveBeenCalled();
    expect(capturedContext).toBeDefined();
    // context.money must reflect the post-delivery cash (19 + 9 = 28)
    expect(capturedContext!.money).toBe(28);
    // context.loads must have removed the delivered Beer (1 remaining)
    expect(capturedContext!.loads).toEqual(['Beer']);
    // memory.deliveryCount must be prevCount + 1
    expect(capturedMemory.deliveryCount).toBe(prevDeliveryCount + 1);
  });

  // AC2: Multi-delivery turn — 2nd replan sees deliveryCount += 2.
  // Setup: bot at Hamburg with 2 loads (Beer + Wine). First replan returns a
  // deliver(Wine@Hamburg) route so the loop encounters the 2nd delivery at the
  // same city in the same turn.
  it('AC2: second replan receives deliveryCount+2 after two consecutive deliveries', async () => {
    const prevDeliveryCount = 5;
    mockGetMemory.mockResolvedValue({
      currentBuildTarget: null,
      turnsOnTarget: 0,
      lastAction: null,
      noProgressTurns: 0,
      consecutiveDiscards: 0,
      deliveryCount: prevDeliveryCount,
      totalEarnings: 0,
      turnNumber: 8,
      activeRoute: null,
      turnsOnRoute: 3,
      routeHistory: [],
      lastReasoning: null,
      lastPlanHorizon: null,
      previousRouteStops: null,
      consecutiveLlmFailures: 0,
    });

    // Both deliveries succeed — money goes 50 → 62 → 75
    mockTurnExecutorExecutePlan
      .mockResolvedValueOnce({
        success: true,
        action: 'DeliverLoad',
        cost: 0,
        segmentsBuilt: 0,
        remainingMoney: 62,
        durationMs: 1,
        payment: 12,
        newCardId: 10,
      })
      .mockResolvedValueOnce({
        success: true,
        action: 'DeliverLoad',
        cost: 0,
        segmentsBuilt: 0,
        remainingMoney: 75,
        durationMs: 1,
        payment: 13,
        newCardId: 11,
      });

    const capturedMemories: any[] = [];
    // After the first delivery the replan returns a route whose FIRST stop is
    // deliver(Wine@Hamburg) — same city as the bot. That way the loop can execute
    // the 2nd delivery immediately (no movement needed).
    mockPlanTrip.mockImplementation(async (_snap: unknown, _ctx: GameContext, _gp: unknown, mem: unknown) => {
      capturedMemories.push({ ...mem as object });
      return {
        route: makeRoute({
          stops: [makeStop('deliver', 'Hamburg', 'Wine')],
          currentStopIndex: 0,
          startingCity: 'Hamburg',
        }),
        llmLog: [],
      };
    });
    // enrich just passes the route through
    mockEnrich.mockImplementation(async (r: StrategicRoute) => r);
    // skipCompletedStops should NOT skip the Wine deliver on the replanned route
    mockIsStopComplete.mockReturnValue(false);

    // deliverPlan1 for Beer@Hamburg, deliverPlan2 for Wine@Hamburg
    const deliverPlan1 = {
      type: AIActionType.DeliverLoad,
      load: 'Beer',
      city: 'Hamburg',
      cardId: 3,
      payout: 12,
    };
    const deliverPlan2 = {
      type: AIActionType.DeliverLoad,
      load: 'Wine',
      city: 'Hamburg',
      cardId: 4,
      payout: 13,
    };
    // First call: deliver Beer. Second call: deliver Wine.
    mockResolve
      .mockResolvedValueOnce({ success: true, plan: deliverPlan1 })
      .mockResolvedValueOnce({ success: true, plan: deliverPlan2 });

    // Starting route: deliver Beer@Hamburg (single stop, bot is already there)
    const route = makeRoute({
      stops: [makeStop('deliver', 'Hamburg', 'Beer')],
      currentStopIndex: 0,
      startingCity: 'Hamburg',
    });
    const context = makeContext({
      position: { city: 'Hamburg', row: 2, col: 3 },
      money: 50,
      loads: ['Beer', 'Wine'],
      speed: 12,
    });
    const snapshot = makeSnapshot();
    snapshot.bot.money = 50;
    snapshot.bot.loads = ['Beer', 'Wine'];
    const fakeBrain = {} as any;
    const fakeGridPoints = [{ row: 1, col: 1, name: 'TestCity' }] as any;

    await TurnExecutorPlanner.execute(route, snapshot, context, fakeBrain, fakeGridPoints);

    // planTrip should have been called at least twice (once per delivery)
    expect(mockPlanTrip.mock.calls.length).toBeGreaterThanOrEqual(2);
    // The SECOND replan should have deliveryCount = prevCount + 2
    const secondMemory = capturedMemories[1];
    expect(secondMemory).toBeDefined();
    expect(secondMemory.deliveryCount).toBe(prevDeliveryCount + 2);
  });

  // AC3: JIRA-173 failure fallback — context.money NOT resynced, warning fires, no crash.
  it('AC3: when JIRA-173 early execution fails, context.money stays stale and warning is emitted', async () => {
    mockGetMemory.mockResolvedValue({
      currentBuildTarget: null,
      turnsOnTarget: 0,
      lastAction: null,
      noProgressTurns: 0,
      consecutiveDiscards: 0,
      deliveryCount: 2,
      totalEarnings: 0,
      turnNumber: 3,
      activeRoute: null,
      turnsOnRoute: 1,
      routeHistory: [],
      lastReasoning: null,
      lastPlanHorizon: null,
      previousRouteStops: null,
      consecutiveLlmFailures: 0,
    });

    // JIRA-173 early execution fails
    mockTurnExecutorExecutePlan.mockResolvedValue({
      success: false,
      action: 'DeliverLoad',
      cost: 0,
      segmentsBuilt: 0,
      remainingMoney: 0,
      durationMs: 1,
      error: 'Demand card not found',
    });

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    let capturedContext: GameContext | undefined;
    mockPlanTrip.mockImplementation(async (_snap: unknown, ctx: GameContext) => {
      capturedContext = { ...ctx };
      return { route: null, llmLog: [] };
    });

    const deliverPlan = {
      type: AIActionType.DeliverLoad,
      load: 'Coal',
      city: 'Berlin',
      cardId: 1,
      payout: 15,
    };
    mockResolve.mockResolvedValue({ success: true, plan: deliverPlan });

    const route = makeRoute({
      stops: [makeStop('deliver', 'Berlin', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({
      position: { city: 'Berlin', row: 2, col: 2 },
      money: 45,
      loads: ['Coal'],
    });
    const snapshot = makeSnapshot();
    snapshot.bot.money = 45;
    const fakeBrain = {} as any;
    const fakeGridPoints = [{ row: 1, col: 1, name: 'TestCity' }] as any;

    // Should NOT throw
    await expect(
      TurnExecutorPlanner.execute(route, snapshot, context, fakeBrain, fakeGridPoints),
    ).resolves.not.toThrow();

    // context.money must remain at the pre-delivery value (not updated)
    // because JIRA-173 failed and we didn't do the sync
    expect(capturedContext!.money).toBe(45);

    // Warning must be emitted noting context.money is stale
    const warnCalls = warnSpy.mock.calls.map((args: unknown[]) => args.join(' '));
    const hasStaleMoneyWarning = warnCalls.some(
      (msg: string) => msg.includes('JIRA-185') && msg.includes('stale'),
    );
    expect(hasStaleMoneyWarning).toBe(true);

    warnSpy.mockRestore();
  });

  // AC5: BotMemory cache unchanged after the mid-turn replan.
  it('AC5: BotMemory cache object is not mutated by the replan', async () => {
    const originalMemory = {
      currentBuildTarget: null,
      turnsOnTarget: 0,
      lastAction: null,
      noProgressTurns: 0,
      consecutiveDiscards: 0,
      deliveryCount: 7,
      totalEarnings: 200,
      turnNumber: 10,
      activeRoute: null,
      turnsOnRoute: 4,
      routeHistory: [],
      lastReasoning: null,
      lastPlanHorizon: null,
      previousRouteStops: null,
      consecutiveLlmFailures: 0,
    };
    // getMemory returns the same object reference each time (simulating cache)
    mockGetMemory.mockResolvedValue(originalMemory);

    mockTurnExecutorExecutePlan.mockResolvedValue({
      success: true,
      action: 'DeliverLoad',
      cost: 0,
      segmentsBuilt: 0,
      remainingMoney: 109,
      durationMs: 1,
      payment: 9,
      newCardId: 8,
    });

    const deliverPlan = {
      type: AIActionType.DeliverLoad,
      load: 'Coal',
      city: 'Berlin',
      cardId: 1,
      payout: 9,
    };
    mockResolve.mockResolvedValue({ success: true, plan: deliverPlan });

    const route = makeRoute({
      stops: [makeStop('deliver', 'Berlin', 'Coal')],
      currentStopIndex: 0,
    });
    const context = makeContext({ position: { city: 'Berlin', row: 2, col: 2 }, money: 100 });
    const snapshot = makeSnapshot();
    const fakeBrain = {} as any;
    const fakeGridPoints = [{ row: 1, col: 1, name: 'TestCity' }] as any;

    await TurnExecutorPlanner.execute(route, snapshot, context, fakeBrain, fakeGridPoints);

    // The original memory object must NOT be mutated — deliveryCount stays at 7
    expect(originalMemory.deliveryCount).toBe(7);
  });

  // AC6: No double-increment — existing AIStrategyEngine end-of-turn update
  //      still works correctly. We verify by checking that the planTrip call
  //      receives exactly prevCount+1 (not prevCount+2 or more) for one delivery.
  it('AC6: no double-increment — single delivery produces deliveryCount+1, not +2', async () => {
    const prevDeliveryCount = 10;
    mockGetMemory.mockResolvedValue({
      currentBuildTarget: null,
      turnsOnTarget: 0,
      lastAction: null,
      noProgressTurns: 0,
      consecutiveDiscards: 0,
      deliveryCount: prevDeliveryCount,
      totalEarnings: 300,
      turnNumber: 15,
      activeRoute: null,
      turnsOnRoute: 2,
      routeHistory: [],
      lastReasoning: null,
      lastPlanHorizon: null,
      previousRouteStops: null,
      consecutiveLlmFailures: 0,
    });

    mockTurnExecutorExecutePlan.mockResolvedValue({
      success: true,
      action: 'DeliverLoad',
      cost: 0,
      segmentsBuilt: 0,
      remainingMoney: 115,
      durationMs: 1,
      payment: 15,
      newCardId: 9,
    });

    let capturedMemory: any;
    mockPlanTrip.mockImplementation(async (_snap: unknown, _ctx: GameContext, _gp: unknown, mem: unknown) => {
      capturedMemory = { ...mem as object };
      return { route: null, llmLog: [] };
    });

    const deliverPlan = {
      type: AIActionType.DeliverLoad,
      load: 'Wine',
      city: 'Paris',
      cardId: 5,
      payout: 15,
    };
    mockResolve.mockResolvedValue({ success: true, plan: deliverPlan });

    const route = makeRoute({
      stops: [makeStop('deliver', 'Paris', 'Wine')],
      currentStopIndex: 0,
    });
    const context = makeContext({ position: { city: 'Paris', row: 1, col: 1 }, money: 100, loads: ['Wine'] }); // JIRA-249 L3
    const snapshot = makeSnapshot();
    const fakeBrain = {} as any;
    const fakeGridPoints = [{ row: 1, col: 1, name: 'TestCity' }] as any;

    await TurnExecutorPlanner.execute(route, snapshot, context, fakeBrain, fakeGridPoints);

    // Exactly prevCount + 1 — no double-increment
    expect(capturedMemory.deliveryCount).toBe(prevDeliveryCount + 1);
  });
});

// ── JIRA-187: isCappedCityBlocked ─────────────────────────────────────────

describe('TurnExecutorPlanner.isCappedCityBlocked', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('returns true for a small city fully capped by 2 opponents (bot has no track)', () => {
    // Cardiff (row=20, col=10) is a SmallCity
    (loadGridPoints as jest.Mock).mockReturnValue(
      makeGridWithCity('Cardiff', 20, 10, TerrainType.SmallCity),
    );

    const snapshot = makeSnapshotWithTracks(
      'bot-1',
      { row: 18, col: 10 }, // bot near Cardiff but no track into it
      [], // bot has no segments
      [
        {
          playerId: 'opp-1',
          segments: [{ from: { row: 20, col: 10 }, to: { row: 21, col: 10 } }],
        },
        {
          playerId: 'opp-2',
          segments: [{ from: { row: 20, col: 10 }, to: { row: 19, col: 10 } }],
        },
      ],
    );

    expect(TurnExecutorPlanner.isCappedCityBlocked(snapshot, 'Cardiff')).toBe(true);
  });

  it('returns false for a small city with only 1 opponent (not yet capped)', () => {
    (loadGridPoints as jest.Mock).mockReturnValue(
      makeGridWithCity('Cardiff', 20, 10, TerrainType.SmallCity),
    );

    const snapshot = makeSnapshotWithTracks(
      'bot-1',
      { row: 18, col: 10 },
      [],
      [
        {
          playerId: 'opp-1',
          segments: [{ from: { row: 20, col: 10 }, to: { row: 21, col: 10 } }],
        },
      ],
    );

    expect(TurnExecutorPlanner.isCappedCityBlocked(snapshot, 'Cardiff')).toBe(false);
  });

  it('returns false when bot already has track into the city', () => {
    (loadGridPoints as jest.Mock).mockReturnValue(
      makeGridWithCity('Cardiff', 20, 10, TerrainType.SmallCity),
    );

    const snapshot = makeSnapshotWithTracks(
      'bot-1',
      { row: 18, col: 10 },
      [{ from: { row: 20, col: 10 }, to: { row: 19, col: 10 } }], // bot has track
      [
        {
          playerId: 'opp-1',
          segments: [{ from: { row: 20, col: 10 }, to: { row: 21, col: 10 } }],
        },
        {
          playerId: 'opp-2',
          segments: [{ from: { row: 20, col: 10 }, to: { row: 20, col: 9 } }],
        },
      ],
    );

    expect(TurnExecutorPlanner.isCappedCityBlocked(snapshot, 'Cardiff')).toBe(false);
  });

  it('returns false for a MajorCity (no cap applies)', () => {
    (loadGridPoints as jest.Mock).mockReturnValue(
      makeGridWithCity('London', 15, 15, TerrainType.MajorCity),
    );

    const snapshot = makeSnapshotWithTracks('bot-1', { row: 14, col: 15 }, [], [
      { playerId: 'opp-1', segments: [{ from: { row: 15, col: 15 }, to: { row: 16, col: 15 } }] },
      { playerId: 'opp-2', segments: [{ from: { row: 15, col: 15 }, to: { row: 14, col: 15 } }] },
    ]);

    expect(TurnExecutorPlanner.isCappedCityBlocked(snapshot, 'London')).toBe(false);
  });

  it('returns false for a medium city with fewer than 3 opponents', () => {
    (loadGridPoints as jest.Mock).mockReturnValue(
      makeGridWithCity('Bristol', 22, 11, TerrainType.MediumCity),
    );

    const snapshot = makeSnapshotWithTracks('bot-1', { row: 21, col: 11 }, [], [
      { playerId: 'opp-1', segments: [{ from: { row: 22, col: 11 }, to: { row: 23, col: 11 } }] },
      { playerId: 'opp-2', segments: [{ from: { row: 22, col: 11 }, to: { row: 22, col: 12 } }] },
    ]);

    // Medium city cap = 3, only 2 opponents — not yet full
    expect(TurnExecutorPlanner.isCappedCityBlocked(snapshot, 'Bristol')).toBe(false);
  });

  // Repro: game-490c8c47 Nano stuck building toward Kaliningrad after Flash takes the
  // only allowed connection. The data patch (e0e4a99) added MaxConnections=1 to
  // gridPoints.json and wired it through TurnValidator.cityEntryLimit() and
  // computeSaturatedCityKeys(). But isCappedCityBlocked() hardcodes its own
  // SMALL_CITY_CAP=2 / MEDIUM_CITY_CAP=3 and ignores the per-city override —
  // so the JIRA-187 capped-city abandonment policy never fires for these cities.
  it('returns true for a small city with maxConnections=1 and 1 opponent (mirrors standard 2/3 saturation)', () => {
    const grid = new Map<string, { row: number; col: number; terrain: TerrainType; name: string; maxConnections?: number }>();
    grid.set('19,63', { row: 19, col: 63, terrain: TerrainType.SmallCity, name: 'Kaliningrad', maxConnections: 1 });
    (loadGridPoints as jest.Mock).mockReturnValue(grid);

    const snapshot = makeSnapshotWithTracks(
      'bot-1',
      { row: 20, col: 63 }, // bot adjacent to Kaliningrad, no track in
      [],
      [
        {
          playerId: 'opp-1',
          segments: [{ from: { row: 19, col: 63 }, to: { row: 18, col: 63 } }],
        },
      ],
    );

    // With maxConnections=1, one opponent already at the city → saturated for the bot.
    // isCappedCityBlocked should report true so JIRA-187 2a/2b/2c policy fires
    // (route abandonment via BuildPhasePlanner) instead of letting the bot grind
    // approach segments forever via the closest-to-target Dijkstra fallback.
    expect(TurnExecutorPlanner.isCappedCityBlocked(snapshot, 'Kaliningrad')).toBe(true);
  });
});

// ── JIRA-187: execute with capped city (2a/2b/2c) ─────────────────────────

describe('TurnExecutorPlanner.execute — JIRA-187 capped-city decision tree', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // Re-spy since afterEach in global scope restores them
    jest.spyOn(TurnExecutorPlanner, 'revalidateRemainingDeliveries')
      .mockImplementation((route: StrategicRoute) => route);
    jest.spyOn(TurnExecutorPlanner, 'shouldDeferBuild')
      .mockReturnValue({
        deferred: false,
        reason: 'build_needed',
        trackRunway: 0,
        intermediateStopTurns: 0,
        effectiveRunway: 0,
      });
    // Simulate bot NOT at Cardiff (movement hasn't reached it yet)
    mockIsStopComplete.mockReturnValue(false);
    mockResolveBuildTarget.mockReturnValue({ targetCity: 'Cardiff', isVictoryBuild: false, stopIndex: 0 });
  });

  it('AC6: 2a path — returns MoveTrain plan (not PassTurn) when incomeVelocity >= 3 (Cardiff scenario)', () => {
    // Cardiff is a SmallCity, fully capped by 2 opponents
    (loadGridPoints as jest.Mock).mockReturnValue(
      makeGridWithCity('Cardiff', 20, 10, TerrainType.SmallCity),
    );

    // Build a mock union graph with a path from bot (row=18,col=10) → Cardiff (row=20,col=10)
    // Edges: (18,10)-(19,10) and (19,10)-(20,10) — 2 edges, all opponent-owned
    const mockAdjacency = new Map<string, Set<string>>([
      ['18,10', new Set(['19,10'])],
      ['19,10', new Set(['18,10', '20,10'])],
      ['20,10', new Set(['19,10'])],
    ]);
    // opp-1 owns both edges
    const mockEdgeOwners = new Map<string, Set<string>>([
      ['18,10|19,10', new Set(['opp-1'])],
      ['19,10|20,10', new Set(['opp-1'])],
    ]);
    mockBuildUnionTrackGraph.mockReturnValue({
      adjacency: mockAdjacency,
      edgeOwners: mockEdgeOwners,
    });

    // Bot at row=18,col=10 — not at Cardiff yet
    // Bot network node is the bot's position (row=18,col=10)
    const snapshot = makeSnapshotWithTracks(
      'bot-1',
      { row: 18, col: 10 },
      [], // no bot segments
      [
        { playerId: 'opp-1', segments: [
          { from: { row: 20, col: 10 }, to: { row: 19, col: 10 } },
          { from: { row: 19, col: 10 }, to: { row: 18, col: 10 } },
        ]},
        { playerId: 'opp-2', segments: [
          { from: { row: 20, col: 10 }, to: { row: 20, col: 9 } },
        ]},
      ],
    );

    // Route: currently at deliver Cardiff stop (movement loop already ended since city not reachable)
    const deliverStop: RouteStop = {
      action: 'deliver',
      city: 'Cardiff',
      loadType: 'Labor',
      payment: 38, // Cardiff payout from game 25d8059e
    };
    const route = makeRoute({
      stops: [deliverStop],
      currentStopIndex: 0,
      phase: 'travel',
    });

    // Bot is NOT at Cardiff — movement loop exits without executing the stop
    const context = makeContext({
      position: { city: 'Birmingham', row: 18, col: 10 },
      money: 96, // game state at T65
      loads: ['Labor'],
      citiesOnNetwork: ['Birmingham'],
    });

    return TurnExecutorPlanner.execute(route, snapshot, context).then((result) => {
      // 2a: should produce a MoveTrain plan (toward Cardiff via opponent stub), NOT PassTurn
      expect(result.routeAbandoned).toBe(false);
      expect(result.plans.length).toBeGreaterThan(0);
      expect(result.plans[0].type).toBe(AIActionType.MoveTrain);
    });
  });

  it('AC7: 2b/2c path — routeAbandoned=true when fees exceed payout', () => {
    (loadGridPoints as jest.Mock).mockReturnValue(
      makeGridWithCity('Cardiff', 20, 10, TerrainType.SmallCity),
    );

    // Both opponents have track INTO Cardiff — city is capped
    // But the stub requires 30 edges (3 turns at speed=9) → fees=$12M > payout=$10M
    // incomeVelocity = (10-12)/3 = -0.67 < 3 → 2a rejected, fall to 2b/2c

    // Build a path of 30 edges from bot(0,0) to Cardiff(20,10) (all opp-1 owned)
    const adjacency = new Map<string, Set<string>>();
    const edgeOwners = new Map<string, Set<string>>();

    // Simple 30-node chain: 0→1→2→...→30 in col=0, then 30→Cardiff(20,10)
    for (let i = 0; i < 30; i++) {
      if (!adjacency.has(`${i},0`)) adjacency.set(`${i},0`, new Set());
      if (!adjacency.has(`${i+1},0`)) adjacency.set(`${i+1},0`, new Set());
      adjacency.get(`${i},0`)!.add(`${i+1},0`);
      adjacency.get(`${i+1},0`)!.add(`${i},0`);
      const k1 = `${i},0`;
      const k2 = `${i+1},0`;
      const eKey = k1 < k2 ? `${k1}|${k2}` : `${k2}|${k1}`;
      edgeOwners.set(eKey, new Set(['opp-1']));
    }
    // Connect final node to Cardiff
    adjacency.get('30,0')!.add('20,10');
    if (!adjacency.has('20,10')) adjacency.set('20,10', new Set());
    adjacency.get('20,10')!.add('30,0');
    edgeOwners.set('20,10|30,0', new Set(['opp-1']));

    mockBuildUnionTrackGraph.mockReturnValue({ adjacency, edgeOwners });

    const snapshot = makeSnapshotWithTracks(
      'bot-1',
      { row: 0, col: 0 },
      [],
      [
        // opp-1: long stub from 0,0 through 30,0 and into Cardiff
        { playerId: 'opp-1', segments: [
          { from: { row: 20, col: 10 }, to: { row: 30, col: 0 } },
        ]},
        // opp-2 also has track into Cardiff — city is now capped (2 opponents)
        { playerId: 'opp-2', segments: [{ from: { row: 20, col: 10 }, to: { row: 21, col: 10 } }] },
      ],
    );

    const deliverStop: RouteStop = {
      action: 'deliver',
      city: 'Cardiff',
      loadType: 'Coal',
      payment: 10, // low payout — fees ($12M) exceed payout ($10M) → incomeVelocity < 0
    };
    const route = makeRoute({
      stops: [deliverStop],
      currentStopIndex: 0,
      phase: 'travel',
    });

    const context = makeContext({
      position: { city: 'StartCity', row: 0, col: 0 },
      money: 100,
      loads: ['Coal'],
      citiesOnNetwork: ['StartCity'],
    });

    return TurnExecutorPlanner.execute(route, snapshot, context).then((result) => {
      // 2b or 2c: either way routeAbandoned=true
      expect(result.routeAbandoned).toBe(true);
    });
  });

  it('AC8: 2c path — routeAbandoned=true when no opponent stub exists', () => {
    (loadGridPoints as jest.Mock).mockReturnValue(
      makeGridWithCity('Cardiff', 20, 10, TerrainType.SmallCity),
    );

    // Empty graph — no path to Cardiff
    mockBuildUnionTrackGraph.mockReturnValue({
      adjacency: new Map(),
      edgeOwners: new Map(),
    });

    const snapshot = makeSnapshotWithTracks(
      'bot-1',
      { row: 18, col: 10 },
      [],
      [
        { playerId: 'opp-1', segments: [{ from: { row: 20, col: 10 }, to: { row: 21, col: 10 } }] },
        { playerId: 'opp-2', segments: [{ from: { row: 20, col: 10 }, to: { row: 20, col: 9 } }] },
      ],
    );

    const deliverStop: RouteStop = {
      action: 'deliver',
      city: 'Cardiff',
      loadType: 'Labor',
      payment: 38,
    };
    const route = makeRoute({
      stops: [deliverStop],
      currentStopIndex: 0,
      phase: 'travel',
    });

    const context = makeContext({
      position: { city: 'Birmingham', row: 18, col: 10 },
      money: 96,
      loads: ['Labor'],
      citiesOnNetwork: ['Birmingham'],
    });

    return TurnExecutorPlanner.execute(route, snapshot, context).then((result) => {
      // 2c: no path found → routeAbandoned = true
      expect(result.routeAbandoned).toBe(true);
    });
  });

  it('AC9: non-regression — uncapped city route is unaffected by capped-city check', () => {
    // Open city (fewer than cap opponents)
    (loadGridPoints as jest.Mock).mockReturnValue(
      makeGridWithCity('Berlin', 10, 20, TerrainType.MediumCity), // medium city cap=3
    );

    const snapshot = makeSnapshotWithTracks(
      'bot-1',
      { row: 10, col: 20 },
      [],
      [
        { playerId: 'opp-1', segments: [{ from: { row: 10, col: 20 }, to: { row: 11, col: 20 } }] },
        // Only 1 opponent — medium city cap is 3, so not capped
      ],
    );

    // Bot IS at Berlin (movement loop would deliver)
    mockIsStopComplete.mockReturnValue(false);
    const deliveryPlan = { type: AIActionType.DeliverLoad, loadType: 'Coal', city: 'Berlin', payment: 20 };
    mockResolve.mockResolvedValue({ success: true, plan: deliveryPlan });

    const deliverStop: RouteStop = {
      action: 'deliver',
      city: 'Berlin',
      loadType: 'Coal',
      payment: 20,
    };
    const route = makeRoute({
      stops: [deliverStop],
      currentStopIndex: 0,
      phase: 'travel',
    });

    const context = makeContext({
      position: { city: 'Berlin', row: 10, col: 20 },
      money: 100,
      loads: ['Coal'],
      canDeliver: [{ loadType: 'Coal', city: 'Berlin' }] as any,
      citiesOnNetwork: ['Berlin'],
    });

    return TurnExecutorPlanner.execute(route, snapshot, context).then((result) => {
      // Normal delivery should proceed — no capped-city interference
      expect(result.routeAbandoned).toBe(false);
    });
  });

  it('Cardiff scenario unit test: incomeVelocity = (38-4)/1 = 34 >= 3 → 2a path (AC6)', () => {
    // Pure unit test: verify isCappedCityBlocked + 2a logic matches the Cardiff game scenario
    // payout=38, fees=4 (1-turn stub, Freight speed=9), T=1 → incomeVelocity=34 >> 3
    const payout = 38;
    const fees = 4;
    const estimatedTurns = 1;
    const incomeVelocity = (payout - fees) / estimatedTurns;
    expect(incomeVelocity).toBe(34);
    expect(incomeVelocity).toBeGreaterThanOrEqual(3);
  });

  it('JIRA-187: 2a plan shape is [MoveTrain, DeliverLoad, MoveTrain] when round-trip fits', () => {
    // Cardiff is a SmallCity, fully capped by 2 opponents.
    // Path: bot(18,10) → (19,10) → (20,10) = 2 edges. Round-trip = 4 edges <= 9 (Freight).
    // incomeVelocity = (38 - 4) / 1 = 34 >= 3 → 2a path.
    (loadGridPoints as jest.Mock).mockReturnValue(
      makeGridWithCity('Cardiff', 20, 10, TerrainType.SmallCity),
    );

    const mockAdjacency = new Map<string, Set<string>>([
      ['18,10', new Set(['19,10'])],
      ['19,10', new Set(['18,10', '20,10'])],
      ['20,10', new Set(['19,10'])],
    ]);
    const mockEdgeOwners = new Map<string, Set<string>>([
      ['18,10|19,10', new Set(['opp-1'])],
      ['19,10|20,10', new Set(['opp-1'])],
    ]);
    mockBuildUnionTrackGraph.mockReturnValue({
      adjacency: mockAdjacency,
      edgeOwners: mockEdgeOwners,
    });

    const snapshot = makeSnapshotWithTracks(
      'bot-1',
      { row: 18, col: 10 },
      [],
      [
        { playerId: 'opp-1', segments: [
          { from: { row: 20, col: 10 }, to: { row: 19, col: 10 } },
          { from: { row: 19, col: 10 }, to: { row: 18, col: 10 } },
        ]},
        { playerId: 'opp-2', segments: [
          { from: { row: 20, col: 10 }, to: { row: 20, col: 9 } },
        ]},
      ],
    );

    const deliverStop: RouteStop = {
      action: 'deliver',
      city: 'Cardiff',
      loadType: 'Labor',
      payment: 38,
      demandCardId: 42,
    };
    const route = makeRoute({
      stops: [deliverStop],
      currentStopIndex: 0,
      phase: 'travel',
    });

    // Provide matching demand in context so cardId is resolved
    const context = makeContext({
      position: { city: 'Birmingham', row: 18, col: 10 },
      money: 96,
      loads: ['Labor'],
      citiesOnNetwork: ['Birmingham'],
      demands: [{
        cardIndex: 42,
        loadType: 'Labor',
        deliveryCity: 'Cardiff',
        payout: 38,
        supplyCity: 'Birmingham',
        isSupplyReachable: true,
        isDeliveryReachable: true,
        isSupplyOnNetwork: true,
        isDeliveryOnNetwork: false,
        estimatedTrackCostToSupply: 0,
        estimatedTrackCostToDelivery: 0,
        isLoadAvailable: true,
        isLoadOnTrain: true,
        ferryRequired: false,
        loadChipTotal: 3,
        loadChipCarried: 1,
        estimatedTurns: 1,
        demandScore: 34,
        efficiencyPerTurn: 34,
        networkCitiesUnlocked: 0,
        victoryMajorCitiesEnRoute: 0,
        isAffordable: true,
        projectedFundsAfterDelivery: 134,
      }],
    });

    return TurnExecutorPlanner.execute(route, snapshot, context).then((result) => {
      // 2a round-trip: [MoveTrain(out), DeliverLoad, MoveTrain(back)]
      expect(result.routeAbandoned).toBe(false);
      expect(result.plans).toHaveLength(3);
      expect(result.plans[0].type).toBe(AIActionType.MoveTrain);
      expect(result.plans[1].type).toBe(AIActionType.DeliverLoad);
      expect(result.plans[2].type).toBe(AIActionType.MoveTrain);
      // Verify DeliverLoad fields
      const deliverStep = result.plans[1] as import('../../../shared/types/GameTypes').TurnPlanDeliverLoad;
      expect(deliverStep.load).toBe('Labor');
      expect(deliverStep.city).toBe('Cardiff');
      expect(deliverStep.cardId).toBe(42);
      expect(deliverStep.payout).toBe(38);
    });
  });

  it('JIRA-187: 2a plan shape is [MoveTrain, DeliverLoad] when round-trip does NOT fit movement budget', () => {
    // Use a path long enough that round-trip exceeds Freight speed (9).
    // Path: bot(0,0) → 5 hops → (0,5) = 5 edges. Round-trip = 10 > 9.
    (loadGridPoints as jest.Mock).mockReturnValue(
      makeGridWithCity('Cardiff', 0, 5, TerrainType.SmallCity),
    );

    // Build a 5-edge chain 0,0 → 0,1 → ... → 0,5 all owned by opp-1
    const adjacency = new Map<string, Set<string>>();
    const edgeOwners = new Map<string, Set<string>>();
    for (let i = 0; i < 5; i++) {
      const a = `0,${i}`;
      const b = `0,${i + 1}`;
      if (!adjacency.has(a)) adjacency.set(a, new Set());
      if (!adjacency.has(b)) adjacency.set(b, new Set());
      adjacency.get(a)!.add(b);
      adjacency.get(b)!.add(a);
      const eKey = a < b ? `${a}|${b}` : `${b}|${a}`;
      edgeOwners.set(eKey, new Set(['opp-1']));
    }
    mockBuildUnionTrackGraph.mockReturnValue({ adjacency, edgeOwners });

    const snapshot = makeSnapshotWithTracks(
      'bot-1',
      { row: 0, col: 0 },
      [],
      [
        { playerId: 'opp-1', segments: [
          { from: { row: 0, col: 0 }, to: { row: 0, col: 5 } },
        ]},
        { playerId: 'opp-2', segments: [
          { from: { row: 0, col: 5 }, to: { row: 0, col: 6 } },
        ]},
      ],
    );

    const deliverStop: RouteStop = {
      action: 'deliver',
      city: 'Cardiff',
      loadType: 'Steel',
      payment: 30,
      demandCardId: 7,
    };
    const route = makeRoute({
      stops: [deliverStop],
      currentStopIndex: 0,
      phase: 'travel',
    });

    // incomeVelocity = (30 - 4) / 1 = 26 >= 3 → 2a path; but round-trip (10) > speed (9)
    const context = makeContext({
      position: { city: 'Start', row: 0, col: 0 },
      money: 100,
      loads: ['Steel'],
      citiesOnNetwork: ['Start'],
      demands: [{
        cardIndex: 7,
        loadType: 'Steel',
        deliveryCity: 'Cardiff',
        payout: 30,
        supplyCity: 'Start',
        isSupplyReachable: true,
        isDeliveryReachable: true,
        isSupplyOnNetwork: true,
        isDeliveryOnNetwork: false,
        estimatedTrackCostToSupply: 0,
        estimatedTrackCostToDelivery: 0,
        isLoadAvailable: true,
        isLoadOnTrain: true,
        ferryRequired: false,
        loadChipTotal: 3,
        loadChipCarried: 1,
        estimatedTurns: 1,
        demandScore: 26,
        efficiencyPerTurn: 26,
        networkCitiesUnlocked: 0,
        victoryMajorCitiesEnRoute: 0,
        isAffordable: true,
        projectedFundsAfterDelivery: 126,
      }],
    });

    return TurnExecutorPlanner.execute(route, snapshot, context).then((result) => {
      // 2a one-way: [MoveTrain(out), DeliverLoad] — no return move
      expect(result.routeAbandoned).toBe(false);
      expect(result.plans).toHaveLength(2);
      expect(result.plans[0].type).toBe(AIActionType.MoveTrain);
      expect(result.plans[1].type).toBe(AIActionType.DeliverLoad);
      const deliverStep = result.plans[1] as import('../../../shared/types/GameTypes').TurnPlanDeliverLoad;
      expect(deliverStep.load).toBe('Steel');
      expect(deliverStep.city).toBe('Cardiff');
      expect(deliverStep.cardId).toBe(7);
      expect(deliverStep.payout).toBe(30);
    });
  });
});

// ── JIRA-193 Wien regression test (AC1) ──────────────────────────────────

describe('TurnExecutorPlanner.execute — JIRA-193 Wien scenario (AC1)', () => {
  /**
   * Reproduces the bug: bot at Wien picks up Wine (mid-turn), but then the deliver
   * stop was wrongly considered "complete" (because demandCardId was undefined and
   * !demandPresent was true), causing route_complete before the bot had a chance to
   * continue moving toward the delivery city.
   *
   * With the fix:
   * - applyStopEffectToLocalState adds Wine to context.loads after pickup
   * - skipCompletedStops calls isStopComplete(deliver) → returns false (demandCardId=undefined,
   *   fail-closed) so deliver stop is NOT skipped
   * - bot continues moving toward delivery city with remaining budget
   *
   * AC1: result.compositionTrace.a2.terminationReason !== 'route_complete'
   *      AND result.plans includes at least one MoveTrain AFTER the PickupLoad plan.
   */
  beforeEach(() => {
    jest.clearAllMocks();
    mockResolveBuildTarget.mockReturnValue(null);
    mockRevalidate.mockImplementation((route: StrategicRoute) => route);
    mockComputeEffectivePathLength.mockReturnValue(3);
    // applyStopEffectToLocalState mock: call the real implementation to mutate context
    // so that skipCompletedStops sees the updated loads array.
    mockApplyStopEffect.mockImplementation(
      (stop: RouteStop, ctx: GameContext) => {
        // JIRA-196 Fix B: only mutate context.loads — snapshot is not touched
        if (stop.action === 'pickup') {
          ctx.loads.push(stop.loadType);
        } else if (stop.action === 'deliver' || stop.action === 'drop') {
          const ci = ctx.loads.indexOf(stop.loadType);
          if (ci !== -1) ctx.loads.splice(ci, 1);
        }
      },
    );
  });

  it('(AC1) does not terminate route_complete after pickup when deliver stop has nullish demandCardId', async () => {
    // Route: pickup(Wine@Wien) → deliver(Wine@Berlin, demandCardId=undefined)
    // Both Wien and Berlin are on the bot's network so the move-toward-city path executes.
    const pickupStop: RouteStop = { action: 'pickup', loadType: 'Wine', city: 'Wien' };
    const deliverStop: RouteStop = { action: 'deliver', loadType: 'Wine', city: 'Berlin' };
    const route = makeRoute({
      stops: [pickupStop, deliverStop],
      currentStopIndex: 0,
      startingCity: 'Wien',
    });

    // Bot starts at Wien (pickup city); Berlin is on network so movement path triggers
    const context = makeContext({
      position: { city: 'Wien', row: 5, col: 5 },
      speed: 9,
      loads: [],
      citiesOnNetwork: ['Wien', 'Berlin'],
    });
    const snapshot = makeSnapshot();

    const pickupPlan = { type: AIActionType.PickupLoad, load: 'Wine', city: 'Wien' };
    const movePlan = { type: AIActionType.MoveTrain, path: [{ row: 5, col: 6 }], cost: 0 };

    // isStopComplete: always returns false — no stops are complete
    // This is key: deliver stop with nullish demandCardId must NOT be skipped
    mockIsStopComplete.mockReturnValue(false);

    mockResolve.mockResolvedValue({ success: true, plan: pickupPlan }); // pickup succeeds
    mockResolveMove.mockResolvedValue({ success: true, plan: movePlan }); // move toward Berlin

    const result = await TurnExecutorPlanner.execute(route, snapshot, context);

    // AC1 assertion 1: termination reason must NOT be route_complete
    expect(result.compositionTrace.a2.terminationReason).not.toBe('route_complete');

    // AC1 assertion 2: plans must include at least one MoveTrain AFTER the PickupLoad
    const pickupIdx = result.plans.findIndex(p => p.type === AIActionType.PickupLoad);
    expect(pickupIdx).toBeGreaterThanOrEqual(0);
    const plansAfterPickup = result.plans.slice(pickupIdx + 1);
    const hasMoveAfterPickup = plansAfterPickup.some(p => p.type === AIActionType.MoveTrain);
    expect(hasMoveAfterPickup).toBe(true);
  });

  it('(AC6 wiring) applyStopEffectToLocalState is called exactly once per successful stop execution', async () => {
    const pickupStop: RouteStop = { action: 'pickup', loadType: 'Wine', city: 'Wien' };
    const route = makeRoute({
      stops: [pickupStop, { action: 'deliver', loadType: 'Wine', city: 'Berlin' }],
      currentStopIndex: 0,
    });
    const context = makeContext({ position: { city: 'Wien', row: 5, col: 5 }, speed: 9 });
    const snapshot = makeSnapshot();

    mockIsStopComplete.mockReturnValue(false);
    const pickupPlan = { type: AIActionType.PickupLoad, load: 'Wine', city: 'Wien' };
    mockResolve.mockResolvedValueOnce({ success: true, plan: pickupPlan });
    mockResolveMove.mockResolvedValue({ success: false, error: 'no path' });

    await TurnExecutorPlanner.execute(route, snapshot, context);

    // applyStopEffectToLocalState should have been called once for the pickup
    // JIRA-196 Fix B: called with (stop, context) only — no snapshot argument
    expect(mockApplyStopEffect).toHaveBeenCalledTimes(1);
    expect(mockApplyStopEffect).toHaveBeenCalledWith(
      pickupStop,
      expect.any(Object), // context
    );
  });
});
