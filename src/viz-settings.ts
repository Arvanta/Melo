// Visualizer tuning read from localStorage ("melo-viz-*", written by
// Settings → Visualizer). Everything that adds motion, flashing or colour
// changes is OFF by default; Sensitivity / Motion sit at a neutral 100 %.
// Pure + injectable storage so it is unit-tested.
import type { VizMode } from "./visualizer";

export interface VizTuning {
  sens: number;       // 25..200 % — how strongly the picture follows the level
  motion: number;     // 20..150 % — speed of animation
  palette: boolean;   // colour the picture from the cover's palette
  safe: boolean;      // calm mode: no flashes, slower motion
  auto: boolean;      // switch mode by itself
  autoSecs: number;   // 10..300 s between automatic switches
  vignette: boolean;
  grain: boolean;
  cycle: boolean;     // slow colour cycling
  symmetry: boolean;  // left half mirrored to the right
  chroma: boolean;    // colour-fringe pulse on the kick
  strength: number;   // 0..100 — how strong the optional effects are
}

export const TUNING_DEFAULTS: VizTuning = {
  sens: 100, motion: 100, palette: false, safe: false, auto: false, autoSecs: 30,
  vignette: false, grain: false, cycle: false, symmetry: false, chroma: false, strength: 50,
};
export const SAFE_MOTION_CAP = 40;

type Store = Pick<Storage, "getItem">;

const num = (s: Store, key: string, def: number, lo: number, hi: number) => {
  const p = parseInt(s.getItem(key) ?? "", 10);
  return Number.isNaN(p) ? def : Math.min(hi, Math.max(lo, p));
};

/** `prefersReduced` is the OS "reduce motion" flag: it decides Safe mode only until the user picks. */
export function readVizTuning(store: Store, prefersReduced = false): VizTuning {
  const on = (k: string) => store.getItem("melo-viz-" + k) === "1";
  const safeRaw = store.getItem("melo-viz-safe");
  return {
    sens: num(store, "melo-viz-sens", 100, 25, 200),
    motion: num(store, "melo-viz-motion", 100, 20, 150),
    palette: on("palette"),
    safe: safeRaw === null ? prefersReduced : safeRaw === "1",
    auto: on("auto"),
    autoSecs: num(store, "melo-viz-autosecs", 30, 10, 300),
    vignette: on("vignette"), grain: on("grain"), cycle: on("cycle"),
    symmetry: on("symmetry"), chroma: on("chroma"),
    strength: num(store, "melo-viz-fxstrength", 50, 0, 100),
  };
}

/** Safe mode: no flashing / grain / cycling, slower motion, gentler effects. */
export function effectiveTuning(t: VizTuning): VizTuning {
  if (!t.safe) return t;
  return { ...t, motion: Math.min(t.motion, SAFE_MOTION_CAP), chroma: false, grain: false, cycle: false, strength: Math.min(t.strength, 50) };
}

/** The next mode in the enabled list (wraps); unknown current starts at the first. */
export function nextAutoMode(enabled: VizMode[], current: VizMode): VizMode {
  if (!enabled.length) return current;
  const i = enabled.indexOf(current);
  return enabled[(i + 1) % enabled.length];
}
