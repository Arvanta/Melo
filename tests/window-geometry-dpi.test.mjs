// Saved window geometry is stored in LOGICAL pixels, so restoring must not divide it by the
// scale factor again (125% / 150% displays lost the panel size and position on every reopen).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
const root = path.resolve(import.meta.dirname, "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");

test("panels: saved geometry is stored logical and restored as is", () => {
  const s = read("src/window-geometry.ts");
  assert.match(s, /\.toLogical\(sf\)/);                                   // saved logical
  assert.doesNotMatch(s, /saved\.(w|h|x|y)\s*\/\s*sf/);                   // never divided again
  assert.match(s, /const w = Math\.max\(mins\[0\], saved\.w\);/);
  assert.match(s, /const x = saved\.x != null \? saved\.x : undefined;/);
});

test("main window: saved position is restored as is", () => {
  const s = read("src/main.ts");
  assert.match(s, /pos\.toLogical\(sf\)/);
  assert.doesNotMatch(s, /g\.(x|y)\s*\/\s*sf/);
  assert.match(s, /const lx = g\.x;/);
  assert.match(s, /const ly = g\.y;/);
});

test("restore arithmetic at 150%: same logical rectangle after any number of reopens", () => {
  const sf = 1.5, saved = { x: 300, y: 200, w: 440, h: 560 };              // what persistGeometry writes
  const restore = (g) => ({ x: g.x, y: g.y, w: Math.max(360, g.w), h: Math.max(360, g.h) });
  let g = saved;
  for (let i = 0; i < 5; i++) g = restore(g);
  assert.deepEqual(g, { x: 300, y: 200, w: 440, h: 560 });
  // the old behaviour (for the record): divides each time and collapses to the minimum
  const old = (g) => ({ x: g.x / sf, y: g.y / sf, w: Math.max(360, g.w / sf), h: Math.max(360, g.h / sf) });
  let o = saved; for (let i = 0; i < 5; i++) o = old(o);
  assert.ok(o.w === 360 && o.x < 50);
});
