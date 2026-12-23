import 'jest-canvas-mock';
import { SettingsScene } from '../scenes/SettingsScene';
import { FullGameState, Player, PlayerColor, TrainType } from '../../shared/types/GameTypes';

// The city search pulls in an ESM-only Phaser plugin; it is not under test here.
jest.mock('../components/CityListDropDown', () => ({
    CityListDropDown: jest.fn(),
}));

const GAME_ID = 'game-1';
const CREATOR_USER_ID = 'user-creator';
const MEMBER_USER_ID = 'user-member';
const THIRD_USER_ID = 'user-third';

function makePlayer(id: string, userId: string, name: string, color: string): Player {
    return {
        id,
        userId,
        name,
        color,
        money: 50,
        trainType: TrainType.Freight,
        turnNumber: 1,
        trainState: {
            position: null,
            movementHistory: [],
            remainingMovement: 9,
            loads: [],
        },
        hand: [],
    };
}

function makeGameState(): FullGameState {
    return {
        id: GAME_ID,
        players: [
            makePlayer('player-creator', CREATOR_USER_ID, 'Creator', PlayerColor.RED),
            makePlayer('player-member', MEMBER_USER_ID, 'Member', PlayerColor.BLUE),
            makePlayer('player-third', THIRD_USER_ID, 'Third', PlayerColor.GREEN),
        ],
        currentPlayerIndex: 2,
        status: 'active',
        maxPlayers: 6,
    };
}

function jsonResponse(status: number, body: unknown): Partial<Response> {
    return {
        ok: status >= 200 && status < 300,
        status,
        json: () => Promise.resolve(body),
    };
}

describe('SettingsScene', () => {
    let scene: SettingsScene;
    let fetchMock: jest.Mock;
    /** Responses for the action endpoints, keyed by HTTP method. */
    let actionResponses: Record<string, Partial<Response>>;

    function signInAs(userId: string): void {
        localStorage.setItem('eurorails.user', JSON.stringify({ id: userId }));
        localStorage.setItem('eurorails.jwt', `token-${userId}`);
    }

    function textLabels(): string[] {
        return (scene.add.text as jest.Mock).mock.calls.map((call) => call[2] as string);
    }

    function actionCall(): [string, RequestInit & { headers: Record<string, string> }] {
        const call = fetchMock.mock.calls.find(([url]) => !String(url).includes('/api/lobby/'));
        expect(call).toBeDefined();
        return call as [string, RequestInit & { headers: Record<string, string> }];
    }

    async function openSettings(): Promise<void> {
        scene.init({ gameState: makeGameState() });
        await scene.create();
    }

    beforeEach(() => {
        // setupTests stubs localStorage with no-op mocks; back it with a real store.
        const store = new Map<string, string>();
        (localStorage.getItem as jest.Mock).mockImplementation((key: string) => store.get(key) ?? null);
        (localStorage.setItem as jest.Mock).mockImplementation((key: string, value: string) => {
            store.set(key, value);
        });
        (localStorage.removeItem as jest.Mock).mockImplementation((key: string) => {
            store.delete(key);
        });
        actionResponses = {};
        fetchMock = jest.fn((url: string, options: RequestInit = {}) => {
            if (String(url).includes(`/api/lobby/games/${GAME_ID}`)) {
                return Promise.resolve(jsonResponse(200, {
                    data: { joinCode: 'ABC123', createdBy: CREATOR_USER_ID },
                }));
            }
            const response = actionResponses[options.method ?? 'GET'];
            return Promise.resolve(response ?? jsonResponse(500, { error: 'unexpected request' }));
        });
        global.fetch = fetchMock as unknown as typeof fetch;

        scene = new SettingsScene();
        const chainable = (): Record<string, jest.Mock> => {
            const obj: Record<string, jest.Mock> = {};
            ['setOrigin', 'setInteractive', 'on', 'setStrokeStyle', 'setFillStyle', 'setText'].forEach((method) => {
                obj[method] = jest.fn(() => obj);
            });
            return obj;
        };
        scene.add = {
            text: jest.fn(chainable),
            rectangle: jest.fn(chainable),
            container: jest.fn(() => ({ add: jest.fn(), destroy: jest.fn(), setMask: jest.fn(), y: 0 })),
            dom: jest.fn(chainable),
            existing: jest.fn(),
        } as any;
        scene.children = { removeAll: jest.fn() } as any;
        scene.scale = { width: 800, height: 600 } as any;
        scene.time = { delayedCall: jest.fn() } as any;
        scene.scene = {
            stop: jest.fn(),
            resume: jest.fn(),
            get: jest.fn().mockReturnValue({ gameState: {}, events: { emit: jest.fn() } }),
        } as any;
    });

    afterEach(() => {
        jest.resetAllMocks();
    });

    describe('which actions are shown', () => {
        it('shows the creator Edit on their own row, Delete on the others, and End Game', async () => {
            signInAs(CREATOR_USER_ID);
            await openSettings();

            const labels = textLabels();
            expect(labels.filter((label) => label === 'Edit')).toHaveLength(1);
            expect(labels.filter((label) => label === 'Delete')).toHaveLength(2);
            expect(labels).toContain('End Game');
        });

        it('shows a non-creator only Edit on their own row', async () => {
            signInAs(MEMBER_USER_ID);
            await openSettings();

            const labels = textLabels();
            expect(labels.filter((label) => label === 'Edit')).toHaveLength(1);
            expect(labels).not.toContain('Delete');
            expect(labels).not.toContain('End Game');
            expect(labels).toContain('Back to Lobby');
            expect(labels).toContain('Back to Game');
        });

        it('hides Delete from the creator when only two players remain', async () => {
            signInAs(CREATOR_USER_ID);
            const gameState = makeGameState();
            gameState.players.pop();
            scene.init({ gameState });
            await scene.create();

            expect(textLabels()).not.toContain('Delete');
        });
    });

    describe('the Stats tab', () => {
        const stats = {
            gameId: GAME_ID,
            status: 'completed',
            winnerPlayerId: 'player-creator',
            players: [
                {
                    playerId: 'player-creator', name: 'Creator', color: PlayerColor.RED, isBot: false, isWinner: true,
                    cash: 262, debtOwed: 0, trainType: 'superfreight', trackSections: 84, trackCost: 163,
                    loadsDelivered: 14, totalPayout: 301,
                    highestPayout: { loadType: 'Wine', city: 'Berlin', payment: 42 },
                    feesPaid: 12, feesReceived: 20,
                },
                {
                    playerId: 'player-member', name: 'Member', color: PlayerColor.BLUE, isBot: false, isWinner: false,
                    cash: 90, debtOwed: 20, trainType: 'freight', trackSections: 30, trackCost: 55,
                    loadsDelivered: 0, totalPayout: 0, highestPayout: null,
                    feesPaid: 20, feesReceived: 12,
                },
            ],
        };

        async function openCompletedGame(): Promise<void> {
            scene.init({ gameState: { ...makeGameState(), status: 'completed' } });
            await scene.create();
        }

        it('opens a completed game on its stats, fetched with the token', async () => {
            signInAs(MEMBER_USER_ID);
            actionResponses.GET = jsonResponse(200, stats);

            await openCompletedGame();

            const [url, options] = actionCall();
            expect(url).toContain(`/api/game/${GAME_ID}/stats`);
            expect(options.headers.Authorization).toBe(`Bearer token-${MEMBER_USER_ID}`);

            const labels = textLabels();
            expect(labels).toContain('🏆 Creator');
            expect(labels).toContain('Member');
            expect(labels).toEqual(expect.arrayContaining(['262M', '84 / 163M', '14', '301M', '42M', '—']));
            const notes = labels.find((label) => label.includes('Highest payout'));
            expect(notes).toContain('Creator delivered Wine to Berlin for ECU 42M.');
            expect(notes).toContain('Member owes the bank ECU 20M.');
        });

        it('says so when the stats cannot be loaded', async () => {
            signInAs(MEMBER_USER_ID);
            const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
            actionResponses.GET = jsonResponse(403, { error: 'FORBIDDEN' });

            await openCompletedGame();

            expect(textLabels()).toContain('Stats could not be loaded. Please try again.');
            consoleError.mockRestore();
        });

        it('offers the creator no End Game or Delete once the game is over', async () => {
            signInAs(CREATOR_USER_ID);
            actionResponses.GET = jsonResponse(200, stats);
            await openCompletedGame();

            // Switch to the Players tab, where those actions live during play.
            expect(textLabels()).toContain('Players');
            (scene as unknown as { activeTab: string }).activeTab = 'players';
            (scene.add.text as jest.Mock).mockClear();
            await scene.create();

            const labels = textLabels();
            expect(labels).not.toContain('End Game');
            expect(labels).not.toContain('Delete');
            expect(labels).toContain('Back to Lobby');
        });

        it('leaves out the join code, which is only for inviting players', async () => {
            signInAs(MEMBER_USER_ID);
            actionResponses.GET = jsonResponse(200, stats);

            await openCompletedGame();

            expect(textLabels()).not.toContain('ABC123');
        });

        it('gives each player a labelled card on a phone-width screen', async () => {
            signInAs(MEMBER_USER_ID);
            actionResponses.GET = jsonResponse(200, stats);
            scene.scale = { width: 412, height: 800 } as any;

            await openCompletedGame();

            const labels = textLabels();
            expect(labels).toEqual(expect.arrayContaining(['🏆 Creator', 'Cash 262M', 'Cash 90M']));
            // Every other column is labelled once per player, not once in a header.
            expect(labels.filter((label) => label === 'Track / cost')).toHaveLength(2);
            expect(labels.filter((label) => label === 'Fees in')).toHaveLength(2);
            expect(labels).toEqual(expect.arrayContaining(['84 / 163M', '14', '301M', '42M', '—']));

            // Nothing is drawn outside the screen.
            const xs = (scene.add.text as jest.Mock).mock.calls.map((call) => call[0] as number);
            expect(Math.min(...xs)).toBeGreaterThanOrEqual(0);
            expect(Math.max(...xs)).toBeLessThanOrEqual(412);
            const tabRects = (scene.add.rectangle as jest.Mock).mock.calls.filter((call) => call[3] === 34);
            expect(tabRects).toHaveLength(3);
            tabRects.forEach(([x, , width]) => {
                expect(x).toBeGreaterThanOrEqual(0);
                expect(x + width).toBeLessThanOrEqual(412);
            });
        });

        it('scrolls when the players do not all fit, as on a phone held sideways', async () => {
            signInAs(MEMBER_USER_ID);
            const sixPlayers = [0, 1, 2, 3, 4, 5].map((n) => ({
                ...stats.players[1], playerId: `player-${n}`, name: `Player ${n}`,
            }));
            actionResponses.GET = jsonResponse(200, { ...stats, players: sixPlayers });
            scene.scale = { width: 844, height: 390 } as any;
            const maskShape = {
                fillStyle: jest.fn(), fillRect: jest.fn(), createGeometryMask: jest.fn(() => ({})), destroy: jest.fn(),
            };
            scene.make = { graphics: jest.fn(() => maskShape) } as any;
            const handlers: Record<string, (...args: any[]) => void> = {};
            scene.input = {
                on: jest.fn((event: string, handler: (...args: any[]) => void) => { handlers[event] = handler; }),
                off: jest.fn(),
            } as any;

            await openCompletedGame();

            const container = (scene.add.container as jest.Mock).mock.results[0].value;
            expect(container.setMask).toHaveBeenCalled();
            const [, maskTop, , maskHeight] = maskShape.fillRect.mock.calls[0];
            expect(maskTop + maskHeight).toBeLessThanOrEqual(390);

            // The wheel moves the content up, and stops at the end of it.
            handlers.wheel({}, [], 0, 40);
            expect(container.y).toBe(-40);
            handlers.wheel({}, [], 0, 100000);
            const endY = container.y;
            expect(endY).toBeLessThan(-40);
            handlers.wheel({}, [], 0, -100000);
            expect(container.y).toBe(-0);

            // A drag inside the table scrolls it too.
            handlers.pointerdown({ x: 400, y: maskTop + 20, isDown: true });
            handlers.pointermove({ x: 400, y: maskTop - 10, isDown: true });
            expect(container.y).toBe(-30);
            handlers.pointerup();

            // Re-rendering drops the listeners so they do not pile up.
            const firstWheelHandler = handlers.wheel;
            await scene.create();
            expect(scene.input.off).toHaveBeenCalledWith('wheel', firstWheelHandler);
            expect(maskShape.destroy).toHaveBeenCalled();
        });

        it('does not fetch stats for a game in progress until the tab is opened', async () => {
            signInAs(MEMBER_USER_ID);
            await openSettings();

            expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/stats'))).toBe(false);
            expect(textLabels()).toContain('Stats');
        });
    });

    describe('editing a player', () => {
        it("sends the caller's own name and color to PATCH /api/players/me with the token", async () => {
            signInAs(MEMBER_USER_ID);
            await openSettings();
            actionResponses.PATCH = jsonResponse(200, {
                player: { id: 'player-member', name: 'Renamed', color: '#ffd700' },
            });
            const member = scene['gameState'].players[1];
            scene['editingPlayer'] = member;
            scene['nameInput'] = document.createElement('input');
            scene['nameInput'].value = '  Renamed ';
            scene['selectedColor'] = PlayerColor.YELLOW;

            await scene['savePlayerChanges']();

            const [url, options] = actionCall();
            expect(url).toContain('/api/players/me');
            expect(options.method).toBe('PATCH');
            expect(options.headers.Authorization).toBe(`Bearer token-${MEMBER_USER_ID}`);
            expect(JSON.parse(options.body as string)).toEqual({
                gameId: GAME_ID,
                name: 'Renamed',
                color: PlayerColor.YELLOW,
            });
            expect(scene['gameState'].players[1].name).toBe('Renamed');
            expect(scene['gameState'].players[1].color).toBe('#ffd700');
        });

        it("does not send anything for another player's row", async () => {
            signInAs(MEMBER_USER_ID);
            await openSettings();
            fetchMock.mockClear();
            scene['editingPlayer'] = scene['gameState'].players[0];
            scene['nameInput'] = document.createElement('input');
            scene['nameInput'].value = 'Hijacked';

            await scene['savePlayerChanges']();

            expect(fetchMock).not.toHaveBeenCalled();
            expect(scene['gameState'].players[0].name).toBe('Creator');
        });

        it('does not send an empty name', async () => {
            signInAs(MEMBER_USER_ID);
            await openSettings();
            fetchMock.mockClear();
            scene['editingPlayer'] = scene['gameState'].players[1];
            scene['nameInput'] = document.createElement('input');
            scene['nameInput'].value = '   ';

            await scene['savePlayerChanges']();

            expect(fetchMock).not.toHaveBeenCalled();
        });

        it('keeps the old name when the server refuses', async () => {
            signInAs(MEMBER_USER_ID);
            await openSettings();
            actionResponses.PATCH = jsonResponse(409, {
                error: 'Conflict',
                details: 'Color already taken by another player',
            });
            scene['editingPlayer'] = scene['gameState'].players[1];
            scene['nameInput'] = document.createElement('input');
            scene['nameInput'].value = 'Renamed';
            scene['selectedColor'] = PlayerColor.RED;

            await scene['savePlayerChanges']();

            expect(scene['gameState'].players[1].name).toBe('Member');
            expect(textLabels()).toContain('Color already taken by another player');
        });
    });

    describe('deleting a player', () => {
        it('calls DELETE /api/game/:id/players/:playerId with the token and applies the new turn index', async () => {
            signInAs(CREATOR_USER_ID);
            await openSettings();
            actionResponses.DELETE = jsonResponse(200, { currentPlayerIndex: 1 });
            const member = scene['gameState'].players[1];

            await scene['deletePlayer'](member);

            const [url, options] = actionCall();
            expect(url).toContain(`/api/game/${GAME_ID}/players/player-member`);
            expect(options.method).toBe('DELETE');
            expect(options.headers.Authorization).toBe(`Bearer token-${CREATOR_USER_ID}`);
            expect(scene['gameState'].players.map((p) => p.id)).toEqual(['player-creator', 'player-third']);
            expect(scene['gameState'].currentPlayerIndex).toBe(1);
        });

        it('keeps the player when the server refuses', async () => {
            signInAs(MEMBER_USER_ID);
            await openSettings();
            actionResponses.DELETE = jsonResponse(403, {
                error: 'Forbidden',
                details: 'Only the game creator can delete a player',
            });

            await scene['deletePlayer'](scene['gameState'].players[2]);

            expect(scene['gameState'].players).toHaveLength(3);
            expect(textLabels()).toContain('Only the game creator can delete a player');
        });
    });

    describe('ending the game', () => {
        it('calls POST /api/game/:id/end with the token and leaves the game', async () => {
            signInAs(CREATOR_USER_ID);
            await openSettings();
            actionResponses.POST = jsonResponse(200, { message: 'Game ended successfully' });

            await scene['endGame']();

            const [url, options] = actionCall();
            expect(url).toContain(`/api/game/${GAME_ID}/end`);
            expect(options.method).toBe('POST');
            expect(options.headers.Authorization).toBe(`Bearer token-${CREATOR_USER_ID}`);
            expect(scene.scene.stop).toHaveBeenCalledWith('GameScene');
        });

        it('stays in the game when the server refuses', async () => {
            signInAs(MEMBER_USER_ID);
            await openSettings();
            actionResponses.POST = jsonResponse(403, {
                error: 'Forbidden',
                details: 'Only the game creator can end the game',
            });

            await scene['endGame']();

            expect(scene.scene.stop).not.toHaveBeenCalled();
            expect(textLabels()).toContain('Only the game creator can end the game');
        });
    });
});
