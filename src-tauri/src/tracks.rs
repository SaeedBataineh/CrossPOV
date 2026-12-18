//! Which audio track each sound goes on in a clip. Track 1 always has
//! everything mixed (it's the one players, phones, Discord and browsers
//! play); every source also gets its own track (2-6) so the editor can mix
//! them separately. Sources share a track only when picked that way, or
//! when there are more of them than tracks.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;
use std::time::{Duration, SystemTime};

use crate::ffmpeg::NoWindow as _;

use crate::settings::{AudioMode, Settings};

/// OBS records at most 6 audio tracks.
pub const MAX_TRACKS: u32 = 6;
/// Track 1's name in clip files.
pub const MIX_NAME: &str = "Everything";

#[derive(Debug, Clone, PartialEq, Default)]
pub struct Plan {
    /// The game's (or the desktop's) own track; 0 when it isn't recorded.
    pub game: u32,
    pub mic: u32,
    /// Each of `Settings::apps`' own track, in order; 0 when not recorded.
    pub apps: Vec<u32>,
    /// Each track's name, track 1 first.
    pub names: Vec<String>,
}

/// "Discord.exe" -> "Discord"
pub fn app_name(exe: &str) -> String {
    let n = exe.strip_suffix(".exe").or_else(|| exe.strip_suffix(".EXE")).unwrap_or(exe);
    n.to_string()
}

/// Where each recorded source goes. Same rules as `trackPlan` in src/lib/tracks.ts.
pub fn plan(s: &Settings) -> Plan {
    let desktop = s.audio_mode == AudioMode::Desktop;
    // (name, picked track) for each source, game first, then the mic, then apps.
    let mut srcs: Vec<(String, u32)> = Vec::new();
    let game = s.game_audio.then(|| {
        srcs.push((if desktop { "Desktop".into() } else { "Game".into() }, s.game_track));
        srcs.len() - 1
    });
    let mic = s.microphone.then(|| {
        srcs.push(("Mic".into(), s.mic_track));
        srcs.len() - 1
    });
    let apps: Vec<Option<usize>> = s
        .apps
        .iter()
        .map(|a| {
            (a.enabled && !desktop).then(|| {
                srcs.push((app_name(&a.exe), a.track));
                srcs.len() - 1
            })
        })
        .collect();
    let picked = |t: u32| (2..=MAX_TRACKS).contains(&t);
    let mut taken: Vec<u32> = srcs.iter().map(|(_, t)| *t).filter(|t| picked(*t)).collect();
    let tracks: Vec<u32> = srcs
        .iter()
        .map(|(_, t)| {
            if picked(*t) {
                return *t;
            }
            let free = (2..=MAX_TRACKS).find(|n| !taken.contains(n)).unwrap_or(MAX_TRACKS);
            taken.push(free);
            free
        })
        .collect();
    let count = tracks.iter().copied().max().unwrap_or(1);
    let mut names = vec![MIX_NAME.to_string()];
    for n in 2..=count {
        let on: Vec<&str> = srcs.iter().zip(&tracks).filter(|(_, t)| **t == n).map(|((name, _), _)| name.as_str()).collect();
        names.push(if on.is_empty() { "Empty".into() } else { on.join(" + ") });
    }
    let at = |i: Option<usize>| i.map_or(0, |i| tracks[i]);
    Plan { game: at(game), mic: at(mic), apps: apps.into_iter().map(at).collect(), names }
}

/// The names of the tracks being recorded now, for naming them in clip files.
static CURRENT: Mutex<Vec<String>> = Mutex::new(Vec::new());

pub fn set_current(names: &[String]) {
    *CURRENT.lock().unwrap_or_else(|e| e.into_inner()) = names.to_vec();
}

/// FFmpeg arguments that name each audio track in the output (MP4 keeps
/// them as the track's handler name, MKV as its title), so the editor and
/// other video editors show "Game", "Mic", "Discord". Tracks the file
/// doesn't have are skipped by FFmpeg.
pub fn name_args() -> Vec<String> {
    let names = CURRENT.lock().unwrap_or_else(|e| e.into_inner()).clone();
    names_args(&names)
}

/// The names being recorded now, else what `s` would record (the app was
/// restarted since).
pub fn current_or(s: &Settings) -> Vec<String> {
    let names = CURRENT.lock().unwrap_or_else(|e| e.into_inner()).clone();
    if names.is_empty() { plan(s).names } else { names }
}

pub fn names_args(names: &[String]) -> Vec<String> {
    let mut a = Vec::new();
    if names.len() < 2 {
        return a;
    }
    for (i, n) in names.iter().enumerate() {
        a.push(format!("-metadata:s:a:{i}"));
        a.push(format!("handler_name={n}"));
        a.push(format!("-metadata:s:a:{i}"));
        a.push(format!("title={n}"));
    }
    a
}

/// A clip's audio tracks' names, from what FFmpeg prints about it ("" for
/// a track with no name of ours).
pub fn read_names(ffmpeg_info: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut in_audio = false;
    for line in ffmpeg_info.lines() {
        let t = line.trim();
        if t.starts_with("Stream #") {
            in_audio = t.contains(": Audio:");
            if in_audio {
                out.push(String::new());
            }
            continue;
        }
        if !in_audio {
            continue;
        }
        if let Some((k, v)) = t.split_once(':') {
            let k = k.trim().to_ascii_lowercase();
            let v = v.trim();
            let last = out.last_mut().expect("an audio stream was pushed");
            // OBS's MKV names tracks by title; our copies set both.
            if (k == "title" || (k == "handler_name" && last.is_empty())) && !v.is_empty() && v != "SoundHandler" {
                *last = v.to_string();
            }
        }
    }
    out
}

/// The clip's separate source tracks (2 and up), when track 1 is our full
/// mix and the rest are named sources: (stream index, name).
pub fn sources(names: &[String]) -> Vec<(usize, String)> {
    if names.len() < 2 || names[0] != MIX_NAME {
        return Vec::new();
    }
    names.iter().enumerate().skip(1).filter(|(_, n)| n.as_str() != "Empty").map(|(i, n)| (i, if n.is_empty() { format!("Track {}", i + 1) } else { n.clone() })).collect()
}

/// FFmpeg arguments that copy audio track `index` (0 = track 1) of `clip`
/// into an M4A, for the editor to play a source by itself.
pub fn extract_args(clip: &Path, index: usize, out: &Path) -> Vec<String> {
    let mut a: Vec<String> = ["-hide_banner", "-loglevel", "error", "-y", "-i"].map(String::from).to_vec();
    a.push(clip.to_string_lossy().into_owned());
    a.extend(["-map".into(), format!("0:a:{index}"), "-vn".into(), "-c".into(), "copy".into(), "-f".into(), "mp4".into()]);
    a.push(out.to_string_lossy().into_owned());
    a
}

/// A clip's separate source tracks, each copied to its own M4A in `dir`
/// (kept between calls, cleared after a few days): (track index, name, file).
/// Empty for a clip with only the full mix.
pub fn source_files(ff: &Path, clip: &Path, dir: &Path, run: fn(&Path, &[String]) -> Result<(), String>) -> Result<Vec<(usize, String, PathBuf)>, String> {
    let info = Command::new(ff).args(["-hide_banner", "-i"]).arg(clip).no_window().output().map(|o| String::from_utf8_lossy(&o.stderr).into_owned()).unwrap_or_default();
    let srcs = sources(&read_names(&info));
    if srcs.is_empty() {
        return Ok(Vec::new());
    }
    let key = crate::proxy::proxy_path(dir, clip).ok_or("Clip not found")?;
    let key = key.file_name().map(|n| n.to_string_lossy().chars().take(16).collect::<String>()).unwrap_or_default();
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    prune(dir);
    let mut out = Vec::new();
    for (i, name) in srcs {
        let file = dir.join(format!("{key}-a{i}.m4a"));
        if std::fs::metadata(&file).map(|m| m.len()).unwrap_or(0) == 0 {
            let part = dir.join(format!("{key}-a{i}.part"));
            if let Err(e) = run(ff, &extract_args(clip, i, &part)).and_then(|()| std::fs::rename(&part, &file).map_err(|e| e.to_string())) {
                let _ = std::fs::remove_file(&part);
                return Err(format!("Couldn't read the clip's audio tracks: {e}"));
            }
        }
        out.push((i, name, file));
    }
    Ok(out)
}

/// Deletes track copies older than 3 days.
fn prune(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let old = SystemTime::now() - Duration::from_secs(3 * 24 * 3600);
    for e in entries.flatten() {
        if e.metadata().and_then(|m| m.modified()).is_ok_and(|t| t < old) {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::settings::AppAudio;

    fn app(exe: &str, track: u32) -> AppAudio {
        AppAudio { exe: exe.into(), enabled: true, volume: 100, track }
    }

    #[test]
    fn each_source_gets_its_own_track() {
        let s = Settings { microphone: true, apps: vec![app("Discord.exe", 0), app("Spotify.exe", 0)], ..Settings::default() };
        let p = plan(&s);
        assert_eq!((p.game, p.mic, p.apps.clone()), (2, 3, vec![4, 5]));
        assert_eq!(p.names, ["Everything", "Game", "Mic", "Discord", "Spotify"]);
    }

    #[test]
    fn picked_tracks_are_kept_and_others_fill_around_them() {
        let s = Settings { microphone: true, game_track: 3, apps: vec![app("Discord.exe", 3)], ..Settings::default() };
        let p = plan(&s);
        assert_eq!((p.game, p.mic, p.apps.clone()), (3, 2, vec![3]));
        assert_eq!(p.names, ["Everything", "Mic", "Game + Discord"]);
    }

    #[test]
    fn more_sources_than_tracks_share_the_last() {
        let apps = (0..6).map(|i| app(&format!("App{i}.exe"), 0)).collect();
        let p = plan(&Settings { apps, ..Settings::default() });
        assert_eq!(p.apps, vec![3, 4, 5, 6, 6, 6]);
        assert_eq!(p.names.len(), 6);
    }

    #[test]
    fn off_sources_get_no_track() {
        let mut s = Settings { game_audio: false, apps: vec![AppAudio { enabled: false, ..app("Discord.exe", 0) }], ..Settings::default() };
        assert_eq!(plan(&s), Plan { game: 0, mic: 0, apps: vec![0], names: vec!["Everything".into()] });
        s.audio_mode = AudioMode::Desktop;
        s.game_audio = true;
        s.apps[0].enabled = true;
        let p = plan(&s);
        assert_eq!((p.game, p.apps.clone(), p.names.clone()), (2, vec![0], vec!["Everything".to_string(), "Desktop".into()]));
    }

    #[test]
    fn names_go_into_the_file_and_come_back() {
        let a = names_args(&["Everything".into(), "Game".into()]).join(" ");
        assert_eq!(a, "-metadata:s:a:0 handler_name=Everything -metadata:s:a:0 title=Everything -metadata:s:a:1 handler_name=Game -metadata:s:a:1 title=Game");
        assert!(names_args(&["Everything".into()]).is_empty(), "one track: nothing to name");
        let info = "  Stream #0:0[0x1](und): Video: h264\n    Metadata:\n      handler_name    : VideoHandler\n  Stream #0:1[0x2](und): Audio: aac\n    Metadata:\n      handler_name    : Everything\n  Stream #0:2[0x3](und): Audio: aac\n    Metadata:\n      handler_name    : SoundHandler\n  Stream #0:3: Audio: aac\n    Metadata:\n      title           : Discord\n";
        let names = read_names(info);
        assert_eq!(names, ["Everything", "", "Discord"]);
        assert_eq!(sources(&names), vec![(1, "Track 2".to_string()), (2, "Discord".to_string())]);
        assert!(sources(&["".into(), "".into()]).is_empty(), "older clips (no names) have no source tracks");
    }
}
