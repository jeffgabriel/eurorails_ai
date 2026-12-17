// src/client/scenes/LoadDialogScene.ts
import { Scene } from 'phaser';
import { CityData, Player, FullGameState, TRAIN_PROPERTIES } from '../../shared/types/GameTypes';
import { LoadService } from '../services/LoadService';
import { GameStateService } from '../services/GameStateService';
import { PlayerStateService } from '../services/PlayerStateService';
import { LoadType } from '../../shared/types/LoadTypes';
import { UIManager } from '../components/UIManager';
import { TurnActionManager } from '../components/TurnActionManager';
import {
    computeDropConfirmLayout,
    computeLoadDialogLayout,
    LoadDialogLayout,
    LoadDialogRect,
    LoadDialogSectionLayout,
} from '../utils/loadDialogLayout';

/** Debounce for re-laying out the dialog while the viewport is being resized. */
const RESIZE_RELAYOUT_DELAY_MS = 150;

interface LoadDialogConfig {
    city: CityData;
    player: Player;
    gameState: FullGameState;
    playerStateService: PlayerStateService;
    onClose: () => void;
    onUpdateTrainCard: () => void;
    onUpdateHandDisplay: () => void;
    uiManager: UIManager;
    turnActionManager?: TurnActionManager | null;
}

/** A drop waiting for the player's go-ahead, and the loads it sends back to the tray. */
interface PendingDrop {
    loadType: LoadType;
    replaced: LoadType[];
}

export class LoadDialogScene extends Scene {
    private city!: CityData;
    private player!: Player;
    private gameState!: FullGameState;
    private onClose!: () => void;
    private onUpdateTrainCard!: () => void;
    private onUpdateHandDisplay!: () => void;
    private uiManager!: UIManager;
    private turnActionManager: TurnActionManager | null = null;
    private loadService: LoadService;
    private gameStateService!: GameStateService;
    private playerStateService!: PlayerStateService;
    private dialogContainer!: Phaser.GameObjects.Container;
    private errorText: Phaser.GameObjects.Text | null = null;
    private overlay!: Phaser.GameObjects.Rectangle;
    private layout: LoadDialogLayout | null = null;
    private resizeRelayoutTimer: Phaser.Time.TimerEvent | null = null;
    /** Bumped on every rebuild so a stale async rebuild can tell it was superseded. */
    private rebuildToken = 0;
    /** Set while asking whether a drop may send the city's current load back to the tray. */
    private pendingDrop: PendingDrop | null = null;

    constructor() {
        super({ key: 'LoadDialogScene' });
        this.loadService = LoadService.getInstance();
    }

    init(data: LoadDialogConfig) {
        this.city = data.city;
        this.player = data.player;
        this.gameState = data.gameState;
        this.gameStateService = new GameStateService(this.gameState);
        this.playerStateService = data.playerStateService;
        
        // Assert that the passed player is the local player (for security)
        const localPlayer = this.playerStateService.getLocalPlayer();
        if (!localPlayer) {
            console.error('Cannot initialize LoadDialogScene: no local player identified');
            return;
        }
        if (localPlayer.id !== data.player.id) {
            console.error(`Player mismatch: LoadDialogScene was passed player ${data.player.name} (${data.player.id}) but local player is ${localPlayer.name} (${localPlayer.id})`);
        }
        
        this.onClose = data.onClose;
        this.onUpdateTrainCard = data.onUpdateTrainCard;
        this.onUpdateHandDisplay = data.onUpdateHandDisplay;
        this.uiManager = data.uiManager;
        this.turnActionManager = data.turnActionManager || null;
        // Phaser reuses the scene object, so clear a question left open last time.
        this.pendingDrop = null;
    }

    async create() {
        try {
            // Ensure LoadService is initialized before proceeding
            await this.loadService.loadInitialState(this.gameState.id);
            try {
                await this.loadService.refreshDroppedLoads(this.gameState.id);
            } catch (error) {
                // Still usable: the server checks every action against the real state.
                console.error('Failed to refresh dropped loads:', error);
            }

            // Keep input focused on this scene while open
            this.input.setTopOnly(true);

            // Create a semi-transparent background overlay
            this.overlay = this.add.rectangle(
                0, 0,
                this.scale.width,
                this.scale.height,
                0x000000, 0.88
            ).setOrigin(0);
            this.overlay.setScrollFactor(0);
            this.overlay.setDepth(10000);

            // Make overlay interactive to prevent clicking through
            this.overlay.setInteractive({ useHandCursor: true });
            this.overlay.on('pointerdown', (pointer: Phaser.Input.Pointer) => {
                // Swallow clicks so they don't reach the board.
                if (pointer.event) {
                    pointer.event.stopPropagation();
                }
            });

            // Create the dialog container; rebuildDialog() positions, scales and fills it
            this.dialogContainer = this.add.container(
                this.scale.width / 2,
                this.scale.height / 2
            );
            this.dialogContainer.setDepth(10001);

            // Re-layout on resize/rotation so the dialog always fits the viewport.
            const onResize = (): void => {
                this.resizeRelayoutTimer?.remove(false);
                this.resizeRelayoutTimer = this.time.delayedCall(RESIZE_RELAYOUT_DELAY_MS, () => {
                    this.resizeRelayoutTimer = null;
                    this.resizeOverlay();
                    void this.rebuildDialog();
                });
            };
            this.scale.on('resize', onResize);
            this.events.once('shutdown', () => {
                this.scale.off('resize', onResize);
                this.resizeRelayoutTimer?.remove(false);
                this.resizeRelayoutTimer = null;
                // Invalidate any rebuild still waiting on load data.
                this.rebuildToken++;
            });

            await this.rebuildDialog();
        } catch (error) {
            console.error('Error in LoadDialogScene create:', error);
            // Handle the error appropriately - maybe show an error message to the user
            this.onClose();
        }
    }

    /** Stretch the click-blocking overlay over the current viewport. */
    private resizeOverlay(): void {
        const { width, height } = this.scale;
        this.overlay.setSize(width, height);
        const hitArea = this.overlay.input?.hitArea as Phaser.Geom.Rectangle | undefined;
        hitArea?.setSize?.(width, height);
    }

    /**
     * Lay the dialog out for the current viewport and loads, replacing whatever
     * was drawn before. Called on open, after a pickup or drop, and on resize.
     */
    private async rebuildDialog(): Promise<void> {
        const token = ++this.rebuildToken;
        try {
            const cityLoadDetails = await this.loadService.getCityLoadDetails(this.city.name);
            // A newer rebuild (or scene shutdown) superseded this one while it waited.
            if (token !== this.rebuildToken) return;

            if (this.pendingDrop) {
                this.showDropConfirmation(this.pendingDrop);
                return;
            }

            const trainLoads = this.player.trainState.loads || [];
            // Deliverable: loads on the train that have a demand card for this city
            const deliverableLoads = this.getDeliverableLoads(trainLoads);

            const layout = computeLoadDialogLayout(this.scale.width, this.scale.height, {
                pickup: cityLoadDetails.length,
                deliver: deliverableLoads.length,
                drop: trainLoads.length,
            });
            this.layout = layout;

            this.resetDialogContainer(layout.scale);

            const dialogBg = this.add.rectangle(
                0, 0, layout.panelWidth, layout.panelHeight, 0x222222, 1.0
            ).setOrigin(0.5);

            const title = this.add.text(
                layout.title.x, layout.title.y,
                `${this.city.name} - Load Operations`,
                {
                    color: "#ffffff",
                    fontSize: "24px",
                    fontStyle: "bold"
                }
            ).setOrigin(0.5);
            if (!this.shrinkTextToFit(title, layout.title.maxWidth, 24, 16)) {
                // Still too wide for a narrow panel: the city name alone identifies the dialog.
                title.setText(this.city.name);
                title.setFontSize(24);
                this.shrinkTextToFit(title, layout.title.maxWidth, 24, 12);
            }

            this.dialogContainer.add([dialogBg, title, this.createCloseButton(layout.closeButton)]);

            this.createSection(
                layout.sections.pickup,
                "Available for Pickup:",
                cityLoadDetails.map((load) => ({
                    loadType: load.loadType,
                    count: load.count,
                    callback: () => this.handleLoadPickup(load.loadType),
                }))
            );
            this.createSection(
                layout.sections.deliver,
                "Can be Delivered:",
                deliverableLoads.map((load) => ({
                    loadType: load.type,
                    count: 1,
                    callback: () => this.handleLoadDelivery(load),
                }))
            );
            this.createSection(
                layout.sections.drop,
                "Drop Loads:",
                trainLoads.map((load) => ({
                    loadType: load,
                    count: 1,
                    callback: () => this.handleLoadDrop(load),
                }))
            );
        } catch (error) {
            console.error('Failed to lay out load dialog:', error);
        }
    }

    /** Empty the dialog and centre it in the viewport, ready to be drawn again. */
    private resetDialogContainer(scale: number): void {
        this.dialogContainer.removeAll(true);
        this.errorText = null;
        this.dialogContainer.setPosition(this.scale.width / 2, this.scale.height / 2);
        this.dialogContainer.setScale(scale);
    }

    /** Replace the dialog's contents with the question whether to go ahead with a drop. */
    private showDropConfirmation(drop: PendingDrop): void {
        const layout = computeDropConfirmLayout(this.scale.width, this.scale.height);

        this.resetDialogContainer(layout.scale);

        const background = this.add.rectangle(
            0, 0, layout.panelWidth, layout.panelHeight, 0x222222, 1.0
        ).setOrigin(0.5);
        const message = this.add.text(
            layout.message.x, layout.message.y,
            `Dropping ${drop.loadType} will return ${drop.replaced.join(' and ')} to the tray.\n`
                + `${this.city.name} can only hold one dropped load.`,
            {
                color: "#ffffff",
                fontSize: "16px",
                wordWrap: { width: layout.message.wrapWidth, useAdvancedWrap: true },
                align: "center",
            }
        ).setOrigin(0.5);

        this.dialogContainer.add([
            background,
            message,
            this.createCloseButton(layout.closeButton),
            this.createButton(layout.cancelButton, "Cancel", () => {
                this.pendingDrop = null;
                void this.rebuildDialog();
            }),
            this.createButton(layout.confirmButton, `Drop ${drop.loadType}`, async (): Promise<void> => {
                this.pendingDrop = null;
                // Back to the load list first, so that a refusal has somewhere to show.
                await this.rebuildDialog();
                await this.performLoadDrop(drop.loadType);
            }),
        ]);
    }

    /**
     * Reduce a text's font size until it fits maxWidth, down to minFontSize.
     * Returns false if it is still too wide at the minimum size.
     */
    private shrinkTextToFit(
        text: Phaser.GameObjects.Text,
        maxWidth: number,
        baseFontSize: number,
        minFontSize: number
    ): boolean {
        if (!(text.width > maxWidth)) return true;
        const fitted = Math.floor(baseFontSize * maxWidth / text.width);
        text.setFontSize(Math.max(minFontSize, fitted));
        return !(text.width > maxWidth);
    }

    private createCloseButton(rect: LoadDialogRect): Phaser.GameObjects.Container {
        const container = this.add.container(rect.x + rect.width / 2, rect.y + rect.height / 2);

        // Invisible touch-sized hit area around the visible 30px button
        const hitArea = this.add.rectangle(0, 0, rect.width, rect.height, 0x000000, 0)
            .setInteractive({ useHandCursor: true });

        const button = this.add.rectangle(0, 0, 30, 30, 0x666666);

        const text = this.add.text(0, 0, "×", {
            color: "#ffffff",
            fontSize: "24px"
        }).setOrigin(0.5);

        hitArea.on('pointerdown', () => {
            this.closeDialog();
        });

        container.add([hitArea, button, text]);
        return container;
    }

    private createSection(
        section: LoadDialogSectionLayout | null,
        heading: string,
        items: Array<{ loadType: LoadType; count: number; callback: () => void }>
    ): void {
        if (!section) return;

        const title = this.add.text(section.header.x, section.header.y, heading, {
            color: "#ffffff",
            fontSize: "18px"
        });
        this.shrinkTextToFit(title, section.header.width, 18, 12);
        this.dialogContainer.add(title);

        items.forEach((item, index) => {
            const rect = section.buttons[index];
            if (!rect) return;
            this.dialogContainer.add(
                this.createButton(rect, `${item.loadType} (${item.count})`, item.callback)
            );
        });
    }

    private createButton(
        rect: LoadDialogRect,
        label: string,
        callback: () => void
    ): Phaser.GameObjects.Container {
        const container = this.add.container(rect.x, rect.y);

        const button = this.add.rectangle(0, 0, rect.width, rect.height, 0x444444)
            .setOrigin(0)
            .setInteractive({ useHandCursor: true });

        const text = this.add.text(10, rect.height / 2, label, {
            color: "#ffffff",
            fontSize: "16px"
        }).setOrigin(0, 0.5);
        this.shrinkTextToFit(text, rect.width - 20, 16, 10);

        button.on("pointerdown", callback);
        button.on("pointerover", () => button.setFillStyle(0x555555));
        button.on("pointerout", () => button.setFillStyle(0x444444));

        container.add([button, text]);
        return container;
    }

    private showError(message: string): void {
        try {
            if (this.errorText) {
                this.errorText.destroy();
                this.errorText = null;
            }
            const position = this.layout?.error ?? { x: 0, y: 165, wrapWidth: 640 };
            this.errorText = this.add.text(position.x, position.y, message, {
                color: "#ff6666",
                fontSize: "16px",
                fontStyle: "bold",
                wordWrap: { width: position.wrapWidth, useAdvancedWrap: true },
                align: "center",
            }).setOrigin(0.5);
            this.dialogContainer.add(this.errorText);
            const shown = this.errorText;
            this.time.addEvent({
                delay: 2500,
                callback: () => {
                    shown.destroy();
                    if (this.errorText === shown) {
                        this.errorText = null;
                    }
                }
            });
        } catch (e) {
            console.error("Failed to show error:", e);
        }
    }

    private getTrainCapacitySafe(): number {
        const props = (TRAIN_PROPERTIES as any)[this.player.trainType];
        if (props && typeof props.capacity === 'number') {
            return props.capacity;
        }
        // Defensive fallback: Freight capacity
        console.warn(`Unknown trainType "${String(this.player.trainType)}" in LoadDialogScene; defaulting capacity=2`);
        return 2;
    }

    private getDeliverableLoads(currentLoads: LoadType[]): Array<{type: LoadType, payment: number, cardId: number}> {
        if (!this.player.hand) return [];
        
        // Flatten all demands from all cards that match the current city
        const allPossibleDeliveries = this.player.hand.flatMap(card => 
            card.demands
                .filter(demand => demand.city === this.city.name)
                .filter(demand => currentLoads.includes(demand.resource))
                .map(demand => ({
                    type: demand.resource,
                    payment: demand.payment,
                    cardId: card.id  // Track which card this demand came from
                }))
        );

        // Remove duplicates but keep highest payment if same resource demanded by multiple cards
        const deliveryMap = new Map<LoadType, {type: LoadType, payment: number, cardId: number}>();
        allPossibleDeliveries.forEach(delivery => {
            const existing = deliveryMap.get(delivery.type);
            if (!existing || existing.payment < delivery.payment) {
                deliveryMap.set(delivery.type, delivery);
            }
        });
        
        return Array.from(deliveryMap.values());
    }

    private async handleLoadPickup(loadType: LoadType) {
        try {
            if (!this.gameStateService) {
                console.error('GameStateService not initialized');
                return;
            }

            if (!this.player.trainState.loads) {
                this.player.trainState.loads = [];
            }
            
            // Calculate train capacity using TRAIN_PROPERTIES
            const maxCapacity = this.getTrainCapacitySafe();
                              
            // Check if train has space
            if (this.player.trainState.loads.length >= maxCapacity) {
                this.showError('Train is at maximum capacity');
                return;
            }
            
            // Server-authoritative: the server validates the pickup and updates
            // the train's loads and the city's chips in one step.
            const outcome = await this.playerStateService.pickupLoad(
                this.city.name,
                loadType,
                this.gameState.id
            );
            if (!outcome.ok) {
                this.showError(outcome.error);
                return;
            }

            // Only update local state after the server accepts
            this.loadService.applyServerUpdate(outcome.result);
            this.player.trainState.loads = outcome.result.updatedLoads;
            this.turnActionManager?.recordLoadPickup(this.city.name, loadType);
            
            // Update displays
            this.onUpdateTrainCard();
            this.onUpdateHandDisplay();
            
            // Row counts changed, so lay the dialog out again
            void this.rebuildDialog();
            
        } catch (error) {
            console.error('Failed to pickup load:', error);
            // Show error - no need to revert since we never updated local state
            this.showError('Pickup failed. Check console for details.');
        }
    }

    private async handleLoadDelivery(load: {type: LoadType, payment: number, cardId: number}) {
        // Store original state for rollback if needed
        const originalLoads = [...(this.player.trainState.loads || [])];
        const originalMoney = this.player.money;
        
        try {
            if (!this.player.trainState.loads) {
                console.error('No loads found on train');
                return;
            }

            const delivered = await this.playerStateService.deliverLoad(
                this.city.name,
                load.type,
                load.cardId,
                this.gameState.id
            );

            if (!delivered || ('restricted' in delivered)) {
                // Show the restriction reason (e.g. active Strike) or a generic failure message
                const reason = delivered && 'reason' in delivered ? delivered.reason : 'Failed to deliver load';
                throw new Error(reason);
            }

            // All API calls succeeded - state is already updated by PlayerStateService
            // (since it updates this.localPlayer which is a reference to this.player)
            // The delivered chip is back in the tray.
            this.loadService.adjustTrayCount(load.type, 1);

            // Just refresh the UI
            this.turnActionManager?.recordLoadDelivery({
                city: this.city.name,
                loadType: load.type,
                cardIdUsed: load.cardId,
                newCardIdDrawn: delivered.newCardId,
                payment: delivered.payment
            });
            
            // Update displays
            this.onUpdateTrainCard();
            this.onUpdateHandDisplay();
            this.uiManager.setupUIOverlay();
            
            // Close dialog after successful delivery
            this.closeDialog();
        } catch (error) {
            console.error('Failed to deliver load:', error);

            // Rollback state changes that may have occurred in PlayerStateService
            const localPlayer = this.playerStateService.getLocalPlayer();
            if (localPlayer) {
                // Revert loads and money to original values
                localPlayer.trainState.loads = originalLoads;
                localPlayer.money = originalMoney;
            }

            // Show the actual error message (e.g. Strike restriction) instead of a generic one
            const errorMessage = error instanceof Error ? error.message : 'Failed to deliver load. Please try again.';
            this.showError(errorMessage);

            // Refresh UI to show reverted state
            this.onUpdateTrainCard();
            this.onUpdateHandDisplay();
        }
    }

    /** Drop a load, asking first when that sends another load back to the tray. */
    private async handleLoadDrop(loadType: LoadType): Promise<void> {
        const replaced = this.loadService.getLoadsReplacedByDrop(this.city.name, loadType);
        if (replaced.length > 0) {
            this.pendingDrop = { loadType, replaced };
            await this.rebuildDialog();
            return;
        }
        await this.performLoadDrop(loadType);
    }

    private async performLoadDrop(loadType: LoadType): Promise<void> {
        try {
            if (!this.player.trainState.loads) {
                console.error('No loads found on train');
                return;
            }
            
            if (!this.player.trainState.loads.includes(loadType)) return;

            // Server-authoritative: the server validates the drop and applies the
            // city-drop rule (a load the city produces returns to the tray; any
            // other load stays in the city and replaces a chip already there).
            const outcome = await this.playerStateService.dropLoad(
                this.city.name,
                loadType,
                this.gameState.id
            );
            if (!outcome.ok) {
                this.showError(outcome.error);
                return;
            }

            // Only update local state after the server accepts
            this.loadService.applyServerUpdate(outcome.result);
            this.player.trainState.loads = outcome.result.updatedLoads;
            this.turnActionManager?.recordLoadDrop(this.city.name, loadType);
            
            // Update displays
            this.onUpdateTrainCard();
            this.onUpdateHandDisplay();
            
            // Row counts changed, so lay the dialog out again
            void this.rebuildDialog();
            
        } catch (error) {
            console.error('Failed to drop load:', error);
            // Show error - no need to revert since we never updated local state
        }
    }


    private closeDialog() {
        this.onUpdateTrainCard();
        this.onClose();
    }
}