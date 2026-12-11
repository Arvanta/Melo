// Visualizer tuning read from localStorage ("melo-viz-*", written by
// Settings → Visualizer). Everything that adds motion, flashing or colour
// changes is OFF by default; Sensitivity / Motion sit at a neutral 100 %.
// Pure + injectable storage so it is unit-tested.
import type { VizMode } from "./visualizer";

export interface VizTuning {
  sens: number;       // 25..200 % — how strongly the picture follows the level
  liveliness: number; // 0..100 — the old "Smoothing" key: how fast bars follow AND how fast scenes move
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
  sens: 100, liveliness: 50, palette: false, safe: false, auto: false, autoSecs: 30,
  vignette: false, grain: false, cycle: false, symmetry: false, chroma: false, strength: 50,
};
export const SAFE_MOTION_CAP = 0.4;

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
    liveliness: num(store, "melo-viz-smoothing", 50, 0, 100),
    palette: on("palette"),
    safe: safeRaw === null ? prefersReduced : safeRaw === "1",
    auto: on("auto"),
    autoSecs: num(store, "melo-viz-autosecs", 30, 10, 300),
    vignette: on("vignette"), grain: on("grain"), cycle: on("cycle"),
    symmetry: on("symmetry"), chroma: on("chroma"),
    strength: num(store, "melo-viz-fxstrength", 50, 0, 100),
  };
}

/** Safe mode: no flashing / grain / cycling, gentler effects (motion is capped in motionScale). */
export function effectiveTuning(t: VizTuning): VizTuning {
  if (!t.safe) return t;
  return { ...t, chroma: false, grain: false, cycle: false, strength: Math.min(t.strength, 50) };
}

/**
 * Animation speed factor from Liveliness: 0 → 0.3×, 50 (default) → 1×,
 * 100 → 1.5×. Safe mode never goes above SAFE_MOTION_CAP.
 */
export function motionScale(t: Pick<VizTuning, "liveliness" | "safe">): number {
  const l = Math.min(100, Math.max(0, t.liveliness));
  const k = l <= 50 ? 0.3 + 0.7 * (l / 50) : 1 + 0.5 * ((l - 50) / 50);
  return t.safe ? Math.min(k, SAFE_MOTION_CAP) : k;
}

/** How quickly the bars follow the sound in Safe mode (gentler); 1 otherwise. */
export const barFollowScale = (t: Pick<VizTuning, "safe">) => (t.safe ? 0.5 : 1);

/** The next mode in the enabled list (wraps); unknown current starts at the first. */
export function nextAutoMode(enabled: VizMode[], current: VizMode): VizMode {
  if (!enabled.length) return current;
  const i = enabled.indexOf(current);
  return enabled[(i + 1) % enabled.length];
}
