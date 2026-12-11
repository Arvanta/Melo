import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { transformSync } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(here, "..", p), "utf8");
const load = async (p) => import("data:text/javascript;base64," + Buffer.from(transformSync(read(p), { loader: "ts", format: "esm" }).code).toString("base64"));
const settingsSrc = read("src/settings.ts"), main = read("src/main.ts"), viz = read("src/visualizer.ts"), en = JSON.parse(read("src/locales/en.json"));
const T = await load("src/viz-settings.ts");

const NEW = ["sens", "palette", "safe", "auto", "autosecs", "vignette", "grain", "cycle", "symmetry", "chroma", "fxstrength"];

test("every new visualizer option is in the settings registry with the key the runtime reads", () => {
  for (const k of NEW) assert.match(settingsSrc, new RegExp(`storage: "melo-viz-${k}"`), k);
  // and the defaults agree with TUNING_DEFAULTS
  const grab = (name) => settingsSrc.match(new RegExp(`name: "${name}",[^}]*def: ([^,}]+)`))[1].trim();
  assert.equal(Number(grab("vizSens")), T.TUNING_DEFAULTS.sens);
  assert.equal(Number(grab("vizSmoothing")), T.TUNING_DEFAULTS.liveliness, "Liveliness is the old Smoothing key");
  assert.equal(Number(grab("vizAutoSecs")), T.TUNING_DEFAULTS.autoSecs);
  assert.equal(Number(grab("vizFxStrength")), T.TUNING_DEFAULTS.strength);
  for (const [n, k] of [["vizPalette", "palette"], ["vizSafe", "safe"], ["vizAuto", "auto"], ["vizVignette", "vignette"], ["vizGrain", "grain"], ["vizCycle", "cycle"], ["vizSymmetry", "symmetry"], ["vizChroma", "chroma"]]) {
    assert.equal(grab(n), "false", `${n} is off by default`);
    assert.equal(T.TUNING_DEFAULTS[k], false);
  }
});
test("slider ranges in the registry match what the runtime clamps to", () => {
  const range = (name) => { const m = settingsSrc.match(new RegExp(`name: "${name}",[^}]*min: (\\d+), max: (\\d+)`)); return [+m[1], +m[2]]; };
  const rd = (k, v) => T.readVizTuning({ getItem: (x) => (x === "melo-viz-" + k ? String(v) : null) });
  const [sLo, sHi] = range("vizSens"); assert.equal(rd("sens", -1e9).sens, sLo); assert.equal(rd("sens", 1e9).sens, sHi);
  const [mLo, mHi] = range("vizSmoothing"); assert.equal(rd("smoothing", -1e9).liveliness, mLo); assert.equal(rd("smoothing", 1e9).liveliness, mHi);
  const [aLo, aHi] = range("vizAutoSecs"); assert.equal(rd("autosecs", -1e9).autoSecs, aLo); assert.equal(rd("autosecs", 1e9).autoSecs, aHi);
  const [fLo, fHi] = range("vizFxStrength"); assert.equal(rd("fxstrength", -1e9).strength, fLo); assert.equal(rd("fxstrength", 1e9).strength, fHi);
});
test("Settings → Visualizer shows every option, with text", () => {
  for (const id of ["Palette", "Safe", "Auto", "Vignette", "Grain", "Cycle", "Symmetry", "Chroma"]) assert.ok(main.includes(`"swViz${id}"`), id);
  for (const k of ["sens", "autosecs", "fxstrength"]) assert.ok(main.includes(`vizBindSlider("${k}"`), k);
  for (const k of NEW) { assert.ok(en[`settings.visualizer.${k}.label`], k + " label"); assert.ok(en[`settings.visualizer.${k}.desc`], k + " desc"); }
  assert.ok(!/bloom/i.test(NEW.join()), "Bloom was explicitly not requested");
});
test("visualizer: effects are post-processing, Auto never overwrites the saved mode, Safe mode removes flashing", () => {
  assert.match(viz, /function compose\(/);
  assert.match(viz, /setMode\(nextAutoMode\(enabled, mode\), true, false\)/, "auto switch passes persist=false");
  assert.match(viz, /if \(persist\) \{\s*localStorage\.setItem\("melo-viz-mode"/);
  assert.match(viz, /effectiveTuning\(readVizTuning\(localStorage, prefersReducedMotion\(\)\)\)/);
  assert.match(viz, /sensK\(\)/); assert.match(viz, /motionK\(\)/);
  assert.match(viz, /rhythm\.kickHit/, "the shared detector backs the beat modes");
  const s = T.effectiveTuning({ ...T.TUNING_DEFAULTS, safe: true, chroma: true, grain: true, cycle: true });
  assert.equal(s.chroma || s.grain || s.cycle, false);
});
test("cover.ts publishes --viz-c1..c5 and clears them when there is no artwork / colour", () => {
  const cover = read("src/cover.ts");
  assert.match(cover, /--viz-c\$\{i \+ 1\}/);
  assert.equal((cover.match(/clearVizPalette\(doc\)/g) || []).length >= 3, true);
});

test("Smoothing and Motion are ONE slider (Liveliness); the separate Motion option is gone", () => {
  assert.ok(!/vizMotion|melo-viz-motion|settings\.visualizer\.motion/.test(settingsSrc + main + JSON.stringify(en) + viz));
  assert.equal(en["settings.visualizer.smoothing.label"], "Liveliness");
  assert.match(viz, /motionScale\(tune\)/);
  assert.match(viz, /barFollowScale\(tune\)/);
});
test("Settings → Visualizer order: Liveliness, Sensitivity, Effects strength, Auto + interval, then the other new effects (…Chromatic aberration), THEN the old on/off effects, then the mode list", () => {
  const tab = main.slice(main.indexOf("<!-- VISUALIZER TAB -->"), main.indexOf("<!-- SHORTCUTS TAB -->"));
  const order = ["visualizer.smoothing.label", '"sens"', '"fxstrength"', "swVizAuto", '"autosecs"', "swVizPalette", "swVizChroma", "visualizer.peak.label", "visualizer.afterglow.label", "visualizer.bloom.label", "visualizer.mirror.label", "visualizer.pale.label", "visualizer.enabled.label"];
  let at = -1;
  for (const k of order) { const i = tab.indexOf(k); assert.ok(i > at, `${k} comes after the previous item`); at = i; }
});
test("Settings tabs are sticky so they stay visible while a long tab scrolls", () => {
  const css = read("src/app.css");
  const block = css.slice(css.lastIndexOf(".settings-tabs {"));
  assert.match(block, /position:\s*sticky;\s*top:\s*0/);
  assert.match(block, /background:\s*var\(--card\)/);
});
test("the five new visualizers are registered and drawn", () => {
  for (const m of ["Constellation", "Orbits", "Silk Ribbons", "Honeycomb", "Pendulum Wave"]) {
    assert.ok(viz.includes(`{ id: "${m}", label: "${m}" }`), `${m} in VIZ_MODES`);
    assert.ok(viz.includes(`mode === "${m}"`), `${m} in drawMode()`);
    assert.ok(new RegExp(`\\| "${m}"`).test(viz) || viz.includes(`"${m}";`), `${m} in the VizMode type`);
  }
});
