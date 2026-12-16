// v1.5.1: album order in the Track list, numbers for album-less tracks,
// hidden-until-ready startup, silent-start diagnostics, version.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
const root = path.resolve(import.meta.dirname, "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");

test("version is 1.5.1 everywhere", () => {
  assert.equal(JSON.parse(read("package.json")).version, "1.5.1");
  assert.equal(JSON.parse(read("src-tauri/tauri.conf.json")).version, "1.5.1");
  assert.match(read("src-tauri/Cargo.toml"), /^version = "1\.5\.1"/m);
  assert.match(read("src/version.ts"), /FALLBACK_VERSION = "1\.5\.1"/);
  assert.match(read("README.md"), /version-1\.5\.1-/);
});

test("Track list: album order inside a drill-in, alphabetical at the root and in search; queue matches rows", () => {
  const s = read("src/library.ts");
  assert.match(s, /function libraryTrackSort\(\)/);
  const fn = s.slice(s.indexOf("function libraryTrackSort"), s.indexOf("function sheetModeActive"));
  assert.match(fn, /if \(librarySearch\) return "title-asc"/);
  assert.match(fn, /selectedAlbum \|\| selectedGenre/);
  assert.match(fn, /selectedArtist/);
  assert.equal((s.match(/sort: libraryTrackSort\(\)/g) || []).length, 2, "row query and play queue both use it");
  assert.ok(!/replace_queue_from_library[^\n]*sort: "title-asc"/.test(s));
});

test("playHomeLastTrack looks the index up in the order the group queue was built in", () => {
  const s = read("src/library.ts");
  const body = s.slice(s.indexOf("async function playHomeLastTrack"), s.indexOf("Round 127: after a move arrow"));
  assert.match(body, /sort: "album-order"/);
  assert.ok(!/title-asc/.test(body));
});

test("album sheets: the Unknown Album sheet is numbered by row, not by tag", () => {
  const s = read("src/library.ts");
  assert.match(s, /noAlbum: !track\.album/);
  assert.match(s, /if \(sh\.noAlbum\) return String\(i \+ 1\)/);
  assert.match(s, /const sheetMultiDisc = !sheet\.noAlbum &&/);
});

test("startup: window hidden in config, shown by the frontend after geometry + skin, Rust fallback", () => {
  const conf = JSON.parse(read("src-tauri/tauri.conf.json"));
  assert.equal(conf.app.windows[0].visible, false);
  const m = read("src/main.ts");
  assert.match(m, /bootSkinSettled/);
  const showAt = m.indexOf("try { await mainWin.show(); } catch {}", m.indexOf("v1.5.1: the window is created hidden"));
  const geoAt = m.indexOf("Skin-size self-heal");
  assert.ok(showAt > geoAt && geoAt > 0 && showAt > 0, "show comes after the geometry block");
  assert.match(m, /invoke\("mark_boot_shown"\)/);
  const sk = read("src/skin.ts");
  assert.match(sk, /export const bootSkinSettled/);
  assert.match(sk, /resolveBootSkin\(\)/);
  const r = read("src-tauri/src/main.rs");
  assert.match(r, /static BOOT_SHOWN/);
  assert.match(r, /fn mark_boot_shown/);
  assert.match(r, /Duration::from_secs\(8\)/);
  assert.ok(r.indexOf("install_edge_snap,") < r.indexOf("set_edge_snap,"), "handler order kept");
  assert.match(r.slice(r.indexOf("generate_handler!")), /mark_boot_shown,/);
});

test("silent-start diagnostics only log (no behaviour change)", () => {
  const p = read("src/player.ts");
  assert.match(p, /function watchSilentStart/);
  assert.match(p, /audio SUSPECT/);
  assert.match(p, /if \(autoplay\) watchSilentStart\(audio, idx\)/);
  const a = read("src/audio-graph.ts");
  assert.match(a, /statechange/);
});
