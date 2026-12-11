import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const read = f => readFileSync(new URL("../" + f, import.meta.url), "utf8");
test("strip-extra-ID3 setting is wired end to end and off by default", () => {
  assert.match(read("src/settings.ts"), /name: "stripExtraId3",[^\n]*def: false/);
  assert.match(read("src/main.ts"), /id="swStripExtraId3" data-key="stripExtraId3"/);
  assert.match(read("src/main.ts"), /syncTagPrefs/);
  assert.match(read("src/tag-prefs.ts"), /set_strip_extra_id3/);
  assert.match(read("src-tauri/src/main.rs"), /fn set_strip_extra_id3/);
  assert.match(read("src-tauri/src/main.rs"), /^\s*set_strip_extra_id3,/m);
  const en = JSON.parse(read("src/locales/en.json"));
  assert.ok(en["settings.general.stripExtraId3.label"] && en["settings.general.stripExtraId3.desc"]);
  assert.match(read("src-tauri/src/tag_edit.rs"), /AtomicBool::new\(false\)/);
});
