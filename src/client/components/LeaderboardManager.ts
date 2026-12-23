import "phaser";
import { FullGameState, TRAIN_PROPERTIES, TrainType } from "../../shared/types/GameTypes";

import { GameStateService } from "../services/GameStateService";
import { PlayerStateService } from "../services/PlayerStateService";
import { UI_FONT_FAMILY } from "../config/uiFont";
import { CameraController } from "./CameraController";
import { diag } from "../utils/deviceDiagnostics";

export class LeaderboardManager {
  private scene: Phaser.Scene;
  private container: Phaser.GameObjects.Container;
  private gameState: FullGameState;
  private nextPlayerCallback: () => void;
  private gameStateService: GameStateService | null = null;
  private lastPlayerSectionHeight: number = 0;
  private tooltip: Phaser.GameObjects.Text | null = null;
  private tooltipBg: Phaser.GameObjects.Rectangle | null = null;
  private playerStateService: PlayerStateService | null = null;
  private toggleChatCallback?: () => void;
  private openDMCallback?: (playerId: string, playerName: string) => void;
  private cameraController?: CameraController;

  constructor(
    scene: Phaser.Scene,
    gameState: FullGameState,
    nextPlayerCallback: () => void,
    gameStateService?: GameStateService,
    toggleChatCallback?: () => void,
    openDMCallback?: (playerId: string, playerName: string) => void,
    playerStateService?: PlayerStateService,
    cameraController?: CameraController
  ) {
    this.scene = scene;
    this.gameState = gameState;
    this.nextPlayerCallback = nextPlayerCallback;
    this.gameStateService = gameStateService || null;
    this.toggleChatCallback = toggleChatCallback;
    this.openDMCallback = openDMCallback;
    this.playerStateService = playerStateService || null;
    this.cameraController = cameraController;
    this.container = this.scene.add.container(0, 0);
  }

  public update(targetContainer: Phaser.GameObjects.Container): void {
    // Clear existing UI elements and tooltip
    this.hideTooltip();
    targetContainer.removeAll(true);

    if (!this.gameState || !this.gameState.players || this.gameState.players.length === 0) {
      return;
    }

    const LEADERBOARD_WIDTH = 150;
    const LEADERBOARD_PADDING = 10;
    const PLAYER_ROW_HEIGHT = 20;
    const CARGO_ROW_HEIGHT = 16;

    // Every player has a cargo sub-row showing payload slots (filled + empty)
    const cargoRowCount = this.gameState.players.length;
    const playerSectionHeight = this.gameState.players.length * PLAYER_ROW_HEIGHT
      + cargoRowCount * CARGO_ROW_HEIGHT;
    const leaderboardHeight = 40 + playerSectionHeight + 50;

    const leaderboardBg = this.scene.add
      .rectangle(
        this.scene.scale.width - LEADERBOARD_WIDTH - LEADERBOARD_PADDING,
        LEADERBOARD_PADDING,
        LEADERBOARD_WIDTH,
        leaderboardHeight,
        0x333333,
        0.9
      )
      .setOrigin(0, 0)
      .setInteractive(); // Block pointer events from passing through

    // Add leaderboard title
    const leaderboardTitle = this.scene.add
      .text(
        this.scene.scale.width -
          LEADERBOARD_WIDTH -
          LEADERBOARD_PADDING +
          LEADERBOARD_WIDTH / 2,
        LEADERBOARD_PADDING + 5,
        "Players",
        {
          color: "#ffffff",
          fontSize: "16px",
          fontStyle: "bold",
          fontFamily: UI_FONT_FAMILY,
        }
      )
      .setOrigin(0.5, 0);

    // Add all player entries with dynamic Y offsets for cargo sub-rows
    let currentY = LEADERBOARD_PADDING + 30;
    const playerEntries: Phaser.GameObjects.GameObject[] = [];

    this.gameState.players.forEach((player, index) => {
      const isCurrentPlayer = index === this.gameState.currentPlayerIndex;
      const entryY = currentY;
      const entryX = this.scene.scale.width - LEADERBOARD_WIDTH - LEADERBOARD_PADDING;

      // Create subtle background highlight for current player
      if (isCurrentPlayer) {
        const entryBg = this.scene.add
          .rectangle(
            entryX + 2,
            entryY + 1,
            LEADERBOARD_WIDTH - 4,
            18,
            0x888888,
            0.3
          )
          .setOrigin(0, 0);
        playerEntries.push(entryBg);

        entryBg.setAlpha(0);
        this.scene.tweens.add({
          targets: entryBg,
          alpha: { from: 0, to: 1 },
          duration: 300,
          ease: 'Power2'
        });
      }

      // Create icon for current player
      if (isCurrentPlayer) {
        const iconText = this.scene.add
          .text(
            entryX + 5,
            entryY + 2,
            "►",
            {
              color: "#ffffff",
              fontSize: "16px",
              fontStyle: "bold",
              fontFamily: UI_FONT_FAMILY,
            }
          )
          .setOrigin(0, 0);
        playerEntries.push(iconText);
      }

      // Color badge (circle) for player color
      const badgeX = entryX + (isCurrentPlayer ? 25 : 5);
      const colorBadge = this.scene.add
        .circle(badgeX + 5, entryY + 10, 5, Phaser.Display.Color.HexStringToColor(player.color).color)
        .setOrigin(0.5, 0.5);
      playerEntries.push(colorBadge);

      // Create player text
      const dmTargetUserId = player.userId;
      const isLocalPlayer = this.playerStateService?.isLocalPlayer?.(player.id) ?? false;
      const playerText = this.scene.add
        .text(
          badgeX + 14,
          entryY + 2,
          player.name,
          {
            color: "#ffffff",
            fontSize: "14px",
            fontStyle: isCurrentPlayer ? "bold" : "normal",
            fontFamily: UI_FONT_FAMILY,
          }
        )
        .setOrigin(0, 0);
      playerEntries.push(playerText);

      // Make clickable for DM (except local player; requires userId)
      if (this.openDMCallback && !isLocalPlayer && dmTargetUserId) {
        playerText
          .setInteractive({ useHandCursor: true })
          .on("pointerdown", (pointer: Phaser.Input.Pointer) => {
            if (pointer.event) {
              pointer.event.stopPropagation();
            }
            this.openDMCallback!(dmTargetUserId, player.name);
          });
      }

      // Add [BOT] suffix for AI players
      if (player.isBot) {
        const botLabel = this.scene.add
          .text(
            badgeX + 14 + playerText.width + 4,
            entryY + 4,
            "[BOT]",
            {
              color: "#aaaaaa",
              fontSize: "10px",
              fontFamily: UI_FONT_FAMILY,
            }
          )
          .setOrigin(0, 0);
        playerEntries.push(botLabel);
      }

      // Create money text (right-aligned)
      const moneyText = this.scene.add
        .text(
          this.scene.scale.width - LEADERBOARD_PADDING - 5,
          entryY + 2,
          `${player.money}M`,
          {
            color: "#ffffff",
            fontSize: "14px",
            fontStyle: isCurrentPlayer ? "bold" : "normal",
            fontFamily: UI_FONT_FAMILY,
          }
        )
        .setOrigin(1, 0);
      playerEntries.push(moneyText);

      currentY += PLAYER_ROW_HEIGHT;

      // Cargo sub-row: render one pip per payload slot (filled or empty)
      const loads = player.trainState?.loads ?? [];
      const capacity = TRAIN_PROPERTIES[player.trainType as TrainType]?.capacity ?? 2;
      const cargoY = currentY;
      const iconSize = 7;
      const iconSpacing = 18;
      const cargoStartX = entryX + 15;

      for (let slotIndex = 0; slotIndex < capacity; slotIndex++) {
        const iconX = cargoStartX + slotIndex * iconSpacing;
        const iconCenterY = cargoY + CARGO_ROW_HEIGHT / 2;
        const loadType = loads[slotIndex];

        if (loadType) {
          // Filled slot: white background + load token icon
          const bg = this.scene.add.circle(iconX, iconCenterY, iconSize, 0xffffff);
          bg.setOrigin(0.5, 0.5);
          playerEntries.push(bg);

          const tokenKey = `loadtoken-${loadType.toLowerCase()}`;
          if (this.scene.textures.exists(tokenKey)) {
            const icon = this.scene.add.image(iconX, iconCenterY, tokenKey);
            icon.setScale(0.1);
            playerEntries.push(icon);
          }

          bg.setInteractive({ useHandCursor: true });
          bg.on("pointerover", (pointer: Phaser.Input.Pointer) => {
            this.showTooltip(loadType, pointer.x, pointer.y);
          });
          bg.on("pointerout", () => {
            this.hideTooltip();
          });
        } else {
          // Empty slot: outlined ring
          const ring = this.scene.add.circle(iconX, iconCenterY, iconSize, 0xffffff, 0.1);
          ring.setStrokeStyle(1, 0xffffff, 0.5);
          ring.setOrigin(0.5, 0.5);
          playerEntries.push(ring);
        }
      }

      currentY += CARGO_ROW_HEIGHT;
    });

    // Store total player section height for button positioning
    this.lastPlayerSectionHeight = playerSectionHeight;

    // Create and add next player button
    const nextPlayerButton = this.createNextPlayerButton();

    // Create and add chat button
    const chatButton = this.createChatButton();

    // Add all UI elements to container
    targetContainer.add([
      leaderboardBg,
      leaderboardTitle,
      ...playerEntries,
      ...nextPlayerButton.getAll(),
      ...chatButton.getAll()
    ]);
  }

  private createNextPlayerButton(): Phaser.GameObjects.Container {
    const buttonContainer = this.scene.add.container(0, 0);
    const LEADERBOARD_WIDTH = 150;
    const LEADERBOARD_PADDING = 10;

    // Check if local player is active
    const isLocalPlayerActive = this.gameStateService?.isLocalPlayerActive() ?? false;
    const isGameOver = this.gameStateService?.isGameOver() ?? false;

    // Add next player button
    const nextPlayerButton = this.scene.add
      .rectangle(
        this.scene.scale.width - LEADERBOARD_WIDTH - LEADERBOARD_PADDING,
        LEADERBOARD_PADDING + 40 + this.lastPlayerSectionHeight,
        LEADERBOARD_WIDTH,
        40,
        isLocalPlayerActive ? 0x00aa00 : 0x666666,
        isLocalPlayerActive ? 0.9 : 0.5
      )
      .setOrigin(0, 0);

    const nextPlayerText = this.scene.add
      .text(
        this.scene.scale.width - LEADERBOARD_WIDTH / 2 - LEADERBOARD_PADDING,
        LEADERBOARD_PADDING + 60 + this.lastPlayerSectionHeight,
        isLocalPlayerActive ? "Next Player" : isGameOver ? "Game Over" : "Wait Your Turn",
        {
          color: "#ffffff",
          fontSize: "16px",
          fontStyle: "bold",
          fontFamily: UI_FONT_FAMILY,
        }
      )
      .setOrigin(0.5, 0.5);

    // Make the button interactive only if local player is active
    if (isLocalPlayerActive) {
      nextPlayerButton
        .setInteractive({ useHandCursor: true })
        .on("pointerdown", (pointer: Phaser.Input.Pointer) => {
          if (pointer.event) {
            pointer.event.stopPropagation();
          }
          this.nextPlayerCallback();
        })
        .on("pointerover", () => nextPlayerButton.setFillStyle(0x008800))
        .on("pointerout", () => nextPlayerButton.setFillStyle(0x00aa00));
    } else {
      // Disabled state - grayed out, no interaction
      nextPlayerButton.setInteractive({ useHandCursor: false });
    }

    buttonContainer.add([nextPlayerButton, nextPlayerText]);
    return buttonContainer;
  }

  private showTooltip(loadType: string, x: number, y: number): void {
    this.hideTooltip();

    const label = loadType.charAt(0).toUpperCase() + loadType.slice(1).toLowerCase();
    const padding = 4;

    this.tooltip = this.scene.add.text(x, y - 20, label, {
      color: "#ffffff",
      fontSize: "11px",
      fontFamily: UI_FONT_FAMILY,
    }).setOrigin(0.5, 1).setDepth(1000);

    const bounds = this.tooltip.getBounds();
    this.tooltipBg = this.scene.add.rectangle(
      bounds.centerX, bounds.centerY,
      bounds.width + padding * 2, bounds.height + padding * 2,
      0x222222, 0.9
    ).setOrigin(0.5, 0.5).setDepth(999);
  }

  private hideTooltip(): void {
    this.tooltip?.destroy();
    this.tooltip = null;
    this.tooltipBg?.destroy();
    this.tooltipBg = null;
  }

  private createChatButton(): Phaser.GameObjects.Container {
    const buttonContainer = this.scene.add.container(0, 0);
    const LEADERBOARD_WIDTH = 150;
    const LEADERBOARD_PADDING = 10;

    // Chat button goes below the "Next Player" button
    const buttonY = LEADERBOARD_PADDING + 90 + this.lastPlayerSectionHeight;

    // Add chat button
    const chatButton = this.scene.add
      .rectangle(
        this.scene.scale.width - LEADERBOARD_WIDTH - LEADERBOARD_PADDING,
        buttonY,
        LEADERBOARD_WIDTH,
        40,
        0x0066cc,
        0.9
      )
      .setOrigin(0, 0);

    const chatButtonText = this.scene.add
      .text(
        this.scene.scale.width - LEADERBOARD_WIDTH / 2 - LEADERBOARD_PADDING,
        buttonY + 20,
        "💬 Chat",
        {
          color: "#ffffff",
          fontSize: "16px",
          fontStyle: "bold",
          fontFamily: UI_FONT_FAMILY,
        }
      )
      .setOrigin(0.5, 0.5);

    // Make the button interactive
    if (this.toggleChatCallback) {
      chatButton
        .setInteractive({ useHandCursor: true })
        .on("pointerdown", (pointer: Phaser.Input.Pointer) => {
          diag.log("chat", "chatButtonPointerdown", { x: pointer.x, y: pointer.y, wasTouch: pointer.wasTouch });
          if (pointer.event) {
            pointer.event.stopPropagation();
          }
          this.toggleChatCallback!();
        })
        .on("pointerover", () => chatButton.setFillStyle(0x0055aa))
        .on("pointerout", () => chatButton.setFillStyle(0x0066cc));
    }

    buttonContainer.add([chatButton, chatButtonText]);
    return buttonContainer;
  }
}
