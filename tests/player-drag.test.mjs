import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { transformSync } from "esbuild";
const read = f => readFileSync(new URL("../" + f, import.meta.url), "utf8");
const js = transformSync(read("src/player-drag.ts"), { loader: "ts", format: "esm" }).code;
const mod = await import("data:text/javascript;base64," + Buffer.from(js).toString("base64"));

// Minimal element stand-ins: closest() answers by a set of "matches" tags.
const el = (matches, inside = true) => ({ closest: sel => (matches.some(m => sel.includes(m)) ? {} : null), _in: inside });
const card = { contains: t => t._in };

test("free spots drag; controls, seek, panels and opt-outs do not", () => {
  assert.equal(mod.canStartDrag(el([]), card), true);
  for (const m of ["button", "input", "#seekBar", ".embedded-lyrics", "[data-no-drag]", "[data-tauri-drag-region]", "#coverImg", "[data-melo='cover']"]) {
    assert.equal(mod.canStartDrag(el([m]), card), false, m);
  }
  assert.equal(mod.canStartDrag(el([], false), card), false, "outside the player card");
  assert.equal(mod.canStartDrag(null, card), false);
});

test("the title bar no longer uses a native drag region (it swallowed the mouse wheel)", () => {
  const css = read("src/app.css");
  const block = css.slice(css.indexOf(".player-titlebar {"), css.indexOf(".win-btn {"));
  assert.doesNotMatch(block, /app-region:\s*drag/);
  assert.match(read("src/main.ts"), /enablePlayerDrag\(card\)/);
  assert.match(read("src/player-drag.ts"), /startDragging/);
});
