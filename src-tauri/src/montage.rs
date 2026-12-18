//! The video editor's export: clips placed anywhere on the video track (each
//! trimmed, with its own volume and speed; gaps between them are black and
//! silent) and your own audio files on two audio tracks, placed anywhere.
//! One FFmpeg run makes the finished MP4.

use std::path::{Path, PathBuf};

use serde::Deserialize;

use crate::ffmpeg::VideoEncoder;

/// The frame rate of an export.
pub const FPS: u32 = 60;
/// Audio files the editor takes.
pub const AUDIO_EXTS: [&str; 7] = ["mp3", "wav", "m4a", "aac", "ogg", "opus", "flac"];
/// Speeds the editor offers.
const SPEEDS: [f64; 4] = [0.5, 1.0, 1.5, 2.0];

/// A clip on the video track, as the editor sends it.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditClip {
    pub path: String,
    /// Where it starts in the finished video, in seconds.
    pub at: f64,
    /// Seconds into the clip where its part starts and ends.
    pub start: f64,
    pub end: f64,
    /// 0..2 (1 = as recorded).
    pub volume: f64,
    pub speed: f64,
    /// The clip's own source tracks (game, mic, Discord...) and their
    /// volumes; empty to use track 1 (everything) as it is.
    #[serde(default)]
    pub sources: Vec<SourceVolume>,
}

/// One of a clip's source tracks: its audio stream index and volume (0..2).
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct SourceVolume {
    pub index: usize,
    pub volume: f64,
}

/// An audio file on an audio track.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditAudio {
    pub path: String,
    /// Where it starts in the finished video, in seconds.
    pub at: f64,
    /// The part of the file used, in seconds.
    pub start: f64,
    pub end: f64,
    pub volume: f64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditProject {
    pub name: String,
    pub clips: Vec<EditClip>,
    #[serde(default)]
    pub audio: Vec<EditAudio>,
}

/// A clip ready for FFmpeg: its file, and whether it has sound at all.
pub struct ClipIn {
    pub file: PathBuf,
    pub at: f64,
    pub start: f64,
    pub end: f64,
    pub volume: f64,
    pub speed: f64,
    pub has_audio: bool,
    /// See `EditClip::sources`.
    pub sources: Vec<SourceVolume>,
}

/// Whether a clip's sound is mixed from its source tracks: only when one
/// was turned up or down (track 1 already has them all at 100%).
fn mixes_sources(c: &ClipIn) -> bool {
    c.has_audio && c.sources.iter().any(|s| (s.volume - 1.0).abs() > 1e-3)
}

pub struct AudioIn {
    pub file: PathBuf,
    pub at: f64,
    pub start: f64,
    pub end: f64,
    pub volume: f64,
}

/// "12.345" for FFmpeg's time options.
fn secs(t: f64) -> String {
    format!("{:.3}", t.max(0.0))
}

/// Volume as FFmpeg takes it, kept to 0..2.
fn vol(v: f64) -> String {
    format!("{:.3}", if v.is_finite() { v.clamp(0.0, 2.0) } else { 1.0 })
}

/// The nearest speed the editor offers.
pub fn speed(s: f64) -> f64 {
    SPEEDS.into_iter().min_by(|a, b| (a - s).abs().total_cmp(&(b - s).abs())).unwrap_or(1.0)
}

/// How long a clip lasts in the finished video.
pub fn clip_length(c: &ClipIn) -> f64 {
    (c.end - c.start).max(0.0) / speed(c.speed)
}

/// The finished video's length: up to the end of the last clip.
pub fn total_length(clips: &[ClipIn]) -> f64 {
    clips.iter().map(|c| c.at.max(0.0) + clip_length(c)).fold(0.0, f64::max)
}

/// Shorter gaps than this between clips are ignored (rounding).
const MIN_GAP: f64 = 0.01;

/// Checks what the editor sent: something on the video track, sane times.
pub fn check(p: &EditProject) -> Result<(), String> {
    if p.clips.is_empty() {
        return Err("Add a clip to the video track first.".into());
    }
    for c in &p.clips {
        if !(c.at.is_finite() && c.start.is_finite() && c.end.is_finite()) || c.at < 0.0 || c.start < 0.0 || c.end < c.start + 0.1 {
            return Err("A clip on the timeline is too short.".into());
        }
    }
    for a in &p.audio {
        if !(a.at.is_finite() && a.start.is_finite() && a.end.is_finite()) || a.at < 0.0 || a.start < 0.0 || a.end < a.start + 0.05 {
            return Err("An audio file on the timeline is too short.".into());
        }
    }
    Ok(())
}

/// Whether `path` is an audio file the editor takes (by its extension).
pub fn is_audio_file(path: &Path) -> bool {
    path.extension().and_then(|e| e.to_str()).is_some_and(|e| AUDIO_EXTS.contains(&e.to_ascii_lowercase().as_str()))
}

/// A file name for the export out of the edit's name: "My edit" -> "My edit".
pub fn file_stem(name: &str) -> String {
    let clean: String = name.chars().map(|c| if c.is_alphanumeric() || " -_().,'!".contains(c) { c } else { ' ' }).collect();
    let clean = clean.split_whitespace().collect::<Vec<_>>().join(" ");
    let clean: String = clean.chars().take(60).collect();
    if clean.trim().is_empty() { "Edit".to_string() } else { clean.trim().to_string() }
}

/// Even width and height, as the encoders need.
pub fn even_size((w, h): (u32, u32)) -> (u32, u32) {
    ((w.max(16) / 2) * 2, (h.max(16) / 2) * 2)
}

/// atempo filters for a speed (each atempo takes 0.5..2).
fn tempo(s: f64) -> String {
    if (s - 1.0).abs() < 1e-6 { String::new() } else { format!("atempo={s},") }
}

const AFORMAT: &str = "aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo";

/// The FFmpeg command for the whole edit. `size`: the finished video's
/// width and height (the first clip's). `hw`: decode on the graphics card.
#[allow(clippy::too_many_arguments)]
pub fn export_args(clips: &[ClipIn], audio: &[AudioIn], size: (u32, u32), enc: VideoEncoder, hw: bool, out: &Path, progress: bool) -> Vec<String> {
    let (w, h) = even_size(size);
    let mut a: Vec<String> = ["-hide_banner", "-loglevel", "error", "-y"].map(String::from).to_vec();
    if progress {
        a.extend(["-progress", "pipe:1", "-nostats"].map(String::from));
    }
    for c in clips {
        if hw {
            a.extend(["-hwaccel", "d3d11va"].map(String::from));
        }
        a.extend(["-ss".into(), secs(c.start), "-t".into(), secs(c.end - c.start), "-i".into(), c.file.to_string_lossy().into_owned()]);
    }
    for m in audio {
        a.extend(["-ss".into(), secs(m.start), "-t".into(), secs(m.end - m.start), "-i".into(), m.file.to_string_lossy().into_owned()]);
    }
    let mut g = Vec::new();
    let mut joined = String::new();
    let mut parts = 0;
    // In timeline order; a gap before a clip becomes black with silence.
    let mut order: Vec<usize> = (0..clips.len()).collect();
    order.sort_by(|&x, &y| clips[x].at.total_cmp(&clips[y].at));
    let mut cursor = 0.0_f64;
    for i in order {
        let c = &clips[i];
        let gap = c.at.max(0.0) - cursor;
        if gap > MIN_GAP {
            g.push(format!("color=c=black:s={w}x{h}:r={FPS}:d={},setsar=1,format=yuv420p[gv{i}]", secs(gap)));
            g.push(format!("anullsrc=r=48000:cl=stereo,atrim=duration={},{AFORMAT}[ga{i}]", secs(gap)));
            joined.push_str(&format!("[gv{i}][ga{i}]"));
            parts += 1;
        }
        cursor = cursor.max(c.at.max(0.0) + clip_length(c));
        let s = speed(c.speed);
        g.push(format!(
            "[{i}:v:0]setpts=(PTS-STARTPTS)/{s},fps={FPS},scale={w}:{h}:force_original_aspect_ratio=decrease,pad={w}:{h}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p[v{i}]"
        ));
        if mixes_sources(c) {
            // Each source at its own volume, mixed back into one.
            let mut ins = String::new();
            for (k, src) in c.sources.iter().enumerate() {
                g.push(format!("[{i}:a:{}]volume={},{AFORMAT}[s{i}_{k}]", src.index, vol(src.volume)));
                ins.push_str(&format!("[s{i}_{k}]"));
            }
            g.push(format!(
                "{ins}amix=inputs={}:duration=longest:dropout_transition=0:normalize=0,asetpts=PTS-STARTPTS,{}volume={},{AFORMAT}[a{i}]",
                c.sources.len(),
                tempo(s),
                vol(c.volume)
            ));
        } else if c.has_audio {
            g.push(format!("[{i}:a:0]asetpts=PTS-STARTPTS,{}volume={},{AFORMAT}[a{i}]", tempo(s), vol(c.volume)));
        } else {
            g.push(format!("anullsrc=r=48000:cl=stereo,atrim=duration={},{AFORMAT}[a{i}]", secs(clip_length(c))));
        }
        joined.push_str(&format!("[v{i}][a{i}]"));
        parts += 1;
    }
    g.push(format!("{joined}concat=n={parts}:v=1:a=1[vout][game]"));
    let first = clips.len();
    let mut mix = String::from("[game]");
    for (k, m) in audio.iter().enumerate() {
        let ms = (m.at.max(0.0) * 1000.0).round() as u64;
        g.push(format!("[{}:a:0]asetpts=PTS-STARTPTS,volume={},{AFORMAT},adelay={ms}:all=1[m{k}]", first + k, vol(m.volume)));
        mix.push_str(&format!("[m{k}]"));
    }
    if audio.is_empty() {
        g.push("[game]anull[aout]".into());
    } else {
        // The video's length decides; the files' own loudness stays as set.
        g.push(format!("{mix}amix=inputs={}:duration=first:dropout_transition=0:normalize=0[aout]", audio.len() + 1));
    }
    a.extend(["-filter_complex".into(), g.join(";"), "-map".into(), "[vout]".into(), "-map".into(), "[aout]".into()]);
    // H.264 plays everywhere (Discord, phones, browsers).
    a.extend(crate::edit::encode_args(enc, None, false));
    a.extend(["-c:a", "aac", "-b:a", "192k", "-t"].map(String::from));
    a.push(secs(total_length(clips)));
    // `out` may be a temporary name: always MP4.
    a.extend(["-movflags", "+faststart", "-f", "mp4"].map(String::from));
    a.push(out.to_string_lossy().into_owned());
    a
}

/// What FFmpeg says about a file: its video size and whether it has sound.
pub fn probe(ffmpeg_info: &str) -> (Option<(u32, u32)>, bool) {
    (crate::edit::video_size(ffmpeg_info), ffmpeg_info.lines().any(|l| l.contains("Audio:")))
}

/// Seconds done, from FFmpeg's "-progress" lines ("out_time_us=1234567").
pub fn progress_secs(line: &str) -> Option<f64> {
    let v = line.strip_prefix("out_time_us=").or_else(|| line.strip_prefix("out_time_ms="))?;
    v.trim().parse::<f64>().ok().filter(|n| *n >= 0.0).map(|us| us / 1_000_000.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn clip(file: &str, start: f64, end: f64, speed: f64, has_audio: bool) -> ClipIn {
        ClipIn { file: PathBuf::from(file), at: 0.0, start, end, volume: 1.0, speed, has_audio, sources: Vec::new() }
    }

    #[test]
    fn mixes_a_clips_sources_only_when_one_was_changed() {
        let mut c = clip("a.mp4", 0.0, 4.0, 1.0, true);
        c.sources = vec![SourceVolume { index: 1, volume: 1.0 }, SourceVolume { index: 2, volume: 1.0 }];
        let same = export_args(&[c], &[], (1920, 1080), VideoEncoder::Cpu, false, Path::new("o.mp4"), false).join(" ");
        assert!(same.contains("[0:a:0]asetpts") && !same.contains("[0:a:1]"), "all at 100%: track 1 as it is: {same}");
        let mut c = clip("a.mp4", 0.0, 4.0, 2.0, true);
        c.sources = vec![SourceVolume { index: 1, volume: 1.0 }, SourceVolume { index: 2, volume: 0.0 }];
        let a = export_args(&[c], &[], (1920, 1080), VideoEncoder::Cpu, false, Path::new("o.mp4"), false).join(" ");
        assert!(a.contains("[0:a:1]volume=1.000") && a.contains("[0:a:2]volume=0.000") && !a.contains("[0:a:0]"), "{a}");
        assert!(a.contains("[s0_0][s0_1]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0,asetpts=PTS-STARTPTS,atempo=2,volume=1.000"), "{a}");
    }

    #[test]
    fn joins_clips_and_mixes_audio_files() {
        let mut b = clip("b.mp4", 0.0, 8.0, 2.0, false);
        b.at = 12.0;
        let clips = [clip("a.mp4", 2.0, 12.0, 1.0, true), b];
        let audio = [AudioIn { file: PathBuf::from("song.mp3"), at: 1.5, start: 10.0, end: 30.0, volume: 0.4 }];
        let a = export_args(&clips, &audio, (1919, 1080), VideoEncoder::Nvenc, true, Path::new("out.mp4"), false).join(" ");
        assert!(a.contains("-hwaccel d3d11va -ss 2.000 -t 10.000 -i a.mp4"), "{a}");
        assert!(a.contains("-ss 10.000 -t 20.000 -i song.mp3"), "{a}");
        assert!(!a.contains("-hwaccel d3d11va -ss 10.000"), "audio files decode nothing on the card: {a}");
        assert!(a.contains("scale=1918:1080"), "even size: {a}");
        assert!(a.contains("[1:v:0]setpts=(PTS-STARTPTS)/2"), "{a}");
        assert!(a.contains("anullsrc=r=48000:cl=stereo,atrim=duration=4.000"), "a silent clip gets silence for its sped-up length: {a}");
        assert!(a.contains("color=c=black:s=1918x1080:r=60:d=2.000") && a.contains("[v0][a0][gv1][ga1][v1][a1]concat=n=3:v=1:a=1[vout][game]"), "the 2 s gap is black and silent: {a}");
        assert!(a.contains("[2:a:0]asetpts=PTS-STARTPTS,volume=0.400") && a.contains("adelay=1500:all=1[m0]"), "{a}");
        assert!(a.contains("[game][m0]amix=inputs=2:duration=first"), "{a}");
        assert!(a.contains("-c:v h264_nvenc") && a.contains("-c:a aac") && a.contains("-t 16.000"), "{a}");
        let none = export_args(&clips[..1], &[], (1920, 1080), VideoEncoder::Nvenc, false, Path::new("out.mp4"), true).join(" ");
        assert!(none.contains("[game]anull[aout]") && !none.contains("amix") && !none.contains("hwaccel"), "{none}");
        assert!(none.contains("-progress pipe:1"), "{none}");
        assert!(none.contains("[0:a:0]asetpts=PTS-STARTPTS,volume=1.000"), "no atempo at normal speed: {none}");
    }

    #[test]
    fn checks_what_the_editor_sends() {
        let p = |clips: Vec<EditClip>, audio: Vec<EditAudio>| EditProject { name: "x".into(), clips, audio };
        let c = |start: f64, end: f64| EditClip { path: "a.mp4".into(), at: 0.0, start, end, volume: 1.0, speed: 1.0, sources: Vec::new() };
        assert!(check(&p(vec![], vec![])).is_err());
        assert!(check(&p(vec![c(0.0, 5.0)], vec![])).is_ok());
        assert!(check(&p(vec![c(5.0, 5.0)], vec![])).is_err());
        let bad = EditAudio { path: "s.mp3".into(), at: -1.0, start: 0.0, end: 3.0, volume: 1.0 };
        assert!(check(&p(vec![c(0.0, 5.0)], vec![bad])).is_err());
        assert_eq!(speed(1.4), 1.5);
        assert_eq!(speed(9.0), 2.0);
        assert_eq!(file_stem("Haven: clutch / ace?"), "Haven clutch ace");
        assert_eq!(file_stem("  "), "Edit");
        assert!(is_audio_file(Path::new("x/Song.MP3")) && !is_audio_file(Path::new("x/clip.mp4")));
        assert_eq!(progress_secs("out_time_us=2500000"), Some(2.5));
        assert_eq!(progress_secs("frame=10"), None);
    }

    /// A real edit with real FFmpeg: two clips (one silent, one at double
    /// speed) and a song on top come out as one video of the right length.
    /// Skipped without FFmpeg.
    #[test]
    fn exports_a_real_edit() {
        let Some(ff) = crate::ffmpeg::locate() else {
            eprintln!("ffmpeg not found; skipping");
            return;
        };
        let dir = std::env::temp_dir().join(format!("crosspov-montage-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let run = |args: Vec<String>| std::process::Command::new(&ff).args(&args).output().unwrap();
        let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        let codec = VideoEncoder::Cpu.codec();
        let (a, b, song, out) = (dir.join("a.mp4"), dir.join("b.mp4"), dir.join("song.m4a"), dir.join("out.mp4"));
        // A clip with sound, a silent one at another size, and a song.
        let made = run([s(&["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono", "-map", "0:v", "-map", "1:a", "-map", "2:a", "-t", "4", "-vf", "format=nv12", "-c:v", codec, "-b:v", "2M", "-c:a", "aac", "-shortest"]), crate::tracks::names_args(&["Everything".into(), "Game".into()]), vec![a.to_string_lossy().into_owned()]].concat());
        assert!(made.status.success(), "{}", String::from_utf8_lossy(&made.stderr));
        let made = run([s(&["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=30", "-t", "4", "-vf", "format=nv12", "-c:v", codec, "-b:v", "1M"]), vec![b.to_string_lossy().into_owned()]].concat());
        assert!(made.status.success(), "{}", String::from_utf8_lossy(&made.stderr));
        let made = run([s(&["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono", "-t", "6", "-c:a", "aac", "-f", "mp4"]), vec![song.to_string_lossy().into_owned()]].concat());
        assert!(made.status.success(), "{}", String::from_utf8_lossy(&made.stderr));
        let info = |p: &Path| String::from_utf8_lossy(&run(vec!["-hide_banner".into(), "-i".into(), p.to_string_lossy().into_owned()]).stderr).into_owned();
        let (size, has_audio) = probe(&info(&a));
        assert_eq!((size, has_audio), (Some((640, 360)), true));
        let names = crate::tracks::read_names(&info(&a));
        assert_eq!(crate::tracks::sources(&names), vec![(1, "Game".to_string())], "{names:?}");
        assert!(!probe(&info(&b)).1);
        let clips = [
            ClipIn { file: a.clone(), at: 0.0, start: 0.5, end: 3.5, volume: 1.0, speed: 1.0, has_audio: true, sources: vec![SourceVolume { index: 1, volume: 0.5 }] },
            // A 1 s gap, then this one: black and silent in between.
            ClipIn { file: b.clone(), at: 4.0, start: 0.0, end: 4.0, volume: 1.0, speed: 2.0, has_audio: false, sources: Vec::new() },
        ];
        let audio = [AudioIn { file: song.clone(), at: 1.0, start: 0.0, end: 6.0, volume: 0.5 }];
        let done = run(export_args(&clips, &audio, size.unwrap(), VideoEncoder::Cpu, false, &out, false));
        assert!(done.status.success(), "{}", String::from_utf8_lossy(&done.stderr));
        let text = info(&out);
        let len = crate::ffmpeg::media_duration(&ff, &out).expect("length");
        assert!((len - 6.0).abs() < 0.3, "3 s + 1 s gap + 4 s at double speed = 6 s, got {len}: {text}");
        assert!(text.contains("640x360") && text.contains("Audio:"), "{text}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
