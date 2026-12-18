import { PlayerHandScene } from '../scenes/PlayerHandScene';
import { useDemandMarksStore } from '../lobby/store/demandMarks.store';

// These pull in the rex UI plugin (ES modules Jest cannot load).
jest.mock('../components/DemandCard', () => ({ DemandCard: jest.fn() }));
jest.mock('../components/TrainCard', () => ({ TrainCard: jest.fn() }));
jest.mock('../components/CitySelectionManager', () => ({ CitySelectionManager: jest.fn() }));
jest.mock('../components/TrainInteractionManager', () => ({ TrainInteractionManager: jest.fn() }));

describe('PlayerHandScene checked demands (#380)', () => {
  let scene: any;
  let sceneActive: boolean;
  let card: { getCardId: jest.Mock; showMarkedDemandIndex: jest.Mock };
  let emptySlot: { getCardId: jest.Mock; showMarkedDemandIndex: jest.Mock };

  beforeEach(() => {
    useDemandMarksStore.setState({ gameId: 'game-1', marks: {} });
    sceneActive = true;
    card = { getCardId: jest.fn(() => 17), showMarkedDemandIndex: jest.fn() };
    emptySlot = { getCardId: jest.fn(() => undefined), showMarkedDemandIndex: jest.fn() };
    scene = Object.create(PlayerHandScene.prototype);
    scene.sys = { isActive: () => sceneActive };
    scene.cards = [card, emptySlot];
    scene.unsubDemandMarks = null;
    scene.startDemandMarksSubscription();
  });

  afterEach(() => {
    scene.stopDemandMarksSubscription();
  });

  it('should show and clear checks made on another device', () => {
    useDemandMarksStore.getState().receive('game-1', { 17: 2 });
    expect(card.showMarkedDemandIndex).toHaveBeenLastCalledWith(2);

    useDemandMarksStore.getState().receive('game-1', {});
    expect(card.showMarkedDemandIndex).toHaveBeenLastCalledWith(null);
    expect(emptySlot.showMarkedDemandIndex).not.toHaveBeenCalled();
  });

  it('should leave the cards alone once the scene has stopped', () => {
    sceneActive = false;
    useDemandMarksStore.getState().receive('game-1', { 17: 2 });

    expect(card.showMarkedDemandIndex).not.toHaveBeenCalled();
  });
});
