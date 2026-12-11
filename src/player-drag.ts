// Dragging the player window from anywhere on it that is not a control.
//
// The old approach was CSS `-webkit-app-region: drag` on the title bar. Windows
// treats such an area as a native title bar, so it swallowed the mouse wheel
// (volume never changed there) and only that strip could move the window. Now
// the drag is plain JavaScript: press on a free spot and move a few pixels, and
// the window is handed to the OS to move (startDragging, the same call the
// `data-tauri-drag-region` attribute makes). A press without movement stays an
// ordinary click, so skins keep their click targets.
//
// Not started from: buttons, links, form controls, sliders, the seek bar and
// waveform, the embedded playlist / lyrics panel (they scroll or select text),
// the cover art (it can be dragged out as an image), and anything a skin marks with `data-no-drag`. Elements that already carry
// `data-tauri-drag-region` are left to Tauri's own handler.

export const NO_DRAG_SELECTOR = [
  "button", "a", "input", "select", "textarea", "label", "summary",
  "[role='button']", "[role='slider']", "[role='menu']", "[role='menuitem']", "[role='tab']",
  "[contenteditable='true']", "[data-no-drag]", "[data-tauri-drag-region]",
  "#seekBar", "[data-melo='seek']", "[data-melo='waveform']", ".seek-wrap",
  ".embedded-playlist", ".embedded-lyrics", "[data-melo='embedded-playlist']", "[data-melo='embedded-lyrics']",
  ".player-stage-panel", ".brand-menu",
  // The cover stays draggable as an image (drag it to the desktop to save a copy).
  "#coverImg", "#coverWrap", "[data-melo='cover']", "[data-melo='cover-fallback']", "#coverFallback",
].join(",");

/** Movement (px) before a press turns into a window drag. */
export const DRAG_THRESHOLD = 4;

/** Pure decision, kept separate for tests: may a press on `target` start a window drag? */
export function canStartDrag(target: Element | null, card: Element | null): boolean {
  if (!target || !card || !card.contains(target)) return false;
  return !target.closest(NO_DRAG_SELECTOR);
}

export function enablePlayerDrag(card: HTMLElement): void {
  let start: { x: number; y: number } | null = null;

  card.addEventListener("mousedown", e => {
    start = null;
    if (e.button !== 0 || e.detail > 1) return;
    if (!canStartDrag(e.target as Element | null, card)) return;
    start = { x: e.clientX, y: e.clientY };
  });

  const clear = () => { start = null; };
  window.addEventListener("mouseup", clear, true);
  window.addEventListener("blur", clear);

  window.addEventListener("mousemove", e => {
    if (!start) return;
    if ((e.buttons & 1) === 0) { start = null; return; }
    if (Math.hypot(e.clientX - start.x, e.clientY - start.y) < DRAG_THRESHOLD) return;
    start = null;
    try { window.getSelection()?.removeAllRanges(); } catch {}
    import("@tauri-apps/api/window").then(({ getCurrentWindow }) => getCurrentWindow().startDragging()).catch(() => {});
  }, true);
}
