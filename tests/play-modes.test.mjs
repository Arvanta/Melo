import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { transformSync } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(here, "..", p), "utf8");
const js = transformSync(read("src/play-modes.ts"), { loader: "ts", format: "esm" }).code;
const M = await import("data:text/javascript;base64," + Buffer.from(js).toString("base64"));
const mem = () => { const m = new Map(); return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) }; };

test("defaults when nothing was saved or the value is junk", () => {
  assert.deepEqual(M.readPlayModes(mem()), { shuffle: false, repeat: "off" });
  const s = mem(); s.setItem(M.REPEAT_KEY, "bogus"); s.setItem(M.SHUFFLE_KEY, "yes");
  assert.deepEqual(M.readPlayModes(s), { shuffle: false, repeat: "off" });
});
test("what was saved comes back", () => {
  const s = mem();
  M.savePlayModes(true, "all", s);
  assert.deepEqual(M.readPlayModes(s), { shuffle: true, repeat: "all" });
  M.savePlayModes(false, "one", s);
  assert.deepEqual(M.readPlayModes(s), { shuffle: false, repeat: "one" });
});
test("broken storage never throws", () => {
  const bad = { getItem() { throw new Error("blocked"); }, setItem() { throw new Error("blocked"); } };
  assert.deepEqual(M.readPlayModes(bad), { shuffle: false, repeat: "off" });
  M.savePlayModes(true, "all", bad);
});
test("player wiring: modes load at start, save on change, restore path does not re-shuffle", () => {
  const p = read("src/player.ts"), m = read("src/main.ts");
  assert.match(p, /readPlayModes\(\)/);
  assert.match(p, /savePlayModes\(isShuffle, repeatMode\)/);
  // The startup restore assigns the queue and loads the track directly; it must not go through applyShuffleToQueue / play-tracks.
  const restore = m.slice(m.indexOf("Resume playback on reopen"));
  assert.ok(!/applyShuffleToQueue|melo:play-tracks/.test(restore.slice(0, 2500)));
});
