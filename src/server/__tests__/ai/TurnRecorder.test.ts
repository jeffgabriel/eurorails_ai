import {
  buildExecutedTimeline,
  recordExecutedStep,
  recordFinalSteps,
  recordRoutePlanned,
  runWithTurnRecord,
  toLoggedRoute,
} from '../../services/ai/TurnRecorder';
import {
  AIActionType,
  StrategicRoute,
  TrackSegment,
  TurnPlan,
  WorldSnapshot,
} from '../../../shared/types/GameTypes';
import type { ExecutionResult } from '../../services/ai/TurnExecutor';

function ok(action: AIActionType, extra: Partial<ExecutionResult> = {}): ExecutionResult {
  return { success: true, action, cost: 0, segmentsBuilt: 0, remainingMoney: 50, durationMs: 1, ...extra };
}

function segment(fromRow: number, fromCol: number, toRow: number, toCol: number, cost: number): TrackSegment {
  return {
    from: { x: 0, y: 0, row: fromRow, col: fromCol, terrain: 0 },
    to: { x: 0, y: 0, row: toRow, col: toCol, terrain: 0 },
    cost,
  } as TrackSegment;
}

function snapshotWithHand(resolvedDemands: WorldSnapshot['bot']['resolvedDemands']): WorldSnapshot {
  return { bot: { resolvedDemands } } as unknown as WorldSnapshot;
}

const move: TurnPlan = {
  type: AIActionType.MoveTrain,
  path: [{ row: 1, col: 1 }, { row: 1, col: 2 }],
  fees: new Set<string>(),
  totalFee: 0,
} as TurnPlan;
const pickup: TurnPlan = { type: AIActionType.PickupLoad, load: 'Coal', city: 'Wroclaw' } as TurnPlan;
const deliver: TurnPlan = { type: AIActionType.DeliverLoad, load: 'Coal', city: 'Hamburg', cardId: 61, payout: 12 } as TurnPlan;
const build: TurnPlan = { type: AIActionType.BuildTrack, segments: [segment(5, 5, 5, 6, 9)] } as TurnPlan;

describe('TurnRecorder', () => {
  describe('buildExecutedTimeline', () => {
    it('lists steps in plan order even when a pickup was committed before the move that reaches it', () => {
      const timeline = buildExecutedTimeline({
        executed: [
          { step: pickup, result: ok(AIActionType.PickupLoad) },
          { step: move, result: ok(AIActionType.MoveTrain, { cost: 4 }) },
        ],
        finalSteps: [move, pickup],
      });

      expect(timeline).toEqual([
        { type: 'move', path: [{ row: 1, col: 1 }, { row: 1, col: 2 }], fee: 4 },
        { type: 'pickup', loadType: 'Coal', city: 'Wroclaw' },
      ]);
    });

    it('puts actions that are not in the final plan first, in the order they ran', () => {
      const autoDeliver: TurnPlan = { type: AIActionType.DeliverLoad, load: 'Wine', city: 'Praha', cardId: 105, payout: 6 } as TurnPlan;

      const timeline = buildExecutedTimeline({
        executed: [
          { step: autoDeliver, result: ok(AIActionType.DeliverLoad, { payment: 6, drawnCards: [-124, 87] }) },
          { step: move, result: ok(AIActionType.MoveTrain) },
        ],
        finalSteps: [move],
      });

      expect(timeline).toEqual([
        { type: 'deliver', loadType: 'Wine', city: 'Praha', payment: 6, cardId: 105, drawn: [-124, 87] },
        { type: 'move', path: [{ row: 1, col: 1 }, { row: 1, col: 2 }] },
      ]);
    });

    it('leaves out a plan step that was never executed', () => {
      const timeline = buildExecutedTimeline({
        executed: [{ step: move, result: ok(AIActionType.MoveTrain) }],
        finalSteps: [move, deliver],
      });

      expect(timeline.map(s => s.type)).toEqual(['move']);
    });

    it('logs the sections the server stored for a build, not the planned ones', () => {
      const stored = [segment(5, 5, 6, 5, 1), segment(6, 5, 6, 6, 2)];

      const timeline = buildExecutedTimeline({
        executed: [{ step: build, result: ok(AIActionType.BuildTrack, { cost: 3, segmentsBuilt: 2, builtSegments: stored }) }],
        finalSteps: [build],
      });

      expect(timeline).toEqual([{
        type: 'build',
        segmentsBuilt: 2,
        cost: 3,
        segments: [
          { from: { row: 5, col: 5 }, to: { row: 6, col: 5 }, cost: 1 },
          { from: { row: 6, col: 5 }, to: { row: 6, col: 6 }, cost: 2 },
        ],
      }]);
    });

    it('logs the kind and cost of a train purchase, the cards of a discard, and a drop', () => {
      const upgrade: TurnPlan = { type: AIActionType.UpgradeTrain, targetTrain: 'heavy_freight', cost: 5 } as TurnPlan;
      const discard: TurnPlan = { type: AIActionType.DiscardHand } as TurnPlan;
      const drop: TurnPlan = { type: AIActionType.DropLoad, load: 'Beer', city: 'Praha' } as TurnPlan;

      const timeline = buildExecutedTimeline({
        executed: [
          { step: drop, result: ok(AIActionType.DropLoad) },
          { step: upgrade, result: ok(AIActionType.UpgradeTrain, { cost: 5, upgradeKind: 'crossgrade' }) },
          { step: discard, result: ok(AIActionType.DiscardHand, { discardedCards: [12, 44, 91], drawnCards: [7, -130, 58, 3] }) },
        ],
        finalSteps: [drop, upgrade, discard],
      });

      expect(timeline).toEqual([
        { type: 'drop', loadType: 'Beer', city: 'Praha' },
        { type: 'upgrade', trainType: 'heavy_freight', cost: 5, kind: 'crossgrade' },
        { type: 'discard', discarded: [12, 44, 91], drawn: [7, -130, 58, 3] },
      ]);
    });

    it('marks a failed step rejected and takes the last attempt of a retried step', () => {
      const failed: ExecutionResult = {
        ...ok(AIActionType.DeliverLoad),
        success: false,
        error: 'Strike',
        rejectionReason: { code: 'STRIKE' as never, message: 'Strike' },
      };

      const rejected = buildExecutedTimeline({ executed: [{ step: deliver, result: failed }], finalSteps: [deliver] });
      expect(rejected).toEqual([
        { type: 'deliver', loadType: 'Coal', city: 'Hamburg', payment: 12, cardId: 61, outcome: 'rejected', rejectionCode: 'STRIKE', error: 'Strike' },
      ]);

      const retried = buildExecutedTimeline({
        executed: [
          { step: deliver, result: failed },
          { step: deliver, result: ok(AIActionType.DeliverLoad, { payment: 12, drawnCards: [9] }) },
        ],
        finalSteps: [deliver],
      });
      expect(retried).toEqual([
        { type: 'deliver', loadType: 'Coal', city: 'Hamburg', payment: 12, cardId: 61, drawn: [9] },
      ]);
    });

    it('marks a step that threw rejected and has no entry for a pass', () => {
      const pass: TurnPlan = { type: AIActionType.PassTurn } as TurnPlan;

      const timeline = buildExecutedTimeline({
        executed: [
          { step: pass, result: ok(AIActionType.PassTurn) },
          { step: pickup, result: null, error: 'boom' },
        ],
        finalSteps: null,
      });

      expect(timeline).toEqual([
        { type: 'pickup', loadType: 'Coal', city: 'Wroclaw', outcome: 'rejected', rejectionCode: undefined, error: 'boom' },
      ]);
    });
  });

  describe('toLoggedRoute', () => {
    const route: StrategicRoute = {
      stops: [
        { action: 'pickup', loadType: 'Coal', city: 'Wroclaw' },
        { action: 'deliver', loadType: 'Coal', city: 'Hamburg', demandCardId: 3 },
        { action: 'deliver', loadType: 'Wine', city: 'Praha', demandCardId: 8 },
        { action: 'deliver', loadType: 'Oil', city: 'Wien' },
      ],
      currentStopIndex: 1,
      phase: 'travel',
      createdAtTurn: 4,
      reasoning: '',
    };

    it('names the best-paying card in hand for a deliver stop, then the planned card, then null', () => {
      const snapshot = snapshotWithHand([
        { cardId: 61, demands: [{ city: 'Hamburg', loadType: 'Coal', payment: 12 }] },
        { cardId: 70, demands: [{ city: 'Hamburg', loadType: 'Coal', payment: 20 }] },
      ]);

      expect(toLoggedRoute(route, snapshot)).toEqual({
        stops: [
          { action: 'pickup', loadType: 'Coal', city: 'Wroclaw' },
          { action: 'deliver', loadType: 'Coal', city: 'Hamburg', cardId: 70 },
          { action: 'deliver', loadType: 'Wine', city: 'Praha', cardId: 8 },
          { action: 'deliver', loadType: 'Oil', city: 'Wien', cardId: null },
        ],
        currentStopIndex: 1,
      });
    });
  });

  describe('turn record', () => {
    it('collects steps, final plan and the first planned route within a turn', async () => {
      const snapshot = snapshotWithHand([]);
      const first: StrategicRoute = { stops: [], currentStopIndex: 0, phase: 'travel', createdAtTurn: 1, reasoning: '' };
      const second: StrategicRoute = { ...first, currentStopIndex: 2 };

      const record = await runWithTurnRecord(async (turnRecord) => {
        recordRoutePlanned(first, snapshot);
        recordRoutePlanned(second, snapshot);
        await Promise.resolve();
        recordExecutedStep(move, ok(AIActionType.MoveTrain));
        recordFinalSteps([move]);
        return turnRecord;
      });

      expect(record.executed).toHaveLength(1);
      expect(record.finalSteps).toEqual([move]);
      expect(record.routePlanned).toEqual({ stops: [], currentStopIndex: 0 });
    });

    it('keeps turns that run at the same time apart', async () => {
      const [a, b] = await Promise.all([
        runWithTurnRecord(async (record) => {
          await new Promise(resolve => setTimeout(resolve, 5));
          recordExecutedStep(move, ok(AIActionType.MoveTrain));
          return record;
        }),
        runWithTurnRecord(async (record) => {
          recordExecutedStep(pickup, ok(AIActionType.PickupLoad));
          recordExecutedStep(deliver, ok(AIActionType.DeliverLoad));
          return record;
        }),
      ]);

      expect(a.executed.map(e => e.step)).toEqual([move]);
      expect(b.executed.map(e => e.step)).toEqual([pickup, deliver]);
    });

    it('does nothing outside a turn', () => {
      expect(() => {
        recordExecutedStep(move, ok(AIActionType.MoveTrain));
        recordFinalSteps([move]);
        recordRoutePlanned({ stops: [], currentStopIndex: 0, phase: 'travel', createdAtTurn: 1, reasoning: '' }, snapshotWithHand([]));
      }).not.toThrow();
    });
  });
});
