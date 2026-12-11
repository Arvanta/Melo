import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const lib = readFileSync(join(here, "..", "src/library.ts"), "utf8");

test("every Library '+' button goes through addTrackToCurrent (queue end when the queue is shown)", () => {
  const handlers = lib.match(/await addTrackToCurrent\(button\.dataset\.addTrack\)/g) || [];
  assert.equal(handlers.length, 3, "flat list, grouped list and album sheet handlers");
  assert.ok(!/trackIds: \[button\.dataset\.addTrack\]/.test(lib), "no handler talks to add_tracks_to_playlist directly");
  assert.ok(!lib.includes("the play queue takes tracks via Play, not Add"), "the old refusal is gone");
  const fn = lib.slice(lib.indexOf("async function addTrackToCurrent"));
  assert.match(fn.slice(0, 420), /currentPlaylistId === QUEUE_ID\) \{ await queueLibraryTracks\(\[trackId\], "end"\)/);
});
test("the multi-select Playlist button also appends to the queue end", () => {
  const i = lib.indexOf('label: "Playlist"');
  assert.match(lib.slice(i, i + 700), /queueLibraryTracks\(Array\.from\(librarySelectedIds\), "end"\)/);
});
test("queueLibraryTracks 'end' appends without de-duplicating", () => {
  const fn = lib.slice(lib.indexOf("async function queueLibraryTracks"), lib.indexOf("async function invokeSafe"));
  assert.match(fn, /append_queue_tracks/);
  assert.ok(!/filter\(|includes\(/.test(fn.replace(/anchor/g, "")), "no duplicate filtering");
});
test("tooltip follows the target", () => {
  assert.match(lib, /Add to the end of the queue/);
  assert.match(lib, /\[data-add-track\]"\) as HTMLElement/);
});

test("Home: Recently played / Recently added are track shelves that queue the whole shelf, like Top tracks", () => {
  const lib = readFileSync(new URL("../src/library.ts", import.meta.url), "utf8");
  assert.match(lib, /playHomeTrackList\(list\.map\(x => x\.track\), list\.indexOf\(it\)\)/);
  assert.match(lib, /homeRecentShelfHtml\(data\.recentlyAddedTracks \|\| \[\], "Recently added", "added"\)/);
  const rs = readFileSync(new URL("../src-tauri/src/library_db.rs", import.meta.url), "utf8");
  assert.match(rs, /fn home_added_tracks[\s\S]*ORDER BY added_at DESC,id DESC/);
  assert.match(rs, /recently_added_tracks: Vec<HomeTrack>/);
});
