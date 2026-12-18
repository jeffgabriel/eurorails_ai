import { LoadType } from "./LoadTypes";

// Interface for a single demand on a card
export interface Demand {
  city: string;
  resource: LoadType;
  payment: number;
}

export interface DemandCard {
  id: number;  // Unique identifier for the card
  demands: Demand[];  // Array of demands (typically 3)
}

/** The demand (index 0-2) a player has checked on each of their cards, by card id. */
export type DemandMarks = Record<number, number>;

/** Number of demands on a card. */
export const DEMANDS_PER_CARD = 3;

/** True for a value that names one of the demands on a card (0, 1 or 2). */
export function isDemandIndex(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value < DEMANDS_PER_CARD;
}

// Raw interface matching the JSON structure
export interface RawDemandCard {
  id: number;
  demands: {
    resource: LoadType;
    city: string;
    payment: number;
  }[];
} 