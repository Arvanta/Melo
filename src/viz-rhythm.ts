// Beat detector for the visualizer: kick (bass), snare (1–4 kHz) and hi-hat
// (> 6 kHz) are watched separately. Each band's energy is compared with its
// own slow average; an onset must beat an adaptive threshold (how much that
// band normally wobbles) and respect a refractory time, so a busy
// bassline or a constant shaker is not mistaken for a beat on every frame.
// Pure (no DOM / audio objects) so it can be tested with synthetic spectra.

export interface RhythmFrame {
  kick: number; snare: number; hat: number;          // envelopes 0..1 (decay after a hit)
  kickHit: boolean; snareHit: boolean; hatHit: boolean; // true on the frame of an onset
}

interface BandCfg {
  lo: number; hi: number;        // Hz
  minLevel: number;              // band energy (0..1) must be at least this
  minOnset: number;              // smallest jump over the slow average
  mult: number;                  // onset must exceed mult × typical wobble
  refractoryMs: number;
  decayS: number;                // envelope fall time constant
  avgS: number;                  // slow-average time constant
}

type Key = "kick" | "snare" | "hat";

export const BANDS: Record<Key, BandCfg> = {
  kick:  { lo: 40,   hi: 150,   minLevel: 0.30, minOnset: 0.07, mult: 1.2, refractoryMs: 170, decayS: 0.16, avgS: 0.7 },
  snare: { lo: 1000, hi: 4000,  minLevel: 0.22, minOnset: 0.06, mult: 1.4, refractoryMs: 130, decayS: 0.12, avgS: 0.5 },
  hat:   { lo: 6000, hi: 14000, minLevel: 0.15, minOnset: 0.05, mult: 1.6, refractoryMs: 70,  decayS: 0.07, avgS: 0.35 },
};

export class RhythmDetector {
  private avg: Record<Key, number> = { kick: 0, snare: 0, hat: 0 };
  private dev: Record<Key, number> = { kick: 0, snare: 0, hat: 0 };
  private last: Record<Key, number> = { kick: -1e9, snare: -1e9, hat: -1e9 };
  private env: Record<Key, number> = { kick: 0, snare: 0, hat: 0 };
  private prevNow = 0;

  reset() {
    for (const k of Object.keys(BANDS) as Key[]) { this.avg[k] = 0; this.dev[k] = 0; this.env[k] = 0; this.last[k] = -1e9; }
    this.prevNow = 0;
  }

  /** Mean of the byte spectrum between two frequencies, 0..1. */
  static bandEnergy(freq: ArrayLike<number>, sampleRate: number, lo: number, hi: number): number {
    const bins = freq.length;
    const nyq = sampleRate / 2;
    const top = Math.min(hi, nyq * 0.95);
    let b0 = Math.floor((lo / nyq) * bins);
    let b1 = Math.max(b0 + 1, Math.ceil((top / nyq) * bins));
    if (b0 < 0) b0 = 0;
    if (b1 > bins) b1 = bins;
    if (b1 <= b0) return 0;
    let s = 0;
    for (let b = b0; b < b1; b++) s += freq[b];
    return s / (b1 - b0) / 255;
  }

  update(freq: ArrayLike<number>, sampleRate: number, nowMs: number, silent = false): RhythmFrame {
    const dt = this.prevNow ? Math.min(0.1, Math.max(0.001, (nowMs - this.prevNow) / 1000)) : 1 / 60;
    this.prevNow = nowMs;
    const hit: Record<Key, boolean> = { kick: false, snare: false, hat: false };
    for (const k of Object.keys(BANDS) as Key[]) {
      const c = BANDS[k];
      if (silent) { this.avg[k] = 0; this.dev[k] = 0; this.env[k] = 0; continue; }
      const e = RhythmDetector.bandEnergy(freq, sampleRate, c.lo, c.hi);
      const onset = e - this.avg[k];
      this.dev[k] += (Math.abs(onset) - this.dev[k]) * (1 - Math.exp(-dt / 1.5));
      this.avg[k] += (e - this.avg[k]) * (1 - Math.exp(-dt / c.avgS));
      if (onset > Math.max(c.minOnset, c.mult * this.dev[k]) && e > c.minLevel && nowMs - this.last[k] > c.refractoryMs) {
        hit[k] = true; this.last[k] = nowMs; this.env[k] = 1;
      } else {
        this.env[k] *= Math.exp(-dt / c.decayS);
      }
    }
    return {
      kick: this.env.kick, snare: this.env.snare, hat: this.env.hat,
      kickHit: hit.kick, snareHit: hit.snare, hatHit: hit.hat,
    };
  }
}
