// Windows taskbar thumbnail buttons (Previous / Play-Pause / Next under the
// preview of Melo's taskbar icon). Rust (src-tauri/src/thumb_bar.rs) adds the
// buttons and reports clicks as the "taskbar-command" event; this file turns a
// click into a bus event the player handles, and mirrors the play state back so
// the middle button shows Play or Pause. Main window only; a no-op elsewhere.

import { busEmit, busOn } from "./bus";

export type TaskbarCommand = "prev" | "toggle" | "next";

export function isTaskbarCommand(v: unknown): v is TaskbarCommand {
  return v === "prev" || v === "toggle" || v === "next";
}

export async function enableTaskbarButtons(): Promise<void> {
  const { invoke } = await import("@tauri-apps/api/core");
  const { listen } = await import("@tauri-apps/api/event");
  await invoke("install_thumb_bar");
  await listen<string>("taskbar-command", e => {
    if (isTaskbarCommand(e.payload)) busEmit("melo:taskbar-command", e.payload);
  });
  const push = (paused: boolean) => { invoke("set_thumb_bar_playing", { playing: !paused }).catch(() => {}); };
  busOn("melo:playback-state", (s: any) => push(!!s?.paused));
  push(true);
}
