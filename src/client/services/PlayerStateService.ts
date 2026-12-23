import { Player, TrainState, BorrowResult, FullGameState, GridPoint } from '../../shared/types/GameTypes';
import { LoadActionResult, LoadType } from '../../shared/types/LoadTypes';
import { DemandCard } from '../../shared/types/DemandCard';
import { config } from '../config/apiConfig';
import { authenticatedFetch } from './authenticatedFetch';
import { isSameMilepost, mergeServerPlayerState } from './mergeServerPlayerState';

/**
 * Sprite reposition needed after a server refresh; the scene applies it
 * (render concern stays scene-side).
 */
export interface RefreshSpriteUpdate {
    playerId: string;
    x: number;
    y: number;
    row: number;
    col: number;
}

/**
 * UI effects produced by a ferry turn transition; the scene applies them
 * (render concern stays scene-side).
 */
export interface FerryTransitionResult {
    newPosition?: GridPoint;
    arrivedAtCity?: GridPoint;
}

/** Outcome of a load pickup or drop request; `error` is text to show the player. */
export type LoadActionOutcome =
    | { ok: true; result: LoadActionResult }
    | { ok: false; error: string };

function isLoadActionResult(value: any): value is LoadActionResult {
    return Array.isArray(value?.updatedLoads)
        && Array.isArray(value?.droppedLoads)
        && Array.isArray(value?.trayChanges);
}

/**
 * Manages per-player state and operations for the local player
 * Separates player-specific concerns from shared game state
 */
export class PlayerStateService {
    private localPlayerId: string | null = null;
    private localPlayer: Player | null = null;
    /** Set once the game has ended: nobody has a turn in a finished game. */
    private gameOver = false;
    /** Requests of this client that move the train and are not answered yet. */
    private pendingTrainActions = 0;
    /** Counts those requests, so a refresh can tell that one was made while it waited. */
    private trainActionCount = 0;

    /**
     * True while this client is placing or moving the train, or undoing a move.
     * The server's position may then already be ahead of the one held here.
     */
    public isTrainActionPending(): boolean {
        return this.pendingTrainActions > 0;
    }

    private beginTrainAction(): void {
        this.pendingTrainActions++;
        this.trainActionCount++;
    }

    private endTrainAction(): void {
        this.pendingTrainActions--;
    }

    /**
     * Create a copy of a Player object but omit trainState.position.
     * This prevents accidental position overwrites when updating unrelated fields.
     */
    private createPlayerWithoutPosition(player: Player): Player {
        const playerCopy: Player = { ...player };
        if (playerCopy.trainState) {
            const trainStateWithoutPosition = {
                ...playerCopy.trainState
            };
            delete (trainStateWithoutPosition as any).position;
            playerCopy.trainState = trainStateWithoutPosition as any;
        }
        return playerCopy;
    }

    /**
     * Identifies and stores the local player based on authenticated user
     * @param players - Array of all players in the game
     * @returns true if local player was successfully identified
     */
    public initializeLocalPlayer(players: Player[]): boolean {
        try {
            // Get user from localStorage (same pattern as SetupScene.ts)
            const userJson = localStorage.getItem('eurorails.user');
            const userId = userJson ? (JSON.parse(userJson)?.id) : null;

            let matchingPlayer: Player | undefined;

            // First try: Match by userId if we have one
            if (userId) {
                matchingPlayer = players.find(player => player.userId === userId);
                
                if (matchingPlayer) {
                    this.localPlayerId = matchingPlayer.id;
                    this.localPlayer = matchingPlayer;
                    return true;
                }
            }

            // Second try: Fallback for single-player or legacy games without userId
            // Use the first player as local player
            if (players.length === 1) {
                matchingPlayer = players[0];
                this.localPlayerId = matchingPlayer.id;
                this.localPlayer = matchingPlayer;
                return true;
            }

            // Could not identify local player
            if (userId) {
                console.warn(`No player found for userId: ${userId}. Multiple players in game.`);
            } else {
                console.warn('No userId found and multiple players in game. Cannot identify local player.');
            }
            return false;
        } catch (error) {
            console.error('Error identifying local player:', error);
            return false;
        }
    }

    /**
     * Update local player reference when game state changes
     */
    public updateLocalPlayer(players: Player[]): void {
        if (!this.localPlayerId) {
            this.initializeLocalPlayer(players);
            return;
        }

        // Find the local player in the updated players array
        this.localPlayer = players.find(p => p.id === this.localPlayerId) || null;
        if (!this.localPlayer) {
            console.warn('Local player not found in updated player list');
        }
    }

    /**
     * Get the local player's ID
     */
    public getLocalPlayerId(): string | null {
        return this.localPlayerId;
    }

    /**
     * Get the local player object
     */
    public getLocalPlayer(): Player | null {
        return this.localPlayer;
    }

    /**
     * Check if local player is the currently active player
     */
    public isCurrentPlayer(currentPlayerIndex: number, players: Player[]): boolean {
        if (this.gameOver || !this.localPlayerId) {
            return false;
        }
        const currentPlayer = players[currentPlayerIndex];
        return currentPlayer?.id === this.localPlayerId;
    }

    /**
     * Mark the game finished (or not). While set, `isCurrentPlayer` is false for
     * everyone, which is what turns off train, track and undo interaction.
     */
    public setGameOver(gameOver: boolean): void {
        this.gameOver = gameOver;
    }

    /**
     * Check if a given player ID is the local player
     */
    public isLocalPlayer(playerId: string): boolean {
        return this.localPlayerId === playerId;
    }

    /**
     * Fetch current players from the server and merge them into gameState,
     * preserving object identity of existing player entries (callers hold
     * references across await points) and client-managed trainState fields
     * for the local player.
     * Returns sprite updates for other players with a server position, and for the
     * local player when another of their devices moved the train.
     * Errors are logged and yield an empty update list (matches prior contract).
     */
    public async refreshPlayersFromServer(
        gameId: string,
        gameState: FullGameState,
    ): Promise<{ spriteUpdates: RefreshSpriteUpdate[] }> {
        const spriteUpdates: RefreshSpriteUpdate[] = [];
        if (!gameId) {
            return { spriteUpdates };
        }

        const trainActionsBefore = this.trainActionCount;
        const pendingBefore = this.isTrainActionPending();
        try {
            const response = await authenticatedFetch(`${config.apiBaseUrl}/api/players/${gameId}`);

            if (!response.ok) {
                console.error('Failed to refresh player data:', response.status);
                return { spriteUpdates };
            }

            const players: Player[] = await response.json();
            // The rows may predate a train action made while they were fetched.
            const trainActionPending = pendingBefore || this.trainActionCount !== trainActionsBefore;

            players.forEach((serverPlayer: Player) => {
                const localPlayer = gameState.players.find(p => p.id === serverPlayer.id);
                if (localPlayer) {
                    const isLocalPlayer = this.localPlayerId === serverPlayer.id;
                    const oldPosition = localPlayer.trainState?.position;
                    const merged = mergeServerPlayerState(localPlayer, serverPlayer, isLocalPlayer, trainActionPending);

                    // Refresh-path policy: the full player GET omitting trainState for a
                    // non-local player means it was cleared server-side — reset instead of
                    // keeping stale local state (socket patches must NOT do this; partial
                    // rows there legitimately omit trainState).
                    if (!isLocalPlayer && !serverPlayer.trainState && localPlayer.trainState) {
                        merged.trainState = {
                            position: null,
                            remainingMovement: 0,
                            movementHistory: [],
                            loads: [],
                            lastTraversedEdge: undefined
                        };
                    }

                    // Mutate in place to preserve object identity
                    Object.assign(localPlayer, merged);

                    const newPosition = merged.trainState?.position;
                    if (newPosition && (!isLocalPlayer || !isSameMilepost(oldPosition, newPosition))) {
                        const { x, y, row, col } = newPosition;
                        spriteUpdates.push({ playerId: serverPlayer.id, x, y, row, col });
                    }
                } else {
                    gameState.players.push(serverPlayer);
                    if (serverPlayer.trainState?.position) {
                        const { x, y, row, col } = serverPlayer.trainState.position;
                        spriteUpdates.push({ playerId: serverPlayer.id, x, y, row, col });
                    }
                }
            });

            return { spriteUpdates };
        } catch (error) {
            console.error('Error refreshing player data:', error);
            return { spriteUpdates: [] };
        }
    }


    /**
     * Settle the local player's build cost for this turn.
     * Server-authoritative: the server charges its own recorded turn build cost
     * and resets it atomically; local money is set from the response. Safe to
     * repeat — an already-settled cost is not charged again.
     */
    public async settleBuildCost(gameId: string): Promise<boolean> {
        if (!this.localPlayer) {
            console.error('Cannot settle build cost: no local player');
            return false;
        }

        try {
            const response = await authenticatedFetch(`${config.apiBaseUrl}/api/players/settle-build-cost`, {
                method: 'POST',
                body: JSON.stringify({ gameId })
            });

            if (!response.ok) {
                const errorData = await response.json();
                console.error('Failed to settle build cost:', errorData);
                return false;
            }

            const result = await response.json();
            if (typeof result?.money === 'number') {
                this.localPlayer.money = result.money;
            }
            return true;
        } catch (error) {
            console.error('Error settling build cost:', error);
            return false;
        }
    }

    /**
     * Put the local player's train on the board at a city.
     * Server-authoritative: the server checks it is the player's turn, that the
     * train is not on the board yet and that the milepost is a city. Local state
     * is updated only after it succeeds.
     *
     * @returns null on success, or the reason the server gave for refusing.
     */
    public async placeTrain(
        x: number,
        y: number,
        row: number,
        col: number,
        gameId: string
    ): Promise<string | null> {
        const failed = 'Could not place your train';
        if (!this.localPlayer) {
            console.error('Cannot place train: no local player');
            return failed;
        }

        this.beginTrainAction();
        try {
            const response = await authenticatedFetch(`${config.apiBaseUrl}/api/players/place-train`, {
                method: 'POST',
                body: JSON.stringify({ gameId, to: { row, col } })
            });

            if (!response.ok) {
                const errorData = await response.json().catch(() => null);
                console.error('Failed to place train:', errorData);
                return typeof errorData?.details === 'string' ? errorData.details : failed;
            }

            if (!this.localPlayer.trainState) {
                this.localPlayer.trainState = {
                    position: null,
                    remainingMovement: 0,
                    movementHistory: [],
                    loads: [],
                    lastTraversedEdge: undefined
                };
            }
            this.localPlayer.trainState.position = { x, y, row, col };
            return null;
        } catch (error) {
            console.error('Error placing train:', error);
            return failed;
        } finally {
            this.endTrainAction();
        }
    }

    /** The server's reason for refusing the last move-train call, when it gave one. */
    private lastMoveError: string | null = null;

    public getLastMoveError(): string | null {
        return this.lastMoveError;
    }

    /**
     * Move train using the server-authoritative fee settlement endpoint.
     * This should be used for click-to-move during train operation.
     */
    public async moveTrainWithFees(
        to: { row: number; col: number; x: number; y: number },
        gameId: string,
        movementCost?: number
    ): Promise<{
        feeTotal: number;
        ownersUsed: string[];
        ownersPaid: Array<{ playerId: string; amount: number }>;
        updatedMoney: number;
        /** Mileposts the server counted for the move (absent from older servers). */
        milepostsMoved?: number;
        /** Mileposts the server will still allow this turn, half rate included (absent from older servers). */
        remainingMovement?: number;
    } | null> {
        if (!this.localPlayer) {
            console.error('Cannot move train: no local player');
            return null;
        }

        // Cleared before the request, so a call that throws leaves no earlier reason behind.
        this.lastMoveError = null;
        this.beginTrainAction();
        try {
            const response = await authenticatedFetch(`${config.apiBaseUrl}/api/players/move-train`, {
                method: 'POST',
                body: JSON.stringify({
                    gameId,
                    to,
                    movementCost
                })
            });

            if (!response.ok) {
                const errorData = await response.json().catch(() => ({}));
                console.error('Failed to move train:', errorData);
                this.lastMoveError = typeof errorData?.details === 'string' ? errorData.details : null;
                return null;
            }

            const result: any = await response.json();
            if (
                typeof result?.feeTotal !== 'number' ||
                !Array.isArray(result?.ownersUsed) ||
                !Array.isArray(result?.ownersPaid) ||
                typeof result?.updatedMoney !== 'number'
            ) {
                console.error('Invalid move-train response from server');
                return null;
            }

            // Update local state after success (server-authoritative)
            if (!this.localPlayer.trainState) {
                this.localPlayer.trainState = {
                    position: null,
                    remainingMovement: 0,
                    movementHistory: [],
                    loads: [],
                    lastTraversedEdge: undefined
                };
            }
            this.localPlayer.trainState.position = { x: to.x, y: to.y, row: to.row, col: to.col };
            this.localPlayer.money = result.updatedMoney;

            return {
                feeTotal: result.feeTotal,
                ownersUsed: result.ownersUsed,
                ownersPaid: result.ownersPaid,
                updatedMoney: result.updatedMoney,
                milepostsMoved: typeof result.milepostsMoved === 'number' ? result.milepostsMoved : undefined,
                remainingMovement: typeof result.remainingMovement === 'number' ? result.remainingMovement : undefined
            };
        } catch (error) {
            console.error('Error moving train:', error);
            return null;
        } finally {
            this.endTrainAction();
        }
    }

    /**
     * Pick up a load at the city the local player's train is in.
     * Server-authoritative: the server validates the action and owns the loads.
     */
    public async pickupLoad(city: string, loadType: LoadType, gameId: string): Promise<LoadActionOutcome> {
        return this.postLoadAction('pickup-load', city, loadType, gameId);
    }

    /**
     * Drop a load at the city the local player's train is in.
     * Server-authoritative: the server validates the action and owns the loads.
     */
    public async dropLoad(city: string, loadType: LoadType, gameId: string): Promise<LoadActionOutcome> {
        return this.postLoadAction('drop-load', city, loadType, gameId);
    }

    private async postLoadAction(
        route: 'pickup-load' | 'drop-load',
        city: string,
        loadType: LoadType,
        gameId: string
    ): Promise<LoadActionOutcome> {
        if (!this.localPlayer) {
            console.error(`Cannot ${route}: no local player`);
            return { ok: false, error: 'No local player' };
        }

        try {
            const response = await authenticatedFetch(`${config.apiBaseUrl}/api/players/${route}`, {
                method: 'POST',
                body: JSON.stringify({ gameId, city, loadType })
            });

            if (!response.ok) {
                const errorData: any = await response.json().catch(() => ({}));
                console.error(`Failed to ${route}:`, errorData);
                const details = typeof errorData?.details === 'string' ? errorData.details : null;
                return { ok: false, error: details || 'The server rejected that action.' };
            }

            const result: unknown = await response.json();
            if (!isLoadActionResult(result)) {
                console.error(`Invalid ${route} response from server`);
                return { ok: false, error: 'Unexpected response from the server.' };
            }

            this.setLocalLoads(result.updatedLoads);
            return { ok: true, result };
        } catch (error) {
            console.error(`Error in ${route}:`, error);
            return { ok: false, error: 'Could not reach the server. Please try again.' };
        }
    }

    /**
     * Undo the local player's last server-tracked action, which the caller
     * knows to be a load pickup or drop. Returns null on failure.
     */
    public async undoLoadAction(gameId: string): Promise<LoadActionResult | null> {
        if (!this.localPlayer) {
            console.error('Cannot undo load action: no local player');
            return null;
        }

        try {
            const response = await authenticatedFetch(`${config.apiBaseUrl}/api/players/undo-last-action`, {
                method: 'POST',
                body: JSON.stringify({ gameId })
            });

            if (!response.ok) {
                const errorData = await response.json().catch(() => ({}));
                console.error('Failed to undo load action:', errorData);
                return null;
            }

            const result: any = await response.json();
            if ((result?.kind !== 'pickup' && result?.kind !== 'drop') || !isLoadActionResult(result)) {
                console.error('Invalid undo-last-action(load) response from server');
                return null;
            }

            this.setLocalLoads(result.updatedLoads);
            return result;
        } catch (error) {
            console.error('Error undoing load action:', error);
            return null;
        }
    }

    private setLocalLoads(loads: LoadType[]): void {
        if (!this.localPlayer) return;
        if (!this.localPlayer.trainState) {
            this.localPlayer.trainState = {
                position: null,
                remainingMovement: 0,
                movementHistory: [],
                loads: [],
                lastTraversedEdge: undefined
            };
        }
        this.localPlayer.trainState.loads = loads;
    }

    /**
     * Deliver a load:
     * - Server-authoritative: compute payment + validate demand server-side
     * - Updates local state only after success
     */
    public async deliverLoad(
        city: string,
        loadType: LoadType,
        cardId: number,
        gameId: string
    ): Promise<{ payment: number; newCardId: number } | { restricted: true; reason: string } | null> {
        if (!this.localPlayer || !this.localPlayerId) {
            console.error('Cannot deliver load: no local player');
            return null;
        }

        try {
            const response = await authenticatedFetch(`${config.apiBaseUrl}/api/players/deliver-load`, {
                method: 'POST',
                body: JSON.stringify({
                    gameId: gameId,
                    city: city,
                    loadType: loadType,
                    cardId: cardId
                })
            });

            if (!response.ok) {
                const errorData = await response.json();
                console.error('Failed to deliver load:', errorData);
                return null;
            }

            const result = await response.json();

            // Handle game-state restrictions (e.g. active Strike blocking delivery)
            if (result.restricted) {
                return { restricted: true, reason: result.reason || 'Action restricted by active event' };
            }
            if (
                !result?.newCard ||
                typeof result.payment !== 'number' ||
                typeof result.updatedMoney !== 'number' ||
                !Array.isArray(result.updatedLoads)
            ) {
                console.error('Invalid deliver-load response from server');
                return null;
            }

            // Update loads (server-authoritative)
            if (!this.localPlayer.trainState) {
                this.localPlayer.trainState = {
                    position: null,
                    remainingMovement: 0,
                    movementHistory: [],
                    loads: [],
                    lastTraversedEdge: undefined
                };
            }
            this.localPlayer.trainState.loads = result.updatedLoads;

            // Update money (server-authoritative)
            this.localPlayer.money = result.updatedMoney;

            // Issue #176: Don't manually update hand here
            // The socket patch will update the hand with the authoritative server state
            // Manually updating here causes duplicates when the patch arrives

            return { payment: result.payment, newCardId: result.newCard.id };
        } catch (error) {
            console.error('Error delivering load:', error);
            return null;
        }
    }

    /**
     * Undo the last server-tracked per-turn action for the local player.
     * Currently used for undoing deliveries (restoring money/loads/hand + deck).
     */
    public async undoLastAction(gameId: string): Promise<boolean> {
        if (!this.localPlayer || !this.localPlayerId) {
            console.error('Cannot undo action: no local player');
            return false;
        }

        this.beginTrainAction();
        try {
            const response = await authenticatedFetch(`${config.apiBaseUrl}/api/players/undo-last-action`, {
                method: 'POST',
                body: JSON.stringify({ gameId })
            });

            if (!response.ok) {
                const errorData = await response.json().catch(() => ({}));
                console.error('Failed to undo last action:', errorData);
                return false;
            }

            const result: any = await response.json();
            const kind = result?.kind;

            if (kind === 'deliver') {
                if (
                    typeof result?.updatedMoney !== 'number' ||
                    typeof result?.updatedDebtOwed !== 'number' ||
                    !Array.isArray(result?.updatedLoads) ||
                    typeof result?.removedCardId !== 'number' ||
                    !result?.restoredCard
                ) {
                    console.error('Invalid undo-last-action(deliver) response from server');
                    return false;
                }

                if (!this.localPlayer.trainState) {
                    this.localPlayer.trainState = {
                        position: null,
                        remainingMovement: 0,
                        movementHistory: [],
                        loads: [],
                        lastTraversedEdge: undefined
                    };
                }

                this.localPlayer.money = result.updatedMoney;
                this.localPlayer.debtOwed = result.updatedDebtOwed;
                this.localPlayer.trainState.loads = result.updatedLoads;
                // Hand will be updated via socket patch (server is authoritative)
                // Do not manually update hand here to avoid race condition duplicates (Issue #195)
                // The server broadcasts the updated hand via state:patch after undo
                return true;
            }

            if (kind === 'move') {
                if (
                    typeof result?.updatedMoney !== 'number' ||
                    !result?.restoredPosition ||
                    typeof result?.restoredPosition?.row !== 'number' ||
                    typeof result?.restoredPosition?.col !== 'number'
                ) {
                    console.error('Invalid undo-last-action(move) response from server');
                    return false;
                }

                if (!this.localPlayer.trainState) {
                    this.localPlayer.trainState = {
                        position: null,
                        remainingMovement: 0,
                        movementHistory: [],
                        loads: [],
                        lastTraversedEdge: undefined
                    };
                }

                // Money is server-authoritative; position will be applied by TrainInteractionManager
                this.localPlayer.money = result.updatedMoney;
                return true;
            }

            console.error('Invalid undo-last-action response from server (unknown kind)');
            return false;
        } catch (error) {
            console.error('Error undoing last action:', error);
            return false;
        } finally {
            this.endTrainAction();
        }
    }

    /**
     * Borrow money from the bank (Mercy Rule)
     * Server-authoritative: API call first, update local state only after success
     *
     * @param gameId - The game ID
     * @param amount - Amount to borrow (1-20 ECU)
     * @returns BorrowResult on success, null on failure
     */
    public async borrowMoney(gameId: string, amount: number): Promise<BorrowResult | null> {
        if (!this.localPlayer || !this.localPlayerId) {
            console.error('Cannot borrow money: no local player');
            return null;
        }

        try {
            const response = await authenticatedFetch(`${config.apiBaseUrl}/api/players/borrow`, {
                method: 'POST',
                body: JSON.stringify({
                    gameId,
                    amount
                })
            });

            if (!response.ok) {
                const errorData = await response.json().catch(() => ({}));
                console.error('Failed to borrow money:', errorData);
                throw new Error(errorData.message || errorData.details || 'Failed to borrow money');
            }

            const result: BorrowResult = await response.json();
            if (
                typeof result?.borrowedAmount !== 'number' ||
                typeof result?.debtIncurred !== 'number' ||
                typeof result?.updatedMoney !== 'number' ||
                typeof result?.updatedDebtOwed !== 'number'
            ) {
                console.error('Invalid borrow response from server');
                return null;
            }

            // Update local state after success (server-authoritative)
            this.localPlayer.money = result.updatedMoney;
            this.localPlayer.debtOwed = result.updatedDebtOwed;

            return result;
        } catch (error) {
            console.error('Error borrowing money:', error);
            throw error; // Re-throw to allow UI to handle the error
        }
    }

    /**
     * Update the local player's train state
     */
    public updateTrainState(trainState: Partial<TrainState>): void {
        if (!this.localPlayer) {
            console.error('Cannot update train state: no local player');
            return;
        }

        if (!this.localPlayer.trainState) {
            this.localPlayer.trainState = {
                position: null,
                remainingMovement: 0,
                movementHistory: [],
                loads: [],
                lastTraversedEdge: undefined
            };
        }

        this.localPlayer.trainState = {
            ...this.localPlayer.trainState,
            ...trainState
        };
    }

    /**
     * Apply ferry state transitions at the start of a player's turn.
     * Mutates player.trainState only; the scene applies the returned UI
     * effects (train sprite move, city-arrival dialog).
     */
    public applyFerryTurnTransition(
        player: Player,
        resolveGridPoint: (row: number, col: number) => GridPoint | undefined
    ): FerryTransitionResult {
        if (!player.trainState.ferryState) {
            return {}; // Not at a ferry
        }

        if (player.trainState.ferryState.status === 'just_arrived') {
            // Flip status BEFORE resolving the destination: if the lookup
            // fails, the stale 'ready_to_cross' branch heals it next turn.
            player.trainState.ferryState.status = 'ready_to_cross';

            const otherSide = player.trainState.ferryState.otherSide;
            const actualOtherSide = resolveGridPoint(otherSide.row, otherSide.col);
            if (!actualOtherSide) {
                console.error(`Could not find grid point at ${otherSide.row},${otherSide.col}`);
                return {};
            }

            // Halve movement for this turn
            player.trainState.justCrossedFerry = true;

            // Ferry crossing resets the movement context; prior history is no
            // longer relevant for reversal detection rules.
            player.trainState.movementHistory = [];

            // Clear ferry state after successful crossing
            player.trainState.ferryState = undefined;

            return {
                newPosition: actualOtherSide,
                // Dublin/Belfast are ferry-city hybrids: arriving there should
                // show the load dialog.
                arrivedAtCity: actualOtherSide.city ? actualOtherSide : undefined,
            };
        }

        // Already 'ready_to_cross': the player didn't move last turn, so just
        // clear the ferry state and continue with normal movement.
        if (player.trainState.ferryState?.status === 'ready_to_cross') {
            player.trainState.ferryState = undefined;
        }
        return {};
    }
}

