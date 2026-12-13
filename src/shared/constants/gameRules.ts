export const TURN_BUILD_BUDGET = 20;     // ECU 20M max per turn for build OR upgrade
export const UPGRADE_COST = 20;          // ECU 20M train upgrade; replaces building for the turn
export const CROSSGRADE_COST = 5;        // ECU 5M crossgrade (Fast <-> Heavy Freight)
/** Track a player may build in a turn with a crossgrade: the rest of the turn's budget. */
export const CROSSGRADE_TRACK_LIMIT = TURN_BUILD_BUDGET - CROSSGRADE_COST;
export const MAX_RECOMPOSE_ATTEMPTS = 2; // TurnValidator re-composition retry limit
