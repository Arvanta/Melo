import type { Track, RepeatMode } from "./types";
import { busEmit, busEmitPosition, busOn, isTauri } from "./bus";
import { applyDynamicAmbientTheme } from "./cover";
import { getAudioGraph } from "./audio-graph";
import { findHook } from "./skin";
import { dbQueueTotal, perfNote, perfProbeFile } from "./perf-log";
import { readPlayModes, savePlayModes } from "./play-modes";

export function setupPlayer(primaryAudio: HTMLAudioElement, toast: (m: string) => void) {
  let btnPlay: HTMLButtonElement, iconPlay: HTMLElement, iconPause: HTMLElement;
  let btnPrev: HTMLButtonElement, btnNext: HTMLButtonElement, btnShuffle: HTMLButtonElement, btnRepeat: HTMLButtonElement;
  let btnStop: HTMLButtonElement | null = null;
  let seekBar: HTMLInputElement, volBar: HTMLInputElement, curTime: HTMLElement, durTime: HTMLElement, volPct: HTMLElement, volIcon: HTMLElement;
  let trackTitle: HTMLElement, trackArtist: HTMLElement, trackAlbum: HTMLElement, trackCodec: HTMLElement, trackSpecs: HTMLElement;
  let coverImg: HTMLImageElement, coverFallback: HTMLElement;

  // "audio" always points at the currently active / UI-bound physical
  // <audio> deck. Playback normally runs on `primaryAudio`; a second
  // element is created lazily only when Crossfade is used, and `audio` is
  // reassigned the instant a crossfade finishes (finishCrossfade()).
  // Everything below reads/writes through `audio`, so it transparently
  // follows the playing deck.
  let audio: HTMLAudioElement = primaryAudio;
  let secondaryAudio: HTMLAudioElement | null = null;

  // User volume (percent) as tracked by the slider, kept separately from
  // `audio.volume` (which goes to 0 during fade-out-on-pause) so a skin
  // swap restores the real value. PERSISTED (`melo-volume`): every skin
  // template ships the markup default value="60", so without a saved
  // value the player would reset to 60% on every launch.
  const DEFAULT_VOLUME_PCT = 60;
  function readSavedVolumePct(): number {
    const raw = parseInt(localStorage.getItem("melo-volume") ?? "", 10);
    if (!Number.isFinite(raw)) return DEFAULT_VOLUME_PCT;
    return Math.max(0, Math.min(100, raw));
  }
  let userVolumePct = readSavedVolumePct();

  // Dragging the slider fires `input` continuously; coalesce the writes so a
  // drag is one localStorage hit instead of dozens.
  let volumeSaveTimer: ReturnType<typeof setTimeout> | null = null;
  function persistVolume() {
    if (volumeSaveTimer) clearTimeout(volumeSaveTimer);
    volumeSaveTimer = setTimeout(() => {
      volumeSaveTimer = null;
      try { localStorage.setItem("melo-volume", String(userVolumePct)); } catch {}
    }, 180);
  }
  function persistMuted(muted: boolean) {
    try { localStorage.setItem("melo-muted", muted ? "1" : "0"); } catch {}
  }

  // Restore the saved mute state once, before anything binds the UI.
  // (`syncMuteUI()` in bindDOM then paints the correct icon.)
  if (localStorage.getItem("melo-muted") === "1") primaryAudio.muted = true;
  primaryAudio.volume = userVolumePct / 100;

  let queue: Track[] = [];
  let currentIndex = 0;
  // Generation token: any new play-tracks invalidates a pending full-queue
  // hydration from an earlier fromQueue click.
  let queueGen = 0;
  // Restored from the last run (see play-modes.ts). The queue itself is
  // restored as it was, never re-shuffled here.
  const savedModes = readPlayModes();
  let isShuffle = savedModes.shuffle;
  let repeatMode: RepeatMode = savedModes.repeat;
  let isSeeking = false;

  // ─── Round 76/77: shuffle = a random ORDER, materialised ──────────────
  // Turning Shuffle on permutes the queue ITSELF (Fisher–Yates) with the
  // playing track pinned first, and the new order is persisted to the queue
  // table through the library window's DB handler. That is what round 77
  // asked for: the Queue view in every window shows exactly what will play
  // next — no hidden deck, no per-press dice. Playback walks the array
  // straight, so nothing repeats within a pass and Previous is the real
  // history. Repeat-All reshuffles at each pass boundary (again current-
  // first, so the track that closed a pass never opens the next one).
  // Toggling shuffle OFF simply keeps the current (already random) order.
  function shuffleInPlace(a: number[]) {
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const t = a[i]; a[i] = a[j]; a[j] = t;
    }
  }
  function applyShuffleToQueue() {
    const n = queue.length;
    if (n < 2) return;
    const cur = Math.max(0, Math.min(currentIndex, n - 1));
    const rest: number[] = [];
    for (let i = 0; i < n; i++) if (i !== cur) rest.push(i);
    shuffleInPlace(rest);
    queue = [cur, ...rest].map(i => queue[i]);
    currentIndex = 0;
    (window as any).__LUMI_QUEUE__ = queue;
    // Propose the physical order; the main window's library.ts rewrites the
    // queue table and broadcasts melo:queue-changed so every view refreshes.
    try { busEmit("melo:queue-shuffled", { order: queue.map(t => String(t.id)) }); } catch {}
  }

  // ─── Round 76 (2): listen-threshold play counting ────────────────────
  // A play is no longer booked at track start. The player keeps a session
  // for the current track counting WALL-CLOCK TIME SPENT UNPAUSED; the
  // track counts once that reaches min(30s, half its duration) — the
  // Spotify rule (short tracks need only their second half; unknown
  // lengths fall back to 30s). Pauses stop the meter, SEEKING doesn't add
  // anything, so scrubbing to the end can no longer farm plays, and
  // skipping after 3 seconds writes NOTHING. The count is evaluated at
  // boundaries only (next track loads, 'ended', pagehide/quit) — never on
  // a timer — and fires once per pass (repeat-one loops: once per loop).
  // last_played_at still stamps at track start via a separate command.
  type PlaySession = { id: string; durMs: number; listenedMs: number; loggedMs: number; resumeAt: number; counted: boolean };
  let playSession: PlaySession | null = null;
  function newSession(t: Track): PlaySession {
    const d = Number(t.duration);
    return { id: t.id, durMs: d > 0 ? d * 1000 : 0, listenedMs: 0, loggedMs: 0, resumeAt: audio.paused ? 0 : Date.now(), counted: false };
  }
  function beginPlaySession(t: Track) {
    evaluatePlaySession(); // settle the outgoing track first
    playSession = newSession(t);
  }
  function accumulateSession() {
    const s = playSession;
    if (s && s.resumeAt) { s.listenedMs += Date.now() - s.resumeAt; s.resumeAt = 0; }
  }
  function resumeSession() {
    const s = playSession;
    if (s && !s.resumeAt && audio && !audio.paused) s.resumeAt = Date.now();
  }
  // Round 116: the same wall-clock meter feeds the listening statistics. The
  // not-yet-reported part of the meter is handed to the library at the same
  // boundaries (track change, ended, pause, pagehide) — no timer, no
  // per-timeupdate work. Segments under a second are dropped.
  function flushListen(s: PlaySession | null, counted = false) {
    if (!s || !s.id) return;
    const deltaMs = s.listenedMs - s.loggedMs;
    // The row that earns the play is always written (>= 1 s) so the count is never lost.
    if (deltaMs < 1000 && !counted) return;
    s.loggedMs = s.listenedMs;
    busEmit("melo:listened", { trackId: s.id, startedAt: Date.now() - deltaMs, seconds: Math.max(1, deltaMs / 1000), counted });
  }
  function evaluatePlaySession() {
    const s = playSession;
    if (!s) return;
    if (audio && !audio.paused) accumulateSession();
    // Decide the play FIRST: the listen row written below carries the "counted" flag.
    let justCounted = false;
    if (!s.counted && s.id) {
      const threshold = s.durMs > 0 ? Math.min(30000, s.durMs / 2) : 30000;
      if (s.listenedMs >= threshold) {
        s.counted = true;
        justCounted = true;
      }
    }
    flushListen(s, justCounted);
    if (justCounted) busEmit("melo:play-counted", { trackId: s.id });
  }
  // Quit, reload and OS-suspend all flush through pagehide, so a track
  // that had already earned its count is never lost by closing the app.
  window.addEventListener("pagehide", () => evaluatePlaySession());

  function computeNextIndex(): number | null {
    if (!queue.length) return null;
    if (repeatMode === "one") return currentIndex;
    let nxt = currentIndex + 1;
    if (nxt >= queue.length) {
      if (repeatMode !== "all") return null;
      if (isShuffle) {
        // New pass: reshuffle the REAL queue (every view follows) with the
        // just-played track pinned at position 0, then resume at position 1
        // — the track that closed a pass can never open the next one.
        applyShuffleToQueue();
        return Math.min(1, queue.length - 1);
      }
      nxt = 0;
    }
    return nxt;
  }

  (window as any).__LUMI_QUEUE__ = queue;
  (window as any).__LUMI_SET_QUEUE__ = (q: Track[]) => {
    if (q.length !== queue.length) perfNote(`queue set: ${queue.length} -> ${q.length} tracks`);
    queue = q;
    (window as any).__LUMI_QUEUE__ = q;
  };

  function formatTime(s: number) {
    if (!isFinite(s)) return "0:00";
    const m = Math.floor(s / 60);
    const sec = Math.floor(s % 60).toString().padStart(2, "0");
    return `${m}:${sec}`;
  }

  function updateSeekBackground() {
    if (!seekBar) return;
    const maxVal = parseFloat(seekBar.max) || 100;
    const curVal = parseFloat(seekBar.value) || 0;
    const pct = maxVal > 0 ? (curVal / maxVal) * 100 : 0;
    seekBar.style.setProperty("--progress", pct + "%");
  }

  function updateVolBackground() {
    if (!volBar) return;
    volBar.style.setProperty("--vol", volBar.value + "%");
  }

  function syncMuteUI() {
    if (!volIcon) return;
    volIcon.classList.toggle("muted", audio.muted);
    volIcon.title = audio.muted ? "Unmute" : "Mute";
  }

  // The Library window's mini player mirrors volume/mute (it has no audio of its own).
  function emitVolumeState() {
    busEmit("melo:volume-state", { volume: userVolumePct, muted: audio.muted });
  }

  function toggleMute(notify = true) {
    audio.muted = !audio.muted;
    if (crossfadeActive && cfIncoming) cfIncoming.muted = audio.muted;
    persistMuted(audio.muted);
    syncMuteUI();
    emitVolumeState();
    if (notify) toast(audio.muted ? "Muted" : "Unmuted");
  }

  // Files rewritten by the tag editor keep their URL, so WebView2 kept serving
  // the OLD bytes (old length, old headers): playback failed with "file may be
  // missing", or stopped when seeking, until the app restarted. A per-file
  // version in the query string (the asset protocol ignores it) forces a fresh
  // request.
  const srcVersion = new Map<string, number>();
  const bumpSrcVersion = (path: string) => { if (path) srcVersion.set(path, Date.now()); };

  async function resolveSrc(p: string): Promise<string> {
    if (!p) return "";
    if (/^(https?|data|blob):/.test(p)) return p;
    if (isTauri) {
      try {
        const { convertFileSrc } = await import("@tauri-apps/api/core");
        const url = convertFileSrc(p);
        const v = srcVersion.get(p);
        return v ? `${url}${url.includes("?") ? "&" : "?"}v=${v}` : url;
      } catch {}
    }
    return p;
  }

  // ---------------------------------------------------------------------
  // Full-resolution cover art upgrade (no disk cache)
  // ---------------------------------------------------------------------
  // The Library caches 256×256 thumbnails (fast for lists), but large
  // skin covers render them blurry. For the playing track we ALSO fetch
  // the ORIGINAL embedded artwork: Rust reads the tag bytes and returns
  // a base64 `data:` URL; nothing is written to disk. The thumb shows
  // instantly first (no blank flash). The Map below is a bounded
  // in-memory LRU (cap=200) for this session only — it dies with the
  // app.
  const FULL_ART_CACHE_CAP = 200;
  const fullArtCache = new Map<string, string>();
  function fullArtCacheGet(id: string): string | undefined {
    const hit = fullArtCache.get(id);
    if (hit !== undefined && fullArtCache.size > 1) {
      fullArtCache.delete(id);
      fullArtCache.set(id, hit);
    }
    return hit;
  }
  function fullArtCacheSet(id: string, url: string) {
    fullArtCache.delete(id);
    fullArtCache.set(id, url);
    while (fullArtCache.size > FULL_ART_CACHE_CAP) {
      const oldest = fullArtCache.keys().next().value;
      if (oldest === undefined) break;
      fullArtCache.delete(oldest);
    }
  }
  const fullArtPending = new Set<string>();

  // Artwork to read the tint from: cached full art (a data: URL, always
  // readable) before the thumbnail (can be an asset URL the canvas refuses to
  // read) — and null while neither exists yet; upgradeCoverToFull re-applies
  // the tint when the full art arrives.
  function themeCoverSrc(t: Track | undefined | null): string | null {
    if (!t) return null;
    return (t.id && fullArtCacheGet(t.id)) || t.cover || null;
  }

  async function upgradeCoverToFull(t: Track) {
    if (!isTauri || !t || !t.id || !coverImg) return;
    const cached = fullArtCacheGet(t.id);
    if (cached) {
      if (coverImg.getAttribute("src") !== cached) coverImg.src = cached;
      // Always (re)show: a skin switch can rebind twice, and the second pass
      // hides the <img> again when the track has no thumbnail (t.cover empty)
      // while its src already equals the cached art, so the old "only when the
      // src differs" check left it hidden until the next track change.
      coverImg.style.display = "block";
      if (coverFallback) coverFallback.style.display = "none";
      return;
    }
    if (fullArtPending.has(t.id)) return;
    fullArtPending.add(t.id);
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const dataUrl = await invoke<string | null>("get_track_artwork_full", { id: t.id });
      if (dataUrl) {
        fullArtCacheSet(t.id, dataUrl);
        // Touch the DOM only if this track is STILL current — the user may
        // have switched tracks while the fetch was in flight.
        const cur = queue[currentIndex];
        if (cur && cur.id === t.id && coverImg) {
          coverImg.src = dataUrl;
          coverImg.style.display = "block";
          if (coverFallback) coverFallback.style.display = "none";
          // The thumbnail was missing (or not readable for colour extraction),
          // so the tint could not be computed at track change: do it now from
          // the full artwork data URL.
          applyDynamicAmbientTheme(dataUrl);
        }
      }
    } catch { /* keep the 256px thumb — no functional impact */ }
    finally { fullArtPending.delete(t.id); }
  }

  // ---------------------------------------------------------------------
  // Crossfade engine
  //
  // A second <audio> element ("secondaryAudio") is created lazily. Each
  // deck gets its own GainNode in the shared Web Audio graph
  // (audio-graph.ts): both mix into the same EQ/analyser chain, so the
  // equalizer and visualizer keep working unmodified.
  //
  // The fade curve is scheduled once via native AudioParam automation
  // (setValueCurveAtTime) — the browser's audio thread runs it, not JS,
  // so an active crossfade costs no extra CPU beyond decoding the
  // second stream.
  // ---------------------------------------------------------------------

  let crossfadeActive = false;
  let cfOutgoing: HTMLAudioElement | null = null;
  let cfIncoming: HTMLAudioElement | null = null;
  let cfTargetIndex: number | null = null;
  let cfTimer: number | null = null;

  // Gapless (crossfade duration 0): the next track is preloaded on the idle deck a
  // few seconds early and started on a precise timer just before the current one
  // ends, so the transition does not wait for the "ended" event + load()/play().
  const GAPLESS_PRELOAD_S = 10;   // start preloading this long before the end
  const GAPLESS_ARM_S = 2;        // arm the precise start timer inside this window
  const GAPLESS_LEAD_S = 0.03;    // start the next deck slightly early (play() latency)
  let gaplessPrep: { nxt: number; deck: HTMLAudioElement; ready: boolean } | null = null;
  let gaplessPreparing = false;
  let gaplessTimer: number | null = null;

  function clearGapless() {
    if (gaplessTimer) { clearTimeout(gaplessTimer); gaplessTimer = null; }
    gaplessPrep = null;
    gaplessPreparing = false;
  }

  function crossfadeEnabled(): boolean {
    return localStorage.getItem("melo-pref-crossfade") === "1";
  }

  function crossfadeDurationSec(): number {
    const raw = parseInt(localStorage.getItem("melo-pref-crossfadeDuration") || "4", 10);
    if (!Number.isFinite(raw)) return 4;
    return Math.min(12, Math.max(0, raw)); // 0 = gapless (no fade, no gap)
  }

  function getSecondaryAudio(): HTMLAudioElement {
    if (!secondaryAudio) {
      secondaryAudio = new Audio();
      secondaryAudio.preload = "auto";
      secondaryAudio.crossOrigin = "anonymous";
      attachDeckListeners(secondaryAudio);
    }
    return secondaryAudio;
  }

  function otherDeck(): HTMLAudioElement {
    return audio === primaryAudio ? getSecondaryAudio() : primaryAudio;
  }

  function resetDeckGain(el: HTMLAudioElement, value: number) {
    try {
      const g = getAudioGraph(primaryAudio);
      const deck = g.getDeck(el);
      deck?.gain.gain.cancelScheduledValues(g.ctx.currentTime);
      deck?.gain.gain.setValueAtTime(value, g.ctx.currentTime);
    } catch {}
  }

  // v1.5.1 diagnostics for the rare "the next track plays silently until I
  // pause and play" report. NO behaviour change: only melo-perf.log lines.
  //  (v1.5.1: the per-track "audio start" line was dropped — it was noise once the cause was fixed)
  //  - "audio SUSPECT": written ~1.5 s after the start when something looks wrong
  //                     (suspended context, a gain/volume near 0, a flat analyser
  //                     signal while the element is advancing, or no `playing` event)
  let silentWatchToken = 0;
  function audioSnapshot(el: HTMLAudioElement): { text: string; suspect: string[] } {
    const suspect: string[] = [];
    try {
      const g = getAudioGraph(primaryAudio);
      const deck = g.getDeck(el);
      const deckGain = deck ? deck.gain.gain.value : -1;
      const master = g.gain.gain.value;
      let peak = -1;
      try {
        const buf = new Uint8Array(g.analyser.fftSize);
        g.analyser.getByteTimeDomainData(buf);
        peak = 0;
        for (let i = 0; i < buf.length; i++) peak = Math.max(peak, Math.abs(buf[i] - 128));
      } catch {}
      const target = computeTargetVolume();
      if (g.ctx.state !== "running") suspect.push(`ctx=${g.ctx.state}`);
      if (deck && deckGain < 0.05) suspect.push(`deckGain=${deckGain.toFixed(3)}`);
      if (master < 0.05) suspect.push(`master=${master.toFixed(3)}`);
      if (target > 0.02 && el.volume < 0.02 && !el.muted && !el.paused) suspect.push(`elVolume=${el.volume.toFixed(3)} target=${target.toFixed(3)}`);
      // (a flat analyser 1.5 s in is usually just a quiet intro: peak= stays in the line, but is not a suspect)
      const text = `ctx=${g.ctx.state} t=${g.ctx.currentTime.toFixed(2)} deckGain=${deckGain.toFixed(2)} master=${master.toFixed(2)} ` +
        `vol=${el.volume.toFixed(2)} target=${target.toFixed(2)} muted=${el.muted ? 1 : 0} paused=${el.paused ? 1 : 0} ` +
        `ready=${el.readyState} net=${el.networkState} pos=${(el.currentTime || 0).toFixed(2)} peak=${peak} ` +
        `fade=${fadeRAF !== null ? 1 : 0} wasFaded=${wasFadedPause ? 1 : 0} cf=${crossfadeActive ? 1 : 0} ` +
        `deck=${el === primaryAudio ? "A" : "B"}`;
      return { text, suspect };
    } catch (e) {
      return { text: "snapshot-failed " + String(e).slice(0, 80), suspect };
    }
  }
  function watchSilentStart(el: HTMLAudioElement, idx: number) {
    const token = ++silentWatchToken;
    let started = false;
    const onPlaying = () => {
      if (token !== silentWatchToken) return;
      started = true;
      window.setTimeout(() => {
        if (token !== silentWatchToken || el !== audio || el.paused) return;
        const after = audioSnapshot(el);
        if (after.suspect.length) perfNote(`audio SUSPECT idx=${idx} [${after.suspect.join(", ")}] ${after.text}`);
      }, 1500);
    };
    el.addEventListener("playing", onPlaying, { once: true });
    window.setTimeout(() => {
      if (token !== silentWatchToken || started || el !== audio || el.paused) return;
      perfNote(`audio SUSPECT idx=${idx} [no-playing-event-after-4s] ${audioSnapshot(el).text}`);
    }, 4000);
  }

  function cancelCrossfade() {
    clearGapless();
    if (cfTimer) {
      clearTimeout(cfTimer);
      cfTimer = null;
    }
    if (!crossfadeActive) {
      cfOutgoing = null;
      cfIncoming = null;
      cfTargetIndex = null;
      return;
    }
    crossfadeActive = false;
    if (cfIncoming) {
      resetDeckGain(cfIncoming, 0);
      try {
        cfIncoming.pause();
        cfIncoming.currentTime = 0;
      } catch {}
    }
    if (cfOutgoing) resetDeckGain(cfOutgoing, 1);
    cfOutgoing = null;
    cfIncoming = null;
    cfTargetIndex = null;
  }

  function computeVolumeFor(t: Track | null | undefined): number {
    if (!volBar) return 1;
    const baseVol = parseInt(volBar.value, 10) / 100;
    const replayGainEnabled = localStorage.getItem("melo-pref-replayGainGlobal") !== "0";
    const gainDb = replayGainEnabled ? t?.replayGain ?? 0 : 0;
    const linear = Math.pow(10, gainDb / 20);
    return Math.min(1, Math.max(0, baseVol * linear));
  }
  function computeTargetVolume(): number {
    return computeVolumeFor(queue[currentIndex]);
  }

  function maybeStartCrossfade() {
    if (crossfadeActive || !crossfadeEnabled()) return;
    if (repeatMode === "one") return; // don't crossfade a track into itself
    if (queue.length <= 1) return;
    const dur = audio.duration;
    if (!isFinite(dur) || dur <= 0) return;
    const nxt = computeNextIndex();
    if (nxt === null) return;
    const remaining = dur - audio.currentTime;
    if (remaining <= 0) return;
    if (crossfadeDurationSec() === 0) { handleGapless(nxt, remaining); return; }
    // Never fade for longer than ~90% of the track, so very short tracks
    // still get a (shorter) sensible crossfade instead of a jarring one.
    const effectiveDur = Math.min(crossfadeDurationSec(), Math.max(1, dur * 0.9));
    if (remaining > effectiveDur) return;
    // Clamp to what's actually left to play: a manual seek into the last
    // seconds (with a longer crossfade configured) would otherwise schedule
    // the full fade, and the outgoing deck would go silent before the UI
    // switches to the next track.
    const startDur = Math.max(0.15, Math.min(effectiveDur, remaining));
    startCrossfade(nxt, startDur);
  }

  async function prepareGapless(nxt: number) {
    const nextTrack = queue[nxt];
    if (!nextTrack || gaplessPreparing) return;
    gaplessPreparing = true;
    const deck = otherDeck();
    try {
      deck.pause();
      const src = await resolveSrc(nextTrack.path);
      // Dropped (skip / seek / queue change) while resolving: don't resurrect it.
      if (!gaplessPreparing || crossfadeActive) return;
      const prep = { nxt, deck, ready: false };
      gaplessPrep = prep;
      deck.volume = computeVolumeFor(nextTrack);
      deck.muted = audio.muted;
      deck.addEventListener("canplay", () => { if (gaplessPrep === prep) prep.ready = true; }, { once: true });
      deck.addEventListener("error", () => { logPlaybackError(deck, "gapless preload"); if (gaplessPrep === prep) gaplessPrep = null; }, { once: true });
      deck.src = src;
      deck.load();
    } catch {
      gaplessPrep = null;
    } finally {
      gaplessPreparing = false;
    }
  }

  function handleGapless(nxt: number, remaining: number) {
    if (gaplessTimer) { clearTimeout(gaplessTimer); gaplessTimer = null; }
    if (remaining > GAPLESS_PRELOAD_S) { if (gaplessPrep) clearGapless(); return; }
    if (gaplessPrep && gaplessPrep.nxt !== nxt) clearGapless(); // queue / shuffle changed
    if (!gaplessPrep) { void prepareGapless(nxt); return; }
    // Not ready (or too early to arm): the next timeupdate re-checks.
    if (!gaplessPrep.ready || remaining > GAPLESS_ARM_S) return;
    gaplessTimer = window.setTimeout(() => { gaplessTimer = null; void startGapless(); },
      Math.max(0, (remaining - GAPLESS_LEAD_S) * 1000));
  }

  async function startGapless() {
    const prep = gaplessPrep;
    if (!prep || !prep.ready || crossfadeActive || audio.paused) return;
    if (computeNextIndex() !== prep.nxt) { clearGapless(); return; }
    const outgoing = audio;
    const incoming = prep.deck;
    const nextTrack = queue[prep.nxt];
    const graph = getAudioGraph(primaryAudio);
    const deckIn = graph.getDeck(incoming);
    if (!nextTrack || !deckIn) { clearGapless(); return; }
    gaplessPrep = null;
    crossfadeActive = true;
    cfOutgoing = outgoing;
    cfIncoming = incoming;
    cfTargetIndex = prep.nxt;
    incoming.addEventListener("error", () => {
      if (cfIncoming !== incoming) return;
      logPlaybackError(incoming, "gapless start");
      const n = prep.nxt;
      cancelCrossfade();
      loadTrack(n, true);
    }, { once: true });
    deckIn.gain.gain.cancelScheduledValues(graph.ctx.currentTime);
    deckIn.gain.gain.setValueAtTime(1, graph.ctx.currentTime);
    const left = Math.max(0, (outgoing.duration || 0) - outgoing.currentTime);
    try {
      await incoming.play();
    } catch {
      cancelCrossfade();
      return;
    }
    if (cfIncoming !== incoming || !crossfadeActive) return;
    // The outgoing deck just plays its last few ms; hand over when it ends.
    cfTimer = window.setTimeout(() => finishCrossfade(), Math.round(left * 1000) + 20);
  }

  async function startCrossfade(nxt: number, dur: number) {
    const nextTrack = queue[nxt];
    if (!nextTrack) return;
    crossfadeActive = true;
    const outgoing = audio;
    const incoming = otherDeck();
    cfOutgoing = outgoing;
    cfIncoming = incoming;
    cfTargetIndex = nxt;

    try {
      incoming.pause();
      incoming.src = await resolveSrc(nextTrack.path);
      incoming.load();
    } catch {
      cancelCrossfade();
      return;
    }
    // If cancelCrossfade() ran while we were awaiting resolveSrc (e.g. the
    // user hit Next), don't resurrect a stale transition.
    if (cfIncoming !== incoming || !crossfadeActive) return;

    const onError = () => {
      incoming.removeEventListener("error", onError);
      if (cfIncoming !== incoming) return;
      // The incoming track is unreadable. Cancel the fade and load it
      // through the NORMAL path on the active deck — its error handler
      // reports and auto-skips, exactly like a non-crossfaded broken track.
      cancelCrossfade();
      loadTrack(nxt, true);
    };
    incoming.addEventListener("error", onError, { once: true });

    const graph = getAudioGraph(primaryAudio);
    const deckOut = graph.getDeck(outgoing);
    const deckIn = graph.getDeck(incoming);
    if (!deckOut || !deckIn) {
      cancelCrossfade();
      return;
    }

    incoming.volume = computeVolumeFor(nextTrack);
    incoming.muted = outgoing.muted;

    try {
      await graph.resume();
    } catch {}
    try {
      await incoming.play();
    } catch {
      cancelCrossfade();
      return;
    }
    if (cfIncoming !== incoming || !crossfadeActive) return;

    const ctx = graph.ctx;
    const now = ctx.currentTime;
    // Equal-power curve: perceived loudness stays roughly constant through
    // the transition instead of dipping in the middle (as a plain linear
    // fade would).
    const steps = 40;
    const curveIn = new Float32Array(steps + 1);
    const curveOut = new Float32Array(steps + 1);
    for (let i = 0; i <= steps; i++) {
      const x = i / steps;
      curveIn[i] = Math.sin((x * Math.PI) / 2);
      curveOut[i] = Math.cos((x * Math.PI) / 2);
    }
    deckIn.gain.gain.cancelScheduledValues(now);
    deckIn.gain.gain.setValueCurveAtTime(curveIn, now, dur);
    deckOut.gain.gain.cancelScheduledValues(now);
    deckOut.gain.gain.setValueCurveAtTime(curveOut, now, dur);

    cfTimer = window.setTimeout(() => finishCrossfade(), Math.round(dur * 1000));
  }

  function finishCrossfade() {
    cfTimer = null;
    if (!crossfadeActive || !cfOutgoing || !cfIncoming || cfTargetIndex === null) {
      crossfadeActive = false;
      return;
    }
    const outgoing = cfOutgoing;
    const incoming = cfIncoming;
    const nxt = cfTargetIndex;
    crossfadeActive = false;
    cfOutgoing = null;
    cfIncoming = null;
    cfTargetIndex = null;

    try {
      outgoing.pause();
      outgoing.currentTime = 0;
    } catch {}
    resetDeckGain(outgoing, 1);
    resetDeckGain(incoming, 1);

    evaluatePlaySession(); // the crossfaded-out track settles here
    audio = incoming;
    currentIndex = nxt;
    applyTrackMetadata(queue[nxt], { resetProgress: false });
    // The incoming deck was already playing during the fade — start its
    // session now; the pre-fade overlap is not charged to it.
    if (queue[nxt]) playSession = newSession(queue[nxt]);
  }

  function visibleTrackSpecs(t: Track): string {
    const specs = (t.specs || "").trim();
    const codec = (t.codec || "").trim();
    if (!specs || !codec || specs.slice(0, codec.length).toLowerCase() !== codec.toLowerCase()) return specs;
    // Older database rows stored the codec in specs as well. Strip only a
    // leading codec plus its separator; unrelated values such as "Local File"
    // remain untouched.
    return specs.slice(codec.length).replace(/^\s*(?:[·•-]\s*)?/, "").trim();
  }

  function applyTrackMetadata(t: Track, opts: { resetProgress: boolean }) {
    if (!trackTitle) bindDOM();

    if (trackTitle) trackTitle.textContent = t.title || "Unknown Title";
    if (trackArtist) trackArtist.textContent = t.artist || "Unknown Artist";
    if (trackAlbum) trackAlbum.textContent = t.album || "";
    if (trackCodec) trackCodec.textContent = t.codec || "AUDIO";
    if (trackSpecs) trackSpecs.textContent = visibleTrackSpecs(t);

    if (t.cover && coverImg) {
      coverImg.src = t.cover;
      coverImg.style.display = "block";
      if (coverFallback) coverFallback.style.display = "none";
    } else {
      if (coverImg) coverImg.style.display = "none";
      if (coverFallback) coverFallback.style.display = "grid";
    }
    // Show the thumb instantly, then swap in the original full-resolution
    // artwork for skins that render the cover larger than 256px.
    upgradeCoverToFull(t);

    if (seekBar) {
      seekBar.max = String(t.duration || 240);
      if (opts.resetProgress) seekBar.value = "0";
      else seekBar.value = String(Math.floor(audio.currentTime || 0));
      updateSeekBackground();
    }
    if (durTime) durTime.textContent = formatTime(t.duration);
    if (curTime) curTime.textContent = opts.resetProgress ? "0:00" : formatTime(audio.currentTime || 0);

    applyReplayGain();
    applyDynamicAmbientTheme(themeCoverSrc(t));

    document.querySelectorAll(".track-row").forEach((el, i) => {
      el.classList.toggle("active", queue[i]?.id === t.id);
    });

    if ("mediaSession" in navigator) {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: t.title,
        artist: t.artist,
        album: t.album,
        artwork: t.cover ? [{ src: t.cover, sizes: "512x512", type: "image/jpeg" }] : [],
      });
      navigator.mediaSession.setActionHandler("play", () => { releaseControlFocus(); play(); });
      navigator.mediaSession.setActionHandler("pause", () => { releaseControlFocus(); pause(); });
      navigator.mediaSession.setActionHandler("previoustrack", () => { releaseControlFocus(); prev(); });
      navigator.mediaSession.setActionHandler("nexttrack", () => { releaseControlFocus(); next(); });
      navigator.mediaSession.setActionHandler("seekto", (details) => {
        if (details.seekTime) audio.currentTime = details.seekTime;
      });
    }

    // Keep a small durable snapshot as a race-free fallback for a Lyrics
    // window created after this event. Cover art is omitted to avoid filling
    // localStorage with a large data URL.
    try {
      const { cover: _cover, ...trackSnapshot } = t as any;
      localStorage.setItem("melo-current-track", JSON.stringify(trackSnapshot));
    } catch {}
    // Explicit `bubbles: false` — see bus.ts. `lumi:trackChange` is a legacy
    // alias for `melo:track-changed`; only the lyric-line module listens
    // (window-level), so bubbling would not help and could hit
    // document-level handlers outside our namespace.
    window.dispatchEvent(new CustomEvent("lumi:trackChange", { detail: t, bubbles: false }));
    busEmit("melo:track-changed", t);
    busEmit("melo:playback-state", { track: t, currentTime: audio.currentTime || 0, paused: audio.paused });
  }

  async function loadTrack(idx: number, autoplay = true, seekTo?: number) {
    if (!queue.length) return;
    cancelCrossfade();
    if (idx < 0) idx = queue.length - 1;
    if (idx >= queue.length) idx = 0;
    currentIndex = idx;
    const t = queue[idx];
    if (!t) return;
    beginPlaySession(t); // settles the outgoing track's count, too

    if (!trackTitle) bindDOM();

    resetDeckGain(audio, 1);
    audio.src = await resolveSrc(t.path);
    audio.load();
    if (autoplay) watchSilentStart(audio, idx);
    if (seekTo && seekTo > 0) {
      const onMeta = () => {
        audio.removeEventListener("loadedmetadata", onMeta);
        try { audio.currentTime = seekTo; } catch {}
      };
      audio.addEventListener("loadedmetadata", onMeta);
    }

    applyTrackMetadata(t, { resetProgress: true });

    if (autoplay) {
      play();
    } else {
      // loadTrack() with autoplay=false (e.g. resume-on-reopen off) cues the
      // track paused, so the transport icons must reflect that (Play visible,
      // Pause hidden) instead of keeping their last state.
      if (iconPlay) iconPlay.style.display = "block";
      if (iconPause) iconPause.style.display = "none";
      if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "paused";
    }
  }

  let pendingPlay = false;
  async function onUnlocked() {
    try { await getAudioGraph(primaryAudio).resume(); } catch {}
    if (!pendingPlay) return;
    pendingPlay = false;
    audio.play().then(() => {
      if (iconPlay) iconPlay.style.display = "none";
      if (iconPause) iconPause.style.display = "block";
    }).catch(() => {});
  }

  window.addEventListener("pointerdown", onUnlocked);
  window.addEventListener("keydown", onUnlocked);
  busOn("melo:pref-changed", (p: any) => {
    if (p && p.key === "replayGainGlobal") applyReplayGain();
    if (p && p.key === "showStopBtn") syncStopButtonVisibility(!!p.value);
    if (p && p.key === "crossfade" && !p.value) cancelCrossfade();
    // Dynamic theme toggled from any Settings window: apply it from the
    // current track's artwork. applyDynamicAmbientTheme re-reads the stored
    // preference itself and clears the tint when off.
    if (p && p.key === "dynamicTheme") {
      applyDynamicAmbientTheme(queue[currentIndex] ? themeCoverSrc(queue[currentIndex]) : null);
    }
  });

  // Secondary windows can be opened at any time. Reply with the current
  // track and playback position instead of requiring them to be open when
  // the original track-changed event fires.
  const emitModeState = () => {
    savePlayModes(isShuffle, repeatMode);
    busEmit("melo:mode-state", { shuffle: isShuffle, repeat: repeatMode });
  };
  busOn("melo:request-playback-state", () => {
    emitModeState();
    const track = queue[currentIndex] || null;
    busEmit("melo:playback-state", { track, currentTime: audio.currentTime || 0, paused: audio.paused });
    emitVolumeState();
  });
  // Volume set from the Library mini player (0–100). Same path as the slider.
  busOn("melo:set-volume", (pct: any) => {
    const v = Math.max(0, Math.min(100, Math.round(Number(pct))));
    if (!Number.isFinite(v)) return;
    userVolumePct = v;
    if (volBar) {
      volBar.value = String(v);
      updateVolBackground();
      if (volPct) volPct.textContent = volBar.value + "%";
    }
    applyReplayGain();
    persistVolume();
    emitVolumeState();
  });
  busOn("melo:seek-playback", (seconds: any) => {
    const value = Number(seconds);
    if (Number.isFinite(value) && value >= 0) audio.currentTime = value;
  });

  let fadeRAF: number | null = null;
  let wasFadedPause = false;
  const FADE_MS = 500; // 0.5s fade-out on pause / fade-in on resume
  // v1.5.1 fix ("the next track plays silently until I pause and play"): the old
  // step() compared the rAF frame timestamp with a performance.now() taken a moment
  // later. When the frame started BEFORE t0 the progress was slightly negative, so a
  // fade-in from 0 set a volume of e.g. -0.0006 — HTMLMediaElement.volume throws on
  // that, the loop died, and the volume stayed at 0 for the rest of the track.
  // Now: the clock is read inside the step, progress and volume are clamped, a throw
  // can never stop the fade, and a timer finishes it even if no frame is delivered.
  let fadeToken = 0;
  function fadeVolumeTo(target: number, ms: number, onDone?: () => void) {
    if (fadeRAF) cancelAnimationFrame(fadeRAF);
    const token = ++fadeToken;
    const el = audio;
    const start = el.volume;
    const t0 = performance.now();
    const setVol = (v: number) => { try { el.volume = Math.min(1, Math.max(0, v)); } catch {} };
    let finished = false;
    const finish = () => {
      if (finished || token !== fadeToken) return;
      finished = true;
      fadeRAF = null;
      setVol(target);
      try { onDone?.(); } catch {}
    };
    const step = () => {
      if (finished || token !== fadeToken) return;
      const p = Math.min(1, Math.max(0, (performance.now() - t0) / ms));
      if (p >= 1) { finish(); return; }
      setVol(start + (target - start) * p);
      fadeRAF = requestAnimationFrame(step);
    };
    fadeRAF = requestAnimationFrame(step);
    // rAF is paused for a minimized / hidden window: finish the fade anyway.
    window.setTimeout(finish, ms + 250);
  }

  async function play() {
    try { await getAudioGraph(primaryAudio).resume(); } catch {}
    const fadeOn = localStorage.getItem("melo-pref-fadePause") !== "0";
    const target = computeTargetVolume();
    if (fadeOn && wasFadedPause) audio.volume = 0;
    audio.play().then(() => {
      pendingPlay = false;
      if (iconPlay) iconPlay.style.display = "none";
      if (iconPause) iconPause.style.display = "block";
      if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "playing";
      if (fadeOn && wasFadedPause) { wasFadedPause = false; fadeVolumeTo(target, FADE_MS); }
      else audio.volume = target;
    }).catch((err: any) => {
      // Only an autoplay-policy block ("NotAllowedError") is fixed by
      // clicking — the one case this toast is honest for. A load failure
      // (missing/moved file, asset-protocol refusal) rejects differently AND
      // fires the element's `error` event, which reports and auto-skips; a
      // click hint there would be misleading.
      if (err?.name === "NotAllowedError" && !pendingPlay) {
        pendingPlay = true;
        toast("Click once inside player to begin audio playback");
      }
      // Nothing started — the icons must show the PAUSED reality (Play), not
      // the markup's default Pause icon.
      if (iconPlay) iconPlay.style.display = "block";
      if (iconPause) iconPause.style.display = "none";
      if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "paused";
    });
  }

  function pause() {
    cancelCrossfade();
    const fadeOn = localStorage.getItem("melo-pref-fadePause") !== "0";
    if (fadeOn && !audio.paused) {
      wasFadedPause = true;
      fadeVolumeTo(0, FADE_MS, () => audio.pause());
    } else {
      wasFadedPause = false;
      audio.pause();
    }
    if (iconPlay) iconPlay.style.display = "block";
    if (iconPause) iconPause.style.display = "none";
    if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "paused";
    const t = queue[currentIndex];
    if (t) {
      try { localStorage.setItem("melo-resume-state", JSON.stringify({ trackId: t.id, position: audio.currentTime })); } catch {}
    }
  }

  function togglePlay() {
    if (audio.paused) play();
    else pause();
  }

  function stop() {
    cancelCrossfade();
    audio.pause();
    try { audio.currentTime = 0; } catch {}
    if (iconPlay) iconPlay.style.display = "block";
    if (iconPause) iconPause.style.display = "none";
    if (seekBar) {
      seekBar.value = "0";
      updateSeekBackground();
    }
    if (curTime) curTime.textContent = "0:00";
    if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "paused";
  }

  // Round 130: "a track that isn't in the queue starts playing" — records, at every natural
  // track end, what the player is about to do and whether its in-memory queue still equals the
  // queue the views show (the database). Only mismatches and tiny queues are written.
  function logAdvance() {
    try {
      // NOT computeNextIndex(): it reshuffles the queue at the end of a shuffled pass.
      const len = queue.length, idx = currentIndex;
      const nxt = repeatMode === "one" ? idx : idx + 1 < len ? idx + 1 : repeatMode === "all" ? 0 : null;
      const mode = `repeat=${repeatMode} shuffle=${isShuffle}`;
      void dbQueueTotal().then(db => {
        const mismatch = db !== null && db !== len;
        if (mismatch || len <= 3) {
          const t: any = nxt != null ? queue[nxt] : null;
          perfNote(`${mismatch ? "QUEUE MISMATCH " : ""}track ended: index=${idx}/${len} dbQueue=${db ?? "?"} ${mode} next=${nxt ?? "none"}${t ? ` (${String(t.path || t.id).slice(0, 160)})` : ""}`);
        }
      });
    } catch { /* diagnostics only */ }
  }

  function next() {
    if (!queue.length) return;
    cancelCrossfade();
    if (repeatMode === "one") {
      audio.currentTime = 0;
      play();
      return;
    }
    const nxt = computeNextIndex();
    // Next on the LAST track with repeat OFF is a no-op: the current track
    // keeps playing — no pause, no toast.
    if (nxt === null) return;
    loadTrack(nxt);
  }

  function prev() {
    if (!queue.length) return;
    cancelCrossfade();
    // Smart Previous (default ON): if the track has played a while, the
    // first press restarts it; press again to move to the previous track.
    // OFF: Previous always goes straight to the previous track.
    const smartPrev = localStorage.getItem("melo-pref-smartPrev") !== "0";
    if (smartPrev && audio.currentTime > 3) {
      audio.currentTime = 0;
      return;
    }
    // Round 77: with shuffle the array itself carries the pass order, so
    // the plain index walk IS the history — the old deck special case is
    // gone (and stays correct across window/queue reloads).
    let prv = currentIndex - 1;
    if (prv < 0) {
      if (repeatMode === "all") prv = queue.length - 1;
      else prv = 0;
    }
    loadTrack(prv);
  }

  function applyReplayGain() {
    if (!queue[currentIndex] || !volBar) return;
    audio.volume = computeTargetVolume();
    if (crossfadeActive && cfIncoming && cfTargetIndex !== null) {
      const nextTrack = queue[cfTargetIndex];
      if (nextTrack) cfIncoming.volume = computeVolumeFor(nextTrack);
    }
  }

  function syncStopButtonVisibility(enabled = localStorage.getItem("melo-pref-showStopBtn") === "1") {
    const stop = findHook<HTMLButtonElement>("btnStop", "stop");
    if (!stop) return;
    if (enabled) {
      // Let the skin's OWN CSS take over: Melo button styles center icons with
      // display:grid + place-items:center. Forcing inline-flex !important
      // overrode that (place-items is a grid property) and misaligned the
      // stop icon.
      stop.style.removeProperty("display");
    } else {
      stop.style.setProperty("display", "none", "important");
    }
  }

  // The transport icons must always mirror the audio element, never a
  // stale markup default: skins ship the PAUSE icon visible, so a cold
  // start that never reaches loadTrack() would sit on Pause with nothing
  // playing.
  function syncTransportIcons() {
    const playing = !audio.paused;
    if (iconPlay) iconPlay.style.display = playing ? "none" : "block";
    if (iconPause) iconPause.style.display = playing ? "block" : "none";
    if ("mediaSession" in navigator) navigator.mediaSession.playbackState = playing ? "playing" : "paused";
  }

  function bindDOM() {
    btnPlay = findHook<HTMLButtonElement>("btnPlay", "play")!;
    iconPlay = findHook<HTMLElement>("iconPlay", "play-icon")!;
    iconPause = findHook<HTMLElement>("iconPause", "pause-icon")!;
    syncTransportIcons();
    btnPrev = findHook<HTMLButtonElement>("btnPrev", "prev")!;
    btnNext = findHook<HTMLButtonElement>("btnNext", "next")!;
    btnShuffle = findHook<HTMLButtonElement>("btnShuffle", "shuffle")!;
    btnRepeat = findHook<HTMLButtonElement>("btnRepeat", "repeat")!;
    // Restored modes show on the buttons straight away (also after a skin swap).
    if (btnShuffle) btnShuffle.classList.toggle("active", isShuffle);
    if (btnRepeat) {
      btnRepeat.classList.toggle("active", repeatMode !== "off");
      if (repeatMode !== "off") btnRepeat.title = repeatMode === "all" ? "Repeat all" : "Repeat one";
    }
    btnStop = findHook<HTMLButtonElement>("btnStop", "stop");
    syncStopButtonVisibility();
    seekBar = findHook<HTMLInputElement>("seekBar", "seek")!;
    volBar = findHook<HTMLInputElement>("volBar", "volume")!;
    curTime = findHook<HTMLElement>("curTime", "current-time")!;
    durTime = findHook<HTMLElement>("durTime", "duration")!;
    volPct = findHook<HTMLElement>("volPct", "volume-pct")!;
    volIcon = findHook<HTMLElement>("volIcon", "volume-icon")!;
    if (volIcon) volIcon.onclick = () => toggleMute();
    syncMuteUI();
    trackTitle = findHook<HTMLElement>("trackTitle", "title")!;
    trackArtist = findHook<HTMLElement>("trackArtist", "artist")!;
    trackAlbum = findHook<HTMLElement>("trackAlbum", "album")!;
    trackCodec = findHook<HTMLElement>("trackCodec", "codec")!;
    trackSpecs = findHook<HTMLElement>("trackSpecs", "specs")!;
    coverImg = findHook<HTMLImageElement>("coverImg", "cover")!;
    coverFallback = findHook<HTMLElement>("coverFallback", "cover-fallback")!;

    if (btnPlay) btnPlay.onclick = togglePlay;
    if (btnStop) btnStop.onclick = stop;
    if (btnPrev) btnPrev.onclick = prev;
    if (btnNext) btnNext.onclick = next;

    if (btnShuffle) {
      btnShuffle.onclick = () => {
        isShuffle = !isShuffle;
        btnShuffle.classList.toggle("active", isShuffle);
        // ON: shuffle the real queue now, current track pinned first (the
        // next press lands on the track after it). OFF: keep the order that
        // is on screen — playback simply continues through it sequentially.
        if (isShuffle) applyShuffleToQueue();
        toast(isShuffle ? "Shuffle on" : "Shuffle off");
        emitModeState();
      };
    }

    if (btnRepeat) {
      btnRepeat.onclick = () => {
        repeatMode = repeatMode === "off" ? "all" : repeatMode === "all" ? "one" : "off";
        btnRepeat.classList.toggle("active", repeatMode !== "off");
        const labels: Record<RepeatMode, string> = { off: "Repeat off", all: "Repeat all", one: "Repeat one" };
        toast(labels[repeatMode]);
        btnRepeat.title = labels[repeatMode];
        emitModeState();
      };
    }

    if (seekBar) {
      seekBar.oninput = () => {
        isSeeking = true;
        if (curTime) curTime.textContent = formatTime(parseFloat(seekBar.value));
        updateSeekBackground();
      };
      seekBar.onchange = () => {
        cancelCrossfade();
        audio.currentTime = parseFloat(seekBar.value);
        isSeeking = false;
      };
    }

    if (volBar) {
      volBar.oninput = () => {
        userVolumePct = parseInt(volBar.value, 10) || 0;
        updateVolBackground();
        if (volPct) volPct.textContent = volBar.value + "%";
        applyReplayGain();
        persistVolume();
        emitVolumeState();
      };
    }

    updateSeekBackground();
    updateVolBackground();

    // A skin swap replaces every control node with template placeholders
    // (including the volume bar's "60"). Restore the slider from the
    // user-volume tracker (NOT audio.volume, which can be 0 mid-fade); on
    // first bind the tracker comes from localStorage, which is what makes
    // volume survive a restart.
    if (volBar) {
      volBar.value = String(userVolumePct);
      if (volPct) volPct.textContent = volBar.value + "%";
      updateVolBackground();
      // Push the restored level onto the live deck too, unless a fade is
      // currently animating audio.volume (pause fade / crossfade).
      if (fadeRAF === null && !crossfadeActive) audio.volume = computeTargetVolume();
    }

    if (queue[currentIndex]) {
      const t = queue[currentIndex];
      if (trackTitle) trackTitle.textContent = t.title || "Unknown Title";
      if (trackArtist) trackArtist.textContent = t.artist || "Unknown Artist";
      if (trackAlbum) trackAlbum.textContent = t.album || "";
      if (trackCodec) trackCodec.textContent = t.codec || "AUDIO";
      if (trackSpecs) trackSpecs.textContent = visibleTrackSpecs(t);
      if (t.cover && coverImg) {
        coverImg.src = t.cover;
        coverImg.style.display = "block";
        if (coverFallback) coverFallback.style.display = "none";
      } else {
        if (coverImg) coverImg.style.display = "none";
        if (coverFallback) coverFallback.style.display = "grid";
      }
      // A skin swap recreated the <img> — restore full-res art from cache
      // (or fetch it) if this track already had it.
      upgradeCoverToFull(t);

      // Re-sync the full transport UI from live playback state: a skin swap
      // replaces every control node, so the seek bar / time labels would keep
      // template placeholders while a track is playing.
      if (seekBar) {
        const dur = Math.floor(audio.duration || t.duration || 240);
        seekBar.max = String(dur);
        seekBar.value = String(Math.floor(audio.currentTime || 0));
        updateSeekBackground();
      }
      if (durTime) durTime.textContent = formatTime(audio.duration || t.duration);
      if (curTime) curTime.textContent = formatTime(audio.currentTime || 0);
      if (volBar && volPct) {
        volPct.textContent = volBar.value + "%";
        updateVolBackground();
      }
      if (iconPlay && iconPause) {
        const playing = !audio.paused;
        iconPlay.style.display = playing ? "none" : "block";
        iconPause.style.display = playing ? "block" : "none";
      }
      if (btnShuffle) btnShuffle.classList.toggle("active", isShuffle);
      if (btnRepeat) {
        btnRepeat.classList.toggle("active", repeatMode !== "off");
        if (repeatMode !== "off") btnRepeat.title = repeatMode === "all" ? "Repeat all" : "Repeat one";
      }
    }
  }

  bindDOM();

  // Windows taskbar thumbnail buttons (src/taskbar.ts) act like the player's own buttons.
  busOn("melo:taskbar-command", (cmd: unknown) => {
    if (cmd === "prev") prev();
    else if (cmd === "next") next();
    else if (cmd === "toggle") togglePlay();
  });

  // Mouse wheel over the main player adjusts volume without requiring the
  // pointer to be directly over the slider.
  document.addEventListener("wheel", event => {
    const target = event.target as HTMLElement | null;
    if (!target?.closest("#playerCard") || !volBar) return;
    // Let the embedded playlist / lyrics panel scroll instead of changing volume.
    if (target.closest(".embedded-playlist, .embedded-lyrics, [data-melo=\"embedded-playlist\"], [data-melo=\"embedded-lyrics\"], .player-stage-panel")) return;
    event.preventDefault();
    // Over the seek bar (or its waveform) the wheel scrubs time instead:
    // ~5 s per mouse notch (proportional, so a trackpad is smooth); up = forward.
    if (target.closest('#seekBar, [data-melo="seek"], [data-melo="waveform"], .seek-wrap')) {
      const dur = audio.duration;
      if (!Number.isFinite(dur) || dur <= 0) return;
      const delta = Math.max(-15, Math.min(15, -event.deltaY / 20));
      cancelCrossfade();
      const to = Math.max(0, Math.min(dur - 0.25, (audio.currentTime || 0) + delta));
      try { audio.currentTime = to; } catch {}
      return;
    }
    const step = event.deltaY < 0 ? 5 : -5;
    volBar.value = String(Math.max(0, Math.min(100, Number(volBar.value) + step)));
    volBar.dispatchEvent(new Event("input"));
  }, { passive: false });

  // -------------------------------------------------------------------
  // Broken-track handling: a load/decode failure is reported and
  // skipped; the consecutive-failure counter (reset by any successful
  // start) caps the skip chain, so a queue full of dead files stops with
  // a clear message instead of looping forever. Repeat-one on a broken
  // track also ends at the cap.
  // -------------------------------------------------------------------
  let consecutiveErrors = 0;

  // Round 130: the toast is generic ("file may be missing or moved"); this records the real
  // reason in melo-perf.log: MediaError code (1 aborted, 2 network/read, 3 decode, 4 source
  // not supported/not found), the browser's message, and what the backend finds on disk.
  // v1.5.1: a missing folder used to write 2 lines (error + probe) for EVERY queued
  // track while the player skipped through them. The first failure in a folder is
  // logged in full; the rest within 30 s are only counted, and one summary line
  // is written when the window closes.
  const ERROR_BURST_MS = 30000;
  const errorBursts = new Map<string, { t0: number; suppressed: number }>();
  function errorBurstDir(path: string): string {
    const i = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
    return i > 0 ? path.slice(0, i) : path;
  }
  /** true = write this failure in full; false = it is part of a burst already being counted. */
  function claimErrorLog(path: string): boolean {
    const dir = errorBurstDir(path);
    const now = Date.now();
    const b = errorBursts.get(dir);
    if (b && now - b.t0 < ERROR_BURST_MS) { b.suppressed++; return false; }
    const nb = { t0: now, suppressed: 0 };
    errorBursts.set(dir, nb);
    window.setTimeout(() => {
      if (errorBursts.get(dir) === nb) errorBursts.delete(dir);
      if (nb.suppressed > 0) perfNote(`playback error: ${nb.suppressed} more track(s) failed in the same folder within ${ERROR_BURST_MS / 1000} s (not logged one by one): ${dir.slice(0, 200)}`);
    }, ERROR_BURST_MS + 100);
    return true;
  }
  function logPlaybackError(el: HTMLAudioElement, where: string) {
    try {
      const e = el.error;
      const t: any = queue[currentIndex];
      let src = "";
      try { src = decodeURIComponent(el.currentSrc || el.src || ""); } catch { src = el.currentSrc || el.src || ""; }
      const path = t?.path || t?.id;
      if (path && !claimErrorLog(String(path))) return;
      perfNote(`playback error (${where}) code=${e?.code ?? "?"} message="${e?.message ?? ""}" networkState=${el.networkState} readyState=${el.readyState} index=${currentIndex}/${queue.length} src=${src.slice(0, 220)}`);
      if (path) void perfProbeFile(String(path));
    } catch { /* diagnostics must never break playback */ }
  }

  // Round 135: a MediaError code 2 (read/network) on a file that IS on disk is
  // usually transient (HDD busy with scan/artwork/waveform reads). Retry the
  // same track ONCE, silently; only if it fails again does the normal
  // skip/stop logic run, and the toast then says the file could not be READ
  // (not "missing") when it exists. One retry per track, never a loop.
  let retriedTrackId: string | null = null;
  async function maybeRetryRead(el: HTMLAudioElement) {
    const t: any = queue[currentIndex];
    const idx = currentIndex;
    const path = t?.path || t?.id;
    const code = el.error?.code;
    if (!t || !path || code !== 2) { handlePlaybackError(false); return; }
    const readable = await perfProbeFile(String(path));
    if (el !== audio || idx !== currentIndex || queue[currentIndex] !== t) return; // user moved on meanwhile
    if (!readable) { handlePlaybackError(false); return; }
    const key = `${idx}:${t.id}`;
    if (retriedTrackId === key) {
      perfNote(`read-retry FAILED again index=${idx} path=${String(path).slice(0, 200)}`);
      retriedTrackId = null;
      handlePlaybackError(true);
      return;
    }
    retriedTrackId = key;
    perfNote(`read-retry start index=${idx} path=${String(path).slice(0, 200)}`);
    const pos = el.currentTime || 0;
    await new Promise((r) => setTimeout(r, 400));
    if (el !== audio || idx !== currentIndex || queue[currentIndex] !== t) return;
    try {
      el.src = await resolveSrc(t.path);
      el.load();
      if (pos > 1) {
        const onMeta = () => { el.removeEventListener("loadedmetadata", onMeta); try { el.currentTime = pos; } catch {} };
        el.addEventListener("loadedmetadata", onMeta);
      }
      el.addEventListener("playing", () => { perfNote(`read-retry OK index=${idx}`); if (retriedTrackId === key) retriedTrackId = null; }, { once: true });
      await el.play();
    } catch { /* a failure raises another error event, handled above */ }
  }

  function handlePlaybackError(fileOnDisk = false) {
    const t = queue[currentIndex];
    consecutiveErrors++;
    const cap = Math.min(10, Math.max(1, queue.length));
    if (consecutiveErrors >= cap) {
      pause();
      toast(consecutiveErrors > 1
        ? `Stopped — ${consecutiveErrors} tracks in a row couldn't play (files missing or moved)`
        : (t ? `Couldn't play "${t.title}" — ${fileOnDisk ? "couldn't read the file just now" : "file may be missing or moved"}` : "Couldn't play the selected track"));
      return;
    }
    toast(`Skipping "${t ? t.title : "track"}" — ${fileOnDisk ? "couldn't read the file just now" : "file may be missing or moved"}`);
    next();
  }

  function attachDeckListeners(el: HTMLAudioElement) {
    el.addEventListener("timeupdate", () => {
      if (el !== audio) return; // only the active deck drives UI + scheduling
      busEmitPosition(el.currentTime || 0);
      // The bar and the clock only show whole seconds: touch the DOM when the
      // second changes (timeupdate fires ~4x/s). The bar's own value is the marker,
      // so a seek, track change or reset (which all write it) repaints on the next tick.
      const sec = Math.floor(el.currentTime || 0);
      if (!isSeeking && seekBar && curTime && seekBar.value !== String(sec)) {
        seekBar.value = String(sec);
        curTime.textContent = formatTime(el.currentTime);
        updateSeekBackground();
      }
      saveResumeStateThrottled();
      maybeStartCrossfade();
    });

    el.addEventListener("loadedmetadata", () => {
      if (el !== audio || !seekBar || !durTime) return;
      const dur = Math.floor(el.duration || queue[currentIndex]?.duration || 240);
      seekBar.max = String(dur);
      durTime.textContent = formatTime(dur);
      updateSeekBackground();
    });

    el.addEventListener("ended", () => {
      if (el !== audio || crossfadeActive) return; // stray/handled event
      // The pass ended — settle this play's count now. (A natural end has
      // usually cleared the threshold already; a user who SEEKED to the
      // tail still hasn't earned it, and won't.)
      evaluatePlaySession();
      // Repeat-one restarts without loadTrack(): give each loop a fresh
      // session so every full pass counts exactly once.
      if (repeatMode === "one" && queue[currentIndex]) playSession = newSession(queue[currentIndex]);
      logAdvance();
      next();
    });

    // A successful start clears the skip chain: only CONSECUTIVE failures
    // count toward the stop cap.
    el.addEventListener("play", () => {
      if (el === audio) consecutiveErrors = 0;
      if (el === audio) resumeSession(); // un-paused: the listen meter runs again
      // The icons follow the REAL element state.
      if (el === audio) {
        if (iconPlay) iconPlay.style.display = "none";
        if (iconPause) iconPause.style.display = "block";
        if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "playing";
        busEmit("melo:playback-state", { track: queue[currentIndex] || null, currentTime: audio.currentTime || 0, paused: false });
      }
    });
    el.addEventListener("pause", () => {
      // Whatever pauses the deck (fade-pause, crossfade swap, stop, a paused
      // restore) re-shows the Play icon.
      if (el !== audio) return;
      accumulateSession(); // paused: the listen meter stops here
      // Settle NOW too (the once-flag makes re-evaluation harmless): a user
      // who listens, pauses, then closes the app must not lose the count if
      // the webview skips pagehide on shutdown.
      evaluatePlaySession();
      if (iconPlay) iconPlay.style.display = "block";
      if (iconPause) iconPause.style.display = "none";
      if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "paused";
      busEmit("melo:playback-state", { track: queue[currentIndex] || null, currentTime: audio.currentTime || 0, paused: true });
    });
    // A failed load (file deleted/moved since the scan) reports and
    // auto-skips to the next track. The crossfade path hands its
    // "incoming" deck failures back here (startCrossfade), so behavior is
    // uniform.
    el.addEventListener("error", () => {
      if (el !== audio) return;
      logPlaybackError(el, "main deck");
      void maybeRetryRead(el);
    });
  }

  let resumeSaveTimer: any = null;
  function saveResumeStateThrottled() {
    if (resumeSaveTimer) return;
    resumeSaveTimer = setTimeout(() => {
      resumeSaveTimer = null;
      const t = queue[currentIndex];
      if (!t || audio.paused) return;
      try {
        localStorage.setItem("melo-resume-state", JSON.stringify({ trackId: t.id, position: audio.currentTime }));
      } catch {}
    }, 4000);
  }

  attachDeckListeners(primaryAudio);

  // A control that was clicked keeps keyboard focus, so a later shortcut or media
  // key (Next, Play/Pause on the keyboard) would leave that last-clicked button
  // highlighted — and Space/Enter would press it again. Shortcuts and media keys
  // act on the player, not on a control: let go of a focused button first.
  const releaseControlFocus = () => {
    const a = document.activeElement as HTMLElement | null;
    if (a && a !== document.body && a.matches("button, [role='button'], [role='switch'], .switch, summary, a, input[type='range']")) a.blur();
  };

  window.addEventListener("keydown", (e) => {
    // Space handling is type-aware: text inputs must type the space, but
    // range/checkbox/radio inputs fall through to native handling (Space
    // advances a slider by `step`). Buttons are NOT short-circuited —
    // Enter/Space activate them natively (accessibility).
    const target = e.target as HTMLElement | null;
    if (target && target.tagName === "INPUT") {
      const t = (target as HTMLInputElement).type;
      // Text-like inputs: typing a Space must insert a character, never
      // trigger play/pause.
      if (t === "text" || t === "search" || t === "email" || t === "url" ||
          t === "tel" || t === "password" || t === "number") {
        return;
      }
      // Range, checkbox, radio, etc. fall through and we let the
      // browser's native handling run (Space advances a range slider
      // by `step`, toggles checkboxes/radios).      // v1.2.0: a FOCUSED slider (e.g. after clicking the progress bar) also
      // steps itself on the arrow keys — Up/Down then moved the song as well as
      // the volume. The global shortcuts below own the arrows; stop the native step.
      if (t === "range" && e.code.startsWith("Arrow")) e.preventDefault();
    }
    // A shortcut drives the player, not the control that was clicked last (button,
    // progress bar, volume): let that control go. Tab and other keys are left alone.
    if (e.code === "Space" || e.code.startsWith("Arrow") || e.key === "m" || e.key === "M" || e.key === "s" || e.key === "S" || e.key === "r" || e.key === "R") releaseControlFocus();
    if (e.code === "Space") {
      e.preventDefault();
      togglePlay();
    }
    if (e.code === "ArrowRight") {
      cancelCrossfade();
      audio.currentTime += 5;
    }
    if (e.code === "ArrowLeft") {
      cancelCrossfade();
      audio.currentTime -= 5;
    }
    if (e.key === "m" || e.key === "M") {
      toggleMute();
    }
    if (e.key === "s" || e.key === "S") {
      if (btnShuffle) btnShuffle.click();
    }
    if (e.key === "r" || e.key === "R") {
      if (btnRepeat) btnRepeat.click();
    }
    if (e.code === "ArrowUp") {
      if (volBar) {
        volBar.value = String(Math.min(100, parseInt(volBar.value, 10) + 5));
        volBar.dispatchEvent(new Event("input"));
      }
    }
    if (e.code === "ArrowDown") {
      if (volBar) {
        volBar.value = String(Math.max(0, parseInt(volBar.value, 10) - 5));
        volBar.dispatchEvent(new Event("input"));
      }
    }
  });

  busOn("melo:tray-action", (action: any) => {
    releaseControlFocus();
    if (action === "play_pause") togglePlay();
    else if (action === "next") next();
    else if (action === "prev") prev();
    else if (action === "mute") {
      toggleMute();
    }
    else if (action === "shuffle") btnShuffle?.click();
    else if (action === "repeat") btnRepeat?.click();
  });

  (window as any).LumiPlayer = {
    get queue() { return queue; },
    set queue(v) { queue = v; (window as any).__LUMI_QUEUE__ = v; },
    get currentIndex() { return currentIndex; },
    loadTrack,
    play,
    pause,
    stop,
    next,
    prev,
    get audio() { return audio; },
    rebind: bindDOM,
  };
  (window as any).__LUMI_REBIND__ = bindDOM;

  // The queue can be sorted / drag-reordered from the Playlist window:
  // the backend owns the persisted order and broadcasts the new sequence;
  // the runtime queue must follow, or Next/Previous would play the OLD
  // order. The current track keeps playing; currentIndex re-points at it.
  busOn("melo:queue-reordered", (p: any) => {
    if (!p || !Array.isArray(p.order) || !p.order.length || !queue.length) return;
    // The broadcast carries BOTH sequences: `order` (queue ENTRY ids) and
    // `tracks` (the track id each entry points at). The runtime queue is
    // not always hydrated with entry ids (session imports), so resolution
    // is: entry id first, then track id (first unconsumed match —
    // deterministic even with duplicates). Unmappable runtime-only items
    // keep their relative order at the END — nothing is silently dropped.
    const byEntry = new Map<string, any>();
    const byTrack = new Map<string, any[]>();
    for (const t of queue) {
      if (t?.playlistEntryId != null) byEntry.set(`e${t.playlistEntryId}`, t);
      else if (t?.id != null) {
        const list = byTrack.get(String(t.id)) || [];
        list.push(t);
        byTrack.set(String(t.id), list);
      }
    }
    const next: any[] = [];
    const used = new Set<any>();
    const order: string[] = p.order;
    const tracks: string[] | null = Array.isArray(p.tracks) ? p.tracks : null;
    for (let i = 0; i < order.length; i++) {
      let t = byEntry.get(`e${order[i]}`);
      if (t) { next.push(t); used.add(t); continue; }
      const trackId = tracks ? String(tracks[i] ?? "") : "";
      const candidates = byTrack.get(trackId);
      if (candidates) {
        while (candidates.length) {
          const cand = candidates.shift()!;
          if (!used.has(cand)) { next.push(cand); used.add(cand); break; }
        }
      }
    }
    for (const t of queue) { if (!used.has(t)) next.push(t); }
    // The CURRENT track keeps playing: re-point by OBJECT IDENTITY, which
    // is unambiguous even when the queue contains duplicates.
    const current = queue[currentIndex];
    queue = next;
    currentIndex = current ? Math.max(0, queue.indexOf(current)) : 0;
    try { (window as any).__LUMI_SET_QUEUE__(queue); } catch {}
    busEmit("melo:playback-state", { track: queue[currentIndex] || null, currentTime: audio.currentTime || 0, paused: audio.paused });
  });

  // Removing a track from the QUEUE view also removes it from the
  // player's runtime queue. If it IS the playing track, it keeps playing
  // but leaves the upcoming order; the index re-points at whatever
  // follows.
  busOn("melo:queue-entries-removed", (p: any) => {
    if (!p || !Array.isArray(p.entryIds) || !p.entryIds.length) return;
    const gone = new Set<string>(p.entryIds.map((v: any) => `e${v}`));
    const keyOf = (t: any) => (t?.playlistEntryId != null ? `e${t.playlistEntryId}` : null);
    const current = queue[currentIndex] || null;
    const currentGone = current != null && gone.has(keyOf(current) ?? "");
    const filtered = queue.filter(t => !gone.has(keyOf(t) ?? ""));
    perfNote(`queue entries removed: asked ${gone.size}, removed ${queue.length - filtered.length}, runtime queue ${queue.length} -> ${filtered.length}`);
    if (filtered.length === queue.length) return; // nothing of ours was removed
    queue = filtered;
    if (currentGone) {
      currentIndex = queue.length ? Math.min(currentIndex, queue.length - 1) : 0;
    } else if (current) {
      const at = queue.indexOf(current);
      currentIndex = at >= 0 ? at : Math.min(currentIndex, Math.max(0, queue.length - 1));
    }
    try { (window as any).__LUMI_SET_QUEUE__(queue); } catch {}
    busEmit("melo:playback-state", { track: queue[currentIndex] || null, currentTime: audio.currentTime || 0, paused: audio.paused });
  });

  // Tracks APPENDED to the DB queue (import-append from the Playlist
  // window) must join the runtime queue too — the queue views re-render
  // from the DB, but Next/Previous/shuffle read this array, so without it
  // the new tracks would never play. Appending never shifts currentIndex;
  // the playing track is untouched. Entry-id dedupe makes a redelivery a
  // no-op.
  // Round 119 (tag editor): a file that is open for playback cannot be replaced
  // on Windows. Before the editor writes, the player lets go of the playing file
  // (keeping position + play state); afterwards it reloads it and refreshes the
  // text fields of every queued copy of an edited track.
  let tagRelease: { path: string; time: number; wasPlaying: boolean } | null = null;
  busOn("melo:tags-will-write", (p: any) => {
    const cur = queue[currentIndex];
    if (!Array.isArray(p?.paths)) return;
    // A preloaded next track that is about to be rewritten must not stay open
    // (it would block the rename on Windows and play stale data later).
    const nextPrep = gaplessPrep as { nxt: number } | null;
    if (nextPrep && queue[nextPrep.nxt] && p.paths.includes(queue[nextPrep.nxt].path)) {
      clearGapless();
      try { const d = otherDeck(); d.pause(); d.removeAttribute("src"); d.load(); } catch {}
    }
    if (!cur || !p.paths.includes(cur.path) || tagRelease) return;
    cancelCrossfade();
    tagRelease = { path: cur.path, time: audio.currentTime || 0, wasPlaying: !audio.paused };
    try { audio.pause(); audio.removeAttribute("src"); audio.load(); } catch {}
  });
  // The tag editor renamed files: id == path, so every in-memory and stored
  // reference to the old id must follow, or the queue would point at nothing.
  busOn("melo:tracks-renamed", (p: any) => {
    const map: { oldId: string; newId: string; newPath: string }[] = Array.isArray(p?.map) ? p.map : [];
    if (!map.length) return;
    const byOld = new Map(map.map(m => [m.oldId, m]));
    for (const q of queue as any[]) {
      const m = byOld.get(q?.id) || byOld.get(q?.path);
      if (m) { q.id = m.newId; q.path = m.newPath; }
    }
    if (tagRelease) { const m = byOld.get(tagRelease.path); if (m) tagRelease.path = m.newPath; }
    for (const m of map) bumpSrcVersion(m.newPath);
    try {
      const snap = JSON.parse(localStorage.getItem("melo-current-track") || "null");
      const m = snap && (byOld.get(snap.id) || byOld.get(snap.path));
      if (m) { snap.id = m.newId; snap.path = m.newPath; localStorage.setItem("melo-current-track", JSON.stringify(snap)); }
      const rs = JSON.parse(localStorage.getItem("melo-resume-state") || "null");
      const m2 = rs && byOld.get(rs.trackId);
      if (m2) { rs.trackId = m2.newId; localStorage.setItem("melo-resume-state", JSON.stringify(rs)); }
    } catch {}
    busEmit("melo:queue-changed", {});
  });
  busOn("melo:tags-written", async (p: any) => {
    const rel = tagRelease;
    tagRelease = null;
    const ids: string[] = Array.isArray(p?.ids) ? p.ids : [];
    for (const path of [...(Array.isArray(p?.paths) ? p.paths : []), ...(Array.isArray(p?.released) ? p.released : [])]) bumpSrcVersion(path);
    for (const id of ids) fullArtCache.delete(id);
    if (ids.length) {
      try {
        const { invoke, convertFileSrc } = await import("@tauri-apps/api/core");
        const fresh = await invoke<any[]>("get_tracks_by_ids", { ids });
        const byId = new Map(fresh.map(t => [t.id, t]));
        for (const q of queue as any[]) {
          const f = byId.get(q?.id);
          if (!f) continue;
          q.title = f.title; q.artist = f.artist || q.artist; q.album = f.album;
          q.albumArtist = f.albumArtist || q.albumArtist; q.genre = f.genre; q.year = f.year;
          // Thumbnails are content-hashed files, so a changed cover is a new path.
          const raw = typeof f.cover === "string" ? f.cover : "";
          q.cover = !raw ? "" : /^(data:|blob:|https?:)/i.test(raw) ? raw : convertFileSrc(raw);
        }
        const cur = queue[currentIndex];
        if (cur && byId.has(cur.id)) {
          applyTrackMetadata(cur, { resetProgress: false });
          void upgradeCoverToFull(cur); // re-read the original artwork (cache entry dropped above)
        }
        busEmit("melo:queue-changed", {});
      } catch { /* the library refresh below still reflects the new tags */ }
    }
    const cur = queue[currentIndex];
    if (rel && cur && cur.path === rel.path) {
      try {
        audio.src = await resolveSrc(rel.path);
        audio.load();
        const onMeta = () => {
          audio.removeEventListener("loadedmetadata", onMeta);
          try { audio.currentTime = rel.time; } catch {}
          if (rel.wasPlaying) play();
        };
        audio.addEventListener("loadedmetadata", onMeta);
      } catch { /* the user can press play again */ }
    }
  });

  busOn("melo:queue-entries-added", (p: any) => {
    if (!p || !Array.isArray(p.tracks) || !p.tracks.length) return;
    const have = new Set(queue.filter((t: any) => t?.playlistEntryId != null).map((t: any) => `e${t.playlistEntryId}`));
    const fresh = p.tracks.filter((t: any) => t?.playlistEntryId == null || !have.has(`e${t.playlistEntryId}`));
    if (!fresh.length) return;
    // Round 118 "Play next": the sender names the anchor (the playing entry,
    // else the first row of the playing track) — same rule as the DB insert.
    let anchorIdx = -1;
    if (p.afterEntryId != null) anchorIdx = queue.findIndex((t: any) => t?.playlistEntryId != null && Number(t.playlistEntryId) === Number(p.afterEntryId));
    if (anchorIdx < 0 && p.afterTrackId != null) anchorIdx = queue.findIndex((t: any) => t?.id === p.afterTrackId);
    if (anchorIdx >= 0) {
      queue = queue.slice(0, anchorIdx + 1).concat(fresh, queue.slice(anchorIdx + 1));
      // Rows landed BEFORE the playing one only if the anchor was; keep the
      // playing track's index pointing at the same track.
      if (anchorIdx + 1 <= currentIndex) currentIndex += fresh.length;
    } else {
      queue = queue.concat(fresh);
    }
    try { (window as any).__LUMI_SET_QUEUE__(queue); } catch {}
  });

  // "Clear Queue" in the Playlist window must also stop playback and
  // empty the player's queue: this handler resets the whole playback
  // state to the "No track loaded" boot state.
  busOn("melo:queue-cleared", () => {
    perfNote(`queue cleared (runtime queue was ${queue.length})`);
    cancelCrossfade();
    queue = [];
    currentIndex = 0;
    pendingPlay = false;
    consecutiveErrors = 0;
    try { audio.pause(); } catch {}
    try { audio.removeAttribute("src"); audio.load(); } catch {}
    try { localStorage.removeItem("melo-resume-state"); } catch {}
    if (!trackTitle) bindDOM();
    if (trackTitle) trackTitle.textContent = "No track loaded";
    if (trackArtist) trackArtist.textContent = "Add music to start playing";
    if (trackAlbum) trackAlbum.textContent = "";
    if (trackCodec) trackCodec.textContent = "";
    if (trackSpecs) trackSpecs.textContent = "";
    if (coverImg) { coverImg.style.display = "none"; coverImg.removeAttribute("src"); }
    if (coverFallback) { coverFallback.style.display = "grid"; coverFallback.textContent = "\u266A"; }
    if (seekBar) { seekBar.value = "0"; updateSeekBackground(); }
    if (curTime) curTime.textContent = "0:00";
    if (durTime) durTime.textContent = "0:00";
    if (iconPlay) iconPlay.style.display = "block";
    if (iconPause) iconPause.style.display = "none";
    if ("mediaSession" in navigator) {
      navigator.mediaSession.playbackState = "none";
      navigator.mediaSession.metadata = null;
    }
    try { (window as any).__LUMI_SET_QUEUE__(queue); } catch {}
    busEmit("melo:playback-state", { track: null, currentTime: 0, paused: true });
  });

  busOn("melo:play-tracks", (p: any) => {
    if (!p || !Array.isArray(p.tracks) || !p.tracks.length) return;
    const gen = ++queueGen;
    cancelCrossfade();
    consecutiveErrors = 0;
    queue = p.tracks;
    (window as any).__LUMI_SET_QUEUE__(queue);
    const idx = Math.max(0, Math.min(p.index || 0, queue.length - 1));
    // `startAt` (seconds): Home's Continue listening resumes where playback stopped.
    const startAt = Number(p.startAt);
    loadTrack(idx, true, Number.isFinite(startAt) && startAt > 0 ? startAt : undefined);
    // A fromQueue click carries only the ONE clicked record (instant
    // start); grow the runtime queue to the full DB queue in place.
    if (p.fromQueue) hydrateFullQueue(gen, p.tracks[0], p.queueHint, !!p.keepOrder);
    // A full-array handoff (no DB rebuild pending): apply shuffle directly
    // so the first Next already follows the random order.
    else if (isShuffle) applyShuffleToQueue();
  });

  // Silent in-place upgrade of the runtime queue to the FULL DB play
  // queue (single source of truth). The audio element is never touched
  // — the same track keeps playing; only the array and index change, so
  // Next/Previous/shuffle/crossfade span the real source. Paged in via
  // LumiLibrary. A stale generation (user click-played again
  // mid-hydrate) or an empty result keeps the small queue.
  async function hydrateFullQueue(gen: number, focusTrack: Track, hint?: number, keepOrder = false) {
    try {
      const lib = (window as any).LumiLibrary;
      const all: Track[] | undefined = await lib?.getQueueTracksAll?.();
      if (gen !== queueGen || !all || !all.length) return;
      // Locating the clicked occurrence (round 75):
      // 1. queueHint — the row's index in the order the DB queue was just
      //    rebuilt with (the sender built both from the same search+sort).
      //    Trusted only after an id check, so a stale/raced order can never
      //    point the index at the wrong track.
      // 2. Entry id — correct ONLY for queue-view rows, whose playlistEntryId
      //    IS a queue-table id. Playlist/library rows carry ids from a
      //    different table, which is why the old lookup missed and
      //    Next/Previous restarted from position 0. When a hint is present
      //    the id space is known to be foreign — skip it (a numeric
      //    coincidence would land on the wrong occurrence).
      // 3. Track id first occurrence — best-effort last resort.
      const hintOk = Number.isInteger(hint) && (hint as number) >= 0 && (hint as number) < all.length
        && all[hint as number] && String(all[hint as number].id) === String(focusTrack.id);
      let focus = hintOk ? (hint as number) : -1;
      if (focus < 0 && hint == null && focusTrack.playlistEntryId != null) {
        focus = all.findIndex(t => t.playlistEntryId === focusTrack.playlistEntryId);
      }
      if (focus < 0) focus = all.findIndex(t => t.id === focusTrack.id);
      queue = all;
      (window as any).__LUMI_SET_QUEUE__(queue);
      if (focus >= 0) currentIndex = focus;
      // Round 77: a queue rebuilt under shuffle (fresh play-from-list, DB
      // re-hydrate) must immediately wear the shuffle order. Applied AFTER
      // the focus resolution so the clicked track keeps playing — it simply
      // lands on position 0 of the permuted array.
      // A click INSIDE the queue view (keepOrder) jumps within the order the
      // queue already has — under shuffle that order IS the shuffled one, so
      // re-permuting it on every click made the list reshuffle.
      if (isShuffle && !keepOrder) applyShuffleToQueue();
    } catch { /* the small queue stays; playback is unaffected */ }
  }
}
