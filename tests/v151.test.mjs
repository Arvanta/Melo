// v1.5.1: album order in the Track list, numbers for album-less tracks,
// hidden-until-ready startup, silent-start diagnostics, version.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
const root = path.resolve(import.meta.dirname, "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");

test("version is >= 1.5.1 and identical everywhere", () => {
  // (pinned to 1.5.1 when that release was cut; the exact current version is pinned in the newest vNNN test)
  const v = JSON.parse(read("package.json")).version;
  const [maj, min, pat] = v.split(".").map(Number);
  assert.ok(maj > 1 || (maj === 1 && (min > 5 || (min === 5 && pat >= 1))), "version " + v);
  const esc = v.replace(/\./g, "\\.");
  assert.equal(JSON.parse(read("src-tauri/tauri.conf.json")).version, v);
  assert.match(read("src-tauri/Cargo.toml"), new RegExp('^version = "' + esc + '"', "m"));
  assert.match(read("src/version.ts"), new RegExp('FALLBACK_VERSION = "' + esc + '"'));
  assert.match(read("README.md"), new RegExp("version-" + esc + "-"));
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

test("album sheets: numbered by position (per disc on multi-disc), ordered by the tags", () => {
  const s = read("src/library.ts");
  assert.ok(!/if \(sheet\.noAlbum\) \{\s*sheet\.tracks\.sort/.test(s), "Unknown Album sorts like any album");
  assert.match(s, /const sheetNums = new Map<Track, string>\(\)/);
  assert.match(s, /String\(i \+ 1\)\.padStart\(2, "0"\)/);
  assert.match(s, /\$\{d\}-\$\{String\(n\)\.padStart\(2, "0"\)\}/);
  assert.ok(!/t\.trackNo \|\| i \+ 1/.test(s), "tag number no longer shown");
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

test("fade: clamped progress and volume, clock read in the step, timer fallback", () => {
  const p = read("src/player.ts");
  const fn = p.slice(p.indexOf("function fadeVolumeTo"), p.indexOf("async function play()"));
  assert.match(fn, /Math\.max\(0, \(performance\.now\(\) - t0\) \/ ms\)/);
  assert.match(fn, /Math\.min\(1, Math\.max\(0, v\)\)/);
  assert.match(fn, /setTimeout\(finish, ms \+ 250\)/);
  assert.ok(!/step = \(now: number\)/.test(fn), "no rAF timestamp comparison any more");
  assert.ok(!/suspect\.push\("analyser-flat"\)/.test(p));
});

test("fade behaves: a fade-in from 0 never sets a negative volume and always reaches the target", async () => {
  const { transformSync } = await import("esbuild");
  const p = read("src/player.ts");
  const body = p.slice(p.indexOf("let fadeToken = 0;"), p.indexOf("async function play()"));
  const js = transformSync("let fadeRAF = null;\n" + body, { loader: "ts" }).code;
  const frames = [];
  const el = { _v: 0, get volume() { return this._v; }, set volume(x) { if (x < 0 || x > 1) throw new Error("IndexSizeError"); this._v = x; } };
  let now = 1000;
  const run = new Function("audio", "performance", "requestAnimationFrame", "cancelAnimationFrame", "window", js + "\nreturn fadeVolumeTo;");
  const fade = run(el, { now: () => now }, (cb) => { frames.push(cb); return frames.length; }, () => {}, { setTimeout: () => 0 });
  let done = false;
  fade(0.3, 500, () => { done = true; });
  for (let i = 0; i < 80 && frames.length; i++) { now += 16; frames.shift()(now - 5000); } // a frame timestamp far BEFORE t0 must not matter
  assert.ok(done, "fade finished");
  assert.equal(el.volume, 0.3);
});

test("log noise trimmed: no lock-wait / dynamic-theme / per-track audio start lines, 250 ms thresholds", () => {
  const rs = read("src-tauri/src/library_db.rs");
  assert.ok(!/note_if_slow\([^\n]*waited for the database lock/.test(rs));
  assert.match(rs, /pub const SLOW_MS: u128 = 250;/);
  assert.ok(!/perfNote\(/.test(read("src/cover.ts")));
  assert.match(read("src/library.ts"), /if \(ms >= 250\) perfNote\(`ipc /);
  const pl = read("src/player.ts");
  assert.ok(!/perfNote\(`audio start/.test(pl));
  assert.match(pl, /audio SUSPECT/);
});

test("side panel logs only when slow; playback-error bursts are summarised per folder", () => {
  const l = read("src/library.ts");
  assert.match(l, /if \(performance\.now\(\) - sideT0 >= 250\) perfNote\(`side panel data/);
  assert.match(l, /if \(performance\.now\(\) - sideT0 >= 250\) perfNote\(`side panel paint/);
  const p = read("src/player.ts");
  assert.match(p, /function claimErrorLog/);
  assert.match(p, /if \(path && !claimErrorLog\(String\(path\)\)\) return;/);
  assert.match(p, /more track\(s\) failed in the same folder/);
});

test("claimErrorLog: first failure in a folder is logged, the rest of the burst only counted, one summary", async () => {
  const { transformSync } = await import("esbuild");
  const p = read("src/player.ts");
  const body = p.slice(p.indexOf("const ERROR_BURST_MS"), p.indexOf("function logPlaybackError"));
  const js = transformSync(body, { loader: "ts" }).code;
  const notes = []; const timers = [];
  const win = { setTimeout: (f) => { timers.push(f); return 1; } };
  const run = new Function("window", "perfNote", js + "\nreturn claimErrorLog;");
  const claim = run(win, (l) => notes.push(l));
  const A = "E:\\Music\\Album", B = "E:\\Music\\Other";
  assert.equal(claim(A + "\\01.mp3"), true);
  for (let i = 2; i <= 17; i++) assert.equal(claim(A + "\\" + i + ".mp3"), false);
  assert.equal(claim(B + "\\x.mp3"), true, "another folder is independent");
  timers[0]();
  assert.equal(notes.length, 1);
  assert.match(notes[0], /16 more track\(s\)/);
});

test("album sheet ties are broken by title then id, like GROUP_PLAY_ORDER (no filename order)", () => {
  const s = read("src/library.ts");
  assert.match(s, /const byTitle = \(a: Track, b: Track\)/);
  assert.match(s, /\(na - nb\) \|\| byTitle\(a, b\)/);
  assert.ok(!/byFile|fileName\(/.test(s));
  assert.match(read("src-tauri/src/library_db.rs"), /track_no,title COLLATE NOCASE,id"/);
});

test("artist drill-in (discography view) fetches in album order", () => {
  const s = read("src/library.ts");
  const fn = s.slice(s.indexOf("async function renderArtistDiscography"), s.indexOf("const albums: { name: string"));
  assert.match(fn, /sort: "album-order"/);
  assert.ok(!/sort: "album-asc"/.test(fn));
});
