import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { transformSync } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(here, "..", p), "utf8");
const js = transformSync(read("src/window-snap.ts"), { loader: "ts", format: "esm" }).code;
const S = await import("data:text/javascript;base64," + Buffer.from(js).toString("base64"));

// One 1920x1040 work area (1080 screen minus a 40px taskbar), window 450x300.
const AREA = { x: 0, y: 0, w: 1920, h: 1040 };
const FREE = { x: null, y: null };
const win = (x, y) => ({ x, y, w: 450, h: 300 });

test("a window near an edge is pulled onto it, a corner snaps both axes", () => {
  assert.deepEqual(S.snapRect(win(7, 400), [AREA], FREE), { x: 0, y: 400, state: { x: "min", y: null } });
  assert.deepEqual(S.snapRect(win(1475, 400), [AREA], FREE).x, 1470, "right edge lands on 1920");
  const corner = S.snapRect(win(6, 1045 - 300), [AREA], FREE);
  assert.deepEqual([corner.x, corner.y], [0, 740], "bottom edge uses the work area, not the taskbar");
  assert.deepEqual(corner.state, { x: "min", y: "max" });
});

test("far from every edge nothing moves", () => {
  const r = S.snapRect(win(500, 400), [AREA], FREE);
  assert.deepEqual([r.x, r.y], [500, 400]);
  assert.deepEqual(r.state, FREE);
});

test("the pull is sticky: held until the release distance, then free", () => {
  let st = S.snapRect(win(5, 400), [AREA], FREE).state; // grabbed
  assert.equal(S.snapRect(win(18, 400), [AREA], st).x, 0, "still held at 18px (inside 22)");
  const free = S.snapRect(win(30, 400), [AREA], st);
  assert.equal(free.x, 30, "past the release distance the window goes where the pointer is");
  assert.equal(free.state.x, null);
  // not held: 18px is outside the 10px grab distance
  assert.equal(S.snapRect(win(18, 400), [AREA], FREE).x, 18);
});

test("the window may go partly off screen: dragging out is never blocked", () => {
  const r = S.snapRect(win(-200, 400), [AREA], { x: "min", y: null });
  assert.equal(r.x, -200);
});

test("distances scale with the display scale factor", () => {
  assert.equal(S.snapRect(win(18, 400), [AREA], FREE, 2).x, 0, "18 physical px = 9 logical at 200%");
  assert.equal(S.snapRect(win(25, 400), [AREA], FREE, 2).x, 25);
});

test("the seam between two monitors is not an edge", () => {
  const left = { x: 0, y: 0, w: 1920, h: 1040 }, right = { x: 1920, y: 0, w: 1920, h: 1040 };
  // right edge of the window 4px short of the seam: no pull towards it
  assert.equal(S.snapRect(win(1466, 300), [left, right], FREE).x, 1466);
  // but the outer edges still snap
  assert.equal(S.snapRect(win(4, 300), [left, right], FREE).x, 0);
  assert.equal(S.snapRect(win(3836 - 450, 300), [left, right], FREE).x, 3840 - 450);
});

test("the monitor with the largest overlap provides the edges", () => {
  const a = { x: 0, y: 0, w: 1000, h: 800 }, b = { x: 1000, y: 0, w: 1000, h: 800 };
  assert.equal(S.pickArea({ x: 900, y: 10, w: 450, h: 300 }, [a, b]), b);
  assert.equal(S.pickArea({ x: 700, y: 10, w: 450, h: 300 }, [a, b]), a);
  assert.equal(S.pickArea({ x: 5000, y: 5000, w: 10, h: 10 }, [a, b]), b, "off every screen: the nearest one");
});

test("wiring: both windows enable it and the setting is on by default", () => {
  const main = read("src/main.ts");
  assert.match(main, /enableEdgeSnap\(mainWin\)/);
  assert.match(main, /enableEdgeSnap\(pw\)/);
  assert.match(main, /id="swSnapEdges" data-key="snapEdges"/);
  assert.match(read("src/settings.ts"), /name: "snapEdges",[^\n]*def: true/);
  const en = JSON.parse(read("src/locales/en.json"));
  assert.ok(en["settings.general.snapEdges.label"] && en["settings.general.snapEdges.desc"]);
});
