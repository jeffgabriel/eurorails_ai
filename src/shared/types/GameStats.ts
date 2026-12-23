import { GameStatus } from './GameTypes';

/** One delivery, as shown for a player's highest payout. */
export interface DeliveryHighlight {
  loadType: string;
  city: string;
  /** Payoff printed on the Demand card, in ECU millions. */
  payment: number;
}

/** One player's participation in a game, totalled over every turn played. */
export interface PlayerGameStats {
  playerId: string;
  name: string;
  color: string;
  isBot: boolean;
  isWinner: boolean;
  /** Cash on hand, in ECU millions. */
  cash: number;
  /** Outstanding debt to the bank, in ECU millions. */
  debtOwed: number;
  trainType: string;
  /** Track sections the player owns on the board now. */
  trackSections: number;
  /** Build cost of those sections, in ECU millions. */
  trackCost: number;
  loadsDelivered: number;
  /** Sum of every delivery payoff, before any debt repayment. */
  totalPayout: number;
  /** The single best delivery, or null when nothing was delivered. */
  highestPayout: DeliveryHighlight | null;
  /** Track-use fees paid to opponents. */
  feesPaid: number;
  /** Track-use fees received from opponents. */
  feesReceived: number;
}

export interface GameStats {
  gameId: string;
  status: GameStatus;
  winnerPlayerId: string | null;
  /** In seating order (the order the board lists players in). */
  players: PlayerGameStats[];
}
