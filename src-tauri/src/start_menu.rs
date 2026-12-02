//! A "CrossPOV" Start Menu shortcut for the downloaded CrossPOV.exe.
//!
//! The installer makes one, but most players just download CrossPOV.exe and
//! run it. Without a shortcut, Windows search lists the bare file as
//! "CrossPOV.exe". So on each launch, if there is no shortcut, or its
//! target is gone (the exe was moved or deleted), we point it at this exe.
//! A shortcut that still works, such as the installer's, is left alone.

use std::path::{Path, PathBuf};

const LINK_NAME: &str = "CrossPOV.lnk";

/// Where the per-user Start Menu keeps its program shortcuts.
fn programs_dir() -> Option<PathBuf> {
    let appdata = std::env::var_os("APPDATA")?;
    Some(PathBuf::from(appdata).join(r"Microsoft\Windows\Start Menu\Programs"))
}

/// Whether to (re)write the shortcut. `current` is `None` when there is no
/// shortcut, `Some(None)` when there is one we couldn't read, and
/// `Some(Some(target))` otherwise.
fn needs_link(current: Option<Option<&Path>>, target_exists: impl Fn(&Path) -> bool) -> bool {
    match current {
        None | Some(None) => true,
        Some(Some(target)) => !target_exists(target),
    }
}

/// Runs in the background at startup. Release builds only, so a dev build
/// never takes over the player's shortcut.
pub fn ensure_shortcut() {
    if cfg!(debug_assertions) {
        return;
    }
    let (Some(dir), Ok(exe)) = (programs_dir(), std::env::current_exe()) else { return };
    let link = dir.join(LINK_NAME);
    let current = if link.exists() { Some(imp::read_target(&link)) } else { None };
    if !needs_link(current.as_ref().map(|t| t.as_deref()), Path::exists) {
        return;
    }
    let _ = std::fs::create_dir_all(&dir);
    match imp::write_link(&link, &exe) {
        Ok(()) => crate::trail(&format!("start menu shortcut -> {}", exe.display())),
        Err(e) => crate::trail(&format!("start menu shortcut failed: {e}")),
    }
}

#[cfg(windows)]
mod imp {
    use std::path::{Path, PathBuf};

    use windows::{
        core::{Interface, HSTRING},
        Win32::{
            System::Com::{CoCreateInstance, CoInitializeEx, CoUninitialize, IPersistFile, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, STGM_READ},
            UI::Shell::{IShellLinkW, ShellLink},
        },
    };

    /// COM for the current thread, released when dropped.
    struct Com;
    impl Com {
        fn init() -> Self {
            unsafe {
                let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
            }
            Com
        }
    }
    impl Drop for Com {
        fn drop(&mut self) {
            unsafe { CoUninitialize() }
        }
    }

    pub fn read_target(link: &Path) -> Option<PathBuf> {
        let _com = Com::init();
        unsafe {
            let shell: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).ok()?;
            shell.cast::<IPersistFile>().ok()?.Load(&HSTRING::from(link), STGM_READ).ok()?;
            let mut buf = [0u16; 1024];
            shell.GetPath(&mut buf, std::ptr::null_mut(), 0).ok()?;
            let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
            (len > 0).then(|| PathBuf::from(String::from_utf16_lossy(&buf[..len])))
        }
    }

    pub fn write_link(link: &Path, exe: &Path) -> Result<(), String> {
        let _com = Com::init();
        unsafe {
            let shell: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).map_err(|e| e.to_string())?;
            shell.SetPath(&HSTRING::from(exe)).map_err(|e| e.to_string())?;
            if let Some(dir) = exe.parent() {
                shell.SetWorkingDirectory(&HSTRING::from(dir)).map_err(|e| e.to_string())?;
            }
            shell.SetIconLocation(&HSTRING::from(exe), 0).map_err(|e| e.to_string())?;
            shell.SetDescription(&HSTRING::from("CrossPOV")).map_err(|e| e.to_string())?;
            shell.cast::<IPersistFile>().map_err(|e| e.to_string())?.Save(&HSTRING::from(link), true).map_err(|e| e.to_string())
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use std::path::{Path, PathBuf};

    pub fn read_target(_link: &Path) -> Option<PathBuf> {
        None
    }

    pub fn write_link(_link: &Path, _exe: &Path) -> Result<(), String> {
        Err("Start Menu shortcuts are Windows only".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn makes_a_missing_shortcut() {
        assert!(needs_link(None, |_| true));
    }

    #[test]
    fn repairs_an_unreadable_shortcut() {
        assert!(needs_link(Some(None), |_| true));
    }

    #[test]
    fn repairs_a_shortcut_to_a_moved_exe() {
        assert!(needs_link(Some(Some(Path::new(r"C:\Users\me\Downloads\CrossPOV.exe"))), |_| false));
    }

    #[test]
    fn leaves_a_working_shortcut_alone() {
        // e.g. the installer's, even when another copy is running
        assert!(!needs_link(Some(Some(Path::new(r"C:\Users\me\AppData\Local\CrossPOV\crosspov.exe"))), |_| true));
    }
}
