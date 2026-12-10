import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { transformSync } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(here, "..", p), "utf8");
const store = new Map();
globalThis.localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
const js = transformSync(read("src/skin-likes.ts"), { loader: "ts", format: "esm" }).code;
const L = await import("data:text/javascript;base64," + Buffer.from(js).toString("base64"));

test("liking toggles and persists without duplicates", () => {
  assert.deepEqual(L.readSkinLikes(), []);
  assert.deepEqual(L.toggleSkinLike("a.html"), ["a.html"]);
  assert.deepEqual(L.toggleSkinLike("b.html"), ["a.html", "b.html"]);
  assert.deepEqual(L.toggleSkinLike("a.html"), ["b.html"]);
  assert.deepEqual(L.readSkinLikes(), ["b.html"]);
});

test("corrupt storage reads as no likes", () => {
  store.set(L.SKIN_LIKES_KEY, "{not json");
  assert.deepEqual(L.readSkinLikes(), []);
  store.set(L.SKIN_LIKES_KEY, JSON.stringify({ a: 1 }));
  assert.deepEqual(L.readSkinLikes(), []);
  store.set(L.SKIN_LIKES_KEY, JSON.stringify(["x", 3, null, "y"]));
  assert.deepEqual(L.readSkinLikes(), ["x", "y"]);
});

test("liked skins are listed first, each group keeps its order", () => {
  const items = ["a", "b", "c", "d"].map((f) => ({ filename: f + ".html" }));
  const { liked, rest } = L.splitByLiked(items, ["d.html", "b.html", "gone.html"]);
  assert.deepEqual(liked.map((i) => i.filename), ["b.html", "d.html"]);
  assert.deepEqual(rest.map((i) => i.filename), ["a.html", "c.html"]);
});

test("the picker has a heart and uses the grouped, liked-first list", () => {
  const main = read("src/main.ts");
  assert.match(main, /id="btnLikeSkin"/);
  assert.match(main, /splitByLiked\(installed, readSkinLikes\(\)\)/);
  const en = JSON.parse(read("src/locales/en.json"));
  for (const k of ["like", "unlike", "liked", "unliked", "likedGroup", "otherGroup"]) assert.ok(en["settings.skin." + k], k);
});
