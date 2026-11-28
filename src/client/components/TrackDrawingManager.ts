import 'phaser';
import { FullGameState, TerrainType, GridPoint } from '../../shared/types/GameTypes';
import { TrackSegment, PlayerTrackState } from '../../shared/types/TrackTypes';
import { MapRenderer } from './MapRenderer';
import { TrackService } from '../services/TrackService';
import {
    computeSegmentBuildCost,
    FerryChargeMode,
    SegmentCostContext,
    SegmentCostFerry,
    TrackCostCoord,
    TrackCostSegment,
} from '../../shared/services/trackBuildCost';
import {
    countSectionsAtMilepost,
    isNewSectionBlockedByCityLimit,
    isSectionLimitedCityType,
    MAX_SECTIONS_PER_PLAYER_AT_CITY,
} from '../../shared/services/cityEntryLimits';
import { getMajorCityLookup } from '../../shared/services/majorCityGroups';
import { diag } from '../utils/deviceDiagnostics';

export class TrackDrawingManager {
    /** Drawing snap radius (world px). Mileposts are 50×45 apart, so 15 left ~half the map unclickable. */
    static readonly DRAW_SNAP_RADIUS = 25;
    /** Bottom UI height used when no provider is set. */
    static readonly DEFAULT_BOTTOM_UI_HEIGHT = 200;
    /** Minimum time between drawing hints, so repeated misses don't stack toasts. */
    static readonly HINT_COOLDOWN_MS = 2500;
    /** Start-milepost glow: colour, ring radii (world px, outer to inner) with their alphas, and pulse timing. */
    static readonly START_GLOW_COLOR = 0xffd54a;
    static readonly START_GLOW_HALO_RADIUS = 20;
    static readonly START_GLOW_HALO_ALPHA = 0.18;
    static readonly START_GLOW_CORE_RADIUS = 13;
    static readonly START_GLOW_CORE_ALPHA = 0.35;
    static readonly START_GLOW_RING_RADIUS = 9;
    static readonly START_GLOW_RING_WIDTH = 3;
    static readonly START_GLOW_RING_ALPHA = 0.95;
    static readonly START_GLOW_PULSE_MIN_ALPHA = 0.45;
    static readonly START_GLOW_PULSE_MS = 650;
    private scene: Phaser.Scene;
    private mapContainer: Phaser.GameObjects.Container;
    private drawingGraphics: Phaser.GameObjects.Graphics;
    private previewGraphics: Phaser.GameObjects.Graphics;
    // Glow marking the explicitly selected start milepost (cleared on commit / selection reset)
    private startGlowGraphics: Phaser.GameObjects.Graphics | null = null;
    private startGlowTween: Phaser.Tweens.Tween | null = null;
    // Height of the bottom UI (hand panel or collapsed status bar); clicks over it are ignored
    private bottomUiHeightProvider: (() => number) | null = null;
    // Short user-facing hint for rejected clicks (e.g. a toast)
    private onDrawingHint: ((message: string) => void) | null = null;
    private lastHintAt: number = 0;
    private gameState: FullGameState;
    private playerTracks: Map<string, PlayerTrackState>;
    private gridPoints: GridPoint[][];
    
    // Performance optimization caches
    private networkNodesCache: Map<string, Set<string>> = new Map();
    private lastHoverPoint: { row: number; col: number } | null = null;
    private pathCache: Map<string, GridPoint[] | null> = new Map();
    private hoverThrottleTimer: number | null = null;
    
    // Drawing mode state
    private isDrawingMode: boolean = false;
    private isShiftModeActive: boolean = false;
    private currentSegments: TrackSegment[] = [];
    private lastClickedPoint: GridPoint | null = null;
    private turnBuildCost: number = 0;
    private validConnectionPoints: Set<GridPoint> = new Set();
    private previewPath: GridPoint[] = [];
    
    // Track building costs
    // Turn build budget (defaults to 20M, can be reduced to 15M after crossgrade)
    private turnBuildLimit: number = 20;

    private gameStateService: any; // Using 'any' to avoid circular dependency
    private trackService: TrackService;
    
    // Callback for cost updates
    private onCostUpdateCallback: ((cost: number) => void) | null = null;
    
    // Add this property to track the last displayed cost
    private lastDisplayedCost: number = 0;
    
    // Add this property to track the last path key
    private lastPathKey: string = '';
    
    // Add this property to track pending hover points
    private pendingHoverPoint: GridPoint | null = null;
    // Device diagnostics (?diag=1): hover activity between clicks (D1)
    private diagHoverCount: number = 0;
    private diagLastHoverAt: number = 0;
    
    // Add cost update queue
    private costUpdateQueue: {
        path: GridPoint[],
        cost: number,
        timestamp: number
    } | null = null;
    
    // Add property to store the update event handler
    private updateEventHandler: (() => void) | null = null;
    
    public segmentsDrawnThisTurn: TrackSegment[] = [];
    private onTrackSegmentAdded: ((segment: TrackSegment) => void) | null = null;
    private onTrackSegmentsCommitted: ((segments: TrackSegment[]) => void) | null = null;
    private onTrackSegmentsDiscarded: ((count: number) => void) | null = null;

    // When true, player may not enter drawing mode for the rest of the turn (e.g., after a full upgrade)
    private drawingDisabledForTurn: boolean = false;
    
    constructor(
        scene: Phaser.Scene, 
        mapContainer: Phaser.GameObjects.Container, 
        gameState: FullGameState,
        gridPoints: GridPoint[][],
        gameStateService?: any, // Using 'any' to avoid circular dependency
        trackService?: TrackService // Optional for testability
    ) {
        this.scene = scene;
        this.mapContainer = mapContainer;
        this.gameState = gameState;
        this.gridPoints = gridPoints;
        this.playerTracks = new Map();
        this.gameStateService = gameStateService;
        this.trackService = trackService || new TrackService();
        this.segmentsDrawnThisTurn = [];
        
        // Initialize drawing graphics
        this.drawingGraphics = this.scene.add.graphics();
        this.drawingGraphics.setDepth(1);
        this.mapContainer.add(this.drawingGraphics);
        
        this.previewGraphics = this.scene.add.graphics();
        this.previewGraphics.setDepth(2);  // Set higher depth to appear above tracks
        this.mapContainer.add(this.previewGraphics);

        this.startGlowGraphics = this.scene.add.graphics();
        this.startGlowGraphics.setDepth(3);
        this.mapContainer.add(this.startGlowGraphics);

        // Setup cost update handler
        this.setupCostUpdateHandler();
    }

    /**
     * Called immediately when a new segment is added during drawing mode (uncommitted).
     * Used to push each user action onto the unified undo stack in strict order.
     */
    public setOnTrackSegmentAdded(callback: ((segment: TrackSegment) => void) | null): void {
        this.onTrackSegmentAdded = callback;
    }

    /**
     * Provide the current height (px from the bottom of the screen) of the bottom UI —
     * the open hand panel or the collapsed status bar. Drawing clicks over it are ignored.
     */
    public setBottomUiHeightProvider(provider: (() => number) | null): void {
        this.bottomUiHeightProvider = provider;
    }

    /** Receive short hints explaining why a drawing click did nothing. */
    public setOnDrawingHint(callback: ((message: string) => void) | null): void {
        this.onDrawingHint = callback;
    }

    private getBottomUiHeight(): number {
        return this.bottomUiHeightProvider ? this.bottomUiHeightProvider() : TrackDrawingManager.DEFAULT_BOTTOM_UI_HEIGHT;
    }

    private showDrawingHint(message: string): void {
        const now = Date.now();
        if (!this.onDrawingHint || now - this.lastHintAt < TrackDrawingManager.HINT_COOLDOWN_MS) return;
        this.lastHintAt = now;
        this.onDrawingHint(message);
    }

    /** Highlight the selected start milepost with a pulsing glow. */
    private showStartGlow(point: GridPoint): void {
        const g = this.startGlowGraphics;
        if (!g) return;
        this.clearStartGlow();
        const T = TrackDrawingManager;
        const color = T.START_GLOW_COLOR;
        g.fillStyle(color, T.START_GLOW_HALO_ALPHA);
        g.fillCircle(point.x, point.y, T.START_GLOW_HALO_RADIUS);
        g.fillStyle(color, T.START_GLOW_CORE_ALPHA);
        g.fillCircle(point.x, point.y, T.START_GLOW_CORE_RADIUS);
        g.lineStyle(T.START_GLOW_RING_WIDTH, color, T.START_GLOW_RING_ALPHA);
        g.strokeCircle(point.x, point.y, T.START_GLOW_RING_RADIUS);
        g.setAlpha(1);
        if (this.scene.tweens) {
            this.startGlowTween = this.scene.tweens.add({
                targets: g,
                alpha: T.START_GLOW_PULSE_MIN_ALPHA,
                duration: T.START_GLOW_PULSE_MS,
                ease: 'Sine.easeInOut',
                yoyo: true,
                repeat: -1,
            });
        }
    }

    private clearStartGlow(): void {
        if (this.startGlowTween) {
            this.startGlowTween.stop();
            this.startGlowTween = null;
        }
        if (this.startGlowGraphics) {
            this.startGlowGraphics.clear();
            this.startGlowGraphics.setAlpha(1);
        }
    }

    /**
     * Called once after a successful save when drawing mode is exited, with all segments
     * that were just committed to the server.
     */
    public setOnTrackSegmentsCommitted(callback: ((segments: TrackSegment[]) => void) | null): void {
        this.onTrackSegmentsCommitted = callback;
    }

    /**
     * Called when the server refuses the track drawn in a session, with the number
     * of drawn (uncommitted) sections that were dropped.
     */
    public setOnTrackSegmentsDiscarded(callback: ((count: number) => void) | null): void {
        this.onTrackSegmentsDiscarded = callback;
    }

    /**
     * Uncommitted (in-drawing) segments are stored in `currentSegments` until drawing mode is exited.
     * These must be undoable before we start undoing other turn actions (e.g., train movement),
     * otherwise users see movement undo occur "before all track is undone".
     */
    public getUncommittedSegmentCount(): number {
        return this.currentSegments.length;
    }

    /**
     * Undo the most recently added uncommitted segment (does not persist to server).
     * Returns true if a segment was undone.
     */
    public undoLastUncommittedSegment(): boolean {
        if (this.currentSegments.length === 0) {
            return false;
        }

        const last = this.currentSegments.pop();
        if (!last) return false;

        // Adjust current-session cost (defensive clamp)
        this.turnBuildCost = Math.max(0, this.turnBuildCost - (last.cost || 0));

        // Redraw: committed tracks + remaining uncommitted segments
        this.drawingGraphics.clear();
        this.previewGraphics.clear();
        this.previewPath = [];
        this.drawAllTracks();
        this.currentSegments.forEach((seg) => this.drawTrackSegment(seg));

        // Clear caches and recompute valid connection points
        this.networkNodesCache.clear();
        this.pathCache.clear();
        this.updateValidConnectionPoints();

        // Clear click anchor so next build starts cleanly
        this.lastClickedPoint = null;
        this.clearStartGlow();

        // Update cost display (include any previously committed cost this turn)
        const currentPlayer = this.gameState.players[this.gameState.currentPlayerIndex];
        const playerTrackState = this.playerTracks.get(currentPlayer.id);
        const previousSessionsCost = playerTrackState ? playerTrackState.turnBuildCost : 0;
        const totalTurnCost = previousSessionsCost + this.turnBuildCost;
        this.onCostUpdateCallback?.(totalTurnCost);

        return true;
    }
    
    private setupCostUpdateHandler(): void {
        // Store the handler function so we can remove it later
        this.updateEventHandler = () => {
            if (this.costUpdateQueue) {
                const now = Date.now();
                const currentPlayer = this.gameState.players[this.gameState.currentPlayerIndex];
                const playerTrackState = this.playerTracks.get(currentPlayer.id);
                const previousSessionsCost = playerTrackState ? playerTrackState.turnBuildCost : 0;

                // Total cost = previous sessions + current session committed + preview
                const totalCost = previousSessionsCost + this.turnBuildCost + this.costUpdateQueue.cost;

                // Provide immediate feedback when the preview is unaffordable (or transitions back to affordable),
                // otherwise keep the 100ms debounce to reduce flicker during fast dragging.
                const isOverMoneyNow = totalCost > currentPlayer.money;
                const isOverTurnLimitNow = totalCost > this.turnBuildLimit;
                const isUnaffordableNow = isOverMoneyNow || isOverTurnLimitNow;

                const wasOverMoney = this.lastDisplayedCost > currentPlayer.money;
                const wasOverTurnLimit = this.lastDisplayedCost > this.turnBuildLimit;
                const wasUnaffordable = wasOverMoney || wasOverTurnLimit;

                const shouldFlushImmediately = isUnaffordableNow || (wasUnaffordable && !isUnaffordableNow);

                const minHoverMs = shouldFlushImmediately ? 0 : 100;
                if (now - this.costUpdateQueue.timestamp >= minHoverMs) {
                    this.processCostUpdate();
                }
            }
        };
        
        this.scene.events.on('update', this.updateEventHandler);
    }

    private processCostUpdate(): void {
        if (!this.costUpdateQueue || !this.onCostUpdateCallback) return;

        const currentPlayer = this.gameState.players[this.gameState.currentPlayerIndex];
        const playerTrackState = this.playerTracks.get(currentPlayer.id);
        const previousSessionsCost = playerTrackState ? playerTrackState.turnBuildCost : 0;
        // Total cost = previous sessions + current session committed + preview
        const totalCost = previousSessionsCost + this.turnBuildCost + this.costUpdateQueue.cost;

        // Only update if the cost has changed
        if (this.lastDisplayedCost !== totalCost) {
            this.lastDisplayedCost = totalCost;
            this.onCostUpdateCallback(totalCost);
        }

        // Clear the queue
        this.costUpdateQueue = null;
    }

    private queueCostUpdate(path: GridPoint[], cost: number): void {
        // Generate a unique key for this path
        const pathKey = path.map(p => `${p.row},${p.col}`).join('|');
        
        // Only queue if the path is different from the last one
        if (pathKey !== this.lastPathKey) {
            this.lastPathKey = pathKey;
            this.costUpdateQueue = {
                path,
                cost,
                timestamp: Date.now()
            };
        }
    }

    // Method to register a callback when the track cost changes
    public onCostUpdate(callback: (cost: number) => void): void {
        this.onCostUpdateCallback = callback;
    }

    public getPlayerTrackState(playerId: string): PlayerTrackState | undefined {
        return this.playerTracks.get(playerId);
    }

    /**
     * Derived per-turn state: has this player drawn/built any track this turn?
     */
    public hasDrawnThisTurn(): boolean {
        const currentPlayer = this.gameState.players?.[this.gameState.currentPlayerIndex];
        const committedTurnSpend = (this.playerTracks.get(currentPlayer?.id)?.turnBuildCost ?? 0) > 0;
        const uncommittedThisSession = this.currentSegments.length > 0;

        return committedTurnSpend || uncommittedThisSession;
    }

    public async loadExistingTracks(): Promise<void> {
        try {
            // Fetch all tracks for the current game
            const tracks: PlayerTrackState[] = await this.trackService.loadAllTracks(this.gameState.id);
            
            // Initialize playerTracks Map with loaded data
            tracks.forEach(trackState => {
                this.playerTracks.set(trackState.playerId, trackState);
            });

            // Draw all loaded tracks
            this.drawAllTracks();
            
        } catch (error) {
            throw error;
        }
    }

    public drawAllTracks(): void {
        // Clear existing tracks
        this.drawingGraphics.clear();
        
        // Draw all tracks for each player
        this.playerTracks.forEach((trackState, playerId) => {
            const player = this.gameState.players.find(p => p.id === playerId);
            if (player) {
                const color = parseInt(player.color.replace('#', '0x'));
                trackState.segments.forEach(segment => {
                    this.drawingGraphics.lineStyle(3, color, 1);
                    this.drawingGraphics.beginPath();
                    this.drawingGraphics.moveTo(segment.from.x, segment.from.y);
                    this.drawingGraphics.lineTo(segment.to.x, segment.to.y);
                    this.drawingGraphics.strokePath();
                });
            }
        });
    }

    public async toggleDrawingMode(): Promise<boolean> {
        // Toggle drawing mode state
        const oldMode = this.isDrawingMode;
        // Prevent entering drawing mode if disabled for the turn
        if (!this.isDrawingMode && this.drawingDisabledForTurn) {
            return false;
        }

        this.isDrawingMode = !this.isDrawingMode;
        diag.log('draw', this.isDrawingMode ? 'modeOn' : 'modeOff', { zoom: this.scene.cameras.main.zoom });
        
        if (this.isDrawingMode) {
            this.initializeDrawingMode();
        } else {
            await this.saveCurrentTracks();
            this.cleanupDrawingMode();
        }
        
        return this.isDrawingMode;
    }
    
    public get isInDrawingMode(): boolean {
        return this.isDrawingMode;
    }
    
    public getCurrentTurnBuildCost(): number {
        return this.turnBuildCost;
    }
    
    // Get the latest build cost for the current player
    public getLastBuildCost(playerId: string): number {
        const playerTrackState = this.playerTracks.get(playerId);
        return playerTrackState ? playerTrackState.turnBuildCost : 0;
    }
    
    // Clear the local copy of a player's per-turn build cost at end of turn.
    // The server resets the persisted turn_build_cost when it ends the turn.
    public clearLastBuildCost(playerId: string): void {
        const playerTrackState = this.playerTracks.get(playerId);
        if (playerTrackState) {
            playerTrackState.turnBuildCost = 0;
        }
    }
    
    // Helper method to check if a cost is valid against both turn budget and player money
    private isValidCost(additionalCost: number): boolean {
        const currentPlayer = this.gameState.players[this.gameState.currentPlayerIndex];
        const playerMoney = currentPlayer.money;
        
        // Get the current accumulated cost from previous sessions in this turn
        const playerTrackState = this.playerTracks.get(currentPlayer.id);
        const previousSessionsCost = playerTrackState ? playerTrackState.turnBuildCost : 0;
        
        // Total existing cost includes previous sessions and current unsaved session
        const totalExistingCost = previousSessionsCost + this.turnBuildCost;
        
        // Check against both the turn budget and the player's available money
        const isWithinBudget = totalExistingCost + additionalCost <= this.turnBuildLimit;
        const isWithinMoney = totalExistingCost + additionalCost <= playerMoney;
        const result = isWithinBudget && isWithinMoney;
        
        return result;
    }

    /**
     * Turn build limit helpers.
     * Default is 20M; crossgrade reduces it to 15M for the remainder of the turn.
     */
    public setTurnBuildLimit(limit: number): void {
        // Defensive clamp: only allow 0..20
        const clamped = Math.max(0, Math.min(20, Math.floor(limit)));
        this.turnBuildLimit = clamped;
    }

    public getTurnBuildLimit(): number {
        return this.turnBuildLimit;
    }

    public resetTurnBuildLimit(): void {
        this.turnBuildLimit = 20;
        this.drawingDisabledForTurn = false;
    }

    /**
     * Disable entering drawing mode for the remainder of the turn.
     */
    public setDrawingDisabledForTurn(disabled: boolean): void {
        this.drawingDisabledForTurn = disabled;
        // If we are currently drawing and drawing is being disabled, leave drawing mode safely.
        // (Callers should typically avoid disabling while drawing; this is defensive.)
        if (disabled && this.isDrawingMode) {
            // No async here; caller can toggle explicitly if needed.
            this.isDrawingMode = false;
            this.cleanupDrawingMode();
        }
    }

    public isDrawingDisabledForTurn(): boolean {
        return this.drawingDisabledForTurn;
    }

    /**
     * Commit the track drawn in this drawing session.
     *
     * Server-authoritative: the drawn sections are sent to the server, which
     * checks the build rules and prices them, and builds all of them or none.
     * Local state is updated from its response, so the costs shown are the
     * server's. The player's money does not change here; the server charges
     * the turn's build cost once, when the turn ends.
     *
     * If the server refuses, the drawn sections are dropped and the player is
     * told why.
     */
    private async saveCurrentTracks(): Promise<void> {
        if (this.currentSegments.length === 0) {
            return;
        }
        const currentPlayer = this.gameState.players[this.gameState.currentPlayerIndex];
        const drawnCount = this.currentSegments.length;

        const result = await this.trackService.buildTrack(this.gameState.id, this.currentSegments);
        if (!result.ok) {
            console.error('Track build refused:', result.message);
            this.onDrawingHint?.(result.message);
            try {
                this.onTrackSegmentsDiscarded?.(drawnCount);
            } catch (e) {
                // Non-fatal
            }
            return;
        }

        // Get or create track state for current player
        let playerTrackState = this.playerTracks.get(currentPlayer.id);
        if (!playerTrackState) {
            playerTrackState = {
                playerId: currentPlayer.id,
                gameId: this.gameState.id,
                segments: [],
                totalCost: 0,
                turnBuildCost: 0,
                lastBuildTimestamp: new Date()
            };
            this.playerTracks.set(currentPlayer.id, playerTrackState);
        }
        // The server announces the build on the socket before it answers, and that
        // reloads every player's track. If the reload got here first, the stored
        // state already holds these sections: add only the ones it does not.
        const known = playerTrackState.segments;
        const missing = result.segments.filter(
            (built) => !known.some((seg) => TrackDrawingManager.isSameSection(seg, built))
        );
        playerTrackState.segments = [...known, ...missing];
        playerTrackState.totalCost = TrackDrawingManager.totalCostOf(playerTrackState.segments);
        playerTrackState.turnBuildCost = result.turnBuildCost;
        playerTrackState.lastBuildTimestamp = new Date();
        this.segmentsDrawnThisTurn = [...this.segmentsDrawnThisTurn, ...result.segments];

        // Notify commit as a batch so the action stack can mark those entries committed.
        try {
            this.onTrackSegmentsCommitted?.(result.segments);
        } catch (e) {
            // Non-fatal
        }

        // Check if we need to move the train to the track when first track is drawn from major city
        this.checkAndUpdateTrainPosition(currentPlayer, playerTrackState);
    }

    private initializeDrawingMode(): void {
        // Clear any existing graphics and redraw all permanent tracks
        this.drawingGraphics.clear();
        this.previewGraphics.clear();
        this.drawAllTracks();

        // Reset current session's drawing state
        this.currentSegments = [];
        this.lastClickedPoint = null;
        this.lastHoverPoint = null;
        this.clearStartGlow();
        
        // Clear performance caches
        this.networkNodesCache.clear();
        this.pathCache.clear();
        
        // Reset the current session's build cost, but keep track of the accumulated cost for the turn
        // We'll get the current player's total build cost for the notification
        const currentPlayer = this.gameState.players[this.gameState.currentPlayerIndex];
        const playerTrackState = this.playerTracks.get(currentPlayer.id);
        const accumulatedCost = playerTrackState ? playerTrackState.turnBuildCost : 0;
        
        // Reset only the current session cost
        this.turnBuildCost = 0;
        
        // Notify about the accumulated cost for the turn
        if (this.onCostUpdateCallback) {
            this.onCostUpdateCallback(accumulatedCost);
        }

        // Set up input handlers for drawing mode
        this.scene.input.on('pointerdown', this.handleDrawingClick, this);
        this.scene.input.on('pointermove', this.handleDrawingHover, this);

        // Add keyboard tracking for shift key
        if (this.scene.input.keyboard) {
            this.scene.input.keyboard.on('keydown-SHIFT', () => {
                this.isShiftModeActive = true;
                // Refresh preview when shift is pressed
                if (this.pendingHoverPoint) {
                    this.processHoverUpdate(this.pendingHoverPoint);
                }
            });
            this.scene.input.keyboard.on('keyup-SHIFT', () => {
                this.isShiftModeActive = false;
                // Refresh preview when shift is released
                if (this.pendingHoverPoint) {
                    this.processHoverUpdate(this.pendingHoverPoint);
                }
            });
        }
    }

    private cleanupDrawingMode(): void {
        // Remove input handlers
        this.scene.input.off('pointerdown', this.handleDrawingClick, this);
        this.scene.input.off('pointermove', this.handleDrawingHover, this);

        // Remove keyboard listeners
        if (this.scene.input.keyboard) {
            this.scene.input.keyboard.off('keydown-SHIFT');
            this.scene.input.keyboard.off('keyup-SHIFT');
        }
        this.isShiftModeActive = false;

        // Clear any pending hover timer
        if (this.hoverThrottleTimer !== null) {
            window.clearTimeout(this.hoverThrottleTimer);
            this.hoverThrottleTimer = null;
        }

        // Clear the graphics objects and redraw all permanent tracks
        this.drawingGraphics.clear();
        this.previewGraphics.clear();
        this.drawAllTracks();

        // Reset drawing state
        this.currentSegments = [];
        this.lastClickedPoint = null;
        this.lastHoverPoint = null;
        this.clearStartGlow();
        this.turnBuildCost = 0;
        
        // Clear performance caches
        this.networkNodesCache.clear();
        this.pathCache.clear();

        // Clear cost update queue
        this.costUpdateQueue = null;
        this.lastPathKey = '';
    }

    private handleDrawingClick(pointer: Phaser.Input.Pointer): void {
        const diagBase = diag.isEnabled() ? {
            x: pointer.x,
            y: pointer.y,
            wasTouch: pointer.wasTouch,
            buttons: pointer.buttons,
            zoom: this.scene.cameras.main.zoom,
            hoversSinceLastClick: this.diagHoverCount,
            msSinceLastHover: this.diagLastHoverAt ? Date.now() - this.diagLastHoverAt : null,
            hasStart: !!this.lastClickedPoint,
        } : undefined;
        this.diagHoverCount = 0;

        if (!this.isDrawingMode) {
            return;
        }
        // Second finger of a pinch-zoom: never treat as a drawing tap.
        // pointer2 only exists on touch-capable devices.
        if (this.scene.input.pointer2?.isDown && this.scene.input.pointer1?.isDown) {
            diag.log('draw', 'click', { ...diagBase, result: 'multiTouch' });
            return;
        }
        if (!pointer.leftButtonDown()) {
            diag.log('draw', 'click', { ...diagBase, result: 'notLeftButton' });
            return;
        }

        // Ignore clicks over the bottom UI (open hand panel or collapsed status bar)
        const bottomUiHeight = this.getBottomUiHeight();
        if (pointer.y > this.scene.scale.height - bottomUiHeight) {
            diag.log('draw', 'click', { ...diagBase, result: 'uiArea', scaleHeight: this.scene.scale.height, bottomUiHeight });
            return;
        }

        const clickedPoint = this.scene.cameras.main.getWorldPoint(pointer.x, pointer.y);
        // Find the grid point at this position
        const gridPoint = this.getGridPointAtPosition(clickedPoint.x, clickedPoint.y, TrackDrawingManager.DRAW_SNAP_RADIUS);
        if (!gridPoint || gridPoint.terrain === TerrainType.Water) {
            if (diag.isEnabled()) {
                const nearestWorld = this.diagNearestGridDistance(clickedPoint.x, clickedPoint.y);
                diag.log('draw', 'click', {
                    ...diagBase,
                    result: gridPoint ? 'water' : 'noGridPoint',
                    nearestWorldPx: nearestWorld,
                    nearestScreenPx: nearestWorld !== null ? nearestWorld * this.scene.cameras.main.zoom : null,
                    snapRadiusScreenPx: TrackDrawingManager.DRAW_SNAP_RADIUS * this.scene.cameras.main.zoom,
                });
            }
            return;
        }

        // Get current player information
        const currentPlayer = this.gameState.players[this.gameState.currentPlayerIndex];
        const playerTrackState = this.playerTracks.get(currentPlayer.id);
        // Handle first click (starting point) - still needed to initialize the pathfinding
        if (!this.lastClickedPoint) {
            // Check if this point is either a major city or a connected point of a major city
            const isMajorCity = gridPoint.city?.type === TerrainType.MajorCity;
            const isConnectedPointOfMajorCity = this.isConnectedPointOfMajorCity(gridPoint);
            const isConnectedToNetwork = this.isPointConnectedToNetwork(gridPoint, playerTrackState);
            if (!isMajorCity && !isConnectedPointOfMajorCity && !isConnectedToNetwork) {
                diag.log('draw', 'click', {
                    ...diagBase,
                    result: 'firstClickRejected',
                    point: { row: gridPoint.row, col: gridPoint.col, terrain: gridPoint.terrain },
                    isMajorCity,
                    isConnectedPointOfMajorCity,
                    isConnectedToNetwork,
                });
                this.showDrawingHint('Start building from a major city or your existing track');
                return;
            }
            
            this.lastClickedPoint = gridPoint;
            this.showStartGlow(gridPoint);
            this.updateValidConnectionPoints();
            diag.log('draw', 'click', {
                ...diagBase,
                result: 'firstClickAccepted',
                point: { row: gridPoint.row, col: gridPoint.col },
            });
            return;
        }

        // If we have a valid preview path to this point, use it
        if (this.previewPath.length > 0 && 
            this.previewPath[this.previewPath.length - 1].row === gridPoint.row && 
            this.previewPath[this.previewPath.length - 1].col === gridPoint.col) {
            
            // Verify no water points in the path
            if (this.previewPath.some(point => point.terrain === TerrainType.Water)) {
                diag.log('draw', 'click', { ...diagBase, result: 'previewHasWater' });
                return;
            }
            
            // Calculate total cost of the path to check against player's money and turn budget
            let totalPathCost = 0;
            for (let i = 0; i < this.previewPath.length - 1; i++) {
                const fromPoint = this.previewPath[i];
                const toPoint = this.previewPath[i + 1];
                // Skip cost for existing segments
                if (this.isSegmentInNetwork(fromPoint, toPoint, playerTrackState)) {
                    continue;
                }
                // Only use the actual segment cost, no penalty
                let segmentCost = this.calculateTrackCost(fromPoint, toPoint);
                segmentCost = Math.floor(segmentCost);
                totalPathCost += segmentCost;
            }
            
            // Check if the total cost is valid
            if (!this.isValidCost(totalPathCost)) {
                diag.log('draw', 'click', { ...diagBase, result: 'invalidCost', totalPathCost });
                return;
            }

            // The whole path must respect the three-sections-per-city limit: a path
            // that runs through a city adds two sections there.
            const pendingSections: TrackCostSegment[] = [];
            for (let i = 0; i < this.previewPath.length - 1; i++) {
                const fromPoint = this.previewPath[i];
                const toPoint = this.previewPath[i + 1];
                if (this.isSegmentInNetwork(fromPoint, toPoint, playerTrackState)) {
                    continue;
                }
                if (this.exceedsCitySectionLimit(fromPoint, toPoint, playerTrackState, pendingSections)) {
                    diag.log('draw', 'click', { ...diagBase, result: 'citySectionLimit' });
                    this.showDrawingHint(
                        `You may build at most ${MAX_SECTIONS_PER_PLAYER_AT_CITY} track sections to a small or medium city`,
                    );
                    return;
                }
                pendingSections.push({ from: fromPoint, to: toPoint });
            }
            this.clearStartGlow();
            diag.log('draw', 'click', {
                ...diagBase,
                result: 'committed',
                pathLength: this.previewPath.length,
                totalPathCost,
            });
            
            // Create segments from the path
            for (let i = 0; i < this.previewPath.length - 1; i++) {
                const fromPoint = this.previewPath[i];
                const toPoint = this.previewPath[i + 1];
                
                // Skip if this segment already exists in the player's network
                if (this.isSegmentInNetwork(fromPoint, toPoint, playerTrackState)) {
                    continue;
                }
                
                // Calculate cost (rounding to ensure it's an integer)
                let segmentCost = this.calculateTrackCost(fromPoint, toPoint);
                // Round down to ensure we have an integer cost for the actual track
                segmentCost = Math.floor(segmentCost);
                
                const segment: TrackSegment = {
                    from: {
                        x: fromPoint.x,
                        y: fromPoint.y,
                        row: fromPoint.row,
                        col: fromPoint.col,
                        terrain: fromPoint.terrain
                    },
                    to: {
                        x: toPoint.x,
                        y: toPoint.y,
                        row: toPoint.row,
                        col: toPoint.col,
                        terrain: toPoint.terrain
                    },
                    cost: segmentCost
                };

                // Add and draw the segment
                this.currentSegments.push(segment);
                this.drawTrackSegment(segment);
                this.turnBuildCost += segmentCost;

                // Notify immediately (uncommitted) so the unified undo stack stays in correct order.
                try {
                    this.onTrackSegmentAdded?.(segment);
                } catch (e) {
                    // Non-fatal
                }
                
                // Clear network cache since we added a segment
                this.networkNodesCache.clear();
                
                // If we've reached a ferry port, create the ferry connection
                if (toPoint.terrain === TerrainType.FerryPort && toPoint.ferryConnection) {
                    const ferryConnection = toPoint.ferryConnection;
                    const otherEnd = ferryConnection.connections.find(p => 
                        p.row !== toPoint.row || p.col !== toPoint.col
                    );
                    
                    if (otherEnd) {
                        // Find the actual grid point for the other end to get correct coordinates
                        const otherEndGridPoint = this.gridPoints[otherEnd.row][otherEnd.col];
                        if (!otherEndGridPoint) {
                            break;
                        }

                        // Update the last clicked point to be the other end of the ferry
                        // This will start a new track segment from the other ferry port
                        this.lastClickedPoint = otherEndGridPoint;
                        
                        // Break out of the loop since we've reached a ferry port
                        break;
                    }
                }
                
                // Get the current accumulated cost for this turn (reuse the playerTrackState from above)
                const previousSessionsCost = playerTrackState ? playerTrackState.turnBuildCost : 0;
                
                // Calculate the total cost including current session and previous sessions
                const totalTurnCost = previousSessionsCost + this.turnBuildCost;
                
                // Notify about cost update with the total cost
                if (this.onCostUpdateCallback) {
                    this.onCostUpdateCallback(totalTurnCost);
                }
            }

            // After adding track, update last clicked point and valid connection points
            // Now this includes the most recently added track segments
            if (gridPoint.terrain !== TerrainType.FerryPort) {
                this.lastClickedPoint = gridPoint;
            }
            this.updateValidConnectionPoints();
        } else if (diagBase) {
            const last = this.previewPath[this.previewPath.length - 1];
            diag.log('draw', 'click', {
                ...diagBase,
                result: 'previewMismatch',
                tapped: { row: gridPoint.row, col: gridPoint.col },
                previewLength: this.previewPath.length,
                previewEnd: last ? { row: last.row, col: last.col } : null,
                pendingHover: this.pendingHoverPoint
                    ? { row: this.pendingHoverPoint.row, col: this.pendingHoverPoint.col }
                    : null,
            });
        }
    }

    /** Diagnostics only: distance (world px) to the nearest non-water grid point near (x, y). */
    private diagNearestGridDistance(worldX: number, worldY: number): number | null {
        const approxRow = Math.floor((worldY - MapRenderer.GRID_MARGIN) / MapRenderer.VERTICAL_SPACING);
        const approxCol = Math.floor((worldX - MapRenderer.GRID_MARGIN) / MapRenderer.HORIZONTAL_SPACING);
        let best: number | null = null;
        for (let r = Math.max(0, approxRow - 2); r <= Math.min(this.gridPoints.length - 1, approxRow + 2); r++) {
            const row = this.gridPoints[r];
            if (!row) continue;
            for (let c = Math.max(0, approxCol - 2); c <= Math.min(row.length - 1, approxCol + 2); c++) {
                const point = row[c];
                if (!point || point.terrain === TerrainType.Water) continue;
                const d = Math.hypot(point.x - worldX, point.y - worldY);
                if (best === null || d < best) best = d;
            }
        }
        return best;
    }

    private handleDrawingHover(pointer: Phaser.Input.Pointer): void {
        this.diagHoverCount++;
        this.diagLastHoverAt = Date.now();
        if (!this.isDrawingMode || !this.lastClickedPoint) {
            this.clearHoverPreview();
            return;
        }

        const hoverPoint = this.scene.cameras.main.getWorldPoint(pointer.x, pointer.y);
        const gridPoint = this.getGridPointAtPosition(hoverPoint.x, hoverPoint.y, TrackDrawingManager.DRAW_SNAP_RADIUS);
        if (!gridPoint || gridPoint.terrain === TerrainType.Water) {
            this.clearHoverPreview();
            return;
        }

        // Skip if hovering over the last clicked point - compare coordinates instead of object reference
        if (gridPoint.row === this.lastClickedPoint.row && gridPoint.col === this.lastClickedPoint.col) {
            this.clearHoverPreview();
            // this.updateCostDisplayToCommitted();
            return;
        }

        // Skip if we're already hovering over the same point
        if (this.lastHoverPoint && 
            this.lastHoverPoint.row === gridPoint.row && 
            this.lastHoverPoint.col === gridPoint.col) {
            return; // No need to recalculate
        }

        // Update last hover point immediately to ensure smooth tracking
        this.lastHoverPoint = { row: gridPoint.row, col: gridPoint.col };

        // Store the most recent hover point for processing
        this.pendingHoverPoint = gridPoint;

        // Throttle hover updates to reduce calculation frequency
        if (this.hoverThrottleTimer !== null) {
            return;
        }

        this.hoverThrottleTimer = window.setTimeout(() => {
            this.hoverThrottleTimer = null;
            if (this.pendingHoverPoint) {
                this.processHoverUpdate(this.pendingHoverPoint);
                this.pendingHoverPoint = null;
            }
        }, 16); // Reduced to ~60fps for smoother updates
    }

    /**
     * Clear the hover preview AND the hover cache. The "same point as last hover"
     * short-circuit must not survive a cleared preview: otherwise moving off a milepost
     * and back onto it leaves the preview empty, and the next click silently does nothing.
     */
    private clearHoverPreview(): void {
        this.previewGraphics.clear();
        this.previewPath = [];
        this.lastHoverPoint = null;
        this.pendingHoverPoint = null;
    }

    private processHoverUpdate(gridPoint: GridPoint): void {
        // If the last clicked point is a ferry port, find the other end of the ferry
        const initialStartPoint = this.lastClickedPoint;
        if (!initialStartPoint) return;

        let startPoint: GridPoint = initialStartPoint;
        if (startPoint.terrain === TerrainType.FerryPort && startPoint.ferryConnection) {
            const currentRow = startPoint.row;
            const currentCol = startPoint.col;
            const otherEnd = startPoint.ferryConnection.connections.find(p =>
                p.row !== currentRow || p.col !== currentCol
            );
            if (otherEnd) {
                const otherEndPoint = this.gridPoints[otherEnd.row][otherEnd.col];
                if (otherEndPoint) {
                    startPoint = otherEndPoint;
                }
            }
        }

        // Generate path based on shift mode
        let path: GridPoint[] | null = null;

        if (this.isShiftModeActive) {
            // Shift mode: direct path if adjacent
            if (this.isAdjacent(initialStartPoint, gridPoint)) {
                path = [initialStartPoint, gridPoint];
            }
        } else {
            // Normal mode: use pathfinding
            path = this.findPreviewPath(gridPoint);
        }

        if (!path || path.length === 0) {
            this.previewGraphics.clear();
            this.previewPath = [];
            return;
        }

        // Store the valid path
        this.previewPath = path;

        // Calculate the cost of the preview path
        const currentPlayer = this.gameState.players[this.gameState.currentPlayerIndex];
        const playerTrackState = this.playerTracks.get(currentPlayer.id);
        let previewCost = 0;
        
        for (let i = 0; i < path.length - 1; i++) {
            const fromPoint = path[i];
            const toPoint = path[i + 1];
            // Skip cost for existing segments (from previous turns or current session)
            const isExistingSegment = this.isSegmentInNetwork(fromPoint, toPoint, playerTrackState);
            const isCurrentSessionSegment = this.currentSegments.some(segment =>
                (segment.from.row === fromPoint.row && segment.from.col === fromPoint.col &&
                 segment.to.row === toPoint.row && segment.to.col === toPoint.col) ||
                (segment.from.row === toPoint.row && segment.from.col === toPoint.col &&
                 segment.to.row === fromPoint.row && segment.to.col === fromPoint.col)
            );
            if (!isExistingSegment && !isCurrentSessionSegment) {
                // Only use the actual segment cost, no penalty
                const segmentCost = Math.floor(this.calculateTrackCost(fromPoint, toPoint));
                previewCost += segmentCost;
            }
        }
        
        // Queue the cost update instead of updating immediately
        this.queueCostUpdate(path, previewCost);

        // Draw the preview path with color based on validity
        this.previewGraphics.clear();

        // Determine preview color using helper method
        const lineColor = this.getPreviewLineColor(path, this.isShiftModeActive);

        this.previewGraphics.lineStyle(2, lineColor, 0.5);
        
        // Draw lines connecting all points in the path
        this.previewGraphics.beginPath();
        this.previewGraphics.moveTo(path[0].x, path[0].y);
        for (let i = 1; i < path.length; i++) {
            this.previewGraphics.lineTo(path[i].x, path[i].y);
        }
        this.previewGraphics.strokePath();
    }

    private getPreviewLineColor(path: GridPoint[], isShiftMode: boolean): number {
        const currentPlayer = this.gameState.players[this.gameState.currentPlayerIndex];
        const playerTrackState = this.playerTracks.get(currentPlayer.id);

        // Check if path has water points
        const hasWater = path.some(point => point.terrain === TerrainType.Water);
        if (hasWater) {
            return 0xff0000; // Red - invalid
        }

        // Check if path uses other players' networks
        for (let i = 0; i < path.length - 1; i++) {
            if (this.isSegmentInAnyOtherNetwork(path[i], path[i + 1], currentPlayer.id)) {
                return 0xff0000; // Red - invalid
            }
        }

        // Calculate cost
        let totalCost = 0;
        for (let i = 0; i < path.length - 1; i++) {
            if (!this.isSegmentInNetwork(path[i], path[i + 1], playerTrackState)) {
                totalCost += Math.floor(this.calculateTrackCost(path[i], path[i + 1]));
            }
        }

        // Check if over budget
        if (!this.isValidCost(totalCost)) {
            return 0xff0000; // Red - too expensive
        }

        // Valid path - use orange for shift mode, green for normal
        return isShiftMode ? 0xffa500 : 0x00ff00;
    }

    /**
     * Nearest non-water milepost within `maxDistance` world px of (worldX, worldY).
     * Default 15 is used by train movement; drawing passes DRAW_SNAP_RADIUS.
     */
    public getGridPointAtPosition(worldX: number, worldY: number, maxDistance: number = 15): GridPoint | null {
        let closestPoint: GridPoint | null = null;
        let minDistance = maxDistance;
        // Check points in a 3x3 grid area around the cursor
        const GRID_MARGIN = MapRenderer.GRID_MARGIN; 
        const VERTICAL_SPACING = MapRenderer.VERTICAL_SPACING;
        const HORIZONTAL_SPACING = MapRenderer.HORIZONTAL_SPACING;
        
        const approxRow = Math.floor((worldY - GRID_MARGIN) / VERTICAL_SPACING);
        
        // For hexagonal grid, we need to account for the offset on odd rows
        // First, calculate the column without offset
        let approxCol = Math.floor((worldX - GRID_MARGIN) / HORIZONTAL_SPACING);
        
        // If we're on an odd row, we need to adjust for the horizontal offset
        const isOffsetRow = approxRow % 2 === 1;
        if (isOffsetRow) {
            // On odd rows, points are shifted right by HORIZONTAL_SPACING / 2
            // So we need to adjust the column calculation
            approxCol = Math.floor((worldX - GRID_MARGIN - HORIZONTAL_SPACING / 2) / HORIZONTAL_SPACING);
        }

        // Search in a 3x3 area around the approximate position
        for (let r = Math.max(0, approxRow - 1); r <= Math.min(this.gridPoints.length - 1, approxRow + 1); r++) {
            if (!this.gridPoints[r]) continue;
            
            for (let c = Math.max(0, approxCol - 1); c <= Math.min(this.gridPoints[r].length - 1, approxCol + 1); c++) {
                const point = this.gridPoints[r][c];
                if (!point) continue;

                // Defensive: Skip points with missing terrain or empty id
                if (typeof point.terrain === 'undefined' || point.id === '') continue;

                // Skip water points
                if (point.terrain === TerrainType.Water) continue;

                // Calculate distance to this point
                const dx = point.x - worldX;
                const dy = point.y - worldY;
                const distance = Math.sqrt(dx * dx + dy * dy);

                // Update closest point if this is closer
                if (distance <= minDistance) {
                    minDistance = distance;
                    closestPoint = point;
                }
            }
        }
        return closestPoint;
    }

    private findPreviewPath(targetPoint: GridPoint): GridPoint[] | null {
        // Immediately return null if target point is water
        if (targetPoint.terrain === TerrainType.Water) {
            return null;
        }

        // Get the current player's track state once
        const currentPlayer = this.gameState.players[this.gameState.currentPlayerIndex];
        const playerTrackState = this.playerTracks.get(currentPlayer.id);
        
        // Initialize Dijkstra's algorithm data structures
        const distances = new Map<string, number>();
        const previous = new Map<string, GridPoint>();
        const unvisited = new Set<string>();

        // Helper function to get point key for maps
        const getPointKey = (p: GridPoint) => `${p.row},${p.col}`;

        // Use lastClickedPoint as the starting point
        const startPoint = this.lastClickedPoint;
        if (!startPoint) {
            return null;
        }

        // Skip if target is the same as start point
        if (targetPoint.row === startPoint.row && targetPoint.col === startPoint.col) {
            return null;
        }

        // Limit preview distance to prevent expensive calculations
        const distance = Math.abs(targetPoint.row - startPoint.row) + Math.abs(targetPoint.col - startPoint.col);
        if (distance > 15) {  // Maximum Manhattan distance
            return null;
        }

        // Calculate search area with smaller, more reasonable margins
        const rowDiff = Math.abs(targetPoint.row - startPoint.row);
        const colDiff = Math.abs(targetPoint.col - startPoint.col);
        const margin = Math.min(5, Math.max(rowDiff, colDiff) / 2); // Adaptive margin, max 5
        const minRow = Math.max(0, Math.min(startPoint.row, targetPoint.row) - Math.floor(margin));
        const maxRow = Math.min(this.gridPoints.length - 1, Math.max(startPoint.row, targetPoint.row) + Math.ceil(margin));
        const minCol = Math.max(0, Math.min(startPoint.col, targetPoint.col) - Math.floor(margin));
        const maxCol = Math.min(this.gridPoints[0]?.length - 1 || 0, Math.max(startPoint.col, targetPoint.col) + Math.ceil(margin));

        // Initialize all points with infinity distance within the search area
        let pointCount = 0;
        for (let r = minRow; r <= maxRow; r++) {
            if (!this.gridPoints[r]) continue;
            for (let c = minCol; c <= maxCol; c++) {
                const point = this.gridPoints[r][c];
                if (!point || point.terrain === TerrainType.Water) continue;
                const key = getPointKey(point);
                distances.set(key, Infinity);
                unvisited.add(key);
                pointCount++;
            }
        }

        // Get cached network nodes or build them
        const cacheKey = `${currentPlayer.id}_${this.currentSegments.length}`;
        let networkNodes = this.networkNodesCache.get(cacheKey);
        
        if (!networkNodes) {
            networkNodes = new Set<string>();
            if (playerTrackState) {
                for (const segment of playerTrackState.segments) {
                    networkNodes.add(getPointKey({ row: segment.from.row, col: segment.from.col } as GridPoint));
                    networkNodes.add(getPointKey({ row: segment.to.row, col: segment.to.col } as GridPoint));
                }
                // Also add current segments being built in this session
                for (const segment of this.currentSegments) {
                    networkNodes.add(getPointKey({ row: segment.from.row, col: segment.from.col } as GridPoint));
                    networkNodes.add(getPointKey({ row: segment.to.row, col: segment.to.col } as GridPoint));
                }
            }
            this.networkNodesCache.set(cacheKey, networkNodes);
        }

        // Set distance to 0 for the clicked point and all nodes in the player's network
        distances.set(getPointKey(startPoint), 0);
        if (!unvisited.has(getPointKey(startPoint))) {
            unvisited.add(getPointKey(startPoint));
            pointCount++;
        }
        
        // Set all nodes in player's network to zero distance for pathfinding
        for (const nodeKey of networkNodes) {
            if (unvisited.has(nodeKey)) {
                distances.set(nodeKey, 0);
            }
        }

        let iterations = 0;
        while (unvisited.size > 0) {
            iterations++;

            // Find unvisited point with minimum distance
            let currentKey: string | null = null;
            let minDistance = Infinity;
            
            for (const key of unvisited) {
                const distance = distances.get(key);
                if (distance !== undefined && distance < minDistance) {
                    minDistance = distance;
                    currentKey = key;
                }
            }

            if (!currentKey || minDistance === Infinity) {
                break;
            }

            // Get current point from key
            const [row, col] = currentKey.split(',').map(Number);
            const currentPoint = this.gridPoints[row][col];

            // If we've reached the target, build and return the path
            if (row === targetPoint.row && col === targetPoint.col) {
                const path: GridPoint[] = [];
                let current: GridPoint | null = targetPoint;
                // Reconstruct the path backwards from the target
                while (current !== null) {
                    path.unshift(current);
                    current = previous.get(getPointKey(current)) || null;
                    // If we've reached a network node, we're done - no need to go back to original click
                    if (current && networkNodes.has(getPointKey(current))) {
                        path.unshift(current); // Include the network node in the path
                        break;
                    }
                }

                // Defensive check: if any node in the path is water, return null
                if (path.some(p => p.terrain === TerrainType.Water)) {
                    return null;
                }

                // Validate that no segment in the path overlaps with other players' tracks
                for (let i = 0; i < path.length - 1; i++) {
                    if (this.isSegmentInAnyOtherNetwork(path[i], path[i + 1], currentPlayer.id)) {
                        return null; // Path is invalid if any segment overlaps with other players' tracks
                    }
                }

                // Compute the true build cost for the path (no penalty)
                let trueBuildCost = 0;
                for (let i = 0; i < path.length - 1; i++) {
                    if (!this.isSegmentInNetwork(path[i], path[i + 1], playerTrackState)) {
                        trueBuildCost += this.calculateTrackCost(path[i], path[i + 1]);
                    }
                }

                // Preview-only behavior:
                // Even if this path is unaffordable (money or per-turn build limit), we still return it so
                // the UI can render a red preview and show an explanation in the cost display.
                // The hard affordability check is enforced on click/commit in `handleDrawingClick`.

                return path;
            }

            // Remove current point from unvisited
            unvisited.delete(currentKey);

            // Get potential neighbors using isAdjacent method to ensure proper hex grid adjacency
            const potentialNeighbors: GridPoint[] = [];
            
            // Check in all possible directions
            // Check same row (left and right)
            if (currentPoint.col > 0) {
                const left = this.gridPoints[currentPoint.row][currentPoint.col - 1];
                if (left && left.terrain !== TerrainType.Water && this.isAdjacent(currentPoint, left)) {
                    potentialNeighbors.push(left);
                }
            }
            if (currentPoint.col < this.gridPoints[currentPoint.row].length - 1) {
                const right = this.gridPoints[currentPoint.row][currentPoint.col + 1];
                if (right && right.terrain !== TerrainType.Water && this.isAdjacent(currentPoint, right)) {
                    potentialNeighbors.push(right);
                }
            }
            
            // Check row above if it exists
            if (currentPoint.row > 0) {
                // Check all columns in the row above that could potentially be adjacent
                for (let c = Math.max(0, currentPoint.col - 1); c <= Math.min(this.gridPoints[currentPoint.row - 1].length - 1, currentPoint.col + 1); c++) {
                    const upper = this.gridPoints[currentPoint.row - 1][c];
                    if (upper && upper.terrain !== TerrainType.Water && this.isAdjacent(currentPoint, upper)) {
                        potentialNeighbors.push(upper);
                    }
                }
            }
            
            // Check row below if it exists
            if (currentPoint.row < this.gridPoints.length - 1) {
                // Check all columns in the row below that could potentially be adjacent
                for (let c = Math.max(0, currentPoint.col - 1); c <= Math.min(this.gridPoints[currentPoint.row + 1].length - 1, currentPoint.col + 1); c++) {
                    const lower = this.gridPoints[currentPoint.row + 1][c];
                    if (lower && lower.terrain !== TerrainType.Water && this.isAdjacent(currentPoint, lower)) {
                        potentialNeighbors.push(lower);
                    }
                }
            }

            // The new section, if any, that the cheapest path used to reach this point.
            const arrivedFrom = previous.get(currentKey);
            const newArrival: TrackCostSegment[] =
                arrivedFrom && !this.isSegmentInNetwork(arrivedFrom, currentPoint, playerTrackState)
                    ? [{ from: arrivedFrom, to: currentPoint }]
                    : [];

            // Process neighbors
            for (const neighbor of potentialNeighbors) {
                const neighborKey = getPointKey(neighbor);
                if (!unvisited.has(neighborKey)) continue;
                
                // Skip this neighbor if the segment exists in any player's network (including current player)
                // EXCEPT if the current point is part of the network - then we allow travel via existing tracks
                const isCurrentInNetwork = networkNodes.has(currentKey);
                const isNeighborInNetwork = networkNodes.has(neighborKey);
                
                // Skip if the segment exists in any other player's network
                if (this.isSegmentInAnyOtherNetwork(currentPoint, neighbor, currentPlayer.id)) {
                    continue;
                }

                // Prevent direct connections between ferry points
                if (currentPoint.terrain === TerrainType.FerryPort && neighbor.terrain === TerrainType.FerryPort) {
                    // Only allow connection if they are part of the same ferry connection
                    const currentFerry = currentPoint.ferryConnection;
                    const neighborFerry = neighbor.ferryConnection;
                    if (!currentFerry || !neighborFerry || currentFerry !== neighborFerry) {
                        continue;
                    }
                }

                // No track may be built within a major city red area (GH-213)
                const cityLookup = getMajorCityLookup();
                const currentCityName = cityLookup.get(`${currentPoint.row},${currentPoint.col}`);
                const neighborCityName = cityLookup.get(`${neighbor.row},${neighbor.col}`);
                if (currentCityName && neighborCityName && currentCityName === neighborCityName) {
                    continue;
                }

                // No more than three of a player's sections at a small or medium city.
                // The section this path arrived on counts when it is new, so the
                // preview never offers a route through a city that the commit refuses.
                if (!this.isSegmentInNetwork(currentPoint, neighbor, playerTrackState) &&
                    this.exceedsCitySectionLimit(currentPoint, neighbor, playerTrackState, newArrival)) {
                    continue;
                }

                // Calculate the base cost for a segment
                let segmentCost = 0;
                if (!(isCurrentInNetwork && isNeighborInNetwork) && 
                    !this.isSegmentInNetwork(currentPoint, neighbor, playerTrackState)) {
                    segmentCost = this.calculateTrackCost(currentPoint, neighbor);
                }
                // Add a very small penalty for changing rows, but only for pathfinding (not for actual cost)
                const rowChangePenalty = (currentPoint.row !== neighbor.row) ? 0.0001 : 0;
                const newDistance = minDistance + segmentCost + rowChangePenalty;

                // Update distance if new path is shorter
                const currentNeighborDistance = distances.get(neighborKey) || Infinity;
                if (newDistance < currentNeighborDistance) {
                    distances.set(neighborKey, newDistance);
                    previous.set(neighborKey, currentPoint);
                }
            }
        }

        return null;
    }

    private findClosestValidPoint(point: GridPoint): GridPoint | null {
        let closestPoint: GridPoint | null = null;
        let minDistance = Infinity;
        const MAX_PREVIEW_DISTANCE = 6;  // Match the preview distance

        for (const validPoint of this.validConnectionPoints) {
            // Calculate row and column differences
            const rowDiff = Math.abs(validPoint.row - point.row);
            const colDiff = Math.abs(validPoint.col - point.col);
            
            // Check if point is within max preview distance
            if (rowDiff <= MAX_PREVIEW_DISTANCE && colDiff <= MAX_PREVIEW_DISTANCE) {
                // Use Manhattan distance for consistency
                const distance = rowDiff + colDiff;
                if (distance < minDistance) {
                    minDistance = distance;
                    closestPoint = validPoint;
                }
            }
        }

        return closestPoint;
    }

    private isAdjacent(point1: GridPoint, point2: GridPoint): boolean {
        // Prevent null/undefined points
        if (!point1 || !point2) {
            return false;
        }

        // Calculate differences
        const rowDiff = point2.row - point1.row;  // Use directed difference
        const colDiff = point2.col - point1.col;  // Use directed difference

        // Same row adjacency - must be consecutive columns
        if (rowDiff === 0) {
            const isAdjacent = Math.abs(colDiff) === 1;
            return isAdjacent;
        }

        // Must be adjacent rows
        if (Math.abs(rowDiff) !== 1) {
            return false;
        }

        // For hex grid:
        // Even rows can connect to: (row+1, col) and (row+1, col-1)
        // Odd rows can connect to: (row+1, col) and (row+1, col+1)
        const isFromOddRow = point1.row % 2 === 1;

        let isAdjacent: boolean;
        if (rowDiff === 1) {  // Moving down
            if (isFromOddRow) {
                isAdjacent = colDiff === 0 || colDiff === 1;
            } else {
                isAdjacent = colDiff === 0 || colDiff === -1;
            }
        } else {  // Moving up (rowDiff === -1)
            const isToOddRow = point2.row % 2 === 1;
            if (isToOddRow) {
                isAdjacent = colDiff === 0 || colDiff === -1;
            } else {
                isAdjacent = colDiff === 0 || colDiff === 1;
            }
        }

        return isAdjacent;
    }

    /**
     * Cost of building one new track section for the current player.
     * Delegates to the shared cost module (single source of truth, #307);
     * this method only supplies the client's view of the map and of the
     * player's committed + in-drawing track.
     */
    private calculateTrackCost(from: GridPoint, to: GridPoint): number {
        return computeSegmentBuildCost(from, to, this.segmentCostContext);
    }

    private readonly segmentCostContext: SegmentCostContext<GridPoint> = {
        // Major city center or one of its outposts
        isMajorCityPoint: (point: GridPoint): boolean =>
            point.city?.type === TerrainType.MajorCity || this.isConnectedPointOfMajorCity(point),
        getFerryAt: (point: GridPoint): SegmentCostFerry | undefined => {
            if (point.terrain !== TerrainType.FerryPort || !point.ferryConnection) {
                return undefined;
            }
            return {
                cost: point.ferryConnection.cost,
                ports: point.ferryConnection.connections,
            };
        },
        // Committed segments of the current player plus segments being drawn this turn
        hasBuilderTrackAt: (coord: TrackCostCoord): boolean => {
            const touches = (segment: TrackSegment): boolean =>
                (segment.from.row === coord.row && segment.from.col === coord.col) ||
                (segment.to.row === coord.row && segment.to.col === coord.col);
            const currentPlayer = this.gameState.players[this.gameState.currentPlayerIndex];
            const playerTrackState = this.playerTracks.get(currentPlayer.id);
            return !!playerTrackState?.segments.some(touches) || this.currentSegments.some(touches);
        },
        // First player connection to either port pays the ferry cost; later connections cost nothing
        ferryChargeMode: FerryChargeMode.FirstConnectionOnly,
    };

    private isSegmentInAnyOtherNetwork(point1: GridPoint, point2: GridPoint, currentPlayerId: string): boolean {
        // Check all player networks except the current player
        for (const [playerId, trackState] of this.playerTracks.entries()) {
            if (playerId !== currentPlayerId) {
                // Check if segment exists in this player's network
                if (trackState.segments.some(segment => 
                    (segment.from.row === point1.row && segment.from.col === point1.col &&
                     segment.to.row === point2.row && segment.to.col === point2.col) ||
                    (segment.from.row === point2.row && segment.from.col === point2.col &&
                     segment.to.row === point1.row && segment.to.col === point1.col)
                )) {
                    return true;
                }
            }
        }
        return false;
    }

    /**
     * Whether the milepost is a small or medium city. Dublin and Belfast carry
     * ferry-port terrain on the client, so the city data is read first.
     */
    private isSectionLimitedCity(point: GridPoint): boolean {
        return isSectionLimitedCityType(point.city?.type ?? point.terrain);
    }

    /**
     * Whether a new section between the two mileposts would give the current
     * player more than three sections at a small or medium city. Counts the
     * player's saved track, the sections drawn this session, and `pending`
     * (sections earlier in the path being committed). The server enforces the
     * same rule; this keeps the player from drawing track it will refuse.
     */
    private exceedsCitySectionLimit(
        from: GridPoint,
        to: GridPoint,
        trackState: PlayerTrackState | undefined,
        pending: readonly TrackCostSegment[] = [],
    ): boolean {
        // `pending` already holds any new section the path arrived on, so
        // nothing extra is counted for the arrival.
        const end = (point: GridPoint) => {
            const isLimitedCity = this.isSectionLimitedCity(point);
            return {
                isLimitedCity,
                sections: isLimitedCity
                    ? countSectionsAtMilepost(trackState?.segments ?? [], point) +
                      countSectionsAtMilepost(this.currentSegments, point) +
                      countSectionsAtMilepost(pending, point)
                    : 0,
            };
        };
        return isNewSectionBlockedByCityLimit(end(from), end(to), false);
    }

    private isSegmentInNetwork(point1: GridPoint, point2: GridPoint, trackState?: PlayerTrackState): boolean {
        if (!trackState) return false;
        
        // First check if the segment exists in any other player's network
        const currentPlayer = this.gameState.players[this.gameState.currentPlayerIndex];
        if (this.isSegmentInAnyOtherNetwork(point1, point2, currentPlayer.id)) {
            return true;
        }
        
        // Check both directions since track segments are bidirectional
        return trackState.segments.some(segment => 
            // Check if segment matches in either direction
            ((segment.from.row === point1.row && segment.from.col === point1.col &&
              segment.to.row === point2.row && segment.to.col === point2.col) ||
             (segment.from.row === point2.row && segment.from.col === point2.col &&
              segment.to.row === point1.row && segment.to.col === point1.col))
        ) || this.currentSegments.some(segment =>
            // Also check current segments being built
            ((segment.from.row === point1.row && segment.from.col === point1.col &&
              segment.to.row === point2.row && segment.to.col === point2.col) ||
             (segment.from.row === point2.row && segment.from.col === point2.col &&
              segment.to.row === point1.row && segment.to.col === point1.col))
        );
    }
    
    private isPointConnectedToNetwork(point: GridPoint, trackState?: PlayerTrackState): boolean {
        if (!trackState) return false;

        // First check if the point is directly part of any existing segment
        const isDirectlyConnected = trackState.segments.some(segment =>
            (segment.from.row === point.row && segment.from.col === point.col) ||
            (segment.to.row === point.row && segment.to.col === point.col)
        );

        if (isDirectlyConnected) {
            return true;
        }

        // Check ferry connection: if this point is a ferry port, check if the player
        // has track to the OTHER side of the ferry connection (virtual connectivity)
        if (point.terrain === TerrainType.FerryPort && point.ferryConnection) {
            const otherEnd = point.ferryConnection.connections.find(p =>
                p.row !== point.row || p.col !== point.col
            );
            if (otherEnd) {
                // Check if the other side is connected to the player's network
                const otherEndConnected = trackState.segments.some(segment =>
                    (segment.from.row === otherEnd.row && segment.from.col === otherEnd.col) ||
                    (segment.to.row === otherEnd.row && segment.to.col === otherEnd.col)
                );
                if (otherEndConnected) {
                    return true;
                }
            }
        }

        // If we're currently building track, also check if the point is connected
        // to any of our current segments
        return this.currentSegments.some(segment =>
            (segment.from.row === point.row && segment.from.col === point.col) ||
            (segment.to.row === point.row && segment.to.col === point.col)
        );
    }

    private updateValidConnectionPoints(): void {
        this.validConnectionPoints.clear();
        const currentPlayer = this.gameState.players[this.gameState.currentPlayerIndex];
        const playerTrackState = this.playerTracks.get(currentPlayer.id);

        // Add all major cities and points connected to the network
        for (let r = 0; r < this.gridPoints.length; r++) {
            if (!this.gridPoints[r]) continue;
            
            for (let c = 0; c < this.gridPoints[r].length; c++) {
                const point = this.gridPoints[r][c];
                if (!point || point.terrain === TerrainType.Water) continue;
                
                const isMajorCity = point.city?.type === TerrainType.MajorCity;
                const isConnectedToNetwork = this.isPointConnectedToNetwork(point, playerTrackState);
                
                if (isMajorCity || isConnectedToNetwork) {
                    this.validConnectionPoints.add(point);
                }
            }
        }
    }

    private drawTrackSegment(segment: TrackSegment): void {
        const currentPlayer = this.gameState.players[this.gameState.currentPlayerIndex];
        const color = parseInt(currentPlayer.color.replace('#', '0x'));

        this.drawingGraphics.lineStyle(3, color, 1);
        this.drawingGraphics.beginPath();
        this.drawingGraphics.moveTo(segment.from.x, segment.from.y);
        this.drawingGraphics.lineTo(segment.to.x, segment.to.y);
        this.drawingGraphics.strokePath();
    }

    // Method to update grid points after initialization
    public updateGridPoints(gridPoints: GridPoint[][]): void {
        this.gridPoints = gridPoints;
    }
    
    // Helper method to update cost display to show only committed costs
    private updateCostDisplayToCommitted(): void {
        if (!this.isDrawingMode || !this.onCostUpdateCallback) {
            return;
        }
        
        // Only update if we have a valid preview path
        if (this.previewPath.length === 0) {
            return;
        }
        
        const currentPlayer = this.gameState.players[this.gameState.currentPlayerIndex];
        const playerTrackState = this.playerTracks.get(currentPlayer.id);
        const previousSessionsCost = playerTrackState ? playerTrackState.turnBuildCost : 0;
        const totalCommittedCost = previousSessionsCost + this.turnBuildCost;
        
        // Only call the callback if the cost has actually changed
        if (this.lastDisplayedCost !== totalCommittedCost) {
            this.lastDisplayedCost = totalCommittedCost;
            this.onCostUpdateCallback(totalCommittedCost);
        }
    }

    // Add this new helper method
    private isConnectedPointOfMajorCity(point: GridPoint): boolean {
        // Check all points in the grid for major cities
        for (let r = 0; r < this.gridPoints.length; r++) {
            if (!this.gridPoints[r]) continue;
            
            for (let c = 0; c < this.gridPoints[r].length; c++) {
                const gridPoint = this.gridPoints[r][c];
                if (!gridPoint?.city || gridPoint.city.type !== TerrainType.MajorCity) continue;
                
                // Check if the point is one of the connected points for this major city
                if (gridPoint.city.connectedPoints?.some(cp => 
                    cp.row === point.row && cp.col === point.col
                )) {
                    return true;
                }
            }
        }
        return false;
    }

    // Add cleanup method
    public cleanup(): void {
        if (this.updateEventHandler) {
            this.scene.events.off('update', this.updateEventHandler);
            this.updateEventHandler = null;
        }
        
        // Clear any pending hover timer
        if (this.hoverThrottleTimer !== null) {
            window.clearTimeout(this.hoverThrottleTimer);
            this.hoverThrottleTimer = null;
        }
        
        // Clear any pending cost updates
        this.costUpdateQueue = null;
    }

    // Add destroy method to clean up Phaser resources
    public destroy(): void {
        // Call cleanup first to handle event listeners and timers
        this.cleanup();
        
        // Clean up Phaser graphics objects
        if (this.drawingGraphics) {
            this.drawingGraphics.destroy();
        }
        if (this.previewGraphics) {
            this.previewGraphics.destroy();
        }
        
        // Clear all caches and state
        this.networkNodesCache.clear();
        this.pathCache.clear();
        this.validConnectionPoints.clear();
        this.playerTracks.clear();
        this.currentSegments = [];
        this.previewPath = [];
        this.lastClickedPoint = null;
        this.lastHoverPoint = null;
        this.pendingHoverPoint = null;
        this.clearStartGlow();
        this.startGlowGraphics?.destroy();
        this.startGlowGraphics = null;
        this.segmentsDrawnThisTurn = [];
    }

    // End-of-turn cleanup: resets build cost and segments drawn this turn
    public endTurnCleanup(playerId: string): void {
        this.clearLastBuildCost(playerId);
        this.segmentsDrawnThisTurn = [];
    }

    /**
     * Check if train needs to be moved to track when first track is drawn from starting city
     * This only applies to initial game setup, not during regular movement
     */
    private checkAndUpdateTrainPosition(currentPlayer: any, playerTrackState: PlayerTrackState): void {
        // Only proceed if train has a position
        if (!currentPlayer.trainState?.position) {
            return;
        }

        // Only apply this logic if the player has no previous track segments at all
        // This ensures it only happens during initial setup, not during regular gameplay
        const hadAnyPreviousTrack = playerTrackState.segments.length > this.currentSegments.length;
        if (hadAnyPreviousTrack) {
            return; // Train is already in movement during regular gameplay
        }

        const trainPosition = currentPlayer.trainState.position;
        
        // Check if train is currently in a major city
        const trainCity = this.findMajorCityForPosition(trainPosition);
        if (!trainCity) {
            return;
        }

        // Check if any of the current segments start from this major city
        const trackStartNode = this.findTrackStartingFromMajorCity(trainCity, this.currentSegments);
        if (!trackStartNode) {
            return;
        }

        // Move train to the track's starting node
        currentPlayer.trainState.position = {
            x: trackStartNode.x,
            y: trackStartNode.y,
            row: trackStartNode.row,
            col: trackStartNode.col
        };

        // Update game state if we have the service available
        if (this.gameStateService?.updatePlayerState) {
            this.gameStateService.updatePlayerState(currentPlayer);
        }
    }

    /**
     * Find which major city contains the given position
     */
    private findMajorCityForPosition(position: any): GridPoint | null {
        // Check all major cities to see if position is within any of them
        for (let r = 0; r < this.gridPoints.length; r++) {
            if (!this.gridPoints[r]) continue;
            
            for (let c = 0; c < this.gridPoints[r].length; c++) {
                const gridPoint = this.gridPoints[r][c];
                if (!gridPoint?.city || gridPoint.city.type !== TerrainType.MajorCity) continue;
                
                // Check if position is the city center
                if (gridPoint.row === position.row && gridPoint.col === position.col) {
                    return gridPoint;
                }
                
                // Check if position is one of the connected perimeter points
                if (gridPoint.city.connectedPoints?.some(cp => 
                    cp.row === position.row && cp.col === position.col
                )) {
                    return gridPoint;
                }
            }
        }
        return null;
    }


    /**
     * Find the starting node of track segments that originate from the given major city
     */
    private findTrackStartingFromMajorCity(majorCity: GridPoint, segments: TrackSegment[]): any | null {
        if (!majorCity.city?.connectedPoints) {
            return null;
        }

        // Get all points of this major city (center + perimeter)
        const cityPoints = new Set<string>();
        cityPoints.add(`${majorCity.row},${majorCity.col}`); // city center
        majorCity.city.connectedPoints.forEach(cp => {
            cityPoints.add(`${cp.row},${cp.col}`);
        });

        // Find the first segment that starts from this city and goes outside
        for (const segment of segments) {
            const fromInCity = cityPoints.has(`${segment.from.row},${segment.from.col}`);
            const toInCity = cityPoints.has(`${segment.to.row},${segment.to.col}`);
            
            if (fromInCity && !toInCity) {
                // Segment starts from city and goes outside - use the city node as starting point
                return segment.from;
            } else if (!fromInCity && toInCity) {
                // Segment comes into city from outside - use the city node as starting point
                return segment.to;
            }
        }

        return null;
    }

    /** True when two sections run between the same two mileposts in the same direction. */
    private static isSameSection(a: TrackSegment, b: TrackSegment): boolean {
        return a.from.row === b.from.row &&
            a.from.col === b.from.col &&
            a.to.row === b.to.row &&
            a.to.col === b.to.col;
    }

    private static totalCostOf(segments: readonly TrackSegment[]): number {
        return segments.reduce((sum: number, seg: TrackSegment): number => sum + seg.cost, 0);
    }

    /**
     * Undo the last section built (committed) this turn.
     *
     * Server-authoritative: the server removes its own record of the last
     * section built this turn; local state follows its response.
     *
     * @returns false when the server refused, in which case nothing changes.
     */
    public async undoLastSegment(): Promise<boolean> {
        if (this.segmentsDrawnThisTurn.length === 0) {
            return false;
        }
        const result = await this.trackService.undoLastSegment(this.gameState.id);
        if (!result.ok) {
            console.error('Track undo refused:', result.message);
            this.onDrawingHint?.(result.message);
            return false;
        }
        const removed = result.removedSegment;
        const removeLast = (segments: TrackSegment[]): void => {
            for (let i = segments.length - 1; i >= 0; i--) {
                if (TrackDrawingManager.isSameSection(segments[i], removed)) {
                    segments.splice(i, 1);
                    return;
                }
            }
        };

        removeLast(this.segmentsDrawnThisTurn);
        const currentPlayer = this.gameState.players[this.gameState.currentPlayerIndex];
        const playerTrackState = this.playerTracks.get(currentPlayer.id);
        if (playerTrackState) {
            // A socket-triggered reload may already have dropped the section.
            removeLast(playerTrackState.segments);
            playerTrackState.totalCost = TrackDrawingManager.totalCostOf(playerTrackState.segments);
            playerTrackState.turnBuildCost = result.turnBuildCost;
        }
        // Money only differs when the section had already been charged.
        currentPlayer.money = result.money;

        // Clear caches since track state has changed
        this.networkNodesCache.clear();
        this.pathCache.clear();
        // Redraw
        this.drawAllTracks();
        // Update cost display
        if (this.onCostUpdateCallback) {
            this.onCostUpdateCallback(result.turnBuildCost + this.turnBuildCost);
        }
        return true;
    }
}
