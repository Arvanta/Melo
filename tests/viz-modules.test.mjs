import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { transformSync } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(here, "..", p), "utf8");
const load = async (p) => import("data:text/javascript;base64," + Buffer.from(transformSync(read(p), { loader: "ts", format: "esm" }).code).toString("base64"));
const P = await load("src/viz-palette.ts");
const R = await load("src/viz-rhythm.ts");
const T = await load("src/viz-settings.ts");

// ── palette ────────────────────────────────────────────────────────────
const px = (...cols) => Uint8ClampedArray.from(cols.flatMap(([r, g, b, n = 50]) => Array.from({ length: n }).flatMap(() => [r, g, b, 255])));
test("palette: distinct hues, most prominent first, greys ignored", () => {
  const pal = P.extractPalette(px([220, 40, 40, 200], [40, 60, 220, 120], [40, 200, 70, 60], [128, 128, 128, 900], [250, 250, 250, 900], [5, 5, 5, 900]));
  assert.equal(pal.length, 3);
  assert.ok(pal[0].r > pal[0].g && pal[0].r > pal[0].b, "red first");
  assert.ok(pal[1].b > pal[1].r, "then blue");
  assert.ok(pal[2].g > pal[2].r, "then green");
});
test("palette: near-identical hues are merged; transparent pixels skipped; grey cover = []", () => {
  assert.equal(P.extractPalette(px([220, 40, 40, 100], [225, 50, 35, 100])).length, 1);
  assert.equal(P.extractPalette(px([128, 128, 128, 500])).length, 0);
  const d = px([220, 40, 40, 10]); for (let i = 3; i < d.length; i += 4) d[i] = 0;
  assert.equal(P.extractPalette(d).length, 0);
});
test("palette: fill pads to five, fit keeps colours readable on dark and light skins", () => {
  const five = P.fillPalette([{ r: 200, g: 60, b: 60 }]);
  assert.equal(five.length, P.PALETTE_SIZE);
  assert.deepEqual(five[0], { r: 200, g: 60, b: 60 });
  assert.equal(new Set(five.map(c => `${c.r},${c.g},${c.b}`)).size, P.PALETTE_SIZE, "all different");
  assert.deepEqual(P.fillPalette([]), []);
  const lum = (c) => P.rgbToHsl(c.r, c.g, c.b)[2];
  assert.ok(lum(P.fitColor({ r: 10, g: 10, b: 40 }, false)) >= 0.44, "dark colour lifted on a dark skin");
  assert.ok(lum(P.fitColor({ r: 255, g: 255, b: 200 }, false)) <= 0.76);
  assert.ok(lum(P.fitColor({ r: 255, g: 250, b: 200 }, true)) <= 0.51, "pale colour darkened on a light skin");
  assert.deepEqual(P.parseColor("rgb(1, 2, 3)"), { r: 1, g: 2, b: 3 });
  assert.deepEqual(P.parseColor("#0a0b0c"), { r: 10, g: 11, b: 12 });
  assert.equal(P.parseColor("nope"), null);
});

// ── rhythm ─────────────────────────────────────────────────────────────
const SR = 44100, BINS = 1024, HZ = SR / 2 / BINS;
const spectrum = ({ kick = 0.05, snare = 0.05, hat = 0.05 } = {}) => {
  const f = new Uint8Array(BINS);
  for (let b = 0; b < BINS; b++) {
    const hz = b * HZ;
    f[b] = 255 * (hz >= 40 && hz <= 150 ? kick : hz >= 1000 && hz <= 4000 ? snare : hz >= 6000 && hz <= 14000 ? hat : 0.02);
  }
  return f;
};
function feed(det, seq) { let t = 1000; const out = []; for (const f of seq) { out.push(det.update(f, SR, t)); t += 16; } return out; }

test("rhythm: a bass jump is a kick, and only a kick", () => {
  const det = new R.RhythmDetector();
  const quiet = Array.from({ length: 90 }, () => spectrum());
  const out = feed(det, [...quiet, spectrum({ kick: 0.9 }), ...quiet.slice(0, 5)]);
  assert.equal(out.filter(f => f.kickHit).length, 1);
  assert.equal(out.filter(f => f.snareHit || f.hatHit).length, 0);
  assert.ok(out[90].kick > 0.9, "envelope jumps");
  assert.ok(out[94].kick < out[90].kick, "…then falls");
});
test("rhythm: snare band and hi-hat band trigger their own detectors", () => {
  const det = new R.RhythmDetector();
  const quiet = Array.from({ length: 90 }, () => spectrum());
  const out = feed(det, [...quiet, spectrum({ snare: 0.9 }), ...quiet.slice(0, 8), spectrum({ hat: 0.8 })]);
  assert.equal(out.filter(f => f.snareHit).length, 1);
  assert.equal(out.filter(f => f.hatHit).length, 1);
  assert.equal(out.filter(f => f.kickHit).length, 0);
});
test("rhythm: refractory time stops machine-gun hits; steady loud signal is not a beat; silence resets", () => {
  const det = new R.RhythmDetector();
  const quiet = Array.from({ length: 90 }, () => spectrum());
  const hot = spectrum({ hat: 0.9 });
  // hat refractory is 70 ms = ~4 frames: alternating every frame must not hit every frame
  const out = feed(det, [...quiet, ...Array.from({ length: 12 }, (_, i) => (i % 2 ? spectrum() : hot))]);
  assert.ok(out.filter(f => f.hatHit).length <= 3);
  const steady = feed(new R.RhythmDetector(), Array.from({ length: 300 }, () => spectrum({ kick: 0.8, snare: 0.7, hat: 0.6 })));
  assert.ok(steady.slice(120).every(f => !f.kickHit && !f.snareHit && !f.hatHit), "a constant wall of sound is not a beat");
  const d2 = new R.RhythmDetector();
  assert.deepEqual(d2.update(spectrum({ kick: 1 }), SR, 1000, true), { kick: 0, snare: 0, hat: 0, kickHit: false, snareHit: false, hatHit: false });
});

// ── tuning ─────────────────────────────────────────────────────────────
const store = (o) => ({ getItem: k => (k in o ? o[k] : null) });
test("tuning: everything optional is off by default, sliders neutral", () => {
  const t = T.readVizTuning(store({}));
  assert.deepEqual(t, T.TUNING_DEFAULTS);
  assert.equal(t.sens, 100); assert.equal(t.liveliness, 50);
  for (const k of ["palette", "safe", "auto", "vignette", "grain", "cycle", "symmetry", "chroma"]) assert.equal(t[k], false, k);
});
test("tuning: values clamp, junk falls back, OS reduce-motion decides Safe only until chosen", () => {
  const t = T.readVizTuning(store({ "melo-viz-sens": "9999", "melo-viz-smoothing": "-5", "melo-viz-autosecs": "x", "melo-viz-fxstrength": "0" }));
  assert.equal(t.sens, 200); assert.equal(t.liveliness, 0); assert.equal(t.autoSecs, 30); assert.equal(t.strength, 0, "0 is a real choice");
  assert.equal(T.readVizTuning(store({}), true).safe, true);
  assert.equal(T.readVizTuning(store({ "melo-viz-safe": "0" }), true).safe, false);
  assert.equal(T.readVizTuning(store({ "melo-viz-safe": "1" }), false).safe, true);
});
test("tuning: Safe mode removes flashing effects and caps motion, other effects stay", () => {
  const raw = T.readVizTuning(store({ "melo-viz-safe": "1", "melo-viz-smoothing": "100", "melo-viz-chroma": "1", "melo-viz-grain": "1", "melo-viz-cycle": "1", "melo-viz-vignette": "1", "melo-viz-symmetry": "1", "melo-viz-fxstrength": "90" }));
  const t = T.effectiveTuning(raw);
  assert.equal(T.motionScale(raw), T.SAFE_MOTION_CAP, "even at max Liveliness");
  assert.equal(T.barFollowScale(raw), 0.5);
  assert.equal(t.chroma || t.grain || t.cycle, false);
  assert.equal(t.vignette && t.symmetry, true);
  assert.equal(t.strength, 50);
  const plain = T.readVizTuning(store({ "melo-viz-chroma": "1" }));
  assert.equal(T.effectiveTuning(plain).chroma, true);
});
test("auto mode walks the enabled list and wraps", () => {
  assert.equal(T.nextAutoMode(["A", "B", "C"], "A"), "B");
  assert.equal(T.nextAutoMode(["A", "B", "C"], "C"), "A");
  assert.equal(T.nextAutoMode(["A", "B"], "Z"), "A");
  assert.equal(T.nextAutoMode([], "Z"), "Z");
});

test("Liveliness: 0 → 0.3×, default 50 → exactly 1×, 100 → 1.5×, rising all the way", () => {
  const m = (l, safe = false) => T.motionScale({ liveliness: l, safe });
  assert.equal(m(0), 0.3); assert.equal(m(50), 1); assert.equal(m(100), 1.5);
  for (let l = 0; l < 100; l += 5) assert.ok(m(l + 5) > m(l), `monotonic at ${l}`);
  assert.equal(m(-40), 0.3); assert.equal(m(500), 1.5);
  assert.equal(m(5, true), m(5), "below the cap Safe mode changes nothing");
  assert.equal(m(100, true), T.SAFE_MOTION_CAP);
  assert.equal(T.barFollowScale({ safe: false }), 1);
});
