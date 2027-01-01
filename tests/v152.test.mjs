// v1.5.2: saved window geometry (position + size) is restored as stored, at any display scaling.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
const root = path.resolve(import.meta.dirname, "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");

test("version is 1.5.2 everywhere", () => {
  assert.equal(JSON.parse(read("package.json")).version, "1.5.2");
  assert.equal(JSON.parse(read("src-tauri/tauri.conf.json")).version, "1.5.2");
  assert.match(read("src-tauri/Cargo.toml"), /^version = "1\.5\.2"/m);
  assert.match(read("src/version.ts"), /FALLBACK_VERSION = "1\.5\.2"/);
  assert.match(read("README.md"), /version-1\.5\.2-/);
});

test("release notes for 1.5.2 exist and mention the geometry fix", () => {
  const notes = fs.readFileSync(path.join(root, "..", "RELEASE-NOTES-1.5.2.md"), "utf8");
  assert.match(notes, /Melo 1\.5\.2/);
  assert.match(notes, /125%/);
});
