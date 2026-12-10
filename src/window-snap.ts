// Edge snapping ("magnetic" windows). While the user drags a Melo window, an edge
// that comes within a few pixels of the desktop's work area (the screen minus the
// taskbar) is pulled onto it; keep dragging and the window lets go, so it can
// still be pushed partly off screen. Hold Alt while dragging to move freely, or
// switch it off under Settings → General.
//
// The snapping itself runs in Rust (src-tauri/src/edge_snap.rs) inside the window
// procedure's WM_MOVING message, i.e. BEFORE the window moves, which is what keeps
// it free of the flicker a JS "moved" handler causes. This file only installs the
// hook for the current window and mirrors the setting into Rust.

import { busOn } from "./bus";

export const SNAP_PREF_KEY = "melo-pref-snapEdges";

/** On unless the user switched it off. */
export function snapEnabled(): boolean {
  try { return localStorage.getItem(SNAP_PREF_KEY) !== "0"; } catch { return true; }
}

/** Hooks edge snapping into the current window (the player or any panel). */
export async function enableEdgeSnap(): Promise<void> {
  const { invoke } = await import("@tauri-apps/api/core");
  const push = () => { invoke("set_edge_snap", { enabled: snapEnabled() }).catch(() => {}); };
  await invoke("install_edge_snap");
  push();
  // The switch lives in the Settings window; the flag in Rust is shared by all windows.
  busOn("melo:pref-changed", (p: any) => { if (p?.key === "snapEdges") push(); });
  window.addEventListener("storage", e => { if (e.key === SNAP_PREF_KEY) push(); });
}
