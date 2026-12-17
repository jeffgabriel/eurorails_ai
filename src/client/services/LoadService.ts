import { DroppedLoad, LoadState, LoadTrayChange, LoadType } from '../../shared/types/LoadTypes';
import { api } from '../lobby/shared/api';

export class LoadService {
  private static instance: LoadService;
  private loadStates: Map<string, LoadState> = new Map();
  private isLoaded: boolean = false;
  // Which game the cached state below belongs to. A cache key, not an identity:
  // this singleton serves whichever game is on screen and reloads when it changes.
  private loadedGameId: string | null = null;
  private droppedLoads: Map<string, LoadType[]> = new Map(); // city name -> array of load types

  private constructor() {}

  public static getInstance(): LoadService {
    if (!LoadService.instance) {
      LoadService.instance = new LoadService();
    }
    return LoadService.instance;
  }

  /**
   * Load tray and dropped-load state for the given game. The id must come from
   * the game actually being displayed, never from localStorage: that key is
   * shared across tabs and can name a game this user is not a player in.
   */
  public async loadInitialState(gameId: string): Promise<void> {
    if (this.isLoaded && this.loadedGameId === gameId) {
      return;
    }

    const [states, droppedLoads] = await Promise.all([
      api.getLoadState(),
      api.getDroppedLoads(gameId),
    ]);

    // Replace, rather than merge into, whatever a previous game left behind
    this.loadStates.clear();
    states.forEach(state => {
      this.loadStates.set(state.loadType, state);
    });
    this.replaceDroppedLoads(droppedLoads);

    this.loadedGameId = gameId;
    this.isLoaded = true;
  }

  /**
   * Fetch the dropped chips again. Other players' drops and pickups are not
   * pushed to this client, so the cached ones go stale between turns.
   */
  public async refreshDroppedLoads(gameId: string): Promise<void> {
    this.replaceDroppedLoads(await api.getDroppedLoads(gameId));
  }

  /**
   * The chips that would go back to the tray if `loadType` were dropped in
   * `city`. A city holds one dropped chip, so a new one replaces it, except that
   * a load the city produces goes straight to the tray itself. Swapping a chip
   * for one of the same type changes nothing, so it is not reported.
   */
  public getLoadsReplacedByDrop(city: string, loadType: LoadType): LoadType[] {
    if (this.cityProducesLoad(city, loadType)) return [];
    return (this.droppedLoads.get(city) || []).filter(dropped => dropped !== loadType);
  }

  public getCityLoadDetails(city: string): Array<{ loadType: LoadType; count: number }> {
    if (!this.isLoaded) {
      return [];
    }
    
    const loadDetails = new Map<LoadType, { loadType: LoadType; count: number }>();
    
    // First check configured loads (static city configuration)
    this.loadStates.forEach(state => {
      if (state && state.cities && state.cities.includes(city)) {
        if (state.availableCount > 0) {
          loadDetails.set(state.loadType as LoadType, {
            loadType: state.loadType as LoadType,
            count: state.availableCount
          });
        }
      }
    });

    // Then check dropped loads in this city
    const droppedLoadsInCity = this.droppedLoads.get(city) || [];
    if (droppedLoadsInCity.length > 0) {
      // Count occurrences of each load type
      const dropCounts = new Map<LoadType, number>();
      droppedLoadsInCity.forEach(loadType => {
        const currentCount = dropCounts.get(loadType) || 0;
        dropCounts.set(loadType, currentCount + 1);
      });

      // Add dropped loads to the result
      dropCounts.forEach((count, loadType) => {
        const existing = loadDetails.get(loadType);
        if (existing) {
          // If this load type is also configured for this city, add to available count
          existing.count += count;
        } else {
          // If this is just a dropped load, add it as new
          loadDetails.set(loadType, {
            loadType,
            count
          });
        }
      });
    }

    const result = Array.from(loadDetails.values());
    return result;
  }

  public getAllLoadStates(): LoadState[] {
    return Array.from(this.loadStates.values());
  }

  /**
   * Change the local count of chips of a load type in the tray.
   * The server does not send tray counts; this keeps the local view in step
   * with an action the server has already accepted.
   */
  public adjustTrayCount(loadType: LoadType, delta: number): void {
    const state = this.loadStates.get(loadType);
    if (state) {
      state.availableCount = Math.max(0, Math.min(state.totalCount, state.availableCount + delta));
    }
  }

  /**
   * Apply the result of a load pickup, drop or undo the server has accepted:
   * the game's dropped chips replace the local ones, and the tray counts move
   * by the changes the server reports.
   */
  public applyServerUpdate(update: { droppedLoads: DroppedLoad[]; trayChanges: LoadTrayChange[] }): void {
    this.replaceDroppedLoads(update.droppedLoads);
    update.trayChanges.forEach(change => {
      this.adjustTrayCount(change.loadType, change.delta);
    });
  }

  /** Replace the dropped chips with the given list, grouped by city. */
  private replaceDroppedLoads(drops: DroppedLoad[]): void {
    this.droppedLoads.clear();
    drops.forEach(drop => {
      const cityLoads = this.droppedLoads.get(drop.city_name) || [];
      cityLoads.push(drop.type);
      this.droppedLoads.set(drop.city_name, cityLoads);
    });
  }

  // Helper method to check if a city naturally produces a load type
  private cityProducesLoad(city: string, loadType: LoadType): boolean {
    const state = this.loadStates.get(loadType);
    return state ? state.cities.includes(city) : false;
  }
} 