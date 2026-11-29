import "phaser";
import { Player, TrainType, TRAIN_PROPERTIES } from "../../shared/types/GameTypes";
import { LoadType } from "../../shared/types/LoadTypes";

export class TrainCard {
  private scene: Phaser.Scene;
  private container: any;
  private player: Player;
  private loadSlots: Phaser.GameObjects.Rectangle[] = [];
  private loadSlotLocalPositions: { x: number; y: number }[] = [];
  private loadTokens: Phaser.GameObjects.GameObject[] = [];
  private trainCard: Phaser.GameObjects.Image;
  private cardOffsetX: number = 0;
  private cardOffsetY: number = 0;

  constructor(scene: Phaser.Scene, x: number, y: number, player: Player) {
    this.scene = scene;
    this.player = player;
    
    // Create main container
    // NOTE: When this container is added to a RexUI sizer, the sizer owns its position.
    // We keep x/y for non-sizer use, but the important part is giving it a stable size.
    this.container = (this.scene as any).rexUI.add
      .container({ x, y })
      .setName(`train-card-container`);
    
    // Validate player and trainType
    if (!player) {
      throw new Error('TrainCard: Player is required');
    }
    
    if (!player.trainType) {
      console.warn('TrainCard: Player trainType is undefined, defaulting to Freight');
      player.trainType = TrainType.Freight;
    }
    
    // Validate trainType exists in TRAIN_PROPERTIES
    if (!TRAIN_PROPERTIES[player.trainType]) {
      console.warn(`TrainCard: Unknown trainType "${player.trainType}", defaulting to Freight`);
      player.trainType = TrainType.Freight;
    }
    
    // Create train card using the appropriate image
    const trainType = player.trainType.toLowerCase().replace(/[\s_-]+/g, '');
    this.trainCard = scene.add.image(0, 0, `train_card_${trainType}`);
    this.trainCard.setOrigin(0, 0);
    this.trainCard.setScale(0.165); // Scale down to 18% of original size

    // ContainerLite's local (0,0) behaves like a center point; our card layout math
    // assumes (0,0) is top-left. Shift everything by (-w/2, -h/2) to reconcile.
    this.cardOffsetX = -this.trainCard.displayWidth / 2;
    this.cardOffsetY = -this.trainCard.displayHeight / 2;
    this.trainCard.setPosition(this.cardOffsetX, this.cardOffsetY);
    
    // Create load slots based on train capacity
    const capacity = TRAIN_PROPERTIES[player.trainType].capacity;
    this.createLoadSlots(capacity);
    
    // Add all elements to container
    this.container.addLocal(this.trainCard);
    this.loadSlots.forEach(slot => this.container.addLocal(slot));

    // Critical for RexUI sizers: ContainerLite must have an explicit footprint.
    // Use the scaled display size of the background image as the container size.
    this.container.setSize(this.trainCard.displayWidth, this.trainCard.displayHeight);
  }

  private createLoadSlots(capacity: number) {
    // Scale down slot size to match card scale
    const slotSize = 25; // Slightly smaller to match the circles
    const padding = 11;  // Increased to match spacing between circles
    
    // Position slots to match the white circles on the card
    // These values are relative to the scaled card size (18% of original)
    const startX = 51;  // About 1/3 across the card width (top-left-based)
    const startY = 185; // Lowered to match circle position in bottom portion (top-left-based)
    
    this.loadSlotLocalPositions = [];
    for (let i = 0; i < capacity; i++) {
      const local = {
        x: this.cardOffsetX + startX + (slotSize + padding) * i,
        y: this.cardOffsetY + startY,
      };
      this.loadSlotLocalPositions.push(local);
      const slot = this.scene.add.rectangle(
        local.x,
        local.y,
        slotSize,
        slotSize,
        0x444444,
        0.3 // Make slots semi-transparent
      );
      slot.setStrokeStyle(1, 0xffffff, 0.5);
      this.loadSlots.push(slot);
    }
  }

  // Method to update load slots with current loads
  public updateLoads() {
    const currentLoads = this.player.trainState.loads || [];
    
    // Clear any existing load tokens
    this.loadTokens.forEach(token => token.destroy());
    this.loadTokens = [];
    
    // Update slots and add load tokens
    this.loadSlots.forEach((slot, index) => {
      if (currentLoads[index]) {
        // When occupied, make slot fully transparent
        slot.setFillStyle(0x444444, 0);
        
        // Add the token pieces straight to the card container at the slot's
        // *local* coordinates. ContainerLite re-derives child world positions
        // from their local state whenever the card moves (sizer layout, the
        // narrow-screen swipe scroll, slide tweens), so anything positioned in
        // world space after addLocal is thrown away on the next move.
        const local = this.loadSlotLocalPositions[index];

        // White circular background
        const background = this.scene.add.circle(local.x, local.y, 14, 0xffffff);

        // Load token sprite, scaled to fit in the slot
        const loadToken = this.scene.add.image(
          local.x,
          local.y,
          `loadtoken-${currentLoads[index].toLowerCase()}`
        );
        loadToken.setScale(0.25);

        this.loadTokens.push(background, loadToken);
        this.container.addLocal(background);
        this.container.addLocal(loadToken);
      } else {
        // Empty slot
        slot.setFillStyle(0x444444, 0.3);
      }
    });
  }

  // Method to update train card when train type changes
  public updateTrainType() {
    // Validate trainType
    if (!this.player.trainType) {
      console.warn('TrainCard.updateTrainType: Player trainType is undefined, defaulting to Freight');
      this.player.trainType = TrainType.Freight;
    }
    
    if (!TRAIN_PROPERTIES[this.player.trainType]) {
      console.warn(`TrainCard.updateTrainType: Unknown trainType "${this.player.trainType}", defaulting to Freight`);
      this.player.trainType = TrainType.Freight;
    }
    
    // Update train card image
    const trainType = this.player.trainType.toLowerCase().replace(/[\s_-]+/g, '');
    this.trainCard.setTexture(`train_card_${trainType}`);
    
    // Update load slots
    const capacity = TRAIN_PROPERTIES[this.player.trainType].capacity;
    const currentCapacity = this.loadSlots.length;
    
    if (currentCapacity !== capacity) {
      // Clear existing load tokens
      this.loadTokens.forEach(token => token.destroy());
      this.loadTokens = [];
      
      // Clear existing slots
      this.loadSlots.forEach(slot => slot.destroy());
      this.loadSlots = [];
      
      // Create new slots
      this.createLoadSlots(capacity);
      this.loadSlots.forEach(slot => this.container.addLocal(slot));
      
      // Update loads to show tokens in new slots
      this.updateLoads();
    }
  }

  // Method to get the container
  public getContainer(): any {
    return this.container;
  }

  // Method to destroy the train card
  public destroy() {
    // Clean up load tokens
    this.loadTokens.forEach(token => token.destroy());
    this.container.destroy();
  }
} 