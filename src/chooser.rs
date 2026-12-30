//! File dialogs belonging to Chrome on X11. Only the desktop supplies paths.
use crate::{files, server::AppState, staging, windows::Windows};
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    Json,
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Write},
    path::Path,
    process::{Command, Stdio},
};

fn helper(pid: u32, title: &str, path: &Path) -> Command {
    let mut command = Command::new("/usr/bin/python3");
    command
        .args(["-I", "-c", include_str!("chooser.py")])
        .arg(pid.to_string())
        .arg(title)
        .arg(path)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    command
}

pub(crate) fn offer(s: &AppState) -> Option<Value> {
    let w = Windows::open(s.display.as_deref()).ok()?;
    let window = w.chrome_dialog()?;
    if w.is_open_dialog(window) {
        return s
            .files
            .upload
            .then(|| json!({"t":"chooser","window":window}));
    }
    // Save titles vary by MIME type. Check for the actual save-name field.
    if !s.files.download {
        return None;
    }
    let pid = *w.values(window, "_NET_WM_PID").first()?;
    let result = helper(pid, &w.title(window), Path::new(""))
        .arg("save")
        .output()
        .ok()?;
    if !result.status.success() || w.chrome_dialog()? != window {
        return None;
    }
    let name: String = serde_json::from_slice(&result.stdout).ok()?;
    files::clean_name(&name)?;
    Some(json!({"t":"chooser","window":window,"save":name}))
}

/// Authorize activation only after the targeted GTK entry has been populated.
pub(crate) fn activate(
    s: &AppState,
    window: u32,
    path: &Path,
    save: Option<&str>,
    valid: impl Fn() -> bool,
) -> Option<bool> {
    let w = Windows::open(s.display.as_deref()).ok()?;
    let current = || {
        w.chrome_dialog() == Some(window) && w.is_open_dialog(window) == save.is_none() && valid()
    };
    if !current() {
        return None;
    }
    let pid = *w.values(window, "_NET_WM_PID").first()?;
    let title = w.title(window);
    let mut command = helper(pid, &title, path);
    if let Some(name) = save {
        command.args(["save", name]);
    }
    let mut child = command.stdin(Stdio::piped()).spawn().ok()?;
    let mut line = String::new();
    let ready = BufReader::new(child.stdout.take()?)
        .read_line(&mut line)
        .is_ok()
        && line == "ready\n"
        && current()
        && w.values(window, "_NET_WM_PID").first() == Some(&pid)
        && w.title(window) == title;
    if let Some(mut input) = child.stdin.take() {
        if ready {
            let _ = input.write_all(b"open\n");
        }
    }
    Some(child.wait().ok()?.success() && ready)
}

/// Navigate the existing Open dialog to the configured server folder.
pub(crate) fn show_folder(s: &AppState, window: u32) {
    let folder = s.files.root.join(&s.files.default_dir);
    if let Ok(path) = folder.canonicalize() {
        if path.starts_with(&s.files.root) && path.is_dir() {
            activate(s, window, &path.join(""), None, || path.is_dir());
        }
    }
}

#[derive(serde::Deserialize)]
pub(crate) struct Save {
    window: u32,
    name: String,
    local: bool,
}

pub(crate) async fn save(
    State(s): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<Save>,
) -> Result<Json<Value>, StatusCode> {
    if s.read_only || !s.files.download || !headers.contains_key(files::UPLOAD_HEADER) {
        return Err(StatusCode::FORBIDDEN);
    }
    static SAVE: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
    let _permit = SAVE.try_acquire().map_err(|_| StatusCode::CONFLICT)?;
    let name = files::clean_name(&req.name)
        .ok_or(StatusCode::BAD_REQUEST)?
        .to_string();
    let files = s.files.clone();
    let (dir, staged) = if req.local {
        let tmp = staging::Directory::new().ok_or(StatusCode::INSUFFICIENT_STORAGE)?;
        (tmp.0.clone(), Some(tmp))
    } else {
        let args = HashMap::from([("name".into(), req.name.clone())]);
        let (dir, _) = files::destination(&files, &args)
            .await
            .map_err(|e| e.status())?;
        let dir = dir.canonicalize().map_err(|_| StatusCode::NOT_FOUND)?;
        if !dir.starts_with(&files.root) {
            return Err(StatusCode::FORBIDDEN);
        }
        (dir, None)
    };
    let path = tokio::task::spawn_blocking(move || {
        let path = files::unique(&dir, &name);
        let ok = activate(&s, req.window, &path, Some(&req.name), || {
            dir.canonicalize().ok().as_ref() == Some(&dir)
                && path
                    .symlink_metadata()
                    .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
        });
        (ok == Some(true)).then_some(path)
    })
    .await
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
    .ok_or(StatusCode::CONFLICT)?;
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or(StatusCode::BAD_REQUEST)?;
    let key = if let Some(tmp) = staged {
        staging::Downloads::register(&files, tmp, name.to_string())
            .ok_or(StatusCode::INTERNAL_SERVER_ERROR)?
    } else {
        files.rel(&path)
    };
    Ok(Json(json!({"path":key,"name":name})))
}
