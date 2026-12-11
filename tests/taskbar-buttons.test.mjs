import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const read = f => readFileSync(new URL("../" + f, import.meta.url), "utf8");

test("taskbar thumbnail buttons are wired from the player to Rust and back", () => {
  const rs = read("src-tauri/src/main.rs");
  assert.match(rs, /^mod thumb_bar;/m);
  assert.match(rs, /fn install_thumb_bar/);
  assert.match(rs, /fn set_thumb_bar_playing/);
  assert.match(rs, /^\s*install_thumb_bar,/m);
  assert.match(rs, /^\s*set_thumb_bar_playing,/m);
  assert.match(read("src-tauri/Cargo.toml"), /"Win32_System_Com"/);
  assert.match(read("src-tauri/Cargo.toml"), /"Win32_System_Registry"/);
  const tb = read("src-tauri/src/thumb_bar.rs");
  assert.match(tb, /"taskbar-command"/);
  assert.match(tb, /TaskbarButtonCreated/);
  assert.match(tb, /SystemUsesLightTheme/, "glyph colour follows the Windows theme");
  assert.match(tb, /WM_THEMECHANGED/);
  assert.match(tb, /#\[cfg\(windows\)\]\s*pub mod win/);
  const ts = read("src/taskbar.ts");
  assert.match(ts, /install_thumb_bar/);
  assert.match(ts, /set_thumb_bar_playing/);
  assert.match(ts, /melo:taskbar-command/);
  assert.match(read("src/main.ts"), /enableTaskbarButtons\(\)/);
  const pl = read("src/player.ts");
  assert.match(pl, /busOn\("melo:taskbar-command"/);
  assert.match(pl, /cmd === "toggle"\) togglePlay\(\)/);
});
