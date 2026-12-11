// Mirrors the "merge and remove extra ID3 tags when saving" setting into Rust
// (tag_edit.rs keeps the flag; it is shared by all windows). Off by default.

import { busOn } from "./bus";

export const STRIP_ID3_KEY = "melo-pref-stripExtraId3";

export function stripExtraId3Enabled(): boolean {
  try { return localStorage.getItem(STRIP_ID3_KEY) === "1"; } catch { return false; }
}

export async function syncTagPrefs(): Promise<void> {
  const { invoke } = await import("@tauri-apps/api/core");
  const push = () => { invoke("set_strip_extra_id3", { enabled: stripExtraId3Enabled() }).catch(() => {}); };
  push();
  busOn("melo:pref-changed", (p: any) => { if (p?.key === "stripExtraId3") push(); });
  window.addEventListener("storage", e => { if (e.key === STRIP_ID3_KEY) push(); });
}
