// Multi-colour palette taken from the cover art (written to --viz-c1..c5 by
// cover.ts and used by the visualizer's "Cover palette" option). Pure
// functions only, so they are unit-tested without a canvas.
export type RGB = { r: number; g: number; b: number };

export const PALETTE_SIZE = 5;

export function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return [0, 0, l];
  const s = d / (1 - Math.abs(2 * l - 1));
  let h: number;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  h *= 60;
  if (h < 0) h += 360;
  return [h, s, l];
}

export function hslToRgb(h: number, s: number, l: number): RGB {
  h = ((h % 360) + 360) % 360;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let r = 0, g = 0, b = 0;
  if (h < 60) [r, g, b] = [c, x, 0];
  else if (h < 120) [r, g, b] = [x, c, 0];
  else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c];
  else if (h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  const to = (v: number) => Math.max(0, Math.min(255, Math.round((v + m) * 255)));
  return { r: to(r), g: to(g), b: to(b) };
}

const hueDist = (a: number, b: number) => { const d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d; };

/**
 * Picks up to `max` clearly different, colourful hues from RGBA pixel data,
 * most prominent first. Greys / near-black / near-white pixels are ignored;
 * a grey cover yields [] (the caller then keeps the single accent colour).
 */
export function extractPalette(data: ArrayLike<number>, max = PALETTE_SIZE): RGB[] {
  const BUCKETS = 24; // 15° each
  const acc = Array.from({ length: BUCKETS }, () => ({ w: 0, r: 0, g: 0, b: 0 }));
  for (let i = 0; i + 3 < data.length; i += 4) {
    if (data[i + 3] < 128) continue;
    const r = data[i], g = data[i + 1], b = data[i + 2];
    const [h, s, l] = rgbToHsl(r, g, b);
    if (s < 0.22 || l < 0.15 || l > 0.9) continue;
    const w = s * (1 - Math.abs(2 * l - 1) * 0.5);
    const k = Math.floor(h / (360 / BUCKETS)) % BUCKETS;
    acc[k].w += w; acc[k].r += r * w; acc[k].g += g * w; acc[k].b += b * w;
  }
  const order = acc.map((a, k) => ({ a, k })).filter(x => x.a.w > 0).sort((p, q) => q.a.w - p.a.w);
  const out: RGB[] = [];
  const hues: number[] = [];
  for (const { a, k } of order) {
    const h = (k + 0.5) * (360 / BUCKETS);
    if (hues.some(x => hueDist(x, h) < 30)) continue;
    hues.push(h);
    out.push({ r: Math.round(a.r / a.w), g: Math.round(a.g / a.w), b: Math.round(a.b / a.w) });
    if (out.length >= max) break;
  }
  return out;
}

/** Pads a short palette to `n` colours with hue-shifted relatives of the first. */
export function fillPalette(colors: RGB[], n = PALETTE_SIZE): RGB[] {
  if (!colors.length) return [];
  const out = colors.slice(0, n);
  const [h, s, l] = rgbToHsl(colors[0].r, colors[0].g, colors[0].b);
  const shifts = [40, -40, 80, -80, 120];
  let i = 0;
  while (out.length < n) { out.push(hslToRgb(h + shifts[i % shifts.length], Math.max(0.45, s), l)); i++; }
  return out;
}

/**
 * Keeps a palette colour readable on the background: saturated enough to be a
 * colour and in a lightness band that contrasts with a dark (or light) skin.
 */
export function fitColor(c: RGB, light: boolean): RGB {
  const [h, s, l] = rgbToHsl(c.r, c.g, c.b);
  const lo = light ? 0.28 : 0.45, hi = light ? 0.5 : 0.75;
  return hslToRgb(h, Math.max(0.4, s), Math.min(hi, Math.max(lo, l)));
}

export const rgbCss = (c: RGB) => `rgb(${c.r}, ${c.g}, ${c.b})`;

/** Parses "rgb(1, 2, 3)" / "rgba(...)" / "#rrggbb" (what --viz-cN holds). */
export function parseColor(s: string): RGB | null {
  const t = (s || "").trim().toLowerCase();
  let m = t.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
  if (m) return { r: +m[1], g: +m[2], b: +m[3] };
  m = t.match(/^#([0-9a-f]{6})$/);
  if (m) return { r: parseInt(m[1].slice(0, 2), 16), g: parseInt(m[1].slice(2, 4), 16), b: parseInt(m[1].slice(4, 6), 16) };
  return null;
}
