// Edge snapping ("magnetic" windows). While the user drags a Melo window, an
// edge that comes within a few pixels of the desktop's work area (the screen
// minus the taskbar) is pulled onto it, so the window sits flush against the
// edge or corner. It is a pull, not a wall: keep dragging past the release
// distance and the window goes wherever the pointer takes it, including partly
// off screen. Hold Alt when starting the drag to move freely, or switch it off
// under Settings → General.
//
// The geometry lives in pure functions (tested in tests/window-snap.test.mjs);
// `enableEdgeSnap` wires them to a Tauri window.

export interface Rect { x: number; y: number; w: number; h: number }
/** Which edge of the work area an axis is currently held against. */
export type Held = "min" | "max" | null;
export interface SnapState { x: Held; y: Held }

/** Distances in LOGICAL pixels; callers multiply by the monitor scale. */
export const SNAP_DISTANCE = 10;
/** A held edge keeps its grip until the raw position is this far from it. */
export const RELEASE_DISTANCE = 22;

interface AxisIn { pos: number; size: number; lo: number; hi: number; held: Held; loFree: boolean; hiFree: boolean; snap: number; release: number }

/** Snaps one axis. `loFree`/`hiFree` say whether that side of the area is a real desktop edge. */
export function snapAxis(a: AxisIn): { pos: number; held: Held } {
  const dLo = Math.abs(a.pos - a.lo);
  const dHi = Math.abs(a.pos + a.size - a.hi);
  // The edge we already hold keeps priority until the release distance.
  if (a.held === "min" && a.loFree && dLo <= a.release) return { pos: a.lo, held: "min" };
  if (a.held === "max" && a.hiFree && dHi <= a.release) return { pos: a.hi - a.size, held: "max" };
  const canLo = a.loFree && dLo <= a.snap;
  const canHi = a.hiFree && dHi <= a.snap;
  if (canLo && (!canHi || dLo <= dHi)) return { pos: a.lo, held: "min" };
  if (canHi) return { pos: a.hi - a.size, held: "max" };
  return { pos: a.pos, held: null };
}

/** Work area of the monitor the window overlaps most (nearest one when it is off every screen). */
export function pickArea(win: Rect, areas: Rect[]): Rect | null {
  if (!areas.length) return null;
  let best = areas[0], bestOverlap = -1, bestDist = Infinity;
  for (const m of areas) {
    const ox = Math.min(win.x + win.w, m.x + m.w) - Math.max(win.x, m.x);
    const oy = Math.min(win.y + win.h, m.y + m.h) - Math.max(win.y, m.y);
    const overlap = ox > 0 && oy > 0 ? ox * oy : 0;
    const cx = win.x + win.w / 2, cy = win.y + win.h / 2;
    const dist = Math.hypot(Math.max(m.x - cx, 0, cx - (m.x + m.w)), Math.max(m.y - cy, 0, cy - (m.y + m.h)));
    if (overlap > bestOverlap || (overlap === bestOverlap && overlap === 0 && dist < bestDist)) { best = m; bestOverlap = overlap; bestDist = dist; }
  }
  return best;
}

/** True when another monitor continues past this side of `area` (an inner seam, not a desktop edge). */
function hasNeighbour(area: Rect, others: Rect[], side: "left" | "right" | "top" | "bottom", tol = 3): boolean {
  return others.some(o => {
    if (o === area) return false;
    const vOverlap = Math.min(area.y + area.h, o.y + o.h) - Math.max(area.y, o.y) > 0;
    const hOverlap = Math.min(area.x + area.w, o.x + o.w) - Math.max(area.x, o.x) > 0;
    if (side === "left") return vOverlap && Math.abs(o.x + o.w - area.x) <= tol;
    if (side === "right") return vOverlap && Math.abs(o.x - (area.x + area.w)) <= tol;
    if (side === "top") return hOverlap && Math.abs(o.y + o.h - area.y) <= tol;
    return hOverlap && Math.abs(o.y - (area.y + area.h)) <= tol;
  });
}

/**
 * New position for a window at `win` (physical pixels) given every monitor's work area.
 * `scale` converts the logical distances to physical pixels.
 */
export function snapRect(win: Rect, areas: Rect[], state: SnapState, scale = 1): { x: number; y: number; state: SnapState } {
  const area = pickArea(win, areas);
  if (!area) return { x: win.x, y: win.y, state };
  const snap = SNAP_DISTANCE * scale, release = RELEASE_DISTANCE * scale;
  const ax = snapAxis({ pos: win.x, size: win.w, lo: area.x, hi: area.x + area.w, held: state.x, snap, release,
    loFree: !hasNeighbour(area, areas, "left"), hiFree: !hasNeighbour(area, areas, "right") });
  const ay = snapAxis({ pos: win.y, size: win.h, lo: area.y, hi: area.y + area.h, held: state.y, snap, release,
    loFree: !hasNeighbour(area, areas, "top"), hiFree: !hasNeighbour(area, areas, "bottom") });
  return { x: Math.round(ax.pos), y: Math.round(ay.pos), state: { x: ax.held, y: ay.held } };
}

export const SNAP_PREF_KEY = "melo-pref-snapEdges";
/** On unless the user switched it off. */
export function snapEnabled(): boolean {
  try { return localStorage.getItem(SNAP_PREF_KEY) !== "0"; } catch { return true; }
}

/** Wires edge snapping to a Tauri window (the player or any panel). Safe to call once per window. */
export async function enableEdgeSnap(win: any): Promise<void> {
  const { availableMonitors } = await import("@tauri-apps/api/window");
  const { PhysicalPosition } = await import("@tauri-apps/api/dpi");

  let state: SnapState = { x: null, y: null };
  let lastSet: { x: number; y: number } | null = null;
  let seq = 0;
  let altDrag = false;
  let areas: Rect[] = [];
  let areasAt = 0;
  let scale = 1;
  let size = { w: 0, h: 0 };

  // A drag is a burst of move events; when they stop, the next gesture starts fresh.
  let idleTimer: number | undefined;
  const burstEnded = () => { state = { x: null, y: null }; lastSet = null; altDrag = false; };
  const touch = () => { window.clearTimeout(idleTimer); idleTimer = window.setTimeout(burstEnded, 400); };

  // Alt held when the drag begins = move freely for that drag.
  document.addEventListener("mousedown", e => { altDrag = e.altKey; }, true);
  window.addEventListener("blur", () => { altDrag = false; });

  const refresh = async () => {
    scale = (await win.scaleFactor()) || 1;
    const sz = await win.outerSize();
    size = { w: sz.width, h: sz.height };
    if (Date.now() - areasAt > 2000 || !areas.length) {
      const mons = await availableMonitors();
      areas = mons.map((m: any) => {
        const wa = m.workArea || { position: m.position, size: m.size };
        return { x: wa.position.x, y: wa.position.y, w: wa.size.width, h: wa.size.height };
      });
      areasAt = Date.now();
    }
  };
  win.onResized(() => { areasAt = 0; });

  win.onMoved(async (ev: any) => {
    const p = ev?.payload;
    if (!p) return;
    touch();
    // Our own correction coming back as a move event.
    if (lastSet && p.x === lastSet.x && p.y === lastSet.y) return;
    if (!snapEnabled() || altDrag) return;
    const mine = ++seq;
    try {
      await refresh();
      if (mine !== seq) return; // a newer move superseded this one
      const out = snapRect({ x: p.x, y: p.y, w: size.w, h: size.h }, areas, state, scale);
      state = out.state;
      if (out.x === p.x && out.y === p.y) return;
      if ((await win.isMaximized()) || (await win.isFullscreen())) return;
      if (mine !== seq) return;
      lastSet = { x: out.x, y: out.y };
      await win.setPosition(new PhysicalPosition(out.x, out.y));
    } catch { /* best effort: a failed snap must never disturb the drag */ }
  });
}
