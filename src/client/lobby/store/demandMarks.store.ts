import { create } from 'zustand';
import { isDemandIndex } from '../../../shared/types/DemandCard';
import type { DemandMarks } from '../../../shared/types/DemandCard';
import { authenticatedFetch } from '../../services/authenticatedFetch';
import { config } from '../../config/apiConfig';

interface DemandMarksState {
  /** The game the marks belong to; null until one is loaded. */
  gameId: string | null;
  /** The demands the local player has checked. */
  marks: DemandMarks;
  /**
   * Fetch the marks of a game. On failure the marks already shown stay.
   * With the local player's id, checks this browser saved before marks moved to
   * the server are uploaded once.
   */
  load: (gameId: string, playerId?: string) => Promise<void>;
  /** Check a demand on a card, or clear the card's check with null. */
  setMark: (cardId: number, demandIndex: number | null) => Promise<void>;
  /** Take over marks another of the player's devices changed. */
  receive: (gameId: string, marks: DemandMarks) => void;
}

// Changes not yet answered by the server. While there are any, what the player
// just tapped is newer than anything that arrives.
let unsaved = 0;
/** Counts every change to the marks shown, so a fetch can tell that one happened while it waited. */
let revision = 0;
// Saves run one after another, so quick taps reach the server in order.
let saving: Promise<void> = Promise.resolve();
// The newest marks that arrived from the server while a save was unanswered,
// and so were not shown.
let heldBack: DemandMarks | null = null;
// Cards the player has checked or cleared here since the game was loaded.
const touched = new Set<number>();

function sameMarks(a: DemandMarks, b: DemandMarks): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length
    && keys.every((key: string): boolean => a[Number(key)] === b[Number(key)]);
}

function marksUrl(gameId: string): string {
  return `${config.apiBaseUrl}/api/players/${gameId}/demand-marks`;
}

async function readMarks(response: Response): Promise<DemandMarks> {
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  const body = await response.json();
  return body?.marks ?? {};
}

/** Where a browser kept the checks before they moved to the server. */
function browserMarksKey(gameId: string, playerId: string): string {
  return `eurorails.demandMarks.v1.${gameId}.${playerId}`;
}

/** The checks a browser saved under the old scheme; empty if none or unreadable. */
function readBrowserMarks(key: string): DemandMarks {
  const marks: DemandMarks = {};
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return marks;
    const parsed = JSON.parse(raw);
    const saved = parsed && typeof parsed.marks === 'object' && parsed.marks ? parsed.marks : {};
    for (const [cardIdText, demandIndex] of Object.entries(saved)) {
      const cardId = Number(cardIdText);
      if (!Number.isInteger(cardId)) continue;
      if (!isDemandIndex(demandIndex)) continue;
      marks[cardId] = demandIndex;
    }
  } catch {
    // Storage blocked or the entry is corrupt: nothing to bring over.
  }
  return marks;
}

function removeBrowserMarks(key: string): void {
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Storage blocked: nothing to remove.
  }
}

// Browser entries being uploaded right now, so two loads do not both send them.
const uploading = new Set<string>();

/**
 * Send the checks this browser saved before marks moved to the server (#380),
 * then forget the browser's copy.
 *
 * An old check must never replace a newer choice, so:
 * - the server sets a card only if it has no check for it (`onlyIfUnset`);
 * - the upload waits its turn in the save queue, behind taps already made;
 * - a card the player has tapped here since loading is left out.
 *
 * Returns the server's marks after the last upload, or null if nothing was sent.
 */
function uploadBrowserMarks(gameId: string, playerId: string): Promise<DemandMarks | null> {
  if (typeof window === 'undefined') return Promise.resolve(null);
  const key = browserMarksKey(gameId, playerId);
  if (uploading.has(key)) return Promise.resolve(null);
  uploading.add(key);

  const upload = async (): Promise<DemandMarks | null> => {
    let latest: DemandMarks | null = null;
    try {
      for (const [cardIdText, demandIndex] of Object.entries(readBrowserMarks(key))) {
        const cardId = Number(cardIdText);
        if (touched.has(cardId)) continue;
        const response = await authenticatedFetch(marksUrl(gameId), {
          method: 'PUT',
          body: JSON.stringify({ cardId, demandIndex, onlyIfUnset: true }),
        });
        // 409: the card has left the hand, so its check is no longer wanted.
        if (response.status === 409 || response.status === 400) continue;
        latest = await readMarks(response);
      }
      removeBrowserMarks(key);
    } catch (error) {
      // The browser's copy stays, so the next load tries again.
      console.error('Failed to bring over the checked demands saved in this browser:', error);
    } finally {
      uploading.delete(key);
    }
    return latest;
  };
  const uploaded = saving.then(upload);
  saving = uploaded.then((): void => undefined);
  return uploaded;
}

/** Forget everything about the game last shown. For tests, which share this module. */
export function resetDemandMarksStore(): void {
  unsaved = 0;
  heldBack = null;
  saving = Promise.resolve();
  touched.clear();
  uploading.clear();
  useDemandMarksStore.setState({ gameId: null, marks: {} });
}

/** The demands the local player has checked on their cards, kept on the server (#380). */
export const useDemandMarksStore = create<DemandMarksState>((set, get) => ({
  gameId: null,
  marks: {},

  load: async (gameId: string, playerId?: string): Promise<void> => {
    if (get().gameId !== gameId) {
      set({ gameId, marks: {} });
      revision++;
      heldBack = null;
      touched.clear();
    }
    const revisionBefore = revision;
    try {
      const marks = await readMarks(await authenticatedFetch(marksUrl(gameId)));
      // Anything shown since the request left (a tap, or a change from another
      // device) is newer than this answer.
      if (revision === revisionBefore) {
        get().receive(gameId, marks);
      }
      if (playerId) {
        const uploaded = await uploadBrowserMarks(gameId, playerId);
        if (uploaded) get().receive(gameId, uploaded);
      }
    } catch (error) {
      console.error('Failed to load the checked demands:', error);
    }
  },

  setMark: (cardId: number, demandIndex: number | null): Promise<void> => {
    const { gameId, marks: current } = get();
    if (!gameId) return Promise.resolve();

    const marks = { ...current };
    if (demandIndex === null) {
      delete marks[cardId];
    } else {
      marks[cardId] = demandIndex;
    }
    set({ marks });
    revision++;
    touched.add(cardId);
    unsaved++;

    const save = async (): Promise<void> => {
      let saved: DemandMarks | null = null;
      try {
        saved = await readMarks(await authenticatedFetch(marksUrl(gameId), {
          method: 'PUT',
          body: JSON.stringify({ cardId, demandIndex }),
        }));
      } catch (error) {
        // Keep showing the check: it is only a note, and the next load corrects it.
        console.error('Failed to save a checked demand:', error);
      }
      unsaved--;
      if (unsaved > 0) return;

      // Marks that arrived meanwhile were held back. They are normally this
      // save's own echo; if they differ from its answer, another device wrote
      // too and neither is known to be the newer, so ask the server.
      const held = heldBack;
      heldBack = null;
      if (saved) get().receive(gameId, saved);
      if (held && get().gameId === gameId && !(saved && sameMarks(held, saved))) {
        void get().load(gameId);
      }
    };
    saving = saving.then(save);
    return saving;
  },

  receive: (gameId: string, marks: DemandMarks): void => {
    if (get().gameId !== gameId) return;
    if (unsaved > 0) {
      heldBack = marks;
      return;
    }
    set({ marks });
    revision++;
  },
}));
