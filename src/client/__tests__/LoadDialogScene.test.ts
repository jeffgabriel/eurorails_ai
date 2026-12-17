import 'jest-canvas-mock';
import { LoadDialogScene } from '../scenes/LoadDialogScene';
import { CityData, FullGameState, Player, PlayerColor, TrainType } from '../../shared/types/GameTypes';
import { LoadType } from '../../shared/types/LoadTypes';

const mockLoadService = {
    loadInitialState: jest.fn(),
    refreshDroppedLoads: jest.fn(),
    getCityLoadDetails: jest.fn(),
    getLoadsReplacedByDrop: jest.fn(),
    applyServerUpdate: jest.fn(),
    adjustTrayCount: jest.fn(),
};

jest.mock('../services/LoadService', () => ({
    LoadService: { getInstance: (): unknown => mockLoadService },
}));
jest.mock('../services/GameStateService');

interface MockGameObject {
    [method: string]: jest.Mock;
}

interface RecordedCall {
    x: number;
    y: number;
    width?: number;
    height?: number;
    label?: string;
    object: MockGameObject;
}

describe('LoadDialogScene', () => {
    let scene: LoadDialogScene;
    let player: Player;
    let rectangles: RecordedCall[];
    let texts: RecordedCall[];
    let containers: RecordedCall[];
    let resizeHandler: (() => void) | undefined;
    let onClose: jest.Mock;
    let playerStateService: Record<string, jest.Mock>;

    function chainable(extra: string[] = []): MockGameObject {
        const obj: MockGameObject = {};
        [
            'setOrigin', 'setInteractive', 'on', 'setFillStyle', 'setText', 'setFontSize',
            'setScrollFactor', 'setDepth', 'setSize', 'setPosition', 'setScale', 'add',
            'removeAll', 'destroy', ...extra,
        ].forEach((method) => {
            obj[method] = jest.fn(() => obj);
        });
        return obj;
    }

    function setViewport(width: number, height: number): void {
        (scene.scale as unknown as { width: number; height: number }).width = width;
        (scene.scale as unknown as { width: number; height: number }).height = height;
    }

    async function openDialog(): Promise<void> {
        scene.init({
            city: { name: 'Hamburg' } as unknown as CityData,
            player,
            gameState: { id: 'game-1' } as unknown as FullGameState,
            playerStateService: playerStateService as any,
            onClose,
            onUpdateTrainCard: jest.fn(),
            onUpdateHandDisplay: jest.fn(),
            uiManager: { setupUIOverlay: jest.fn() } as any,
            turnActionManager: null,
        });
        await scene.create();
    }

    /** The dialog container is the first container the scene creates. */
    function dialogContainer(): RecordedCall {
        return containers[0];
    }

    function latestScale(): number {
        const calls = dialogContainer().object.setScale.mock.calls;
        return calls[calls.length - 1][0] as number;
    }

    /** Containers created after `from`: the close button first, then one per load button. */
    function childContainersSince(from: number): RecordedCall[] {
        return containers.slice(from);
    }

    function toScreen(local: { x: number; y: number }): { x: number; y: number } {
        const scale = latestScale();
        return {
            x: scene.scale.width / 2 + local.x * scale,
            y: scene.scale.height / 2 + local.y * scale,
        };
    }

    function pressButtonLabelled(label: string): void {
        // Each button's label text is created right after its rectangle.
        const text = texts.filter((entry) => entry.label === label).pop();
        expect(text).toBeDefined();
        const textIndex = texts.indexOf(text!);
        const rect = rectangles
            .filter((entry) => entry.object.on.mock.calls.some(([event]) => event === 'pointerdown'))
            .find((entry) => (entry as RecordedCall & { order: number }).order
                === (texts[textIndex] as RecordedCall & { order: number }).order - 1);
        expect(rect).toBeDefined();
        const [, handler] = rect!.object.on.mock.calls.find(([event]) => event === 'pointerdown')!;
        handler();
    }

    beforeEach(() => {
        rectangles = [];
        texts = [];
        containers = [];
        resizeHandler = undefined;
        onClose = jest.fn();
        let order = 0;

        player = {
            id: 'player-1',
            userId: 'user-1',
            name: 'jeff',
            color: PlayerColor.RED,
            money: 10,
            trainType: TrainType.Freight,
            turnNumber: 3,
            trainState: {
                position: null,
                movementHistory: [],
                remainingMovement: 9,
                loads: [LoadType.Machinery, LoadType.Imports],
            },
            hand: [],
        } as unknown as Player;

        playerStateService = {
            getLocalPlayer: jest.fn(() => player),
            pickupLoad: jest.fn(),
            dropLoad: jest.fn(),
            deliverLoad: jest.fn(),
        };

        mockLoadService.loadInitialState.mockResolvedValue(undefined);
        mockLoadService.refreshDroppedLoads.mockResolvedValue(undefined);
        mockLoadService.getLoadsReplacedByDrop.mockReturnValue([]);
        mockLoadService.getCityLoadDetails.mockReturnValue([{ loadType: LoadType.Imports, count: 3 }]);

        scene = new LoadDialogScene();
        scene.add = {
            rectangle: jest.fn((x: number, y: number, width: number, height: number) => {
                const object = chainable();
                rectangles.push({ x, y, width, height, object, order: order++ } as RecordedCall);
                return object;
            }),
            text: jest.fn((x: number, y: number, label: string) => {
                const object = chainable();
                texts.push({ x, y, label, object, order: order++ } as RecordedCall);
                return object;
            }),
            container: jest.fn((x: number, y: number) => {
                const object = chainable();
                containers.push({ x, y, object });
                return object;
            }),
        } as any;
        scene.scale = {
            width: 390,
            height: 700,
            on: jest.fn((event: string, handler: () => void) => {
                if (event === 'resize') resizeHandler = handler;
            }),
            off: jest.fn(),
        } as any;
        scene.input = { setTopOnly: jest.fn() } as any;
        scene.events = { once: jest.fn() } as any;
        scene.time = {
            // Run debounced work immediately.
            delayedCall: jest.fn((_delay: number, callback: () => void) => {
                callback();
                return { remove: jest.fn() };
            }),
            addEvent: jest.fn(),
        } as any;
    });

    afterEach(() => {
        jest.clearAllMocks();
    });

    it('shows a section heading and a button for each available action', async () => {
        await openDialog();

        const labels = texts.map((entry) => entry.label);
        expect(labels).toContain('Hamburg - Load Operations');
        expect(labels).toContain('Available for Pickup:');
        expect(labels).toContain('Drop Loads:');
        expect(labels).not.toContain('Can be Delivered:');
        expect(labels).toContain(`${LoadType.Imports} (3)`);
        expect(labels).toContain(`${LoadType.Machinery} (1)`);
        expect(labels).toContain(`${LoadType.Imports} (1)`);
    });

    it.each([
        [390, 700],
        [495, 536],
        [700, 390],
        [1920, 1080],
    ])('keeps the close button and every load button on screen at %i x %i', async (width, height) => {
        setViewport(width, height);
        await openDialog();

        expect(dialogContainer().object.setPosition).toHaveBeenLastCalledWith(width / 2, height / 2);

        const scale = latestScale();
        const children = childContainersSince(1);
        // Close button + 1 pickup + 2 drop buttons.
        expect(children).toHaveLength(4);

        // The close button is centred on its container; its hit area is the first rectangle after the panel.
        const closeHit = rectangles[2];
        const closeCentre = toScreen(children[0]);
        expect(closeCentre.x - (closeHit.width! * scale) / 2).toBeGreaterThanOrEqual(0);
        expect(closeCentre.x + (closeHit.width! * scale) / 2).toBeLessThanOrEqual(width);
        expect(closeCentre.y - (closeHit.height! * scale) / 2).toBeGreaterThanOrEqual(0);
        expect(closeCentre.y + (closeHit.height! * scale) / 2).toBeLessThanOrEqual(height);

        // Load buttons are anchored at their top-left corner; their rectangles are the 180-or-wider ones at (0, 0).
        const buttonRects = rectangles.filter((entry) =>
            entry.object.setOrigin.mock.calls.some(([origin]) => origin === 0) && entry !== rectangles[0]);
        expect(buttonRects).toHaveLength(3);
        children.slice(1).forEach((button, index) => {
            const topLeft = toScreen(button);
            expect(topLeft.x).toBeGreaterThanOrEqual(0);
            expect(topLeft.y).toBeGreaterThanOrEqual(0);
            expect(topLeft.x + buttonRects[index].width! * scale).toBeLessThanOrEqual(width);
            expect(topLeft.y + buttonRects[index].height! * scale).toBeLessThanOrEqual(height);
        });
    });

    it('sizes the panel to the viewport on a narrow phone instead of a fixed 700 x 420', async () => {
        await openDialog();

        // rectangles[0] is the overlay, rectangles[1] the panel background.
        const panel = rectangles[1];
        expect(panel.width).toBeLessThanOrEqual(390);
        expect(latestScale()).toBe(1);
    });

    it('closes when the close button is pressed', async () => {
        await openDialog();

        const closeHit = rectangles[2];
        const [, handler] = closeHit.object.on.mock.calls.find(([event]) => event === 'pointerdown')!;
        handler();

        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('lays the dialog out again when the viewport is resized', async () => {
        setViewport(1920, 1080);
        await openDialog();
        const overlay = rectangles[0];
        const containersBefore = containers.length;
        expect(resizeHandler).toBeDefined();

        setViewport(390, 700);
        resizeHandler!();
        await Promise.resolve();
        await Promise.resolve();

        expect(overlay.object.setSize).toHaveBeenCalledWith(390, 700);
        expect(dialogContainer().object.removeAll).toHaveBeenCalledWith(true);
        expect(dialogContainer().object.setPosition).toHaveBeenLastCalledWith(195, 350);
        // Close button and the three load buttons were rebuilt.
        expect(containers.length - containersBefore).toBe(4);
        childContainersSince(containersBefore).forEach((child) => {
            const screen = toScreen(child);
            expect(screen.x).toBeGreaterThanOrEqual(0);
            expect(screen.x).toBeLessThanOrEqual(390);
        });
    });

    it('stops listening for resizes when the scene shuts down', async () => {
        await openDialog();

        const [event, shutdown] = (scene.events.once as jest.Mock).mock.calls[0];
        expect(event).toBe('shutdown');
        shutdown();

        expect(scene.scale.off).toHaveBeenCalledWith('resize', resizeHandler);
    });

    it('rebuilds with the new rows after a load is dropped', async () => {
        await openDialog();
        playerStateService.dropLoad.mockResolvedValue({
            ok: true,
            result: { updatedLoads: [LoadType.Imports] },
        });
        const containersBefore = containers.length;

        pressButtonLabelled(`${LoadType.Machinery} (1)`);
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(playerStateService.dropLoad).toHaveBeenCalledWith('Hamburg', LoadType.Machinery, 'game-1');
        // Close button + 1 pickup + the 1 remaining drop button.
        expect(containers.length - containersBefore).toBe(3);
    });

    it('shows a server rejection on the error line inside the panel', async () => {
        await openDialog();
        playerStateService.dropLoad.mockResolvedValue({ ok: false, error: 'Not your turn' });

        pressButtonLabelled(`${LoadType.Machinery} (1)`);
        await new Promise((resolve) => setTimeout(resolve, 0));

        const error = texts.find((entry) => entry.label === 'Not your turn');
        expect(error).toBeDefined();
        const panel = rectangles[1];
        expect(Math.abs(error!.y)).toBeLessThan(panel.height! / 2);
    });

    describe('when a drop would replace the load already in the city', () => {
        const WARNING = `Dropping ${LoadType.Machinery} will return ${LoadType.Oil} to the tray.\n`
            + 'Hamburg can only hold one dropped load.';
        const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

        beforeEach(async () => {
            mockLoadService.getLoadsReplacedByDrop.mockReturnValue([LoadType.Oil]);
            await openDialog();
            pressButtonLabelled(`${LoadType.Machinery} (1)`);
            await settle();
        });

        it('asks first, naming the load that goes back to the tray', () => {
            expect(mockLoadService.getLoadsReplacedByDrop).toHaveBeenCalledWith('Hamburg', LoadType.Machinery);
            expect(texts.map((entry) => entry.label)).toContain(WARNING);
            expect(playerStateService.dropLoad).not.toHaveBeenCalled();
        });

        it('drops the load once confirmed', async () => {
            playerStateService.dropLoad.mockResolvedValue({
                ok: true,
                result: { updatedLoads: [LoadType.Imports] },
            });

            pressButtonLabelled(`Drop ${LoadType.Machinery}`);
            await settle();

            expect(playerStateService.dropLoad).toHaveBeenCalledTimes(1);
            expect(playerStateService.dropLoad).toHaveBeenCalledWith('Hamburg', LoadType.Machinery, 'game-1');
            expect(player.trainState.loads).toEqual([LoadType.Imports]);
        });

        it('goes back to the load list without dropping when cancelled', async () => {
            const textsBefore = texts.length;

            pressButtonLabelled('Cancel');
            await settle();

            expect(playerStateService.dropLoad).not.toHaveBeenCalled();
            expect(texts.slice(textsBefore).map((entry) => entry.label)).toContain('Drop Loads:');
        });

        it('closes without dropping when the close button is pressed', () => {
            const closeText = texts.filter((entry) => entry.label === '×').pop() as RecordedCall & { order: number };
            // The touch area is drawn just before the visible button and its ×.
            const hitArea = rectangles.find((entry) =>
                (entry as RecordedCall & { order: number }).order === closeText.order - 2)!;
            const question = texts.find((entry) => entry.label === WARNING) as RecordedCall & { order: number };
            expect(closeText.order).toBeGreaterThan(question.order);

            hitArea.object.on.mock.calls.find(([event]) => event === 'pointerdown')![1]();

            expect(onClose).toHaveBeenCalledTimes(1);
            expect(playerStateService.dropLoad).not.toHaveBeenCalled();
        });

        it('keeps asking when the viewport is resized', async () => {
            const textsBefore = texts.length;

            setViewport(700, 390);
            resizeHandler!();
            await settle();

            const redrawn = texts.slice(textsBefore).map((entry) => entry.label);
            expect(redrawn).toContain(WARNING);
            expect(redrawn).not.toContain('Drop Loads:');
        });

        it('starts with the load list when the dialog is opened again', async () => {
            const textsBefore = texts.length;

            await openDialog();

            const redrawn = texts.slice(textsBefore).map((entry) => entry.label);
            expect(redrawn).toContain('Drop Loads:');
            expect(redrawn).not.toContain(WARNING);
        });
    });

    it('fetches the dropped loads when it opens, and still opens if that fails', async () => {
        const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        mockLoadService.refreshDroppedLoads.mockRejectedValue(new Error('offline'));

        await openDialog();

        expect(mockLoadService.refreshDroppedLoads).toHaveBeenCalledWith('game-1');
        expect(texts.map((entry) => entry.label)).toContain('Drop Loads:');
        expect(onClose).not.toHaveBeenCalled();
        logged.mockRestore();
    });
});
