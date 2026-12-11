//! Tag editor core (round 119): read the editable fields of an audio file and
//! write a partial edit back SAFELY. Pure lofty + std — no Tauri, no database —
//! so it can be compiled and tested on its own (see HANDOFF "tag editor").
//!
//! Writing never touches the original in place: the file is copied next to
//! itself, the tags are written to the COPY, the copy is flushed, and only then
//! renamed over the original. Any failure leaves the original byte-for-byte
//! intact and removes the temp file.

use lofty::config::WriteOptions;
use lofty::file::{AudioFile, TaggedFile, TaggedFileExt};
use lofty::picture::{MimeType, Picture, PictureType};
use lofty::tag::{Accessor, ItemKey, ItemValue, Tag, TagItem, TagType};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

/// Largest cover image accepted (bytes). Bigger images bloat every file.
pub const MAX_COVER_BYTES: usize = 12 * 1024 * 1024;

/// The fields the editor shows. Text fields are empty strings and numbers are
/// 0 when the file has no such value.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TagFields {
    pub title: String,
    pub artist: String,
    pub album_artist: String,
    pub album: String,
    pub genre: String,
    pub composer: String,
    pub comment: String,
    pub year: u32,
    pub track: u32,
    pub track_total: u32,
    pub disc: u32,
    pub disc_total: u32,
    pub has_cover: bool,
    /// Star rating 0..=5 (0 = none).
    pub rating: u8,
}

/// A partial edit: `None` = leave the field alone, `Some("")` / `Some(0)` =
/// clear it, anything else = set it.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TagEdit {
    pub title: Option<String>,
    pub artist: Option<String>,
    pub album_artist: Option<String>,
    pub album: Option<String>,
    pub genre: Option<String>,
    pub composer: Option<String>,
    pub comment: Option<String>,
    pub year: Option<u32>,
    pub track: Option<u32>,
    pub track_total: Option<u32>,
    pub disc: Option<u32>,
    pub disc_total: Option<u32>,
    /// 0 clears the rating, 1..=5 sets it.
    pub rating: Option<u8>,
    pub cover: Option<CoverEdit>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum CoverEdit {
    /// Replace the front cover with the image at `path`.
    Set { path: String },
    /// Remove every embedded picture.
    Remove,
}

impl TagEdit {
    /// True when the edit changes nothing (no field, no cover).
    pub fn is_empty(&self) -> bool {
        self.title.is_none()
            && self.artist.is_none()
            && self.album_artist.is_none()
            && self.album.is_none()
            && self.genre.is_none()
            && self.composer.is_none()
            && self.comment.is_none()
            && self.year.is_none()
            && self.track.is_none()
            && self.track_total.is_none()
            && self.disc.is_none()
            && self.disc_total.is_none()
            && self.rating.is_none()
            && self.cover.is_none()
    }
}

fn text_of(tag: &Tag, key: &ItemKey) -> String {
    tag.get_string(key).map(|s| s.trim().to_string()).unwrap_or_default()
}

/// Reads the editable fields from an already parsed file.
pub fn read_fields(tagged: &TaggedFile) -> TagFields {
    let Some(tag) = tagged.primary_tag().or_else(|| tagged.first_tag()) else {
        return TagFields::default();
    };
    TagFields {
        title: tag.title().map(|s| s.trim().to_string()).unwrap_or_default(),
        artist: tag.artist().map(|s| s.trim().to_string()).unwrap_or_default(),
        album_artist: text_of(tag, &ItemKey::AlbumArtist),
        album: tag.album().map(|s| s.trim().to_string()).unwrap_or_default(),
        genre: tag.genre().map(|s| s.trim().to_string()).unwrap_or_default(),
        composer: text_of(tag, &ItemKey::Composer),
        comment: tag.comment().map(|s| s.trim().to_string()).unwrap_or_default(),
        year: tag.year().unwrap_or(0),
        track: tag.track().unwrap_or(0),
        track_total: tag.track_total().unwrap_or(0),
        disc: tag.disk().unwrap_or(0),
        disc_total: tag.disk_total().unwrap_or(0),
        has_cover: !tag.pictures().is_empty(),
        rating: read_rating(tag),
    }
}

/// `read_fields` plus the MP3 rating, which needs the file itself.
pub fn read_fields_at(path: &Path, tagged: &TaggedFile) -> TagFields {
    let mut f = read_fields(tagged);
    if is_mpeg(tagged) { f.rating = read_rating_mpeg(path); }
    f
}

/// The embedded cover (front cover preferred, else the first picture) as
/// (mime label, bytes).
pub fn read_cover(tagged: &TaggedFile) -> Option<(String, Vec<u8>)> {
    let tag = tagged.primary_tag().or_else(|| tagged.first_tag())?;
    let pic = tag.pictures().iter().find(|p| p.pic_type() == PictureType::CoverFront).or_else(|| tag.pictures().first())?;
    let mime = pic.mime_type().map(|m| m.to_string()).unwrap_or_else(|| "image/*".into());
    Some((mime, pic.data().to_vec()))
}

/// Sets (non-empty) or removes (empty) the embedded lyrics (USLT / ©lyr / LYRICS).
pub fn set_lyrics(tagged: &mut TaggedFile, text: &str) -> Result<(), String> {
    if tagged.primary_tag().is_none() && tagged.first_tag().is_none() {
        if text.trim().is_empty() { return Ok(()); }
        let ty = tagged.file_type().primary_tag_type();
        tagged.insert_tag(Tag::new(ty));
    }
    let tag = match tagged.primary_tag_mut() {
        Some(t) => t,
        None => tagged.first_tag_mut().ok_or_else(|| "This file has no writable tag".to_string())?,
    };
    if text.trim().is_empty() {
        tag.remove_key(&ItemKey::Lyrics);
    } else {
        tag.insert_text(ItemKey::Lyrics, text.to_string());
    }
    Ok(())
}

/// A validated cover image ready to embed.
pub struct CoverImage {
    pub mime: MimeType,
    pub data: Vec<u8>,
}

/// Loads a cover image from disk. Only JPEG and PNG are accepted (what every
/// player understands); the signature is checked, not the extension.
pub fn load_cover(path: &Path) -> Result<CoverImage, String> {
    let data = fs::read(path).map_err(|e| format!("Cannot read the cover image: {e}"))?;
    if data.is_empty() {
        return Err("The cover image is empty".into());
    }
    if data.len() > MAX_COVER_BYTES {
        return Err(format!("The cover image is larger than {} MB", MAX_COVER_BYTES / 1024 / 1024));
    }
    let mime = if data.starts_with(&[0xFF, 0xD8, 0xFF]) {
        MimeType::Jpeg
    } else if data.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        MimeType::Png
    } else {
        return Err("Use a JPEG or PNG image for the cover".into());
    };
    Ok(CoverImage { mime, data })
}

fn set_text(tag: &mut Tag, key: ItemKey, value: &str) {
    let v = value.trim();
    if v.is_empty() {
        tag.remove_key(&key);
    } else {
        tag.insert_text(key, v.to_string());
    }
}

/// Applies `edit` to the parsed file in memory (nothing is written yet).
/// Creates the format's primary tag when the file has none.
pub fn apply_edit(tagged: &mut TaggedFile, edit: &TagEdit, cover: Option<&CoverImage>) -> Result<(), String> {
    if tagged.primary_tag().is_none() && tagged.first_tag().is_none() {
        let ty = tagged.file_type().primary_tag_type();
        tagged.insert_tag(Tag::new(ty));
    }
    let tag = match tagged.primary_tag_mut() {
        Some(t) => t,
        None => tagged.first_tag_mut().ok_or_else(|| "This file has no writable tag".to_string())?,
    };

    if let Some(v) = &edit.title {
        let v = v.trim();
        if v.is_empty() { tag.remove_title(); } else { tag.set_title(v.to_string()); }
    }
    if let Some(v) = &edit.artist {
        let v = v.trim();
        if v.is_empty() { tag.remove_artist(); } else { tag.set_artist(v.to_string()); }
    }
    if let Some(v) = &edit.album {
        let v = v.trim();
        if v.is_empty() { tag.remove_album(); } else { tag.set_album(v.to_string()); }
    }
    if let Some(v) = &edit.genre {
        let v = v.trim();
        if v.is_empty() { tag.remove_genre(); } else { tag.set_genre(v.to_string()); }
    }
    if let Some(v) = &edit.comment {
        let v = v.trim();
        if v.is_empty() { tag.remove_comment(); } else { tag.set_comment(v.to_string()); }
    }
    if let Some(v) = &edit.album_artist {
        set_text(tag, ItemKey::AlbumArtist, v);
    }
    if let Some(v) = &edit.composer {
        set_text(tag, ItemKey::Composer, v);
    }
    if let Some(n) = edit.year {
        if n == 0 { tag.remove_year(); } else { tag.set_year(n); }
    }
    if let Some(n) = edit.track {
        if n == 0 { tag.remove_track(); } else { tag.set_track(n); }
    }
    if let Some(n) = edit.track_total {
        if n == 0 { tag.remove_track_total(); } else { tag.set_track_total(n); }
    }
    if let Some(n) = edit.disc {
        if n == 0 { tag.remove_disk(); } else { tag.set_disk(n); }
    }
    if let Some(n) = edit.disc_total {
        if n == 0 { tag.remove_disk_total(); } else { tag.set_disk_total(n); }
    }

    if let Some(n) = edit.rating {
        set_rating(tag, n.min(5));
    }

    match (&edit.cover, cover) {
        (Some(CoverEdit::Remove), _) => {
            while !tag.pictures().is_empty() {
                tag.remove_picture(0);
            }
        }
        (Some(CoverEdit::Set { .. }), Some(img)) => {
            // Replace EVERY picture, not just CoverFront: MP4 stores no picture
            // type (reads back as Unknown), so a type-based removal appended a
            // second cover to .m4a files.
            while !tag.pictures().is_empty() {
                tag.remove_picture(0);
            }
            tag.push_picture(Picture::new_unchecked(PictureType::CoverFront, Some(img.mime.clone()), None, img.data.clone()));
        }
        (Some(CoverEdit::Set { .. }), None) => return Err("The cover image was not loaded".into()),
        (None, _) => {}
    }
    Ok(())
}


// ───────────────────────── star rating (round 125) ─────────────────────────
//
// MP3 (ID3v2): POPM frame(s) — email, rating byte 0..255, play counter. The
// byte is mapped to 1..5 stars with the usual ranges (1-31, 32-95, 96-159,
// 160-223, 224-255); 0 = unrated. A star is WRITTEN as 1/64/128/196/255 (the
// Windows Media Player / MusicBee convention). An existing POPM frame keeps its
// email and counter; only its rating byte changes. When the file has none, one
// with the "Windows Media Player 9 Series" email is added (the address the
// widest range of players read).
// Vorbis / MP4 / others: a text value (RATING / rate). 1..5 = stars, larger
// numbers are a 0..100 scale (stars = value / 20, rounded). Written as 0..100.

const WMP_EMAIL: &str = "Windows Media Player 9 Series";

pub fn stars_from_popm(byte: u8) -> u8 {
    match byte {
        0 => 0,
        1..=31 => 1,
        32..=95 => 2,
        96..=159 => 3,
        160..=223 => 4,
        _ => 5,
    }
}

pub fn popm_from_stars(stars: u8) -> u8 {
    [0u8, 1, 64, 128, 196, 255][stars.min(5) as usize]
}

fn stars_from_text(raw: &str) -> u8 {
    let v: f64 = raw.trim().replace(',', ".").parse().unwrap_or(0.0);
    if !v.is_finite() || v <= 0.0 { return 0; }
    if v <= 5.0 { return v.round() as u8; }
    ((v / 20.0).round() as u8).clamp(1, 5)
}

/// Rating of the generic (non-ID3) tag: Vorbis RATING, MP4 rate, ...
/// lofty does not hand POPM frames to the generic tag, so MP3 goes through
/// `read_rating_mpeg`.
pub fn read_rating(tag: &Tag) -> u8 {
    if tag.tag_type() == TagType::Id3v2 { return 0; }
    tag.get_string(&ItemKey::Popularimeter).map(stars_from_text).unwrap_or(0)
}

/// Sets the rating on a generic non-ID3 tag. ID3 is written by
/// `set_rating_mpeg` after the main save (typed POPM frame).
pub fn set_rating(tag: &mut Tag, stars: u8) {
    if tag.tag_type() == TagType::Id3v2 { return; }
    let stars = stars.min(5);
    tag.remove_key(&ItemKey::Popularimeter);
    if stars > 0 {
        tag.push(TagItem::new(ItemKey::Popularimeter, ItemValue::Text((stars as u32 * 20).to_string())));
    }
}

pub fn is_mpeg(tagged: &TaggedFile) -> bool {
    tagged.file_type() == lofty::file::FileType::Mpeg
}

fn preferred_popm(frames: &[&lofty::id3::v2::PopularimeterFrame<'_>]) -> Option<usize> {
    frames.iter().position(|f| f.email.is_empty() || f.email == WMP_EMAIL).or(if frames.is_empty() { None } else { Some(0) })
}

/// Reads the star rating of an MP3's ID3v2 tag (POPM). Missing tag = 0.
pub fn read_rating_mpeg(path: &Path) -> u8 {
    let Ok(mut f) = fs::File::open(path) else { return 0 };
    read_rating_mpeg_from(&mut f)
}

fn read_rating_mpeg_from<R: std::io::Read + std::io::Seek>(f: &mut R) -> u8 {
    use lofty::config::ParseOptions;
    use lofty::id3::v2::Frame;
    use lofty::mpeg::MpegFile;
    let Ok(file) = MpegFile::read_from(f, ParseOptions::new().read_properties(false)) else { return 0 };
    let Some(tag) = file.id3v2() else { return 0 };
    let frames: Vec<&lofty::id3::v2::PopularimeterFrame<'_>> = (&*tag).into_iter().filter_map(|fr| match fr { Frame::Popularimeter(p) => Some(p), _ => None }).collect();
    preferred_popm(&frames).map(|i| stars_from_popm(frames[i].rating)).unwrap_or(0)
}

/// Writes the star rating into an MP3's ID3v2 POPM frame, keeping the frame's
/// email and play counter. 0 sets the rating byte to 0 (unrated) and never
/// creates a frame.
pub fn set_rating_mpeg(path: &Path, stars: u8) -> Result<(), String> {
    use lofty::config::ParseOptions;
    use lofty::id3::v2::{Frame, Id3v2Tag, PopularimeterFrame};
    use lofty::mpeg::MpegFile;
    let stars = stars.min(5);
    let mut f = fs::File::open(path).map_err(|e| format!("Cannot open the file: {e}"))?;
    let mut file = MpegFile::read_from(&mut f, ParseOptions::new()).map_err(|e| format!("Cannot read the file: {e}"))?;
    drop(f);
    if file.id3v2().is_none() {
        if stars == 0 { return Ok(()); }
        file.set_id3v2(Id3v2Tag::new());
    }
    let tag = file.id3v2_mut().ok_or_else(|| "This file has no ID3v2 tag".to_string())?;
    let existing: Vec<PopularimeterFrame<'static>> = (&*tag).into_iter().filter_map(|fr| match fr { Frame::Popularimeter(p) => Some(p.clone()), _ => None }).collect();
    let refs: Vec<&PopularimeterFrame<'_>> = existing.iter().collect();
    match preferred_popm(&refs) {
        Some(i) => {
            let mut p = existing[i].clone();
            p.rating = popm_from_stars(stars);
            tag.insert(Frame::Popularimeter(p));
        }
        None if stars == 0 => return Ok(()),
        None => {
            tag.insert(Frame::Popularimeter(PopularimeterFrame::new(WMP_EMAIL.to_string(), popm_from_stars(stars), 0)));
        }
    }
    use lofty::file::AudioFile as _;
    file.save_to_path(path, WriteOptions::default()).map_err(|e| format!("Writing the rating failed: {e}"))
}

static STRIP_EXTRA_ID3: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Settings → General → "Merge and remove extra ID3 tags when saving".
/// Off (default): extra ID3v2 tags are kept as they are. On: whatever the first
/// tag lacks is copied into it, then the extra tags are removed.
pub fn set_strip_extra_id3(on: bool) { STRIP_EXTRA_ID3.store(on, std::sync::atomic::Ordering::Relaxed); }
fn strip_extra_id3() -> bool { STRIP_EXTRA_ID3.load(std::sync::atomic::Ordering::Relaxed) }

/// Splits the bytes of back-to-back ID3v2 tags into one slice per tag.
fn split_id3v2_tags(bytes: &[u8]) -> Vec<&[u8]> {
    let mut out = Vec::new();
    let mut pos = 0usize;
    while pos + 10 <= bytes.len() && &bytes[pos..pos + 3] == b"ID3" && bytes[pos + 6..pos + 10].iter().all(|b| b & 0x80 == 0) {
        let body = bytes[pos + 6..pos + 10].iter().fold(0usize, |n, b| (n << 7) | *b as usize);
        let footer = if bytes[pos + 5] & 0x10 != 0 { 10 } else { 0 };
        let end = (pos + 10 + body + footer).min(bytes.len());
        out.push(&bytes[pos..end]);
        pos = end;
    }
    out
}

/// Reads one extra ID3v2 tag by putting it in front of a little real audio
/// (lofty only parses tags in the context of a file).
fn parse_extra_tag(tag_bytes: &[u8], audio_sample: &[u8]) -> Option<(Tag, u8)> {
    use lofty::config::{ParseOptions, ParsingMode};
    let mut buf = Vec::with_capacity(tag_bytes.len() + audio_sample.len());
    buf.extend_from_slice(tag_bytes);
    buf.extend_from_slice(audio_sample);
    let opts = ParseOptions::new().parsing_mode(ParsingMode::Relaxed);
    let tagged = lofty::probe::Probe::new(std::io::Cursor::new(&buf)).options(opts).guess_file_type().ok()?.read().ok()?;
    let tag = tagged.primary_tag().or_else(|| tagged.first_tag())?.clone();
    let stars = read_rating_mpeg_from(&mut std::io::Cursor::new(&buf));
    Some((tag, stars))
}

/// Copies into `target` what it lacks: text items it has no value for and,
/// when it has no cover, the extra tag's pictures. Never overwrites.
fn merge_missing(target: &mut Tag, extra: &Tag) {
    for item in extra.items() {
        if target.get(item.key()).is_none() {
            target.insert_unchecked(item.clone());
        }
    }
    if target.pictures().is_empty() {
        for p in extra.pictures() { target.push_picture(p.clone()); }
    }
}

/// A copy of `tagged` (lofty's TaggedFile is not Clone).
fn copy_tagged(tagged: &TaggedFile) -> TaggedFile {
    TaggedFile::new(tagged.file_type(), tagged.properties().clone(), tagged.tags().to_vec())
}

/// Extra ID3v2 tags bigger than this are not moved around (a normal tag is a
/// few KB; an embedded cover can make one a few MB).
const MAX_DETACHED_ID3: u64 = 64 * 1024 * 1024;

fn read_range(path: &Path, from: u64, len: u64) -> std::io::Result<Vec<u8>> {
    use std::io::{Read, Seek, SeekFrom};
    let mut f = fs::File::open(path)?;
    f.seek(SeekFrom::Start(from))?;
    let mut buf = vec![0u8; len as usize];
    f.read_exact(&mut buf)?;
    Ok(buf)
}

/// Rewrites `path` with `remove_len` bytes at `at` replaced by `insert`
/// (streamed through a sibling file, then renamed over the original).
fn splice_file(path: &Path, at: u64, remove_len: u64, insert: &[u8]) -> std::io::Result<()> {
    use std::io::{copy, Read, Seek, SeekFrom, Write};
    let out_path = path.with_extension("splice.tmp");
    let result = (|| {
        let mut src = fs::File::open(path)?;
        let mut dst = fs::File::create(&out_path)?;
        copy(&mut (&mut src).take(at), &mut dst)?;
        dst.write_all(insert)?;
        src.seek(SeekFrom::Start(at + remove_len))?;
        copy(&mut src, &mut dst)?;
        dst.sync_all()
    })();
    if let Err(e) = result {
        let _ = fs::remove_file(&out_path);
        return Err(e);
    }
    fs::rename(&out_path, path).inspect_err(|_| { let _ = fs::remove_file(&out_path); })
}

fn temp_path_for(path: &Path) -> PathBuf {
    let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| "track".into());
    path.with_file_name(format!(".{name}.melo-tag.tmp"))
}

/// Writes the parsed (and edited) tags to `path` via a temp copy + rename.
/// The original is untouched unless every step succeeded.
pub fn write_safely(path: &Path, tagged: &TaggedFile) -> Result<(), String> {
    write_safely_rated(path, tagged, None)
}

/// Like `write_safely`; `mp3_rating` is applied to the temp copy of an MP3
/// before it replaces the original (one atomic replace).
pub fn write_safely_rated(path: &Path, tagged: &TaggedFile, mp3_rating: Option<u8>) -> Result<(), String> {
    let meta = fs::metadata(path).map_err(|e| format!("Cannot open the file: {e}"))?;
    if meta.permissions().readonly() {
        return Err("The file is read-only".into());
    }
    let tmp = temp_path_for(path);
    let _ = fs::remove_file(&tmp);
    fs::copy(path, &tmp).map_err(|e| format!("Cannot create a temporary copy (disk full or folder read-only?): {e}"))?;
    let cleanup = |msg: String| {
        let _ = fs::remove_file(&tmp);
        Err(msg)
    };
    // Stacked ID3v2 tags (an older tag left in front of the audio by another
    // tagger): lofty identifies a file again when writing and gives up with
    // "No format could be determined" when the extra tag(s) hide the first
    // MP3 frame. So the extra tags are taken out of the temp copy while the
    // tags are written, then put back byte-for-byte right behind the new
    // first tag — the edit goes to the tag players read, nothing is lost.
    let mut detached: Vec<u8> = Vec::new();
    if let Some((from, to)) = crate::library_db::extra_id3v2_span(&tmp) {
        if to - from > MAX_DETACHED_ID3 {
            return cleanup("The extra ID3 tags at the start of this file are too large to edit safely".into());
        }
        detached = match read_range(&tmp, from, to - from).and_then(|b| splice_file(&tmp, from, to - from, &[]).map(|_| b)) {
            Ok(b) => b,
            Err(e) => return cleanup(format!("Cannot prepare the file for writing: {e}")),
        };
    }
    // "Merge and remove" option: fill the first tag with what only the extra
    // tags have, and do not put them back.
    let mut merged: Option<TaggedFile> = None;
    let mut rating = mp3_rating;
    let remove_extras = !detached.is_empty() && strip_extra_id3() && is_mpeg(tagged);
    if remove_extras {
        let first_end = fs::File::open(&tmp).ok().and_then(|mut f| crate::library_db::id3v2_total_len(&mut f, 0)).unwrap_or(0);
        let audio_len = fs::metadata(&tmp).map(|m| m.len()).unwrap_or(0).saturating_sub(first_end).min(64 * 1024);
        let audio_sample = read_range(&tmp, first_end, audio_len).unwrap_or_default();
        let mut m = copy_tagged(tagged);
        let had_rating = read_rating_mpeg(&tmp);
        for bytes in split_id3v2_tags(&detached) {
            let Some((extra, stars)) = parse_extra_tag(bytes, &audio_sample) else { continue };
            if let Some(t) = m.primary_tag_mut() { merge_missing(t, &extra); }
            // The rating lives in a POPM frame (not in the generic tag): keep the first one found.
            if rating.is_none() && had_rating == 0 && stars > 0 { rating = Some(stars); }
        }
        merged = Some(m);
        detached = Vec::new();
    }
    let to_save = merged.as_ref().unwrap_or(tagged);
    if let Err(e) = to_save.save_to_path(&tmp, WriteOptions::default()) {
        return cleanup(format!("Writing the tags failed: {e}"));
    }
    if let (Some(stars), true) = (rating, is_mpeg(tagged)) {
        if let Err(e) = set_rating_mpeg(&tmp, stars) {
            return cleanup(e);
        }
    }
    if !detached.is_empty() {
        let first_end = fs::File::open(&tmp).ok().and_then(|mut f| crate::library_db::id3v2_total_len(&mut f, 0)).unwrap_or(0);
        if let Err(e) = splice_file(&tmp, first_end, 0, &detached) {
            return cleanup(format!("Cannot restore the file's other tags: {e}"));
        }
    }
    // Flush the copy to disk before it replaces the original.
    match fs::OpenOptions::new().write(true).open(&tmp) {
        Ok(f) => {
            if let Err(e) = f.sync_all() {
                return cleanup(format!("Flushing the temporary copy failed: {e}"));
            }
        }
        Err(e) => return cleanup(format!("Cannot reopen the temporary copy: {e}")),
    }
    if let Err(e) = fs::rename(&tmp, path) {
        return cleanup(format!("Cannot replace the file — is it open in another program or being played? ({e})"));
    }
    Ok(())
}

/// What every selected file has in common: a field is `Some(value)` when all
/// files agree, `None` ("mixed") when they differ.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommonFields {
    pub title: Option<String>,
    pub artist: Option<String>,
    pub album_artist: Option<String>,
    pub album: Option<String>,
    pub genre: Option<String>,
    pub composer: Option<String>,
    pub comment: Option<String>,
    pub year: Option<u32>,
    pub track: Option<u32>,
    pub track_total: Option<u32>,
    pub disc: Option<u32>,
    pub disc_total: Option<u32>,
    /// true = every file has a cover, false = none has, None = mixed.
    pub has_cover: Option<bool>,
    pub rating: Option<u8>,
}

fn common<T: PartialEq + Clone>(values: impl Iterator<Item = T>) -> Option<T> {
    let mut it = values;
    let first = it.next()?;
    if it.all(|v| v == first) { Some(first) } else { None }
}

pub fn common_fields(all: &[TagFields]) -> CommonFields {
    CommonFields {
        title: common(all.iter().map(|f| f.title.clone())),
        artist: common(all.iter().map(|f| f.artist.clone())),
        album_artist: common(all.iter().map(|f| f.album_artist.clone())),
        album: common(all.iter().map(|f| f.album.clone())),
        genre: common(all.iter().map(|f| f.genre.clone())),
        composer: common(all.iter().map(|f| f.composer.clone())),
        comment: common(all.iter().map(|f| f.comment.clone())),
        year: common(all.iter().map(|f| f.year)),
        track: common(all.iter().map(|f| f.track)),
        track_total: common(all.iter().map(|f| f.track_total)),
        disc: common(all.iter().map(|f| f.disc)),
        disc_total: common(all.iter().map(|f| f.disc_total)),
        has_cover: common(all.iter().map(|f| f.has_cover)),
        rating: common(all.iter().map(|f| f.rating)),
    }
}

#[cfg(test)]
mod stacked_id3_tests {
    use super::*;
    use lofty::file::TaggedFileExt;

    // The strip option is a process-wide flag: tests that write must not overlap.
    static FLAG: std::sync::Mutex<()> = std::sync::Mutex::new(());

    fn syncsafe(n: usize) -> [u8; 4] { [((n >> 21) & 0x7f) as u8, ((n >> 14) & 0x7f) as u8, ((n >> 7) & 0x7f) as u8, (n & 0x7f) as u8] }

    /// An ID3v2 tag of exactly `total` bytes: one text frame, the rest padding.
    fn id3v2(version: u8, frame_id: &str, text: &str, total: usize) -> Vec<u8> {
        let mut frame = Vec::new();
        frame.extend_from_slice(frame_id.as_bytes());
        let body_len = 1 + text.len();
        if version == 4 { frame.extend_from_slice(&syncsafe(body_len)); } else { frame.extend_from_slice(&(body_len as u32).to_be_bytes()); }
        frame.extend_from_slice(&[0, 0, 3]); // flags, UTF-8 / ISO encoding byte
        frame.extend_from_slice(text.as_bytes());
        let mut t = b"ID3".to_vec();
        t.extend_from_slice(&[version, 0, 0]);
        t.extend_from_slice(&syncsafe(total - 10));
        t.extend_from_slice(&frame);
        t.resize(total, 0);
        if version == 3 { t[10 + 10] = 0; } // ISO-8859-1 encoding byte for v2.3
        t
    }

    /// MPEG-1 Layer III, 128 kbps, 44.1 kHz, 417-byte frames of silence.
    fn audio(frames: usize) -> Vec<u8> {
        let mut v = Vec::new();
        for _ in 0..frames { v.extend_from_slice(&[0xFF, 0xFB, 0x90, 0x00]); v.resize(v.len() + 413, 0); }
        v
    }

    fn file(dir: &Path, name: &str, tags: &[Vec<u8>], frames: usize) -> PathBuf {
        let mut bytes = Vec::new();
        for t in tags { bytes.extend_from_slice(t); }
        bytes.extend_from_slice(&audio(frames));
        let p = dir.join(name);
        fs::write(&p, bytes).unwrap();
        p
    }

    fn tmpdir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("melo_stacked_{tag}_{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn read(p: &Path) -> TaggedFile { crate::library_db::read_tagged_tolerant(p).unwrap() }
    fn title(t: &TaggedFile) -> Option<String> { t.primary_tag().or(t.first_tag()).and_then(|x| x.title().map(|s| s.to_string())) }

    #[test]
    fn the_synthetic_file_reproduces_the_original_failure() {
        // Same layout as the reported Tabrik.mp3: a 4096-byte v2.3 tag, then a
        // 1881-byte v2.4 tag, then audio. Plain lofty cannot write it.
        let d = tmpdir("repro");
        let p = file(&d, "a.mp3", &[id3v2(3, "TIT2", "Old", 4096), id3v2(4, "TPE1", "Stale advert", 1881)], 40);
        let mut t = read(&p);
        t.primary_tag_mut().unwrap().set_title("New".into());
        let err = t.save_to_path(&p, WriteOptions::default()).unwrap_err().to_string();
        assert!(err.contains("No format could be determined"), "{err}");
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn writing_a_file_with_stacked_id3v2_tags_works_and_loses_nothing() {
        let _g = FLAG.lock().unwrap_or_else(|e| e.into_inner());
        set_strip_extra_id3(false);
        let d = tmpdir("write");
        let first = id3v2(3, "TIT2", "Old title", 4096);
        let extra = id3v2(4, "TPE1", "Stale advert", 1881);
        let p = file(&d, "a.mp3", &[first.clone(), extra.clone()], 40);
        let original_audio = audio(40);

        let mut t = read(&p);
        t.primary_tag_mut().unwrap().set_title("New title".into());
        write_safely(&p, &t).expect("write must succeed");

        let after = fs::read(&p).unwrap();
        // 1. the edit is in the tag players read (the FIRST one)
        assert_eq!(title(&read(&p)).as_deref(), Some("New title"));
        // 2. the audio is byte-identical, and still the last bytes of the file
        assert!(after.ends_with(&original_audio), "audio frames untouched");
        // 3. the extra tag is still there, byte-for-byte, right behind the new first tag
        let first_len = { let mut f = fs::File::open(&p).unwrap(); crate::library_db::id3v2_total_len(&mut f, 0).unwrap() as usize };
        assert_eq!(&after[first_len..first_len + extra.len()], &extra[..], "extra tag preserved");
        assert_eq!(after.len(), first_len + extra.len() + original_audio.len());
        // 4. no temp files left behind
        let leftovers: Vec<_> = fs::read_dir(&d).unwrap().filter_map(|e| e.ok()).map(|e| e.file_name().to_string_lossy().to_string()).filter(|n| n != "a.mp3").collect();
        assert!(leftovers.is_empty(), "{leftovers:?}");
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn rating_can_be_written_to_a_stacked_file_in_the_same_save() {
        let _g = FLAG.lock().unwrap_or_else(|e| e.into_inner());
        set_strip_extra_id3(false);
        let d = tmpdir("rating");
        let p = file(&d, "a.mp3", &[id3v2(3, "TIT2", "Old", 4096), id3v2(4, "TPE1", "Stale", 1881)], 40);
        let mut t = read(&p);
        t.primary_tag_mut().unwrap().set_title("Rated".into());
        write_safely_rated(&p, &t, Some(4)).expect("write with rating");
        assert_eq!(title(&read(&p)).as_deref(), Some("Rated"));
        assert_eq!(read_rating_mpeg_for_test(&p), 4);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn three_stacked_tags_and_a_single_tag_file_both_work() {
        let _g = FLAG.lock().unwrap_or_else(|e| e.into_inner());
        set_strip_extra_id3(false);
        let d = tmpdir("three");
        let extras = [id3v2(4, "TPE1", "Second", 700), id3v2(3, "TALB", "Third", 600)];
        let p = file(&d, "three.mp3", &[id3v2(3, "TIT2", "One", 2048), extras[0].clone(), extras[1].clone()], 30);
        let mut t = read(&p);
        t.primary_tag_mut().unwrap().set_title("Edited".into());
        write_safely(&p, &t).unwrap();
        let after = fs::read(&p).unwrap();
        let first_len = { let mut f = fs::File::open(&p).unwrap(); crate::library_db::id3v2_total_len(&mut f, 0).unwrap() as usize };
        assert_eq!(&after[first_len..first_len + 700 + 600], &[extras[0].clone(), extras[1].clone()].concat()[..]);
        assert_eq!(title(&read(&p)).as_deref(), Some("Edited"));

        // The ordinary case is untouched by the new code path.
        let q = file(&d, "single.mp3", &[id3v2(3, "TIT2", "Solo", 2048)], 30);
        let mut s = read(&q);
        s.primary_tag_mut().unwrap().set_title("Solo 2".into());
        write_safely(&q, &s).unwrap();
        assert_eq!(title(&read(&q)).as_deref(), Some("Solo 2"));
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn strip_option_merges_missing_items_then_removes_the_extra_tags() {
        let _g = FLAG.lock().unwrap_or_else(|e| e.into_inner());
        let d = tmpdir("strip");
        // First tag: title only. Extra tag: title (must NOT win), genre and album (missing in the first).
        let mut extra = id3v2(4, "TCON", "Rock", 1881);
        // add an album frame inside the padding of the extra tag
        let talb = { let mut f = b"TALB".to_vec(); f.extend_from_slice(&syncsafe(1 + 5)); f.extend_from_slice(&[0, 0, 3]); f.extend_from_slice(b"Album"); f };
        let at = 10 + 10 + 1 + 4; // after the TCON frame (10 header + 1 enc + "Rock")
        extra[at..at + talb.len()].copy_from_slice(&talb);
        let p = file(&d, "s.mp3", &[id3v2(3, "TIT2", "Keep me", 4096), extra], 40);
        let original_audio = audio(40);

        set_strip_extra_id3(true);
        let mut t = read(&p);
        t.primary_tag_mut().unwrap().set_title("Edited".into());
        let r = write_safely(&p, &t);
        set_strip_extra_id3(false);
        r.expect("write");

        let after = fs::read(&p).unwrap();
        assert!(after.ends_with(&original_audio), "audio untouched");
        assert!(crate::library_db::extra_id3v2_span(&p).is_none(), "no extra tag left");
        let r = read(&p);
        let tag = r.primary_tag().or(r.first_tag()).unwrap();
        assert_eq!(tag.title().as_deref(), Some("Edited"));
        assert_eq!(tag.genre().as_deref(), Some("Rock"), "genre carried over");
        assert_eq!(tag.album().as_deref(), Some("Album"), "album carried over");
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn strip_option_keeps_a_rating_that_only_the_extra_tag_had() {
        let _g = FLAG.lock().unwrap_or_else(|e| e.into_inner());
        let d = tmpdir("striprate");
        // extra tag: a POPM frame (rating 196 ≈ 4 stars)
        let mut body = b"a@b.c\0".to_vec(); body.push(196); body.extend_from_slice(&[0, 0, 0, 0]);
        let mut extra = b"ID3".to_vec(); extra.extend_from_slice(&[4, 0, 0]); extra.extend_from_slice(&syncsafe(1000 - 10));
        extra.extend_from_slice(b"POPM"); extra.extend_from_slice(&syncsafe(body.len())); extra.extend_from_slice(&[0, 0]); extra.extend_from_slice(&body);
        extra.resize(1000, 0);
        let p = file(&d, "r.mp3", &[id3v2(3, "TIT2", "T", 2048), extra], 40);
        set_strip_extra_id3(true);
        let mut t = read(&p);
        t.primary_tag_mut().unwrap().set_title("T2".into());
        let r = write_safely_rated(&p, &t, None);
        set_strip_extra_id3(false);
        r.expect("write");
        assert!(crate::library_db::extra_id3v2_span(&p).is_none());
        assert_eq!(read_rating_mpeg_for_test(&p), 4);
        let _ = fs::remove_dir_all(&d);
    }

    fn read_rating_mpeg_for_test(p: &Path) -> u8 {
        let mut f = fs::File::open(p).unwrap();
        use lofty::config::ParseOptions;
        use lofty::id3::v2::Frame;
        use lofty::mpeg::MpegFile;
        let file = MpegFile::read_from(&mut f, ParseOptions::new()).unwrap();
        let tag = file.id3v2().unwrap();
        let frames: Vec<_> = (&*tag).into_iter().filter_map(|fr| match fr { Frame::Popularimeter(p) => Some(p.clone()), _ => None }).collect();
        frames.first().map(|p| stars_from_popm(p.rating)).unwrap_or(0)
    }
}
