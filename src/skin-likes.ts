// Liked skins: a small list of skin filenames the user has hearted in
// Settings → Appearance & Skin. Liked skins are listed first in the picker.
// Stored in localStorage (shared by every Melo window); not a preference, so
// "Reset all settings" leaves it alone.

export const SKIN_LIKES_KEY = "melo-liked-skins";

export function readSkinLikes(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(SKIN_LIKES_KEY) || "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch { return []; }
}

/** Flips one skin's like and returns the new list (stored without duplicates). */
export function toggleSkinLike(filename: string): string[] {
  const cur = readSkinLikes();
  const next = cur.includes(filename) ? cur.filter(f => f !== filename) : [...cur, filename];
  try { localStorage.setItem(SKIN_LIKES_KEY, JSON.stringify(next)); } catch {}
  return next;
}

/** Splits installed skins into liked-first / the rest; each group keeps its incoming order. */
export function splitByLiked<T extends { filename: string }>(items: T[], likes: string[]): { liked: T[]; rest: T[] } {
  const set = new Set(likes);
  return { liked: items.filter(i => set.has(i.filename)), rest: items.filter(i => !set.has(i.filename)) };
}
