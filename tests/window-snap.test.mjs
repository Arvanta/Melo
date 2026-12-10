import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// The snapping geometry is unit-tested in Rust (src-tauri/src/edge_snap.rs). Rust cannot
// drive a Windows window from here, so these checks pin the wiring around it.
const here = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(here, "..", p), "utf8");

test("every window installs the hook and the setting reaches Rust", () => {
  const main = read("src/main.ts");
  assert.match(main, /enableEdgeSnap\(\)/g);
  assert.equal((main.match(/void enableEdgeSnap\(\)/g) || []).length, 2, "player window + panels");
  const ts = read("src/window-snap.ts");
  assert.match(ts, /invoke\("install_edge_snap"\)/);
  assert.match(ts, /invoke\("set_edge_snap"/);
  assert.match(ts, /melo:pref-changed/);
  const rs = read("src-tauri/src/main.rs");
  assert.match(rs, /fn install_edge_snap/);
  assert.match(rs, /fn set_edge_snap/);
  assert.match(rs, /install_edge_snap,\s*\n\s*set_edge_snap,/, "both commands are registered");
});

test("the Windows glue rewrites WM_MOVING and cleans up after itself", () => {
  const rs = read("src-tauri/src/edge_snap.rs");
  assert.match(rs, /WM_MOVING: u32 = 0x0216/);
  assert.match(rs, /WM_ENTERSIZEMOVE: u32 = 0x0231/);
  assert.match(rs, /WM_NCDESTROY[\s\S]*RemoveWindowSubclass[\s\S]*Box::from_raw/, "state is freed with the window");
  assert.match(rs, /GetAsyncKeyState\(VK_MENU\)/, "Alt moves freely");
  assert.match(read("src-tauri/Cargo.toml"), /target\.'cfg\(windows\)'\.dependencies\][\s\S]*windows-sys/);
});

test("the setting is on by default and described", () => {
  const main = read("src/main.ts");
  assert.match(main, /id="swSnapEdges" data-key="snapEdges"/);
  assert.match(read("src/settings.ts"), /name: "snapEdges",[^\n]*def: true/);
  const en = JSON.parse(read("src/locales/en.json"));
  assert.ok(en["settings.general.snapEdges.label"] && en["settings.general.snapEdges.desc"]);
});
