import { injectTrainPurchase } from '../../services/ai/trainPurchaseInjection';
import { GuardrailEnforcer } from '../../services/ai/GuardrailEnforcer';
import { TurnValidator } from '../../services/ai/TurnValidator';
import {
  AIActionType,
  GameContext,
  GameState,
  TerrainType,
  TrackSegment,
  TrainType,
  TurnPlan,
  TurnPlanBuildTrack,
  TurnPlanMoveTrain,
  TurnPlanUpgradeTrain,
  WorldSnapshot,
} from '../../../shared/types/GameTypes';
import { ActiveEffect, BuildRestriction, EventCardType } from '../../../shared/types/EventCard';

const CROSSGRADE: TurnPlanUpgradeTrain = {
  type: AIActionType.UpgradeTrain,
  targetTrain: TrainType.HeavyFreight,
  cost: 5,
};
const UPGRADE: TurnPlanUpgradeTrain = {
  type: AIActionType.UpgradeTrain,
  targetTrain: TrainType.Superfreight,
  cost: 20,
};

function makeSnapshot(money: number): WorldSnapshot {
  return {
    gameId: 'g1',
    gameStatus: 'active',
    turnNumber: 10,
    bot: {
      playerId: 'bot-1',
      userId: 'user-bot-1',
      money,
      position: { row: 10, col: 9 },
      existingSegments: [],
      demandCards: [],
      resolvedDemands: [],
      trainType: TrainType.FastFreight,
      loads: [],
      botConfig: null,
      connectedMajorCityCount: 0,
    },
    allPlayerTracks: [],
    loadAvailability: {},
  };
}

function makeContext(): GameContext {
  return {
    position: { row: 10, col: 9 },
    money: 100,
    trainType: TrainType.FastFreight,
    speed: 12,
    capacity: 2,
    loads: [],
    connectedMajorCities: [],
    unconnectedMajorCities: [],
    totalMajorCities: 8,
    trackSummary: '',
    turnBuildCost: 0,
    demands: [],
    canDeliver: [],
    canPickup: [],
    reachableCities: [],
    citiesOnNetwork: [],
    canUpgrade: true,
    canBuild: true,
    isInitialBuild: false,
    opponents: [],
    phase: 'normal',
    turnNumber: 10,
    gameState: GameState.Mid,
  };
}

/** A straight run of sections along `row`, one per cost given. */
function makeBuild(row: number, costs: number[], toTerrain: TerrainType = TerrainType.Clear): TurnPlanBuildTrack {
  return {
    type: AIActionType.BuildTrack,
    targetCity: 'Berlin',
    segments: costs.map((cost: number, i: number): TrackSegment => ({
      from: { x: 0, y: 0, row, col: 10 + i, terrain: TerrainType.Clear },
      to: { x: 0, y: 0, row, col: 11 + i, terrain: toTerrain },
      cost,
    })),
  };
}

function makeMove(totalFee: number = 0): TurnPlanMoveTrain {
  return {
    type: AIActionType.MoveTrain,
    path: [{ row: 10, col: 9 }, { row: 10, col: 10 }],
    fees: new Set<string>(),
    totalFee,
  };
}

function stepsOf(plan: TurnPlan): TurnPlan[] {
  return plan.type === 'MultiAction' ? plan.steps : [plan];
}

function typesOf(plan: TurnPlan): string[] {
  return stepsOf(plan).map((step: TurnPlan): string => step.type);
}

function trackCosts(plan: TurnPlan): number[] {
  return stepsOf(plan).flatMap((step: TurnPlan): number[] =>
    step.type === AIActionType.BuildTrack ? step.segments.map((s: TrackSegment): number => s.cost) : [],
  );
}

function inject(steps: TurnPlan[], purchase: TurnPlanUpgradeTrain, money: number = 100): TurnPlan {
  return injectTrainPurchase({ type: 'MultiAction', steps }, purchase, makeContext(), makeSnapshot(money));
}

describe('injectTrainPurchase', () => {
  it('should drop all track on a full upgrade turn', () => {
    const plan = inject([makeMove(), makeBuild(10, [1, 1])], UPGRADE);
    expect(typesOf(plan)).toEqual([AIActionType.MoveTrain, AIActionType.UpgradeTrain]);
  });

  it('should return the bare purchase when an upgrade replaces the only step', () => {
    const plan = injectTrainPurchase(makeBuild(10, [1]), UPGRADE, makeContext(), makeSnapshot(100));
    expect(plan).toEqual(UPGRADE);
  });

  it('should keep track within the limit after the move and the crossgrade', () => {
    const plan = inject([makeMove(), makeBuild(10, [5, 5, 5])], CROSSGRADE);
    expect(typesOf(plan)).toEqual([
      AIActionType.MoveTrain,
      AIActionType.UpgradeTrain,
      AIActionType.BuildTrack,
    ]);
    expect(trackCosts(plan)).toEqual([5, 5, 5]);
    expect(stepsOf(plan)[2]).toMatchObject({ targetCity: 'Berlin' });
  });

  it('should trim a 20M build to 15M and pass validation', () => {
    const plan = inject([makeMove(), makeBuild(10, [5, 5, 5, 5])], CROSSGRADE);
    expect(trackCosts(plan)).toEqual([5, 5, 5]);
    expect(TurnValidator.validate(plan, makeContext(), makeSnapshot(100)).valid).toBe(true);
  });

  it('should stop at the first section that does not fit, even if a later one would', () => {
    const plan = inject([makeBuild(10, [10, 3, 5, 1])], CROSSGRADE);
    expect(trackCosts(plan)).toEqual([10, 3]);
  });

  it('should share the limit across several build steps', () => {
    const plan = inject([makeBuild(10, [5, 5]), makeBuild(20, [3, 3])], CROSSGRADE);
    expect(trackCosts(plan)).toEqual([5, 5, 3]);
  });

  it('should trim to the cash left after fees and the crossgrade', () => {
    // 14M - 4M fee - 5M crossgrade leaves 5M.
    const plan = inject([makeMove(4), makeBuild(10, [2, 2, 2])], CROSSGRADE, 14);
    expect(trackCosts(plan)).toEqual([2, 2]);
  });

  it('should count income from a delivery that has not been executed yet', () => {
    const deliver: TurnPlan = { type: AIActionType.DeliverLoad, load: 'Coal', city: 'Berlin', cardId: 1, payout: 10 };
    expect(trackCosts(inject([deliver, makeBuild(10, [5, 5])], CROSSGRADE, 5))).toEqual([5, 5]);
  });

  it('should not count income twice for a delivery executed during planning', () => {
    const deliver: TurnPlan = {
      type: AIActionType.DeliverLoad, load: 'Coal', city: 'Berlin', cardId: 1, payout: 10, preExecuted: true,
    };
    expect(trackCosts(inject([deliver, makeBuild(10, [5, 5])], CROSSGRADE, 10))).toEqual([5]);
  });

  it('should drop the build step when no section is affordable', () => {
    const plan = inject([makeMove(), makeBuild(10, [5])], CROSSGRADE, 6);
    expect(typesOf(plan)).toEqual([AIActionType.MoveTrain, AIActionType.UpgradeTrain]);
  });

  it('should keep the crossgrade and drop track that breaks a build rule', () => {
    const snapshot = makeSnapshot(100);
    const build = makeBuild(10, [3], TerrainType.SmallCity);
    const end = build.segments[0].to;
    // Two other players are already in this small city.
    snapshot.allPlayerTracks = ['p2', 'p3'].map((playerId: string, i: number) => ({
      playerId,
      segments: [{
        from: { ...end, row: end.row + 1, col: end.col + i, terrain: TerrainType.Clear },
        to: end,
        cost: 3,
      }],
    }));
    const plan = injectTrainPurchase(
      { type: 'MultiAction', steps: [makeMove(), build] }, CROSSGRADE, makeContext(), snapshot,
    );
    expect(typesOf(plan)).toEqual([AIActionType.MoveTrain, AIActionType.UpgradeTrain]);
  });

  describe('with an event card that restricts building', () => {
    function snapshotWith(cardType: EventCardType, build: BuildRestriction[]): WorldSnapshot {
      const effect: ActiveEffect = {
        cardId: 123,
        cardType,
        drawingPlayerId: 'bot-1',
        drawingPlayerIndex: 0,
        expiresAfterTurnNumber: 11,
        affectedZone: new Set<string>(),
        restrictions: { movement: [], build, pickupDelivery: [] },
        pendingLostTurns: [],
      };
      return { ...makeSnapshot(100), activeEffects: [effect] };
    }

    async function injectAndGuard(snapshot: WorldSnapshot): Promise<{ plan: TurnPlan; overridden: boolean }> {
      const plan = injectTrainPurchase(
        { type: 'MultiAction', steps: [makeMove(), makeBuild(10, [2, 2, 2])] }, CROSSGRADE, makeContext(), snapshot,
      );
      const { overridden } = await GuardrailEnforcer.checkPlan(plan, makeContext(), snapshot, true, 0);
      return { plan, overridden };
    }

    it('should keep the move and the crossgrade but no track during a Rail Strike', async () => {
      const { plan, overridden } = await injectAndGuard(
        snapshotWith(EventCardType.Strike, [{ type: 'no_build_for_player', targetPlayerId: 'bot-1' }]),
      );

      expect(typesOf(plan)).toEqual([AIActionType.MoveTrain, AIActionType.UpgradeTrain]);
      expect(overridden).toBe(false);
    });

    it('should cut the track before a milepost blocked by Snow', async () => {
      const { plan, overridden } = await injectAndGuard(
        snapshotWith(EventCardType.Snow, [{ type: 'blocked_terrain', zone: ['10,12'] }]),
      );

      expect(typesOf(plan)).toEqual([
        AIActionType.MoveTrain, AIActionType.UpgradeTrain, AIActionType.BuildTrack,
      ]);
      // Sections run (10,10)->(10,11)->(10,12): only the first avoids (10,12).
      expect(trackCosts(plan)).toEqual([2]);
      expect(overridden).toBe(false);
    });
  });
});
