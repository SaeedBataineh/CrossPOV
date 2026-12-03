//! Scrub proxies: a copy of a clip (up to 1080p, 30 fps) where every frame is
//! a keyframe, shown by the player while you drag the playhead.
//!
//! Why: clips are recorded with a keyframe every 2 s (up to 240 frames at
//! 120 fps), and a seek to any frame makes the decoder start at the keyframe
//! before it. Dragging through the real clip can't keep up; dragging through
//! the proxy decodes one frame per position, so the picture follows the
//! pointer, at full sharpness. The real clip lands on the exact frame when you let go.
//!
//! Made once per clip with the FFmpeg CrossPOV already has (decoded and
//! encoded on the graphics card where it can, a few seconds for a minute of
//! clip), kept in the app's cache up to a size limit (oldest removed first).

use std::{
    collections::hash_map::DefaultHasher,
    hash::{Hash, Hasher},
    path::{Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

use crate::ffmpeg::VideoEncoder;

/// Space the proxies may take (about 70 MB per minute of clip each).
const KEEP_BYTES: u64 = 2 * 1024 * 1024 * 1024;
/// Height and frame rate of a proxy: as sharp as the clip (up to 1080p);
/// 30 fps measured as smooth to drag as 60 at half the size.
const HEIGHT: u32 = 1080;
const FPS: u32 = 30;
/// In every proxy's name: a new kind of proxy replaces the old ones.
const VERSION: &str = "-v2.mp4";
/// Clips longer than this (seconds) get no proxy: the player scrubs by keyframes.
pub const MAX_SECONDS: f64 = 15.0 * 60.0;

/// One proxy is made at a time (each uses the graphics card's decoder and encoder).
static MAKING: Mutex<()> = Mutex::new(());

/// Where the proxy of `clip` goes: named after the clip's path, size and
/// change time, so a changed or replaced clip gets a new one.
pub fn proxy_path(dir: &Path, clip: &Path) -> Option<PathBuf> {
    let meta = std::fs::metadata(clip).ok()?;
    let mut h = DefaultHasher::new();
    clip.hash(&mut h);
    meta.len().hash(&mut h);
    meta.modified().ok().and_then(|m| m.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis()).hash(&mut h);
    Some(dir.join(format!("{:016x}{VERSION}", h.finish())))
}

fn push(a: &mut Vec<String>, items: &[&str]) {
    a.extend(items.iter().map(|s| s.to_string()));
}

/// FFmpeg arguments for the proxy of `clip`: video only, every frame a keyframe.
/// `hw` decodes on the graphics card (D3D11; `-hwaccel auto` crashed FFmpeg 8.1 on HEVC clips).
pub fn proxy_args(clip: &Path, out: &Path, enc: VideoEncoder, hw: bool) -> Vec<String> {
    let mut a = Vec::new();
    push(&mut a, &["-hide_banner", "-loglevel", "error", "-y"]);
    if hw {
        push(&mut a, &["-hwaccel", "d3d11va"]);
    }
    a.push("-i".into());
    a.push(clip.to_string_lossy().into_owned());
    // Drop to 30 fps before scaling: scaling all 120 recorded frames and
    // then throwing 3 of 4 away was most of the work after decoding.
    let filter = format!("fps={FPS},scale=-2:'min({HEIGHT},ih)'");
    push(&mut a, &["-map", "0:v:0", "-an", "-sn", "-vf", &filter, "-c:v", enc.codec()]);
    match enc {
        VideoEncoder::Nvenc => push(&mut a, &["-preset", "p1", "-rc", "vbr", "-cq", "30", "-b:v", "0"]),
        VideoEncoder::Amf => push(&mut a, &["-quality", "speed", "-rc", "cqp", "-qp_i", "28", "-qp_p", "28"]),
        VideoEncoder::Qsv if cfg!(windows) => push(&mut a, &["-hw_encoding", "1", "-b:v", "16M"]),
        _ => push(&mut a, &["-b:v", "16M"]),
    }
    // Every frame a keyframe, no B-frames: any seek decodes exactly one frame.
    push(&mut a, &["-g", "1", "-bf", "0", "-pix_fmt", "yuv420p", "-movflags", "+faststart"]);
    a.push(out.to_string_lossy().into_owned());
    a
}

/// The proxy of `clip`: the kept one, or a new one made with `run` (FFmpeg).
pub fn make(ff: &Path, enc: VideoEncoder, clip: &Path, dir: &Path, run: fn(&Path, &[String]) -> Result<(), String>) -> Result<PathBuf, String> {
    let out = proxy_path(dir, clip).ok_or("Clip not found")?;
    if let Some(p) = kept(&out) {
        return Ok(p);
    }
    let _one = MAKING.lock().unwrap_or_else(|e| e.into_inner());
    // Made while we waited (the same clip asked for twice)?
    if let Some(p) = kept(&out) {
        return Ok(p);
    }
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let part = out.with_extension("part.mp4");
    // The graphics card's decoder first; once more on the CPU if that fails.
    if let Err(e) = run(ff, &proxy_args(clip, &part, enc, true)).or_else(|_| run(ff, &proxy_args(clip, &part, enc, false))) {
        let _ = std::fs::remove_file(&part);
        return Err(format!("Couldn't make the scrub preview: {e}"));
    }
    std::fs::rename(&part, &out).map_err(|e| e.to_string())?;
    prune(dir, KEEP_BYTES);
    Ok(out)
}

/// An existing proxy, marked as just used (so pruning keeps it).
fn kept(out: &Path) -> Option<PathBuf> {
    if std::fs::metadata(out).ok()?.len() == 0 {
        return None;
    }
    if let Ok(f) = std::fs::File::options().write(true).open(out) {
        let _ = f.set_modified(SystemTime::now());
    }
    Some(out.to_path_buf())
}

/// Removes the least recently used proxies once they take more than
/// `budget` bytes (the newest always stays), older kinds of proxy, and
/// leftover parts.
fn prune(dir: &Path, budget: u64) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let mut done: Vec<(SystemTime, u64, PathBuf)> = Vec::new();
    for e in entries.flatten() {
        let p = e.path();
        let name = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        if !name.ends_with(".mp4") {
            continue;
        }
        // Parts left by a stopped app (parts are only made while MAKING is
        // held, by us now), and proxies of an older kind.
        if name.ends_with(".part.mp4") || !name.ends_with(VERSION) {
            let _ = std::fs::remove_file(&p);
            continue;
        }
        let Ok(meta) = e.metadata() else { continue };
        done.push((meta.modified().unwrap_or(UNIX_EPOCH), meta.len(), p));
    }
    done.sort_by(|a, b| b.0.cmp(&a.0));
    let mut used = 0u64;
    for (i, (_, len, p)) in done.into_iter().enumerate() {
        used += len;
        if i > 0 && used > budget {
            let _ = std::fs::remove_file(p);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_frame_is_a_keyframe_and_there_is_no_sound() {
        let a = proxy_args(Path::new("C:/clips/a.mp4"), Path::new("C:/cache/p.mp4"), VideoEncoder::Nvenc, true).join(" ");
        assert!(a.contains("-hwaccel d3d11va -i"), "{a}");
        assert!(a.contains("-g 1 -bf 0"), "{a}");
        assert!(a.contains("-an") && a.contains("-map 0:v:0"), "{a}");
        assert!(a.contains("-c:v h264_nvenc"), "{a}");
        assert!(a.contains("fps=30,scale=-2:'min(1080,ih)'"), "frames are dropped before they're scaled: {a}");
        assert!(a.ends_with("C:/cache/p.mp4"), "{a}");
        let mf = proxy_args(Path::new("a.mp4"), Path::new("p.mp4"), VideoEncoder::Cpu, false).join(" ");
        assert!(!mf.contains("-hwaccel"), "{mf}");
        assert!(mf.contains("-g 1") && mf.contains("-b:v 16M"), "{mf}");
    }

    #[test]
    fn a_changed_clip_gets_a_new_proxy_and_old_ones_are_pruned() {
        let dir = std::env::temp_dir().join(format!("crosspov-proxy-{}", std::process::id()));
        let cache = dir.join("cache");
        std::fs::create_dir_all(&cache).unwrap();
        let clip = dir.join("a.mp4");
        std::fs::write(&clip, b"one").unwrap();
        let first = proxy_path(&cache, &clip).unwrap();
        assert_eq!(first, proxy_path(&cache, &clip).unwrap());
        std::fs::write(&clip, b"longer").unwrap();
        assert_ne!(first, proxy_path(&cache, &clip).unwrap());

        // Five proxies of 10 bytes, oldest first; a budget of 25 keeps the
        // newest two (the third would make 30). Old kinds and parts go.
        for i in 0..5 {
            let p = cache.join(format!("{i}{VERSION}"));
            std::fs::write(&p, b"0123456789").unwrap();
            let f = std::fs::File::options().write(true).open(&p).unwrap();
            f.set_modified(UNIX_EPOCH + std::time::Duration::from_secs(1_000 + i)).unwrap();
        }
        std::fs::write(cache.join("old-v1.mp4"), b"x").unwrap();
        std::fs::write(cache.join("left.part.mp4"), b"x").unwrap();
        prune(&cache, 25);
        let mut left: Vec<String> = std::fs::read_dir(&cache).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        left.sort();
        assert_eq!(left, vec![format!("3{VERSION}"), format!("4{VERSION}")]);
        // The newest stays even when it alone is over the budget.
        prune(&cache, 5);
        let left: Vec<String> = std::fs::read_dir(&cache).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        assert_eq!(left, vec![format!("4{VERSION}")]);
        let _ = std::fs::remove_dir_all(dir);
    }
}
