<div align="center">

# 🎵 Melo

**A lightweight, native-feeling music player for Windows**

Built with Tauri 2 · TypeScript · Rust

[![Version](https://img.shields.io/badge/version-1.5.0-5b8cff?style=for-the-badge)](https://github.com/Arvanta/Melo/releases/latest)
![License](https://img.shields.io/badge/license-GPL--3.0-b56cff?style=for-the-badge)
[![Platform](https://img.shields.io/badge/platform-Windows-0078d4?style=for-the-badge)](https://github.com/Arvanta/Melo/releases/latest)

### [⬇️ Download Melo for Windows](https://github.com/Arvanta/Melo/releases/latest)

Installer: `Melo_x64-setup.exe` · MSI package also included on the release page

</div>

---

## 🎨 Skins

Melo's main window is fully re-skinnable. Every skin is a single HTML file you can drop into the skins folder. Melo ships with a large and growing collection of ready-made skins.

<table>
  <tr>
    <td align="center" width="100%">
      <img src="assets/screenshots/default.png" alt="Default Melo skin playing a track" width="100%"><br>
      <b>Default</b>
    </td>
  </tr>
  <tr>
    <td align="center">
      <img src="assets/screenshots/bean.png" alt="Bean skin playing a track" width="100%"><br>
      <b>Bean</b>
    </td>
  </tr>
  <tr>
    <td align="center">
      <img src="assets/screenshots/prism.png" alt="Prism skin playing a track" width="100%"><br>
      <b>Prism</b>
    </td>
  </tr>
</table>

---

## ✨ Features

<table>
<tr>
<td width="50%" valign="top">

### 🎧 Playback
- MP3, FLAC, WAV, AAC, OGG, ALAC and Opus
- Shuffle, Repeat (Off / All / One) and seek bar
- Keyboard shortcuts: `Space`, `← →`, `↑ ↓`, `M`, `S`, `R`
- Resumes your last track and position on launch

### 🌈 Visualizer
- A collection of audio visualizers: bars, scopes, particles, ribbons, scenes and more
- Choose which ones are enabled; **Auto mode** moves on to the next one every so often with a soft cross-fade
- **Liveliness** and **Sensitivity** sliders, a **Safe mode** (slower motion, no flashing) and a **Cover palette** that takes its colours from the album art
- Optional finishing effects on top of any visualizer: Vignette, Film grain, Colour cycle, Symmetry and Chromatic aberration

### 📝 Lyrics
- Synced `.lrc` files and embedded lyrics
- Active line highlight, auto-scroll and click-to-seek
- Current lyric line can appear in skins that support it
- Melo can now search for lyrics online when a track has none, so you don't have to add .lrc files by hand.

### 🎛️ Equalizer
- 10 bands from 31 Hz to 16 kHz
- 12 presets, plus Reset

</td>
<td width="50%" valign="top">

### 📚 Library
- A **Home** page with recently played, recently added, top tracks and top artists, plus listening stats
- Albums, Artists, Album Artists, Genres and Years
- Album Sheets, Tiles, Details and Compact views
- Automatic playlists: **Most Played**, **Recently Added**, **Recently Played**
- **Smart playlists** built from rules on rating, genre, artist, album, year, play count and when a track was last played
- Built-in **tag editor** for text tags, cover art and star ratings
- Artist sidebar and search across artists, albums and tracks

### 🗂️ Playlists
- Multiple playlists with drag-and-drop reordering
- Search, sorting and M3U / M3U8 import and export
- Find-in-Queue for long play queues

### 🪟 Windows Integration
- Library, Playlist, Equalizer, Lyrics and Settings open as separate windows
- System tray menu with playback controls
- Previous / Play-Pause / Next buttons on the taskbar preview
- Windows snap to the edges of the screen as you drag them, and the player can be dragged from anywhere that is not a control

</td>
</tr>
</table>

---

## 📥 Install

1. Go to the **[latest release](https://github.com/Arvanta/Melo/releases/latest)**.
2. Download `Melo_x64-setup.exe` (or the `.msi`).
3. Run the installer. Melo is installed to `C:\Program Files\Melo`.

Updates are installed the same way: download the newer installer and run it.

---

## 🧩 Customize

- **Skins:** open **Settings → Appearance & Skin → Open Skins Folder**, drop in any `.html` skin, then press Refresh.
- **Skin authoring:** [skins/README.md](skins/README.md) covers layout, styling and the `data-melo` hooks.

---

<details>
<summary><b>🛠️ For developers</b></summary>

### Build for Windows (GitHub Actions)

The `Build Melo` workflow runs on every push to `main`, or manually from **Actions → Run workflow**. It produces a **draft release** with the installers attached. Publish it when you are ready.

### Run in a browser (dev server)

```bash
npm install
npm run dev      # http://localhost:1420
```

### Publishing a new version

```bash
node tools/version.mjs 1.3.0     # bumps every version-declaring file at once
node tools/version.mjs --check   # confirm they all agree
git commit -am "Melo 1.3.0"
git push
```

The workflow stops before compiling if the versions disagree or if the tag already exists, so a version that was ever built is never replaced.

### Tech notes
- **Rust:** `lofty` for metadata, `walkdir` with background workers for scanning, SQLite for the Library, disk-cached artwork, and `tauri-plugin-single-instance`.
- **Frontend audio:** `HTMLAudioElement` with one shared `AudioContext` (EQ filters → gain → analyser → output).
- **Desktop metadata:** `music-metadata-browser` is excluded from desktop bundles to keep the build small.

</details>

---

<div align="center">

**Support development:** [arvanta.github.io](https://arvanta.github.io)

GPL-3.0 · © Melo Team

</div>
