import { PlayerHandScene } from '../scenes/PlayerHandScene';
import { TrainType } from '../../shared/types/GameTypes';

// These pull in the rex UI plugin (ES modules Jest cannot load) and are not
// involved in the purchase rules under test.
jest.mock('../components/ActiveEffectHUD');
jest.mock('../components/DemandCard', () => ({ DemandCard: jest.fn() }));
jest.mock('../components/TrainCard', () => ({ TrainCard: jest.fn() }));
jest.mock('../components/CitySelectionManager', () => ({ CitySelectionManager: jest.fn() }));
jest.mock('../components/TrainInteractionManager', () => ({ TrainInteractionManager: jest.fn() }));
jest.mock('../utils/deviceDiagnostics', () => ({
  diag: { log: jest.fn(), isEnabled: () => false },
}));

interface Option {
  kind: string;
  targetTrainType: TrainType;
  enabled: boolean;
  disabledReason?: string;
}

/**
 * An upgrade takes the place of track building and comes after the train's
 * movement. Only track built this turn may block it (issue #351: a
 * move, pickup or delivery on the undo stack used to block it too).
 */
describe('PlayerHandScene train purchase options', () => {
  let scene: any;
  let committedBuildCost: number;
  let sessionBuildCost: number;
  let hasDrawn: boolean;

  const optionsFor = (trainType: TrainType, money: number = 100): Option[] =>
    scene.getTrainPurchaseOptions({ id: 'p1', trainType, money });

  beforeEach(() => {
    committedBuildCost = 0;
    sessionBuildCost = 0;
    hasDrawn = false;

    scene = Object.create(PlayerHandScene.prototype);
    scene.isDrawingMode = false;
    // Undo stack is non-empty: the player has moved / picked up / delivered.
    scene.canUndo = (): boolean => true;
    scene.trackDrawingManager = {
      getPlayerTrackState: (): { turnBuildCost: number } => ({ turnBuildCost: committedBuildCost }),
      getCurrentTurnBuildCost: (): number => sessionBuildCost,
      hasDrawnThisTurn: (): boolean => hasDrawn,
    };
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should allow an upgrade after moving the train when no track was built', () => {
    const options = optionsFor(TrainType.Freight);

    expect(options.map((o) => o.targetTrainType)).toEqual([
      TrainType.FastFreight,
      TrainType.HeavyFreight,
    ]);
    expect(options.every((o) => o.enabled)).toBe(true);
    expect(options.every((o) => o.disabledReason === undefined)).toBe(true);
  });

  it('should allow upgrade and crossgrade after moving for an upgraded train', () => {
    for (const trainType of [TrainType.FastFreight, TrainType.HeavyFreight]) {
      const options = optionsFor(trainType);

      expect(options.map((o) => o.kind)).toEqual(['upgrade', 'crossgrade']);
      expect(options.every((o) => o.enabled)).toBe(true);
    }
  });

  it('should block a purchase once track is committed this turn', () => {
    committedBuildCost = 3;

    const options = optionsFor(TrainType.Freight);

    expect(options.every((o) => !o.enabled)).toBe(true);
    expect(options[0].disabledReason).toBe('Must upgrade before building');
  });

  it('should block a purchase while drawn track is uncommitted', () => {
    scene.isDrawingMode = true;
    sessionBuildCost = 2;
    hasDrawn = true;

    const [upgrade, crossgrade] = optionsFor(TrainType.FastFreight);

    expect(upgrade.enabled).toBe(false);
    expect(upgrade.disabledReason).toBe('Must upgrade before building');
    expect(crossgrade.enabled).toBe(false);
    expect(crossgrade.disabledReason).toBe('Finish building first');
  });

  it('should still allow a crossgrade, but not an upgrade, after building track', () => {
    committedBuildCost = 3;

    const [upgrade, crossgrade] = optionsFor(TrainType.HeavyFreight);

    expect(upgrade.enabled).toBe(false);
    expect(upgrade.disabledReason).toBe('Must upgrade before building');
    expect(crossgrade.enabled).toBe(true);
  });

  it('should ask the player to leave build mode when nothing is drawn yet', () => {
    scene.isDrawingMode = true;

    const options = optionsFor(TrainType.Freight);

    expect(options.every((o) => !o.enabled)).toBe(true);
    expect(options[0].disabledReason).toBe('Exit build mode first');
  });

  it('should report missing funds ahead of any track reason', () => {
    committedBuildCost = 3;

    const options = optionsFor(TrainType.Freight, 10);

    expect(options[0].disabledReason).toBe('Need 20M');
  });

  it('should offer nothing to a Superfreight', () => {
    expect(optionsFor(TrainType.Superfreight)).toEqual([]);
  });
});
