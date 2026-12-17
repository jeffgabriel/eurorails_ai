-- Migration: Remember the turn in which a player's train was put on the board
-- Version: 41
-- Description: A player may change their starting city until the turn in which they
--              placed the train ends. This is the value of current_turn_number at the
--              placement. NULL (all existing rows, and bots) means the train cannot be
--              placed again.

ALTER TABLE players ADD COLUMN IF NOT EXISTS train_placed_turn INTEGER NULL;

-- DOWN
-- ALTER TABLE players DROP COLUMN IF EXISTS train_placed_turn;
