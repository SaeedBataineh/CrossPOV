//! Looking up running processes: is the game open, and which process
//! is an app's "main" one (whose audio tree we capture).

use std::{collections::HashMap, ffi::OsStr};

use serde::Serialize;
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};

/// The game's process. `CROSSPOV_GAME_EXE` overrides it for testing.
pub fn game_exe() -> String {
    std::env::var("CROSSPOV_GAME_EXE").unwrap_or_else(|_| "VALORANT-Win64-Shipping.exe".into())
}

/// Is the game open? One shared, cached look at the process list for the
/// whole app (the recorder, the match checker and the streamer downloader all
/// ask), refreshed at most every 2 s instead of each part scanning on its own.
pub fn game_running() -> bool {
    shared(|p| p.is_running(&game_exe()))
}

/// Runs `f` on the app's shared process list, re-read (names and parents
/// only) if it's over 2 s old. The audio mixer uses it too, to spot apps.
pub fn shared<T>(f: impl FnOnce(&Procs) -> T) -> T {
    use std::sync::{Mutex, OnceLock};
    use std::time::{Duration, Instant};
    static SHARED: OnceLock<Mutex<(Procs, Option<Instant>)>> = OnceLock::new();
    let shared = SHARED.get_or_init(|| Mutex::new((Procs { sys: System::new().ok() }, None)));
    let mut g = shared.lock().unwrap_or_else(|e| e.into_inner());
    if g.1.is_none_or(|t| t.elapsed() >= Duration::from_secs(2)) {
        g.0.refresh_light();
        g.1 = Some(Instant::now());
    }
    f(&g.0)
}

pub struct Procs {
    /// None if the OS refused to give us a process list (very unlikely).
    sys: Option<System>,
}

impl Procs {
    pub fn new() -> Self {
        let sys = System::new().map_err(|e| eprintln!("process list unavailable: {e}")).ok();
        let mut p = Self { sys };
        p.refresh();
        p
    }

    /// Re-reads the process list (names and parents only, which is cheap).
    pub fn refresh(&mut self) {
        if let Some(sys) = self.sys.as_mut() {
            let kind = ProcessRefreshKind::nothing().with_exe(UpdateKind::OnlyIfNotSet);
            sys.refresh_processes_specifics(ProcessesToUpdate::All, true, kind);
        }
    }

    /// Names and parents only: skips opening each new process to find its
    /// file path, which is most of the cost of a scan.
    pub fn refresh_light(&mut self) {
        if let Some(sys) = self.sys.as_mut() {
            sys.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing());
        }
    }

    /// Kills processes whose executable lives in `dir`, except `keep` (our own pid).
    pub fn kill_in_dir(&self, dir: &std::path::Path, keep: u32) {
        let Some(sys) = &self.sys else { return };
        for (pid, p) in sys.processes() {
            if pid.as_u32() != keep && p.exe().and_then(|e| e.parent()).is_some_and(|d| d == dir) {
                p.kill();
            }
        }
    }

    /// Kills processes whose executable is anywhere inside `dir`, except `keep`.
    pub fn kill_under(&self, dir: &std::path::Path, keep: u32) {
        let Some(sys) = &self.sys else { return };
        for (pid, p) in sys.processes() {
            if pid.as_u32() != keep && p.exe().is_some_and(|e| e.starts_with(dir)) {
                p.kill();
            }
        }
    }

    /// How many processes run from anywhere inside `dir`.
    pub fn count_under(&self, dir: &std::path::Path) -> usize {
        self.sys.as_ref().map_or(0, |s| s.processes().values().filter(|p| p.exe().is_some_and(|e| e.starts_with(dir))).count())
    }

    pub fn pid_running(&self, pid: u32) -> bool {
        self.sys.as_ref().is_some_and(|s| s.process(sysinfo::Pid::from_u32(pid)).is_some())
    }

    pub fn is_running(&self, exe: &str) -> bool {
        let Some(sys) = &self.sys else { return false };
        sys.processes_by_exact_name(OsStr::new(exe)).next().is_some()
            || sys.processes().values().any(|p| p.name().eq_ignore_ascii_case(exe))
    }

    /// Processes named `exe` whose parent is not also `exe`. Capturing these
    /// "roots" includes all their children, e.g. Discord's voice process.
    pub fn root_pids(&self, exe: &str) -> Vec<u32> {
        let Some(sys) = &self.sys else { return Vec::new() };
        let procs = sys.processes();
        let is_exe = |pid: &Pid| procs.get(pid).is_some_and(|p| p.name().eq_ignore_ascii_case(exe));
        let mut roots: Vec<u32> = procs
            .iter()
            .filter(|(pid, p)| is_exe(pid) && !p.parent().is_some_and(|parent| is_exe(&parent)))
            .map(|(pid, _)| pid.as_u32())
            .collect();
        roots.sort_unstable();
        roots
    }

    /// Every running program's name, in lower case: one pass over the
    /// process list, for checking many names at once.
    pub fn running_names(&self) -> std::collections::HashSet<String> {
        let Some(sys) = &self.sys else { return Default::default() };
        sys.processes().values().map(|p| p.name().to_string_lossy().to_lowercase()).collect()
    }

    /// Full path of a running program, by its exe name.
    pub fn exe_path(&self, exe: &str) -> Option<std::path::PathBuf> {
        let sys = self.sys.as_ref()?;
        sys.processes().values().filter(|p| p.name().eq_ignore_ascii_case(exe)).find_map(|p| p.exe().map(|e| e.to_path_buf()))
    }

    /// Exe names for the given process IDs.
    pub fn names(&self, pids: &[u32]) -> HashMap<u32, String> {
        let Some(sys) = &self.sys else { return HashMap::new() };
        pids.iter()
            .filter_map(|&pid| {
                sys.process(Pid::from_u32(pid)).map(|p| (pid, p.name().to_string_lossy().into_owned()))
            })
            .collect()
    }
}

/// An app that is playing (or has played) sound, for the "Add app" picker.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioApp {
    pub exe: String,
}

/// Programs that make sound but aren't apps anyone wants in a clip:
/// CrossPOV itself (its beep, its window's web view, its recorder and
/// FFmpeg), WebView2 (the web view inside CrossPOV and many other apps) and
/// Windows' own helpers.
fn is_helper(exe: &str) -> bool {
    const HELPERS: &[&str] = &[
        "msedgewebview2.exe",
        "ffmpeg.exe",
        "audiodg.exe",
        "svchost.exe",
        "explorer.exe",
        "dwm.exe",
        "csrss.exe",
        "runtimebroker.exe",
        "applicationframehost.exe",
        "shellexperiencehost.exe",
        "startmenuexperiencehost.exe",
        "searchhost.exe",
        "searchapp.exe",
        "textinputhost.exe",
        "systemsettings.exe",
        "lockapp.exe",
        "sndvol.exe",
        "nvcontainer.exe",
        "nvidia overlay.exe",
        "nvidia share.exe",
        "gamebar.exe",
        "gamebarftserver.exe",
        "xboxgamebarwidgets.exe",
    ];
    let e = exe.to_lowercase();
    let me = std::env::current_exe().ok().and_then(|p| p.file_name().map(|n| n.to_string_lossy().to_lowercase()));
    e.starts_with("crosspov") || me.as_deref() == Some(e.as_str()) || HELPERS.contains(&e.as_str())
}

/// Apps with an audio session right now, minus the game, CrossPOV and system sounds.
pub fn audio_apps() -> Vec<AudioApp> {
    #[cfg(windows)]
    let pids = crate::win_audio::audio_session_pids();
    #[cfg(not(windows))]
    let pids: Vec<u32> = Vec::new();

    let procs = Procs::new();
    let game = game_exe().to_lowercase();
    let mut names: Vec<String> = procs
        .names(&pids)
        .into_values()
        .filter(|n| n.to_lowercase() != game && !is_helper(n))
        .collect();
    names.sort_by_key(|n| n.to_lowercase());
    names.dedup_by(|a, b| a.eq_ignore_ascii_case(b));
    names.into_iter().map(|exe| AudioApp { exe }).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hides_crosspov_and_helpers_from_the_apps_list() {
        for exe in ["CrossPOV.exe", "crosspov-recorder.exe", "msedgewebview2.exe", "ffmpeg.exe", "audiodg.exe", "ShellExperienceHost.exe"] {
            assert!(is_helper(exe), "{exe}");
        }
        for exe in ["Discord.exe", "Spotify.exe", "chrome.exe", "TeamSpeak.exe"] {
            assert!(!is_helper(exe), "{exe}");
        }
    }

    #[test]
    fn finds_this_test_process_as_a_root() {
        let procs = Procs::new();
        let me = std::process::id();
        let name = procs.names(&[me]).remove(&me).expect("own process listed");
        assert!(procs.is_running(&name));
        assert!(procs.root_pids(&name).contains(&me) || !procs.root_pids(&name).is_empty());
    }
}

/// Ends `child` together with CrossPOV, however CrossPOV closes (Quit, an
/// update, a crash): Windows closes our job when we go, and with it every
/// process in it. An FFmpeg left running had kept recording the whole screen,
/// without sound, into the same buffer as the next run's, mixing into clips.
#[cfg(windows)]
pub fn tie_to_app(child: &std::process::Child) {
    use std::os::windows::io::AsRawHandle;
    use std::sync::OnceLock;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    struct Job(HANDLE);
    // SAFETY: a job handle can be used from any thread.
    unsafe impl Send for Job {}
    unsafe impl Sync for Job {}
    static JOB: OnceLock<Option<Job>> = OnceLock::new();
    let job = JOB.get_or_init(|| {
        // SAFETY: plain Win32 calls on a handle we own for the whole run (never
        // closed: Windows closes it as we exit, which is the point).
        unsafe {
            let job = CreateJobObjectW(None, PCWSTR::null()).ok()?;
            let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
            .ok()?;
            Some(Job(job))
        }
    });
    if let Some(job) = job {
        // SAFETY: the child's handle is valid while `child` is alive.
        if let Err(e) = unsafe { AssignProcessToJobObject(job.0, HANDLE(child.as_raw_handle())) } {
            crate::trail(&format!("recording: couldn't tie FFmpeg to CrossPOV ({e})"));
        }
    }
}

#[cfg(not(windows))]
pub fn tie_to_app(_child: &std::process::Child) {}

/// FFmpegs left running by an earlier CrossPOV (closed before this fix, or
/// killed): end them before recording, so only ours writes the buffer.
pub fn end_leftover_ffmpeg() {
    if !cfg!(windows) {
        return; // Elsewhere FFmpeg is the system's, shared with other programs.
    }
    // Downloaded FFmpegs (any version), and the one next to the app.
    // And the slim OBS (any version), which records full-screen games.
    let places: Vec<std::path::PathBuf> = crate::tools::ffmpeg_root().into_iter().chain(crate::ffmpeg::locate()).chain(crate::tools::obs_root()).collect();
    let procs = Procs::new();
    for place in places {
        let n = procs.count_under(&place);
        if n > 0 {
            crate::trail(&format!("recording: ended {n} FFmpeg left running by an earlier CrossPOV"));
            procs.kill_under(&place, std::process::id());
        }
    }
}
