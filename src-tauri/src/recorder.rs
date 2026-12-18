//! The replay buffer: OBS (see obs.rs) starts with CrossPOV and stays
//! ready, records the game while it's open, and saves the last N seconds as
//! a clip on demand. FFmpeg only makes thumbnails and edits clips.

use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant, SystemTime},
};

use serde::Serialize;

use crate::{
    clips::{self, ClipInfo, ClipMeta, MY_CLIPS},
    ffmpeg::{self, NoWindow, VideoEncoder},
    games::{self, Game},
    settings::{Container, Settings},
};

const POLL: Duration = Duration::from_secs(2);
/// While VALORANT is closed, look for it less often: it takes longer than
/// this to load, so recording still starts before you're in a match.
const POLL_IDLE: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum RecState {
    /// Looking for FFmpeg and testing encoders, or getting OBS ready.
    Starting,
    /// FFmpeg is missing.
    NoFfmpeg,
    /// Ready; waiting for the game to open.
    Waiting,
    Recording,
    Error,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecorderStatus {
    pub state: RecState,
    /// Encoder in use, e.g. "NVIDIA NVENC".
    pub encoder: Option<String>,
    pub message: Option<String>,
    pub audio_warning: Option<String>,
    pub hotkey_error: Option<String>,
    /// The game being recorded (or about to be).
    pub game: Option<Game>,
    /// Whether the encoder in use can record H.265 (None until checked).
    pub hevc: Option<bool>,
}

impl RecorderStatus {
    fn new(state: RecState) -> Self {
        Self { state, encoder: None, message: None, audio_warning: None, hotkey_error: None, game: None, hevc: None }
    }
}

struct Inner {
    settings: Settings,
    status: RecorderStatus,
    /// Logged that the game's window isn't known yet (once per wait).
    waiting_for_window: bool,
    /// OBS, which records everything (see obs.rs): started with CrossPOV and
    /// kept running, pointed at the game when there is one.
    obs: Option<Arc<Mutex<crate::obs::Obs>>>,
    /// When OBS last failed to start or record: tried again 30 s later.
    obs_failed: Option<Instant>,
    /// Set before an update installs: stop recording and don't start again.
    halted: bool,
    /// Said that H.265 is set but this encoder records H.264 instead.
    told_no_hevc: bool,
}

pub type StatusListener = Box<dyn Fn(&RecorderStatus) + Send + Sync>;

#[derive(Clone)]
pub struct Recorder {
    inner: Arc<Mutex<Inner>>,
    work_dir: PathBuf,
    listener: Arc<StatusListener>,
    /// The status last sent to the app's window: only changes are sent.
    sent: Arc<Mutex<Option<RecorderStatus>>>,
    ffmpeg: Arc<Mutex<Option<(PathBuf, VideoEncoder)>>>,
    /// Whether each encoder can record H.265 here (tested once each; false
    /// once H.265 failed to record).
    hevc: Arc<Mutex<Vec<(VideoEncoder, bool)>>>,
    /// MP4 clips saved while a game was open, still with their index at the
    /// end: rewritten (index first) once no game is open, so the full-file
    /// copy never competes with the game for the disk.
    pending_faststart: Arc<Mutex<Vec<PathBuf>>>,
}

fn container_ext(c: Container) -> &'static str {
    match c {
        Container::Mp4 => "mp4",
        Container::Mkv => "mkv",
    }
}

/// A new clip's file: "Clip_2026-11-27_21-03-15.mp4" in the clip folder.
fn new_clip_path(clip_root: &Path, ext: &str) -> Result<PathBuf, String> {
    let out_dir = clip_root.join(MY_CLIPS);
    fs::create_dir_all(&out_dir).map_err(|e| format!("Could not create {}: {e}", out_dir.display()))?;
    let now = time::OffsetDateTime::now_local().unwrap_or_else(|_| time::OffsetDateTime::now_utc());
    let stamp = now
        .format(time::macros::format_description!("[year]-[month]-[day]_[hour]-[minute]-[second]"))
        .unwrap_or_else(|_| now_ms().to_string());
    let mut out = out_dir.join(format!("Clip_{stamp}.{ext}"));
    let mut n = 2;
    while out.exists() {
        out = out_dir.join(format!("Clip_{stamp}_{n}.{ext}"));
        n += 1;
    }
    Ok(out)
}

/// The recorded size for a `screen`-sized picture at the chosen resolution:
/// shrunk to its height (keeping the shape, even numbers), never enlarged.
fn obs_output_size(screen: (u32, u32), r: crate::settings::Resolution) -> (u32, u32) {
    let even = |v: u32| v & !1;
    match ffmpeg::target_height(r).filter(|h| *h < screen.1) {
        Some(h) => (even((u64::from(screen.0) * u64::from(h) / u64::from(screen.1)) as u32), even(h)),
        None => (even(screen.0), even(screen.1)),
    }
}

/// The picture size to record. Game window only: the window, except that a
/// window within a few pixels of its screen counts as the whole screen.
/// VALORANT's borderless window is 1 px short (1920x1079) whenever it isn't
/// in front; recording at that size gave 1920x1078 for the whole session.
fn capture_size(window: Option<(u32, u32)>, screen: Option<(u32, u32)>) -> Option<(u32, u32)> {
    let near = |w: (u32, u32), s: (u32, u32)| w.0.abs_diff(s.0) <= 8 && w.1.abs_diff(s.1) <= 8;
    match (window, screen) {
        (Some(w), Some(s)) if near(w, s) => Some(s),
        (w, s) => w.or(s),
    }
}

/// The same recording apart from a few pixels of size.
fn same_capture(a: Option<&crate::obs::Capture>, b: Option<&crate::obs::Capture>) -> bool {
    let near = |x: (u32, u32), y: (u32, u32)| x.0.abs_diff(y.0) <= 8 && x.1.abs_diff(y.1) <= 8;
    match (a, b) {
        (Some(a), Some(b)) => near(a.size, b.size) && near(a.out_size, b.out_size) && crate::obs::Capture { size: b.size, out_size: b.out_size, ..a.clone() } == *b,
        (None, None) => true,
        _ => false,
    }
}

/// Rewrites an MP4 with its index first, keeping its name and its date (the
/// date says when the clip ends, see `finish_clip`).
fn faststart_in_place(ffmpeg: &Path, clip: &Path) -> Result<(), String> {
    let modified = fs::metadata(clip).and_then(|m| m.modified()).map_err(|e| e.to_string())?;
    let tmp = clip.with_extension("mp4.part");
    let mut args = ffmpeg::faststart_args(clip, &tmp);
    args.insert(args.len() - 1, "-f".into());
    args.insert(args.len() - 1, "mp4".into());
    let done = run_ffmpeg(ffmpeg, &args).and_then(|()| {
        if fs::metadata(&tmp).map(|m| m.len()).unwrap_or(0) == 0 {
            return Err("empty copy".into());
        }
        fs::rename(&tmp, clip).map_err(|e| e.to_string())
    });
    if done.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    done?;
    if let Ok(f) = fs::File::options().write(true).open(clip) {
        let _ = f.set_modified(modified);
    }
    Ok(())
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn run_ffmpeg(ffmpeg: &Path, args: &[String]) -> Result<(), String> {
    let out = Command::new(ffmpeg)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        // Runs right after a clip, often mid-game: never ahead of the game.
        .background()
        .output()
        .map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(())
    } else {
        let text: String = String::from_utf8_lossy(&out.stderr).trim().chars().take(400).collect();
        Err(if text.is_empty() { format!("FFmpeg stopped ({}) without saying why", out.status) } else { text })
    }
}

impl Recorder {
    /// `work_dir` holds OBS's replay files until they become clips.
    pub fn new(settings: Settings, work_dir: PathBuf, listener: StatusListener) -> Self {
        Self {
            inner: Arc::new(Mutex::new(Inner {
                settings,
                status: RecorderStatus::new(RecState::Starting),
                waiting_for_window: false,
                obs: None,
                obs_failed: None,
                halted: false,
                told_no_hevc: false,
            })),
            work_dir,
            listener: Arc::new(listener),
            sent: Arc::new(Mutex::new(None)),
            ffmpeg: Arc::new(Mutex::new(None)),
            hevc: Arc::new(Mutex::new(Vec::new())),
            pending_faststart: Arc::new(Mutex::new(Vec::new())),
        }
    }

    /// Whether `enc` can record H.265 on this PC: a test encode the first
    /// time (FFmpeg must be ready), remembered after.
    pub fn hevc_ok(&self, enc: VideoEncoder) -> bool {
        if enc == VideoEncoder::Cpu {
            return false;
        }
        let mut known = self.hevc.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(&(_, ok)) = known.iter().find(|(e, _)| *e == enc) {
            return ok;
        }
        let Some((path, _)) = self.ffmpeg_tools() else { return false };
        let ok = ffmpeg::hevc_works(&path, enc);
        crate::trail(&format!("recording: {} {} record H.265", enc.label(), if ok { "can" } else { "can't" }));
        known.push((enc, ok));
        ok
    }

    /// H.265 failed to record with `enc`: H.264 from now on (this run).
    fn hevc_failed(&self, enc: VideoEncoder, why: &str) {
        crate::trail(&format!("recording: H.265 didn't work with {} ({why}); recording H.264 instead", enc.label()));
        let mut known = self.hevc.lock().unwrap_or_else(|e| e.into_inner());
        known.retain(|(e, _)| *e != enc);
        known.push((enc, false));
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn status(&self) -> RecorderStatus {
        self.lock().status.clone()
    }

    /// Tells the app's window, only when something changed (the recorder
    /// checks every 2 s; the window then doesn't redraw for nothing).
    fn send(&self, status: &RecorderStatus) {
        let mut sent = self.sent.lock().unwrap_or_else(|e| e.into_inner());
        if sent.as_ref() != Some(status) {
            *sent = Some(status.clone());
            drop(sent);
            (self.listener)(status);
        }
    }

    fn set_status(&self, f: impl FnOnce(&mut RecorderStatus)) {
        let status = {
            let mut inner = self.lock();
            f(&mut inner.status);
            inner.status.clone()
        };
        self.send(&status);
    }

    /// True while a game is being recorded (a clip can be saved).
    pub fn is_recording(&self) -> bool {
        self.lock().status.state == RecState::Recording
    }

    /// True while a real game (not the browser fallback) is open. Windows
    /// pop-ups then stay away: one over a windowed-fullscreen game takes it
    /// off its fast path and drops FPS for as long as it shows.
    pub fn in_game(&self) -> bool {
        self.lock().status.game.as_ref().is_some_and(|g| !g.is_browser())
    }

    pub fn set_hotkey_error(&self, err: Option<String>) {
        self.set_status(|s| s.hotkey_error = err);
    }

    /// New settings; OBS picks them up on its next check.
    pub fn update_settings(&self, settings: Settings) {
        self.lock().settings = settings;
    }

    /// Shown while the single exe downloads FFmpeg (`failed`: it couldn't, and will retry).
    pub fn show_tools_status(&self, message: String, failed: bool) {
        self.set_status(|s| {
            s.state = if failed { RecState::NoFfmpeg } else { RecState::Starting };
            s.message = Some(message);
        });
    }

    /// Stops recording for good (until the app restarts), e.g. so an update can replace its files.
    pub fn halt(&self) {
        let mut inner = self.lock();
        inner.halted = true;
        inner.obs = None;
    }

    /// Runs the supervisor loop on a background thread.
    pub fn spawn(&self) {
        let me = self.clone();
        thread::Builder::new()
            .name("recorder".into())
            .spawn(move || crate::keep_running(|| me.supervise()))
            .expect("spawn recorder thread");
    }

    fn supervise(&self) {
        crate::procs::end_leftover_ffmpeg();
        let Some(path) = ffmpeg::locate() else {
            self.set_status(|s| {
                *s = RecorderStatus { message: Some("FFmpeg is missing. Reinstall CrossPOV.".into()), ..RecorderStatus::new(RecState::NoFfmpeg) };
            });
            return;
        };
        let detected = ffmpeg::detect_encoder(&path);
        *self.ffmpeg.lock().unwrap_or_else(|e| e.into_inner()) = Some((path, detected));
        // Tested now, so the window knows early whether H.265 is possible.
        self.hevc_ok(detected);
        self.set_status(|s| {
            s.state = RecState::Waiting;
            s.message = None;
        });

        // Whole screen: four times a second, is the game in front? Then the
        // game (Game Capture) shows, else the screen below it.
        {
            let inner = self.inner.clone();
            let _ = thread::Builder::new().name("game-in-front".into()).spawn(move || loop {
                thread::sleep(Duration::from_millis(250));
                let (obs, game) = {
                    let i = inner.lock().unwrap_or_else(|e| e.into_inner());
                    (i.obs.clone(), i.status.game.clone())
                };
                let Some(obs) = obs else { continue };
                let in_front = game.as_ref().map(|g| !games::covered(g));
                // Busy (OBS is being set up): next time.
                let locked = obs.try_lock();
                if let Ok(mut o) = locked {
                    if let Some(in_front) = in_front {
                        o.show_game(in_front);
                    }
                }
            });
        }

        let always = std::env::var("CROSSPOV_ALWAYS_RECORD").is_ok_and(|v| v == "1");
        // Let the launch update check finish (or give up) first: a newer
        // version then installs before anything is recorded.
        crate::updater::wait_for_launch_check(Duration::from_secs(20));
        loop {
            let settings = self.lock().settings.clone();
            let game = games::detect(&settings).or_else(|| always.then(Game::desktop));
            let playing = game.is_some();
            if !game.as_ref().is_some_and(|g| !g.is_browser()) {
                self.finish_pending_faststart();
            }
            self.tick_obs(game, detected);
            thread::sleep(if playing { POLL } else { POLL_IDLE });
        }
    }

    /// One step of recording with OBS: keep OBS running (started with
    /// CrossPOV, restarted if it stops or the encoder settings change) and
    /// pointed at the game, or idle when there's none.
    fn tick_obs(&self, game: Option<Game>, detected: VideoEncoder) {
        let mut inner = self.lock();
        let settings = inner.settings.clone();
        // A browser (no game open) is recorded by its screen: Game Capture
        // can't hook a browser's picture.
        let browser = game.as_ref().is_some_and(|g| g.is_browser());
        let game_only = settings.capture == crate::settings::Capture::Window && !browser;
        let no_window = game_only && game.as_ref().is_some_and(|g| g.hwnd == 0);
        if no_window && !inner.waiting_for_window {
            crate::trail("recording: waiting for the game's window (Game window mode never records the desktop)");
        }
        inner.waiting_for_window = no_window;
        let want = game.is_some() && !inner.halted && !no_window;
        inner.status.game = game.clone();
        if inner.halted {
            return;
        }

        let encoder = ffmpeg::resolve_encoder(settings.encoder, detected);
        // H.265 where the card records it; H.264 otherwise, whatever the setting.
        let hevc_ok = self.hevc_ok(encoder);
        let hevc = settings.codec == crate::settings::Codec::H265 && hevc_ok;
        inner.status.hevc = Some(hevc_ok);
        let no_hevc = settings.codec == crate::settings::Codec::H265 && !hevc_ok;
        if no_hevc && !inner.told_no_hevc {
            crate::trail(&format!("recording: H.265 is set but {} can't record it; recording H.264", encoder.label()));
        }
        inner.told_no_hevc = no_hevc;
        let kbps = ffmpeg::bitrate_kbps_as(&settings, hevc);
        let plan = crate::tracks::plan(&settings);
        crate::tracks::set_current(&plan.names);
        let (session_on, light) = inner.obs.as_ref().map_or((false, false), |o| {
            let o = o.lock().unwrap_or_else(|e| e.into_inner());
            (o.profile.session_dir.is_some(), o.light)
        });
        let profile = crate::obs::Profile {
            encoder,
            hevc,
            kbps,
            buffer_seconds: settings.buffer_seconds,
            format: container_ext(settings.format),
            tracks: plan.names.clone(),
            replay_dir: self.work_dir.join("obs-replays"),
            session_dir: crate::autoclip::wanted_session(&self.work_dir, &settings, game.as_ref(), session_on),
            light,
        };
        // The recorder running, with these encoder settings?
        if let Some(obs) = inner.obs.clone() {
            let mut o = obs.lock().unwrap_or_else(|e| e.into_inner());
            if !o.alive() {
                crate::trail(&format!("recording: the recorder stopped; starting it again ({})", o.log_lines().last().cloned().unwrap_or_default()));
                drop(o);
                inner.obs = None;
            } else if o.profile != profile {
                let only_session = crate::obs::Profile { session_dir: profile.session_dir.clone(), ..o.profile.clone() } == profile;
                crate::trail(match (only_session, profile.session_dir.is_some()) {
                    (true, true) => "recording: recording the match for auto-clips",
                    (true, false) => "recording: stopped recording the match for auto-clips",
                    _ => "recording: encoder settings changed",
                });
                let title = game.as_ref().map(|g| crate::obs::window_names(g.hwnd).0).unwrap_or_default();
                if let Err(e) = o.set_profile(profile.clone(), &title) {
                    crate::trail(&format!("recording: the recorder couldn't change settings ({e}); restarting it"));
                    if hevc {
                        self.hevc_failed(encoder, &e);
                    }
                    drop(o);
                    inner.obs = None;
                }
            }
        }
        if inner.obs.is_none() {
            if inner.obs_failed.is_some_and(|t| t.elapsed() < Duration::from_secs(30)) {
                return;
            }
            let Some(dir) = crate::tools::obs_dir() else {
                inner.status.state = RecState::Starting;
                inner.status.message = Some("Getting the recorder ready (one-time download)…".into());
                let status = inner.status.clone();
                drop(inner);
                self.send(&status);
                return;
            };
            crate::trail(&format!("recording: starting the recorder ({})", encoder.label()));
            drop(inner);
            // OBS takes a few seconds to load: not while holding the lock.
            let launched = crate::obs::Obs::launch(&dir, profile);
            inner = self.lock();
            match launched {
                Ok(obs) => {
                    crate::trail("recording: the recorder is ready");
                    inner.obs = Some(Arc::new(Mutex::new(obs)));
                    inner.obs_failed = None;
                }
                Err(e) => {
                    crate::trail(&format!("recording: the recorder couldn't start ({e}); trying again in 30 s"));
                    inner.obs_failed = Some(Instant::now());
                    inner.status.state = RecState::Error;
                    inner.status.message = Some(format!("The recorder couldn't start: {e}"));
                    let status = inner.status.clone();
                    drop(inner);
                    self.send(&status);
                    return;
                }
            }
        }

        // What it should record now.
        let desired = game.as_ref().filter(|_| want).map(|g| {
            let size = if game_only { capture_size(g.window_size, g.screen_size) } else { g.screen_size }.unwrap_or((1920, 1080));
            let mut apps: Vec<(String, f32, u32)> =
                settings.apps.iter().zip(&plan.apps).filter(|(a, _)| a.enabled).map(|(a, t)| (a.exe.clone(), a.volume as f32 / 100.0, *t)).collect();
            // The browser's sound stands in for the game's, on the game's track.
            if browser && settings.game_audio && !apps.iter().any(|(e, _, _)| e.eq_ignore_ascii_case(&g.exe)) {
                apps.insert(0, (g.exe.clone(), settings.game_volume as f32 / 100.0, plan.game));
            }
            crate::obs::Capture {
                source: if game_only {
                    crate::obs::Source::Game { exe: g.exe.clone(), class: crate::obs::window_names(g.hwnd).1 }
                } else {
                    crate::obs::Source::Screen { origin: g.screen_origin, game: (g.hwnd != 0 && !browser).then(|| (g.exe.clone(), crate::obs::window_names(g.hwnd).1)) }
                },
                size,
                out_size: obs_output_size(size, settings.resolution),
                fps: settings.fps,
                game_audio: settings.game_audio.then(|| settings.game_volume as f32 / 100.0),
                desktop_audio: settings.audio_mode == crate::settings::AudioMode::Desktop,
                apps,
                mic: settings.microphone.then(|| settings.mic_volume as f32 / 100.0),
                mic_device: settings.mic_device.clone(),
                denoise_mic: settings.microphone && settings.mic_noise_suppression,
                game_track: plan.game,
                mic_track: plan.mic,
            }
        });
        let Some(obs) = inner.obs.clone() else { return };
        let current = obs.lock().unwrap_or_else(|e| e.into_inner()).capture.clone();
        // A line or two of size wobble (VALORANT reports 1080, then 1079)
        // isn't worth starting over: that would empty the replay buffer.
        if !same_capture(desired.as_ref(), current.as_ref()) {
            match &desired {
                Some(c) => crate::trail(&format!(
                    "recording: {} with {} ({}) {}x{} -> {}x{}, {} fps, {} Mbps",
                    game.as_ref().map_or("", |g| g.exe.as_str()),
                    if game_only { "Game Capture" } else { "Display Capture" },
                    encoder.label(),
                    c.size.0,
                    c.size.1,
                    c.out_size.0,
                    c.out_size.1,
                    c.fps,
                    kbps / 1000
                )),
                None => crate::trail("recording: stopped (game closed)"),
            }
            let title = game.as_ref().map(|g| crate::obs::window_names(g.hwnd).0).unwrap_or_default();
            drop(inner);
            let applied = obs.lock().unwrap_or_else(|e| e.into_inner()).apply(desired.clone(), &title);
            inner = self.lock();
            if let Err(e) = applied {
                crate::trail(&format!("recording: the recorder couldn't record ({e}); restarting it"));
                if hevc {
                    // Recording H.264 instead: try again now, not in 30 s.
                    self.hevc_failed(encoder, &e);
                    inner.obs = None;
                } else {
                    inner.obs = None;
                    inner.obs_failed = Some(Instant::now());
                }
            }
        }
        let recording = inner.obs.is_some() && desired.is_some();
        inner.status.state = if recording { RecState::Recording } else { RecState::Waiting };
        inner.status.encoder = recording.then(|| format!("{} ({})", if game_only { "Game Capture" } else { "Display Capture" }, encoder.label()));
        inner.status.message = None;
        let status = inner.status.clone();
        drop(inner);
        self.send(&status);
    }

    /// FFmpeg and the encoder it found, once known (used to cut clips too).
    pub fn ffmpeg_tools(&self) -> Option<(PathBuf, VideoEncoder)> {
        self.ffmpeg.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// Saves the last `buffer_seconds` as a clip.
    pub fn save_clip(&self, clip_root: &Path) -> Result<ClipInfo, String> {
        let (obs, settings, game, in_game) = {
            let inner = self.lock();
            let obs = inner.obs.clone().filter(|_| inner.status.state == RecState::Recording);
            let in_game = inner.status.game.as_ref().is_some_and(|g| !g.is_browser());
            (obs, inner.settings.clone(), inner.status.game.as_ref().map(|g| g.name.clone()), in_game)
        };
        let obs = obs.ok_or("Not recording right now. Clips are saved while a game is open.")?;
        self.save_obs_clip(clip_root, &obs, &settings, game.filter(|g| !g.is_empty()), in_game)
    }

    /// Puts the index first in the MP4 clips saved during a game, now that
    /// none is open. A clip open in the app can't be replaced yet: tried again
    /// next time (the clip plays meanwhile, it just loads slower).
    fn finish_pending_faststart(&self) {
        let todo = std::mem::take(&mut *self.pending_faststart.lock().unwrap_or_else(|e| e.into_inner()));
        if todo.is_empty() {
            return;
        }
        let Some(ffmpeg_path) = self.ffmpeg_tools().map(|(p, _)| p) else {
            self.pending_faststart.lock().unwrap_or_else(|e| e.into_inner()).extend(todo);
            return;
        };
        let mut retry = Vec::new();
        for clip in todo {
            match faststart_in_place(&ffmpeg_path, &clip) {
                Ok(()) => {}
                Err(e) if clip.is_file() => {
                    crate::trail(&format!("clip: index move for {} later ({e})", clip.display()));
                    retry.push(clip);
                }
                Err(_) => {} // Deleted meanwhile.
            }
        }
        self.pending_faststart.lock().unwrap_or_else(|e| e.into_inner()).extend(retry);
    }

    /// F9 while OBS records: OBS saves its replay buffer, which becomes the clip.
    fn save_obs_clip(&self, clip_root: &Path, session: &Mutex<crate::obs::Obs>, settings: &Settings, game: Option<String>, in_game: bool) -> Result<ClipInfo, String> {
        let ffmpeg_path = self.ffmpeg.lock().unwrap_or_else(|e| e.into_inner()).as_ref().map(|(p, _)| p.clone()).ok_or("FFmpeg not ready")?;
        // The replay ends now; its file is written (and copied) a moment later.
        let pressed = now_ms();
        let saved = {
            let mut s = session.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(h) = s.health() {
                crate::trail(&format!("clip: recorder {h}"));
            }
            for line in s.log_lines() {
                crate::trail(&format!("recorder: {line}"));
            }
            s.save_replay()?
        };
        // The replay ends where the encoder was, a little behind the key press
        // when it's busy: the clip's kill marks count from its real end.
        let (saved, lag) = saved;
        let pressed = pressed.saturating_sub((lag * 1000.0) as u64);
        let ext = saved.extension().and_then(|e| e.to_str()).unwrap_or(container_ext(settings.format)).to_string();
        let out = new_clip_path(clip_root, &ext)?;
        // OBS writes an MP4's index at the end; the app's player loads clips in
        // pieces and stutters on that (VLC doesn't mind). Copy it into the
        // clip folder with the index first: no re-encoding, same picture.
        // That reads and writes the whole file, so during a game it waits
        // until the game closes (players reported FPS drops right after a clip).
        let moved = ext == "mp4"
            && !in_game
            && run_ffmpeg(&ffmpeg_path, &ffmpeg::faststart_args(&saved, &out)).is_ok()
            && fs::metadata(&out).is_ok_and(|m| m.len() > 0);
        if moved {
            let _ = fs::remove_file(&saved);
        } else if fs::rename(&saved, &out).is_err() {
            // The replay is in CrossPOV's own folder; the clip folder may be on another drive.
            fs::copy(&saved, &out).map_err(|e| format!("Could not save clip: {e}"))?;
            let _ = fs::remove_file(&saved);
        }
        if ext == "mp4" && !moved {
            self.pending_faststart.lock().unwrap_or_else(|e| e.into_inner()).push(out.clone());
        }
        Ok(Self::finish_clip(clip_root, &out, &ffmpeg_path, settings, game, f64::from(settings.buffer_seconds), pressed))
    }

    /// Thumbnail, details and storage limit for a saved clip. `duration`: the
    /// buffer's length; `ended_ms`: when the replay was asked for.
    fn finish_clip(clip_root: &Path, out: &Path, ffmpeg_path: &Path, settings: &Settings, game: Option<String>, duration: f64, ended_ms: u64) -> ClipInfo {
        // Where the clip's moments are on the PC's clock (the match's kill
        // marks, pairing with a streamer's clip) comes from its end and its
        // length: the replay's real length (it starts at a keyframe, or is
        // shorter just after recording began), and its end when F9 was
        // pressed, not when the file was finished.
        let duration = ffmpeg::media_duration(ffmpeg_path, out).filter(|&d| d > 0.5 && d <= duration + 10.0).unwrap_or(duration);
        if let Ok(f) = fs::File::options().write(true).open(out) {
            let _ = f.set_modified(SystemTime::UNIX_EPOCH + std::time::Duration::from_millis(ended_ms));
        }
        let thumb = clips::thumb_path(clip_root, out);
        if let Some(dir) = thumb.parent() {
            let _ = fs::create_dir_all(dir);
        }
        let _ = run_ffmpeg(ffmpeg_path, &ffmpeg::thumbnail_args(out, &thumb));
        clips::write_meta(clip_root, out, &ClipMeta { duration_sec: Some(duration), game: game.clone(), ..ClipMeta::default() });
        if settings.prune_oldest {
            clips::prune(clip_root, settings.storage_limit_gb);
        }

        let size = fs::metadata(out).map(|m| m.len()).unwrap_or(0);
        ClipInfo {
            name: out.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default(),
            path: out.to_string_lossy().into_owned(),
            kind: clips::ClipKind::Mine,
            size_bytes: size,
            created_ms: ended_ms,
            duration_sec: Some(duration),
            thumb: thumb.is_file().then(|| thumb.to_string_lossy().into_owned()),
            streamer: None,
            round: None,
            moment: None,
            map: None,
            match_id: None,
            match_start_sec: None,
            vod_url: None,
            vod_start_sec: None,
            game,
            made_ms: None,
            agent: None,
            kills: None,
            marks: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::settings::Resolution;

    #[test]
    #[ignore = "needs FFmpeg"]
    fn faststart_in_place_keeps_name_and_date() {
        let ff = ffmpeg::locate().expect("FFmpeg (CROSSPOV_FFMPEG or PATH)");
        let dir = std::env::temp_dir().join(format!("crosspov-faststart-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let clip = dir.join("Clip.mp4");
        let made = Command::new(&ff)
            // The bundled FFmpeg only has testsrc2 and hardware/Media Foundation encoders.
            .args(["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=10:duration=2", "-vf", "format=nv12"])
            .args(["-c:v", if cfg!(windows) { "h264_mf" } else { "mpeg4" }])
            .arg(&clip)
            .status()
            .unwrap();
        assert!(made.success());
        let date = SystemTime::UNIX_EPOCH + Duration::from_secs(1_700_000_000);
        fs::File::options().write(true).open(&clip).unwrap().set_modified(date).unwrap();
        faststart_in_place(&ff, &clip).unwrap();
        let bytes = fs::read(&clip).unwrap();
        let moov = bytes.windows(4).position(|w| w == b"moov").unwrap();
        let mdat = bytes.windows(4).position(|w| w == b"mdat").unwrap();
        assert!(moov < mdat, "index first");
        assert_eq!(fs::metadata(&clip).unwrap().modified().unwrap(), date);
        assert!(!clip.with_extension("mp4.part").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn output_size_shrinks_to_the_chosen_height() {
        assert_eq!(obs_output_size((2560, 1440), Resolution::P1080), (1920, 1080));
        assert_eq!(obs_output_size((1568, 1080), Resolution::P1080), (1568, 1080), "never enlarged");
        assert_eq!(obs_output_size((1920, 1080), Resolution::Native), (1920, 1080));
    }

    #[test]
    fn a_window_a_pixel_short_of_the_screen_records_the_screen_size() {
        assert_eq!(capture_size(Some((1920, 1079)), Some((1920, 1080))), Some((1920, 1080)));
        assert_eq!(capture_size(Some((1280, 720)), Some((1920, 1080))), Some((1280, 720)), "a real window keeps its size");
        assert_eq!(capture_size(None, Some((1920, 1080))), Some((1920, 1080)));
        assert_eq!(capture_size(Some((1600, 900)), None), Some((1600, 900)));
    }
}
