import { TrainCard } from '../components/TrainCard';
import { Player, TrainType } from '../../shared/types/GameTypes';
import { LoadType } from '../../shared/types/LoadTypes';

describe("TrainCard", () => {
  let mockScene: any;
  let mockPlayer: Player;
  let trainCard: TrainCard;

  beforeEach(() => {
    // Mock Phaser.Scene
    const mockContainer = () => {
      const container = {
        x: 0,
        y: 0,
        add: jest.fn(),
        addLocal: jest.fn(),
        setName: jest.fn().mockReturnThis(),
        setSize: jest.fn().mockReturnThis(),
        setPosition: jest.fn().mockReturnThis(),
        setVisible: jest.fn(),
        destroy: jest.fn(),
      };
      return container;
    };

    const mockImage = () => {
      const image: any = {
        displayWidth: 200,
        displayHeight: 300,
        setOrigin: jest.fn().mockReturnThis(),
        setTexture: jest.fn().mockReturnThis(),
        setScale: jest.fn().mockImplementation((_scale: number) => {
          // Keep display size stable for layout math in TrainCard
          image.displayWidth = 200;
          image.displayHeight = 300;
          return image;
        }),
        setPosition: jest.fn().mockReturnThis(),
        destroy: jest.fn(),
      };
      return image;
    };

    mockScene = {
      rexUI: {
        add: {
          container: jest.fn().mockImplementation(() => mockContainer()),
        },
      },
      add: {
        image: jest.fn().mockImplementation(() => mockImage()),
        rectangle: jest.fn().mockReturnValue({
          setOrigin: jest.fn().mockReturnThis(),
          setStrokeStyle: jest.fn().mockReturnThis(),
          setFillStyle: jest.fn().mockReturnThis(),
          destroy: jest.fn()
        }),
        circle: jest.fn().mockReturnValue({
          setOrigin: jest.fn().mockReturnThis(),
          setStrokeStyle: jest.fn().mockReturnThis(),
          setFillStyle: jest.fn().mockReturnThis(),
          destroy: jest.fn()
        })
      }
    };

    // Mock Player
    mockPlayer = {
      id: "1",
      name: "Test Player",
      color: "#FF0000",
      money: 50,
      trainType: TrainType.Freight,
      turnNumber: 1,
      trainState: {
        position: null,
        remainingMovement: 9,
        movementHistory: [],
        loads: []
      },
      hand: []
    };

    trainCard = new TrainCard(mockScene, 0, 0, mockPlayer);
  });

  it("should create train card with correct image", () => {
    expect(mockScene.add.image).toHaveBeenCalledWith(0, 0, "train_card_freight");
  });

  it("should create correct number of load slots based on train type", () => {
    // Freight train should have 2 load slots
    expect(mockScene.add.rectangle).toHaveBeenCalledTimes(2);

    // Reset mocks
    jest.clearAllMocks();

    // Test Heavy Freight train (3 slots)
    mockPlayer.trainType = TrainType.HeavyFreight;
    trainCard = new TrainCard(mockScene, 0, 0, mockPlayer);
    expect(mockScene.add.rectangle).toHaveBeenCalledTimes(3);
  });

  it("should update train card image when train type changes", () => {
    const trainImage = mockScene.add.image.mock.results[0].value;
    mockPlayer.trainType = TrainType.FastFreight;
    trainCard.updateTrainType();
    // The existing TrainCard image should be re-textured.
    expect(trainImage.setTexture).toHaveBeenCalledWith("train_card_fastfreight");
  });

  // Circle centers measured from the card images, in unscaled image pixels.
  it.each([
    [TrainType.Freight, [[311, 1122], [523, 1122]]],
    [TrainType.FastFreight, [[311, 1106], [523, 1106]]],
    [TrainType.HeavyFreight, [[311, 1117], [522, 1117], [734, 1117]]],
    [TrainType.Superfreight, [[262, 1088], [511, 1088], [760, 1088]]],
  ])("should center load slots on the circles printed on the %s card", (trainType: TrainType, centers: number[][]): void => {
    mockScene.add.rectangle.mockClear();
    mockPlayer.trainType = trainType;
    trainCard = new TrainCard(mockScene, 0, 0, mockPlayer);

    const slots = mockScene.add.rectangle.mock.calls;
    expect(slots).toHaveLength(centers.length);
    centers.forEach(([x, y]: number[], i: number): void => {
      // The mock card is 200x300, so its top-left is at (-100, -150).
      expect(slots[i][0]).toBeCloseTo(x * 0.165 - 100);
      expect(slots[i][1]).toBeCloseTo(y * 0.165 - 150);
    });
  });

  it("should reposition slots and loads when switching between trains of equal capacity", () => {
    mockPlayer.trainType = TrainType.HeavyFreight;
    mockPlayer.trainState.loads = [LoadType.Coal];
    trainCard = new TrainCard(mockScene, 0, 0, mockPlayer);
    trainCard.updateLoads();
    const [heavyX, heavyY] = mockScene.add.circle.mock.calls[0];
    mockScene.add.circle.mockClear();

    mockPlayer.trainType = TrainType.Superfreight;
    trainCard.updateTrainType();

    expect(mockScene.add.circle).toHaveBeenCalledTimes(1);
    const [superX, superY] = mockScene.add.circle.mock.calls[0];
    expect(superX).toBeLessThan(heavyX);
    expect(superY).toBeLessThan(heavyY);
  });

  it("should update load slots based on current loads", () => {
    // Add a load
    mockPlayer.trainState.loads = [LoadType.Coal];
    trainCard.updateLoads();

    // Verify slots have correct fill styles
    const calls = mockScene.add.rectangle().setFillStyle.mock.calls;
    expect(calls).toEqual(
      expect.arrayContaining([
        [0x444444, 0.3]
      ])
    );
  });

  it("should attach load tokens to the card container at the slot's local position", () => {
    // Tokens must be direct local children of the card container so they keep
    // following it when the hand panel is laid out or swiped on narrow screens.
    const trainContainer = mockScene.rexUI.add.container.mock.results[0].value;
    const [slotX, slotY] = mockScene.add.rectangle.mock.calls[0];
    mockPlayer.trainState.loads = [LoadType.Coal];
    trainContainer.addLocal.mockClear();

    trainCard.updateLoads();

    expect(mockScene.add.circle).toHaveBeenCalledWith(slotX, slotY, 14, 0xffffff);
    expect(mockScene.add.image).toHaveBeenCalledWith(slotX, slotY, "loadtoken-coal");
    expect(trainContainer.addLocal).toHaveBeenCalledTimes(2);
    // No nested token container: only the card's own container exists.
    expect(mockScene.rexUI.add.container).toHaveBeenCalledTimes(1);
  });

  it("should clean up resources on destroy", () => {
    const trainContainer = mockScene.rexUI.add.container.mock.results[0].value;
    trainCard.destroy();
    // TrainCard uses rexUI ContainerLite now
    expect(trainContainer.destroy).toHaveBeenCalled();
  });
}); 