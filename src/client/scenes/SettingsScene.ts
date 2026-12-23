import 'phaser';
import { FullGameState, Player, PlayerColor } from '../../shared/types/GameTypes';
import { GameStats, PlayerGameStats } from '../../shared/types/GameStats';
import { GameScene } from './GameScene';
import { config } from '../config/apiConfig';
import { authenticatedFetch } from '../services/authenticatedFetch';
import { UI_FONT_FAMILY } from '../config/uiFont';
import { CityListDropDown } from '../components/CityListDropDown';
import { CityListItem } from '../components/CityListDropDown';

type SettingsTab = 'players' | 'stats' | 'rules';

/** One column of the Stats tab's table. */
interface StatsColumn {
    label: string;
    /** Share of the table width, relative to the other columns. */
    weight: number;
    value: (player: PlayerGameStats) => string;
}

const STATS_ROW_HEIGHT = 34;
/** Below this content width the table's columns collide, so each player gets a card instead. */
const STATS_TABLE_MIN_WIDTH = 640;
/** Card layout: height of the name line, and of each line of label/value cells under it. */
const STATS_CARD_NAME_HEIGHT = 34;
const STATS_CARD_CELL_HEIGHT = 42;
const STATS_CARD_MIN_CELL_WIDTH = 105;
const STATS_CARD_GAP = 6;

const STATS_COLUMNS: StatsColumn[] = [
    { label: 'Cash', weight: 1, value: (p) => `${p.cash}M` },
    { label: 'Track / cost', weight: 1.5, value: (p) => `${p.trackSections} / ${p.trackCost}M` },
    { label: 'Loads', weight: 1, value: (p) => `${p.loadsDelivered}` },
    { label: 'Earned', weight: 1, value: (p) => `${p.totalPayout}M` },
    { label: 'Best', weight: 1, value: (p) => (p.highestPayout ? `${p.highestPayout.payment}M` : '—') },
    { label: 'Fees out', weight: 1, value: (p) => `${p.feesPaid}M` },
    { label: 'Fees in', weight: 1, value: (p) => `${p.feesReceived}M` },
];
/** Share of the table width given to the player name column. */
const STATS_NAME_WEIGHT = 2.4;

export class SettingsScene extends Phaser.Scene {
    private gameState: FullGameState;
    private editingPlayer?: Player;
    private nameInput?: HTMLInputElement;
    private cityDropDown?: CityListDropDown;
    private colorButtons: Phaser.GameObjects.Rectangle[] = [];
    private selectedColor?: PlayerColor;
    private errorContainer?: Phaser.GameObjects.Container;
    private joinCode?: string;
    /** User id of the game's creator, who alone may delete players and end the game. */
    private creatorUserId?: string;
    /** Game the join code and creator were fetched for. */
    private lobbyInfoGameId?: string;
    private activeTab: SettingsTab = 'players';
    /** Stats for the open game, fetched the first time the Stats tab is shown. */
    private stats?: GameStats;
    private statsError?: string;
    /** Removes the Stats tab's scroll listeners and mask, when it is scrollable. */
    private statsScrollCleanup?: () => void;

    constructor() {
        super({ key: 'SettingsScene' });
        this.gameState = {
            id: '',  // Empty string as placeholder, will be set in init()
            players: [],
            currentPlayerIndex: 0,
            status: 'setup',
            maxPlayers: 6
        };
    }

    init(data: { gameState: FullGameState }) {
        this.gameState = data.gameState;
        // Re-read the join code and creator each time Settings opens: the scene
        // instance is reused, and the creator changes if the old one leaves.
        this.joinCode = undefined;
        this.creatorUserId = undefined;
        this.lobbyInfoGameId = undefined;
        // Stats change as the game is played; fetch them again on each open.
        this.stats = undefined;
        this.statsError = undefined;
        // A finished game has nothing left to manage, so open on its stats.
        if (this.isGameOver()) {
            this.activeTab = 'stats';
        }
    }

    private isGameOver(): boolean {
        return this.gameState.status === 'completed' || this.gameState.status === 'abandoned';
    }

    /** The signed-in user's id (same source PlayerStateService uses). */
    private getLocalUserId(): string | null {
        try {
            const userJson = localStorage.getItem('eurorails.user');
            return userJson ? (JSON.parse(userJson)?.id ?? null) : null;
        } catch {
            return null;
        }
    }

    private isLocalUserCreator(): boolean {
        const userId = this.getLocalUserId();
        return !!userId && userId === this.creatorUserId;
    }

    private isOwnPlayer(player: Player): boolean {
        const userId = this.getLocalUserId();
        return !!userId && player.userId === userId;
    }

    async create() {
        await this.renderScene();
    }

    private async renderScene(): Promise<void> {
        // Clean up only settings scene DOM elements
        const settingsElements = document.querySelectorAll('.settings-scene-element');
        settingsElements.forEach(element => element.remove());

        // Clear existing scene
        this.statsScrollCleanup?.();
        this.statsScrollCleanup = undefined;
        this.children.removeAll();
        
        // Add semi-transparent dark background for better visibility
        this.add.rectangle(
            0, 0,
            this.scale.width,
            this.scale.height,
            0x000000,
            0.5
        ).setOrigin(0);
        
        // Fetch join code if we have a game ID
        if (this.gameState.id && this.lobbyInfoGameId !== this.gameState.id) {
            try {
                const response = await authenticatedFetch(`${config.apiBaseUrl}/api/lobby/games/${this.gameState.id}`);
                if (response.ok) {
                    const data = await response.json();
                    this.joinCode = data.data?.joinCode;
                    this.creatorUserId = data.data?.createdBy ?? undefined;
                    this.lobbyInfoGameId = this.gameState.id;
                }
            } catch (error) {
                console.error('Failed to fetch join code:', error);
            }
        }

        if (this.activeTab === 'stats' && !this.stats && !this.statsError) {
            await this.loadStats();
        }

        // If we're editing a player, always re-render the edit dialog so we never strand the user
        // on an empty overlay if something triggers a rerender (e.g., clicks falling through).
        if (this.editingPlayer) {
            this.showEditPlayer(this.editingPlayer);
            return;
        }

        this.showMainSettings();
    }

    /** Fetch the game's stats; on failure, leave a message for the Stats tab to show. */
    private async loadStats(): Promise<void> {
        try {
            const response = await authenticatedFetch(`${config.apiBaseUrl}/api/game/${this.gameState.id}/stats`);
            if (!response.ok) {
                throw new Error(`Stats request failed with status ${response.status}`);
            }
            this.stats = await response.json() as GameStats;
        } catch (error) {
            console.error('Failed to fetch game stats:', error);
            this.statsError = 'Stats could not be loaded. Please try again.';
        }
    }

    private showMainSettings() {
        // Add white background panel for settings, never wider than the screen.
        // The stats table needs more room than the other tabs when the screen has it.
        const panelWidth = Math.min(
            this.scale.width - 20,
            this.activeTab === 'stats' ? 760 : 600
        );
        // The join code is for inviting players; the Stats tab needs the room more.
        const showJoinCode = !!this.joinCode && this.activeTab !== 'stats';
        const joinCodeHeight = showJoinCode ? 80 : 0;
        const tabHeaderHeight = 50;
        const citySearchHeight = 90;
        const statsWidth = panelWidth - 40;
        const contentHeight =
            this.activeTab === 'players'
                ? (this.gameState.players.length * 60) + citySearchHeight
                : this.activeTab === 'stats'
                    ? this.estimateStatsHeight(statsWidth)
                    : 340;
        const showBottomButtons = this.activeTab === 'players';
        const bottomButtonsHeight = showBottomButtons ? 160 : 0;
        const panelHeight = Math.min(
            this.scale.height - 40,
            Math.max(420, 170 + tabHeaderHeight + joinCodeHeight + contentHeight + bottomButtonsHeight)
        );
        const panel = this.add.rectangle(
            this.scale.width / 2,
            this.scale.height / 2,
            panelWidth,
            panelHeight,
            0xffffff,
            1
        ).setOrigin(0.5);

        const panelLeftX = (this.scale.width / 2) - (panelWidth / 2);
        const panelTopY = (this.scale.height / 2) - (panelHeight / 2);

        // Add title
        this.add.text(
            this.scale.width / 2,
            this.scale.height / 2 - (panelHeight / 2) + 50,
            'Game Settings',
            {
                color: '#000000',
                fontSize: '32px',
                fontStyle: 'bold',
                fontFamily: UI_FONT_FAMILY
            }
        ).setOrigin(0.5);

        // Top-right close button (always available, regardless of tab/content height)
        const closeSize = 28;
        const closeX = panelLeftX + panelWidth - 22;
        const closeY = panelTopY + 22;

        const closeBg = this.add.rectangle(
            closeX,
            closeY,
            closeSize,
            closeSize,
            0xdddddd
        ).setOrigin(0.5).setInteractive({ useHandCursor: true });

        this.add.text(
            closeX,
            closeY + 1,
            '✕',
            {
                color: '#000000',
                fontSize: '18px',
                fontStyle: 'bold',
                fontFamily: UI_FONT_FAMILY
            }
        ).setOrigin(0.5);

        closeBg.on('pointerdown', () => this.closeSettings());

        // Tabs row
        const tabsY = panelTopY + 95;
        const tabH = 34;
        const tabGap = 14;
        const tabs: Array<{ label: string; tab: SettingsTab }> = [
            { label: 'Players', tab: 'players' },
            { label: 'Stats', tab: 'stats' },
            { label: 'Rules', tab: 'rules' },
        ];
        // Narrow the tabs when three full-size ones would not fit in the panel.
        const tabW = Math.min(140, (panelWidth - 40 - ((tabs.length - 1) * tabGap)) / tabs.length);
        const tabsTotalWidth = (tabs.length * tabW) + ((tabs.length - 1) * tabGap);
        const tabsStartX = (this.scale.width / 2) - (tabsTotalWidth / 2);

        const makeTabButton = (
            label: string,
            tab: SettingsTab,
            x: number
        ) => {
            const isActive = this.activeTab === tab;
            const rect = this.add.rectangle(
                x,
                tabsY,
                tabW,
                tabH,
                isActive ? 0x2563eb : 0xdddddd
            ).setOrigin(0, 0.5).setInteractive({ useHandCursor: true });

            this.add.text(
                x + (tabW / 2),
                tabsY,
                label,
                {
                    color: isActive ? '#ffffff' : '#000000',
                    fontSize: '16px',
                    fontStyle: 'bold',
                    fontFamily: UI_FONT_FAMILY
                }
            ).setOrigin(0.5);

            rect.on('pointerdown', () => {
                if (this.editingPlayer) return;
                if (this.activeTab === tab) return;
                this.activeTab = tab;
                this.renderScene().catch(console.error);
            });
        };

        tabs.forEach(({ label, tab }, index) => {
            makeTabButton(label, tab, tabsStartX + (index * (tabW + tabGap)));
        });

        // Add join code display
        if (showJoinCode) {
            const joinCodeY = panelTopY + 140;
            this.add.text(
                this.scale.width / 2,
                joinCodeY,
                'Join Code:',
                {
                    color: '#666666',
                    fontSize: '16px',
                    fontFamily: UI_FONT_FAMILY
                }
            ).setOrigin(0.5);
            
            this.add.text(
                this.scale.width / 2,
                joinCodeY + 25,
                this.joinCode ?? '',
                {
                    color: '#000000',
                    fontSize: '24px',
                    fontStyle: 'bold',
                    fontFamily: 'monospace'
                }
            ).setOrigin(0.5);
        }

        // Content region (above the bottom button block)
        const contentTopY = showJoinCode ? panelTopY + 185 : panelTopY + 135;

        if (this.activeTab === 'players') {
            // Add player list with edit/delete buttons
            const playerListStartY = contentTopY + 20;
            const isCreator = this.isLocalUserCreator();
            this.gameState.players.forEach((player, index) => {
                const y = playerListStartY + (index * 60);
                const rowCenter = this.scale.width / 2;

                // Player info
                this.add.text(
                    rowCenter - 150,
                    y,
                    `${player.name}`,
                    {
                        color: '#000000',
                        fontSize: '18px',
                        fontFamily: UI_FONT_FAMILY
                    }
                ).setOrigin(0, 0.5);

                // Color indicator
                this.add.rectangle(
                    rowCenter,
                    y,
                    30,
                    30,
                    parseInt(player.color.replace('#', '0x'))
                ).setOrigin(0.5);

                const isOwn = this.isOwnPlayer(player);

                // Edit button (your own row only)
                if (isOwn) {
                    const editButton = this.add.rectangle(
                        rowCenter + 100,
                        y,
                        80,
                        30,
                        0x0055aa
                    ).setInteractive({ useHandCursor: true });

                    this.add.text(
                        rowCenter + 100,
                        y,
                        'Edit',
                        {
                            color: '#ffffff',
                            fontSize: '16px',
                            fontFamily: UI_FONT_FAMILY
                        }
                    ).setOrigin(0.5);

                    editButton.on('pointerdown', () => this.showEditPlayer(player));
                }

                // Delete button (creator only, never their own row, and only with more than 2 players)
                if (isCreator && !isOwn && this.gameState.players.length > 2 && !this.isGameOver()) {
                    const deleteButton = this.add.rectangle(
                        rowCenter + 200,
                        y,
                        80,
                        30,
                        0xaa0000
                    ).setInteractive({ useHandCursor: true });

                    this.add.text(
                        rowCenter + 200,
                        y,
                        'Delete',
                        {
                            color: '#ffffff',
                            fontSize: '16px',
                            fontFamily: UI_FONT_FAMILY
                        }
                    ).setOrigin(0.5);

                    deleteButton.on('pointerdown', () => this.deletePlayer(player));
                }
            });
        } else if (this.activeTab === 'stats') {
            this.renderStats(panelLeftX + 20, contentTopY, statsWidth, panelTopY + panelHeight - 16 - contentTopY);
        } else {
            const rulesLeftX = (this.scale.width / 2) - (panelWidth / 2) + 30;
            const rulesWidth = panelWidth - 60;

            const rulesText =
                "Turn summary:\n" +
                "- Move train first (move, load/unload, pay fees, collect payoffs)\n" +
                "- Then build track OR upgrade (spend up to ECU 20M per turn)\n\n" +
                "Track building:\n" +
                "- Build from any major city milepost or from your existing network\n" +
                "- Costs: Clear 1M, Mountain 2M, Alpine 5M, Small/Medium 3M, Major 5M\n" +
                "- Water crossing adds: River +2M, Lake +3M, Ocean inlet +3M\n\n" +
                "Movement & fees:\n" +
                "- Freight/Heavy: 9 mileposts; Fast/Super: 12 mileposts\n" +
                "- Own track: free; Opponent track: pay ECU 4M per opponent used (per turn)\n" +
                "- Reverse only at cities (major city / ferry port)\n\n" +
                "Loads & demand cards:\n" +
                "- Pick up a load by passing through a producing city (no card required)\n" +
                "- Deliver to satisfy a matching Demand card: discard card, get payoff, return chip, draw back to 3\n" +
                "- Drop a load at any city (no payoff)\n\n" +
                "Events:\n" +
                "- Event cards take effect immediately; keep drawing until you have 3 Demand cards.";

            this.add.text(
                rulesLeftX,
                contentTopY,
                rulesText,
                {
                    color: '#000000',
                    fontSize: '15px',
                    fontFamily: UI_FONT_FAMILY,
                    wordWrap: { width: rulesWidth, useAdvancedWrap: true }
                }
            ).setOrigin(0, 0);
        }

        if (showBottomButtons) {
            // --- Button block layout ---
            // Keep buttons nicely spaced and centered within the panel regardless of panelHeight.
            const buttonX = this.scale.width / 2;
            const panelBottomY = this.scale.height / 2 + (panelHeight / 2);
            const buttonWidth = 260;
            const buttonHeight = 48;
            const buttonGap = 14;
            const bottomPadding = 48;
            const bottomButtons: Array<{ label: string; color: number; onClick: () => void }> = [];
            if (this.isLocalUserCreator() && !this.isGameOver()) {
                bottomButtons.push({ label: 'End Game', color: 0xff0000, onClick: () => this.endGame() });
            }
            bottomButtons.push({
                label: 'Back to Lobby',
                color: 0x2563eb,
                onClick: () => {
                    // Do not end the game; just return to the lobby UI.
                    // Use a full navigation since Phaser is running outside React.
                    window.location.href = '/lobby';
                },
            });
            bottomButtons.push({ label: 'Back to Game', color: 0x666666, onClick: () => this.closeSettings() });
            const buttonCount = bottomButtons.length;
            const blockHeight = (buttonCount * buttonHeight) + ((buttonCount - 1) * buttonGap);
            const blockTopY = panelBottomY - bottomPadding - blockHeight;

            const yForButtonIndex = (idx: number) =>
                blockTopY + (buttonHeight / 2) + idx * (buttonHeight + buttonGap);

            // --- City search ("Take me to...") --- (Players tab only)
            const gameScene = this.scene.get('GameScene') as GameScene;
            const mapRenderer = gameScene.getMapRenderer?.() ?? null;
            const citySearchLabelY = blockTopY - 70;
            const citySearchRowY = blockTopY - 40;

            this.add.text(
                buttonX,
                citySearchLabelY,
                'Take me to…',
                {
                    color: '#000000',
                    fontSize: '18px',
                    fontStyle: 'bold',
                    fontFamily: UI_FONT_FAMILY
                }
            ).setOrigin(0.5);

            this.cityDropDown?.destroy();
            if (mapRenderer) {
                this.cityDropDown = new CityListDropDown(this, mapRenderer);
                this.cityDropDown.setPosition(buttonX - 70, citySearchRowY);
                this.cityDropDown.init();
                this.add.existing(this.cityDropDown);
            }

            const goButton = this.add.rectangle(
                buttonX + 180,
                citySearchRowY,
                70,
                40,
                0x2563eb
            ).setInteractive({ useHandCursor: true });

            this.add.text(
                buttonX + 180,
                citySearchRowY,
                'Go',
                {
                    color: '#ffffff',
                    fontSize: '18px',
                    fontStyle: 'bold',
                    fontFamily: UI_FONT_FAMILY
                }
            ).setOrigin(0.5);

            const runCitySearch = () => {
                const selected = this.cityDropDown?.getSelectedCity() ?? null;
                if (!selected) return;
                this.centerGameCameraOnCity(selected, gameScene);
                this.closeSettings();
            };

            goButton.on('pointerdown', runCitySearch);

            bottomButtons.forEach((button, idx) => {
                const rect = this.add.rectangle(
                    buttonX,
                    yForButtonIndex(idx),
                    buttonWidth,
                    buttonHeight,
                    button.color
                ).setInteractive({ useHandCursor: true });

                this.add.text(
                    buttonX,
                    yForButtonIndex(idx),
                    button.label,
                    {
                        color: '#ffffff',
                        fontSize: '20px',
                        fontFamily: UI_FONT_FAMILY
                    }
                ).setOrigin(0.5);

                rect.on('pointerdown', button.onClick);
            });
        }
    }

    /** Columns of label/value cells per line of a player's card, for the narrow layout. */
    private statsCardColumns(width: number): number {
        return Math.max(2, Math.min(4, Math.floor(width / STATS_CARD_MIN_CELL_WIDTH)));
    }

    /** Height of one player's card: the name line, then every column but the first in cells. */
    private statsCardHeight(width: number): number {
        const cellLines = Math.ceil((STATS_COLUMNS.length - 1) / this.statsCardColumns(width));
        return STATS_CARD_NAME_HEIGHT + (cellLines * STATS_CARD_CELL_HEIGHT) + STATS_CARD_GAP;
    }

    /**
     * Roughly how tall the Stats tab's content is, to size the panel before it is
     * drawn. The notes wrap, so this is a guess; the content scrolls if it is short.
     */
    private estimateStatsHeight(width: number): number {
        if (!this.stats) {
            return 110;
        }
        const playerCount = this.stats.players.length;
        const rowsHeight = width >= STATS_TABLE_MIN_WIDTH
            ? (playerCount + 1) * STATS_ROW_HEIGHT
            : playerCount * this.statsCardHeight(width);
        const charsPerLine = Math.max(1, Math.floor((width - 12) / 7));
        const noteLines = this.statsNotes(this.stats)
            .reduce((sum, note) => sum + Math.ceil(note.length / charsPerLine), 0);
        return rowsHeight + 14 + (noteLines * 19) + 20;
    }

    /**
     * Draw the Stats tab: a table when there is room for one, otherwise a card per
     * player, then the notes. Content taller than `viewportHeight` scrolls.
     */
    private renderStats(leftX: number, topY: number, width: number, viewportHeight: number): void {
        if (!this.stats) {
            this.add.text(
                leftX + (width / 2),
                topY + 40,
                this.statsError ?? 'Stats are not available.',
                {
                    color: '#aa0000',
                    fontSize: '16px',
                    fontFamily: UI_FONT_FAMILY,
                    align: 'center',
                    wordWrap: { width, useAdvancedWrap: true }
                }
            ).setOrigin(0.5);
            return;
        }

        // Everything goes in one container so it can be clipped and scrolled together.
        const container = this.add.container(0, 0);
        const rowsBottomY = width >= STATS_TABLE_MIN_WIDTH
            ? this.renderStatsTable(container, this.stats, leftX, topY, width)
            : this.renderStatsCards(container, this.stats, leftX, topY, width);

        const notesY = rowsBottomY + 14;
        const notes = this.add.text(leftX + 6, notesY, this.statsNotes(this.stats).join('\n'), {
            color: '#444444',
            fontSize: '14px',
            fontFamily: UI_FONT_FAMILY,
            wordWrap: { width: width - 12, useAdvancedWrap: true }
        }).setOrigin(0, 0);
        container.add(notes);

        const contentHeight = (notesY - topY) + (notes.height || 60) + 8;
        if (contentHeight > viewportHeight) {
            this.enableStatsScroll(container, leftX, topY, width, viewportHeight, contentHeight);
        }
    }

    /** Shorten a name with an ellipsis until its text fits in `maxWidth`. */
    private fitStatsName(text: Phaser.GameObjects.Text, prefix: string, name: string, maxWidth: number): void {
        let shown = name;
        while (text.width > maxWidth && shown.length > 1) {
            shown = shown.slice(0, -1);
            text.setText(`${prefix}${shown}…`);
        }
    }

    /** Draw a player's colour swatch and name, with the name fitted to `maxWidth`. */
    private renderStatsName(
        container: Phaser.GameObjects.Container,
        player: PlayerGameStats,
        leftX: number,
        centerY: number,
        maxWidth: number
    ): void {
        container.add(this.add.rectangle(
            leftX + 7,
            centerY,
            14,
            14,
            parseInt(player.color.replace('#', '0x'))
        ).setOrigin(0.5));

        const prefix = player.isWinner ? '🏆 ' : '';
        const name = this.add.text(leftX + 22, centerY, `${prefix}${player.name}`, {
            color: '#000000',
            fontSize: '15px',
            fontStyle: player.isWinner ? 'bold' : 'normal',
            fontFamily: UI_FONT_FAMILY
        }).setOrigin(0, 0.5);
        this.fitStatsName(name, prefix, player.name, maxWidth - 22);
        container.add(name);
    }

    /** Wide layout: one row per player under a header. Returns the y of the table's bottom. */
    private renderStatsTable(
        container: Phaser.GameObjects.Container,
        stats: GameStats,
        leftX: number,
        topY: number,
        width: number
    ): number {
        const totalWeight = STATS_COLUMNS.reduce((sum, column) => sum + column.weight, STATS_NAME_WEIGHT);
        const unit = width / totalWeight;
        const nameWidth = STATS_NAME_WEIGHT * unit;
        const cellPadding = 6;
        const headerY = topY + (STATS_ROW_HEIGHT / 2);

        // Header row. Number columns are right-aligned to their right edge.
        container.add(this.add.text(leftX + cellPadding, headerY, 'Player', {
            color: '#444444', fontSize: '13px', fontStyle: 'bold', fontFamily: UI_FONT_FAMILY
        }).setOrigin(0, 0.5));
        let columnRightX = leftX + nameWidth;
        const columnRightEdges: number[] = STATS_COLUMNS.map((column) => {
            columnRightX += column.weight * unit;
            container.add(this.add.text(columnRightX - cellPadding, headerY, column.label, {
                color: '#444444', fontSize: '13px', fontStyle: 'bold', fontFamily: UI_FONT_FAMILY
            }).setOrigin(1, 0.5));
            return columnRightX;
        });
        container.add(this.add.rectangle(leftX, topY + STATS_ROW_HEIGHT, width, 1, 0x999999).setOrigin(0, 0.5));

        stats.players.forEach((player, index) => {
            const rowY = topY + STATS_ROW_HEIGHT + (index * STATS_ROW_HEIGHT) + (STATS_ROW_HEIGHT / 2);
            if (index % 2 === 1) {
                container.add(this.add.rectangle(leftX, rowY, width, STATS_ROW_HEIGHT, 0xf2f2f2).setOrigin(0, 0.5));
            }

            this.renderStatsName(container, player, leftX + cellPadding, rowY, nameWidth - (cellPadding * 2));

            STATS_COLUMNS.forEach((column, columnIndex) => {
                container.add(this.add.text(columnRightEdges[columnIndex] - cellPadding, rowY, column.value(player), {
                    color: '#000000', fontSize: '15px', fontFamily: UI_FONT_FAMILY
                }).setOrigin(1, 0.5));
            });
        });

        return topY + ((stats.players.length + 1) * STATS_ROW_HEIGHT);
    }

    /**
     * Narrow layout: a card per player. The name shares its line with the first
     * column; the rest sit below as labelled cells. Returns the y of the last card's bottom.
     */
    private renderStatsCards(
        container: Phaser.GameObjects.Container,
        stats: GameStats,
        leftX: number,
        topY: number,
        width: number
    ): number {
        const cellPadding = 6;
        const columns = this.statsCardColumns(width);
        const cellWidth = (width - (cellPadding * 2)) / columns;
        const cardHeight = this.statsCardHeight(width);
        const [leadColumn, ...cellColumns] = STATS_COLUMNS;

        stats.players.forEach((player, index) => {
            const cardTopY = topY + (index * cardHeight);
            if (index % 2 === 1) {
                container.add(
                    this.add.rectangle(leftX, cardTopY, width, cardHeight - STATS_CARD_GAP, 0xf2f2f2).setOrigin(0, 0)
                );
            }

            const nameY = cardTopY + (STATS_CARD_NAME_HEIGHT / 2);
            const lead = this.add.text(
                leftX + width - cellPadding,
                nameY,
                `${leadColumn.label} ${leadColumn.value(player)}`,
                { color: '#000000', fontSize: '15px', fontStyle: 'bold', fontFamily: UI_FONT_FAMILY }
            ).setOrigin(1, 0.5);
            container.add(lead);
            const nameMaxWidth = width - (cellPadding * 2) - (lead.width || 90) - 10;
            this.renderStatsName(container, player, leftX + cellPadding, nameY, nameMaxWidth);

            cellColumns.forEach((column, cellIndex) => {
                const cellX = leftX + cellPadding + ((cellIndex % columns) * cellWidth);
                const cellTopY = cardTopY + STATS_CARD_NAME_HEIGHT
                    + (Math.floor(cellIndex / columns) * STATS_CARD_CELL_HEIGHT);
                container.add(this.add.text(cellX, cellTopY, column.label, {
                    color: '#666666', fontSize: '12px', fontFamily: UI_FONT_FAMILY
                }).setOrigin(0, 0));
                container.add(this.add.text(cellX, cellTopY + 16, column.value(player), {
                    color: '#000000', fontSize: '15px', fontFamily: UI_FONT_FAMILY
                }).setOrigin(0, 0));
            });
        });

        return topY + (stats.players.length * cardHeight);
    }

    /**
     * Clip the stats to their viewport and let the wheel or a drag scroll them,
     * with a thumb on the right edge showing there is more.
     */
    private enableStatsScroll(
        container: Phaser.GameObjects.Container,
        leftX: number,
        topY: number,
        width: number,
        viewportHeight: number,
        contentHeight: number
    ): void {
        const maxScroll = contentHeight - viewportHeight;
        const maskShape = this.make.graphics({}, false);
        maskShape.fillStyle(0xffffff);
        maskShape.fillRect(leftX, topY, width, viewportHeight);
        container.setMask(maskShape.createGeometryMask());

        const thumbHeight = Math.max(24, (viewportHeight * viewportHeight) / contentHeight);
        const thumb = this.add.rectangle(leftX + width + 6, topY, 4, thumbHeight, 0x999999).setOrigin(0.5, 0);

        let offset = 0;
        let drag: { pointerY: number; offset: number } | null = null;
        const scrollTo = (value: number): void => {
            offset = Math.max(0, Math.min(maxScroll, value));
            container.y = -offset;
            thumb.y = topY + ((offset / maxScroll) * (viewportHeight - thumbHeight));
        };
        const inViewport = (pointer: Phaser.Input.Pointer): boolean =>
            pointer.x >= leftX && pointer.x <= leftX + width + 12 &&
            pointer.y >= topY && pointer.y <= topY + viewportHeight;

        const onWheel = (_pointer: Phaser.Input.Pointer, _over: unknown, _deltaX: number, deltaY: number): void => {
            scrollTo(offset + deltaY);
        };
        const onDown = (pointer: Phaser.Input.Pointer): void => {
            drag = inViewport(pointer) ? { pointerY: pointer.y, offset } : null;
        };
        const onMove = (pointer: Phaser.Input.Pointer): void => {
            if (drag && pointer.isDown) {
                scrollTo(drag.offset - (pointer.y - drag.pointerY));
            }
        };
        const onUp = (): void => {
            drag = null;
        };

        this.input.on('wheel', onWheel);
        this.input.on('pointerdown', onDown);
        this.input.on('pointermove', onMove);
        this.input.on('pointerup', onUp);
        this.statsScrollCleanup = () => {
            this.input.off('wheel', onWheel);
            this.input.off('pointerdown', onDown);
            this.input.off('pointermove', onMove);
            this.input.off('pointerup', onUp);
            maskShape.destroy();
        };
    }

    /** The lines under the stats table: the best delivery of the game, and any bank debt. */
    private statsNotes(stats: GameStats): string[] {
        const notes: string[] = [];

        let best: PlayerGameStats | undefined;
        for (const player of stats.players) {
            if (player.highestPayout && (!best?.highestPayout || player.highestPayout.payment > best.highestPayout.payment)) {
                best = player;
            }
        }
        if (best?.highestPayout) {
            const { loadType, city, payment } = best.highestPayout;
            notes.push(`Highest payout: ${best.name} delivered ${loadType} to ${city} for ECU ${payment}M.`);
        }

        for (const player of stats.players) {
            if (player.debtOwed > 0) {
                notes.push(`${player.name} owes the bank ECU ${player.debtOwed}M.`);
            }
        }

        notes.push('Amounts are in ECU millions. Track counts sections on the board now; fees are track-use fees.');
        return notes;
    }

    private showEditPlayer(player: Player) {
        this.editingPlayer = player;
        
        // Create semi-transparent dark overlay for the entire screen
        const overlay = this.add.rectangle(
            0, 0,
            this.scale.width,
            this.scale.height,
            0x000000,
            0.7
        ).setOrigin(0);
        // Critical: block clicks so they can't reach the tabs/buttons underneath.
        overlay.setInteractive();

        // Calculate panel dimensions based on content
        const panelWidth = 500;
        const panelHeight = 400;
        
        // Create edit panel with darker background
        const panel = this.add.rectangle(
            this.scale.width / 2,
            this.scale.height / 2,
            panelWidth,
            panelHeight,
            0x333333
        ).setOrigin(0.5);

        // Add title - moved up slightly
        const title = this.add.text(
            this.scale.width / 2,
            this.scale.height / 2 - 140,
            'Edit Player',
            {
                color: '#ffffff',
                fontSize: '32px',
                fontStyle: 'bold'
            }
        ).setOrigin(0.5);

        // Create name input - moved up slightly
        const inputElement = document.createElement('input');
        inputElement.type = 'text';
        inputElement.value = player.name;
        inputElement.style.width = '250px';  // Increased width
        inputElement.style.padding = '10px';  // Increased padding
        inputElement.style.fontSize = '18px';  // Increased font size
        inputElement.style.textAlign = 'center';
        inputElement.className = 'settings-scene-element';
        
        const inputContainer = document.createElement('div');
        inputContainer.className = 'settings-scene-element';
        inputContainer.appendChild(inputElement);

        const inputDom = this.add.dom(
            this.scale.width / 2,
            this.scale.height / 2 - 60,  // Moved up to make room for color buttons
            inputContainer
        );
        this.nameInput = inputElement;

        // Create color selection - adjusted spacing
        const colors = Object.entries(PlayerColor);
        const colorSpacing = 70;  // Increased spacing between color buttons
        const startX = this.scale.width / 2 - ((colors.length - 1) * colorSpacing) / 2;
        const colorY = this.scale.height / 2 + 20;  // Adjusted vertical position

        this.colorButtons = colors.map(([name, color], index) => {
            const x = startX + (index * colorSpacing);
            const colorButton = this.add.rectangle(x, colorY, 50, 50, parseInt(color.replace('#', '0x')));  // Larger color buttons
            
            colorButton.setInteractive({ useHandCursor: true });
            colorButton.setStrokeStyle(color === player.color ? 4 : 0, 0xffffff);

            colorButton.on('pointerdown', () => {
                this.selectedColor = color as PlayerColor;
                this.colorButtons.forEach(btn => {
                    btn.setStrokeStyle(btn === colorButton ? 4 : 0, 0xffffff);
                });
            });

            // Add color name below - adjusted position
            this.add.text(x, colorY + 40, name, {
                color: '#ffffff',
                fontSize: '14px'
            }).setOrigin(0.5);

            return colorButton;
        });

        // Add save button - adjusted position
        const saveButton = this.add.rectangle(
            this.scale.width / 2,
            this.scale.height / 2 + 100,
            160,
            45,
            0x00aa00
        ).setInteractive({ useHandCursor: true });

        this.add.text(
            this.scale.width / 2,
            this.scale.height / 2 + 100,
            'Save',
            {
                color: '#ffffff',
                fontSize: '20px'
            }
        ).setOrigin(0.5);

        saveButton.on('pointerdown', () => this.savePlayerChanges());

        // Add cancel button - adjusted position
        const cancelButton = this.add.rectangle(
            this.scale.width / 2,
            this.scale.height / 2 + 160,  // More space between buttons
            160,  // Wider button
            45,   // Taller button
            0xaa0000
        ).setInteractive({ useHandCursor: true });

        this.add.text(
            this.scale.width / 2,
            this.scale.height / 2 + 160,
            'Cancel',
            {
                color: '#ffffff',
                fontSize: '20px'  // Larger font
            }
        ).setOrigin(0.5);

        cancelButton.on('pointerdown', () => this.closeEditDialog());
    }

    private closeEditDialog() {
        // Clean up only settings scene DOM elements
        const settingsElements = document.querySelectorAll('.settings-scene-element');
        settingsElements.forEach(element => element.remove());

        // Clean up any remaining input references
        if (this.nameInput) {
            this.nameInput = undefined;
        }

        // Reset editing state
        this.editingPlayer = undefined;
        this.selectedColor = undefined;

        // Refresh the main settings display
        this.create();
    }

    private async savePlayerChanges() {
        if (!this.editingPlayer || !this.nameInput) return;

        const newName = this.nameInput.value.trim();
        if (!newName) {
            this.showErrorMessage('Please enter a valid name');
            return;
        }

        if (!this.isOwnPlayer(this.editingPlayer)) {
            this.showErrorMessage('You can only edit your own player');
            return;
        }

        try {
            const response = await authenticatedFetch(`${config.apiBaseUrl}/api/players/me`, {
                method: 'PATCH',
                body: JSON.stringify({
                    gameId: this.gameState.id,
                    name: newName,
                    color: this.selectedColor || this.editingPlayer.color
                })
            });

            const responseData = await response.json().catch(() => null);
            if (!response.ok) {
                throw new Error(responseData?.details || responseData?.error || 'Failed to update player');
            }

            // The server normalizes the name and color; show what it stored.
            const updatedPlayer: Player = {
                ...this.editingPlayer,
                name: responseData?.player?.name ?? newName,
                color: responseData?.player?.color ?? (this.selectedColor || this.editingPlayer.color)
            };

            // Update local state only after successful save
            const playerIndex = this.gameState.players.findIndex(p => p.id === this.editingPlayer!.id);
            if (playerIndex !== -1) {
                this.gameState.players[playerIndex] = updatedPlayer;
            }

            // Close just the edit dialog and return to main settings
            this.closeEditDialog();
        } catch (error) {
            console.error('Error saving player changes:', error);
            this.showErrorMessage(error instanceof Error ? error.message : 'Failed to save changes. Please try again.');
        }
    }

    private async deletePlayer(player: Player) {
        try {
            const response = await authenticatedFetch(
                `${config.apiBaseUrl}/api/game/${this.gameState.id}/players/${player.id}`,
                { method: 'DELETE' }
            );

            const responseData = await response.json().catch(() => null);
            if (!response.ok) {
                throw new Error(responseData?.details || responseData?.error || 'Failed to delete player');
            }

            // Update local state; the server says who the current player is now.
            const index = this.gameState.players.indexOf(player);
            if (index > -1) {
                this.gameState.players.splice(index, 1);
            }
            if (typeof responseData?.currentPlayerIndex === 'number') {
                this.gameState.currentPlayerIndex = responseData.currentPlayerIndex;
            } else if (this.gameState.currentPlayerIndex >= this.gameState.players.length) {
                this.gameState.currentPlayerIndex = 0;
            }

            this.create();
        } catch (error) {
            console.error('Error deleting player:', error);
            this.showErrorMessage(error instanceof Error ? error.message : 'Failed to delete player. Please try again.');
        }
    }

    private showErrorMessage(message: string) {
        // Remove existing error container if it exists
        if (this.errorContainer) {
            this.errorContainer.destroy();
        }

        // Create new error container at the bottom of the screen
        this.errorContainer = this.add.container(this.scale.width / 2, this.scale.height - 50);
        
        // Add semi-transparent red background
        const bg = this.add.rectangle(0, 0, 400, 40, 0xff0000, 0.8);
        
        // Add error message text
        const text = this.add.text(0, 0, message, {
            color: '#ffffff',
            fontSize: '16px',
            fontStyle: 'bold'
        }).setOrigin(0.5);
        
        this.errorContainer.add([bg, text]);
        
        // Auto-hide after 3 seconds
        this.time.delayedCall(3000, () => {
            if (this.errorContainer) {
                this.errorContainer.destroy();
                this.errorContainer = undefined;
            }
        });
    }

    private closeSettings() {
        // Clean up only settings scene DOM elements
        const settingsElements = document.querySelectorAll('.settings-scene-element');
        settingsElements.forEach(element => element.remove());

        // Clean up any remaining input references
        if (this.nameInput) {
            this.nameInput = undefined;
        }
        if (this.cityDropDown) {
            this.cityDropDown.destroy();
            this.cityDropDown = undefined;
        }

        // Get the game scene and update its state
        const gameScene = this.scene.get('GameScene') as GameScene;
        
        // Update game state while preserving camera state
        gameScene.gameState = {
            ...this.gameState,
            cameraState: gameScene.gameState.cameraState || this.gameState.cameraState
        };

        // Stop this scene first
        this.scene.stop();

        // Just resume the game scene, no need to restart
        this.scene.resume('GameScene');
        
        // Refresh UI elements without restarting the scene
        gameScene.events.emit('resume');
    }

    private centerGameCameraOnCity(city: CityListItem, gameScene: GameScene): void {
        // Prefer centering for predictable "jump to" behavior (no animation).
        gameScene.cameras.main.centerOn(city.x, city.y);
        gameScene.persistLocalCameraState();
    }

    private async endGame() {
        try {
            const response = await authenticatedFetch(`${config.apiBaseUrl}/api/game/${this.gameState.id}/end`, {
                method: 'POST'
            });

            if (!response.ok) {
                const responseData = await response.json().catch(() => null);
                throw new Error(responseData?.details || 'Failed to end game');
            }

            // Stop all current scenes
            this.scene.stop('GameScene');
            this.scene.stop('SettingsScene');

            // Clear persisted lobby "current game" state so /lobby doesn't auto-resume.
            // (Keys defined in lobby store; duplicated here to avoid importing React store into Phaser scene.)
            localStorage.removeItem('eurorails.currentGame');
            localStorage.removeItem('eurorails.currentPlayers');
            localStorage.removeItem('eurorails.gameTimestamp');

            // Return user to the lobby (do not show SetupScene / completion screens here).
            window.location.href = '/lobby';
        } catch (error) {
            console.error('Error ending game:', error);
            this.showErrorMessage(error instanceof Error ? error.message : 'Failed to end game');
        }
    }
} 