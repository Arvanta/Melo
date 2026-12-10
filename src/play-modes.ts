// Shuffle / Repeat survive a restart. Only the two FLAGS are stored — the
// restored queue keeps the order it had when the app closed (under shuffle
// that order already IS the shuffled one), so nothing is re-shuffled at
// startup; the flag simply applies to what is played next.
import type { RepeatMode } from "./types";

export const SHUFFLE_KEY = "melo-shuffle";
export const REPEAT_KEY = "melo-repeat";

type Store = Pick<Storage, "getItem" | "setItem">;

export function readPlayModes(store?: Store): { shuffle: boolean; repeat: RepeatMode } {
  let shuffle = false;
  let repeat: RepeatMode = "off";
  try {
    const s = store ?? localStorage;
    shuffle = s.getItem(SHUFFLE_KEY) === "1";
    const r = s.getItem(REPEAT_KEY);
    if (r === "all" || r === "one") repeat = r;
  } catch { /* storage unavailable: defaults */ }
  return { shuffle, repeat };
}

export function savePlayModes(shuffle: boolean, repeat: RepeatMode, store?: Store): void {
  try {
    const s = store ?? localStorage;
    s.setItem(SHUFFLE_KEY, shuffle ? "1" : "0");
    s.setItem(REPEAT_KEY, repeat);
  } catch { /* ignore */ }
}
