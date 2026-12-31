//! What phones have instead of the desktop's panels: the open windows, with pictures, to
//! switch between or close, and the programs to start. The page draws it
//! (web/src/client/home.ts).

use crate::gesture::{is_browser, is_terminal};
use crate::shortcuts::{now, Shortcuts};
use crate::windows::Windows;
use axum::extract::{Query, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use parking_lot::Mutex;
use serde::Deserialize;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};
use x11rb::protocol::composite::ConnectionExt as _;
use x11rb::protocol::xproto::{ConnectionExt as _, ImageFormat};

/// The size of a window's picture at most.
const PICTURE: (usize, usize) = (360, 640);
/// Icons are shown at up to this size.
const ICON: u32 = 128;
/// Programs are looked up again after this long, or once one was added or removed.
const KEEP: Duration = Duration::from_secs(300);

/// A program that can be started, from its .desktop file.
#[derive(Clone, Debug, Default, PartialEq)]
struct App {
    id: String,
    name: String,
    exec: Vec<String>,
    icon: String,
    /// The class of its windows, in lower case, if the file tells.
    class: String,
    settings: bool,
    browser: bool,
    /// On the desktop, or one of the programs everyone needs.
    common: bool,
}

struct Home {
    display: Option<String>,
    apps: Mutex<Option<Kept>>,
    shortcuts: Shortcuts,
}

struct Kept {
    at: Instant,
    changed: Vec<Option<SystemTime>>,
    apps: Arc<Apps>,
}

#[derive(Default)]
struct Apps {
    list: Vec<App>,
    /// Icon files by the program's id.
    icons: HashMap<String, PathBuf>,
}

/// Splits an Exec line into arguments, leaving out the places for files.
fn split(exec: &str) -> Vec<String> {
    let mut args = Vec::new();
    let mut arg: Option<String> = None;
    let mut quoted = false;
    let mut chars = exec.chars();
    while let Some(c) = chars.next() {
        match c {
            '"' => {
                quoted = !quoted;
                arg.get_or_insert_default();
            }
            '\\' => arg.get_or_insert_default().extend(chars.next()),
            '%' if !quoted => {
                if chars.next() == Some('%') {
                    arg.get_or_insert_default().push('%');
                }
            }
            c if c.is_whitespace() && !quoted => args.extend(arg.take()),
            c => arg.get_or_insert_default().push(c),
        }
    }
    args.extend(arg);
    args
}

/// Reads a .desktop file; `None` for what doesn't belong in a menu.
fn parse(id: &str, text: &str) -> Option<App> {
    let entry = text
        .lines()
        .skip_while(|l| l.trim() != "[Desktop Entry]")
        .skip(1)
        .take_while(|l| !l.starts_with('['));
    let keys: HashMap<&str, &str> = entry
        .filter(|l| !l.starts_with('#'))
        .filter_map(|l| l.split_once('='))
        .map(|(k, v)| (k.trim(), v.trim()))
        .collect();
    let get = |k: &str| keys.get(k).copied().unwrap_or("");
    let has = |k: &str, what: &str| get(k).split(';').any(|v| v.eq_ignore_ascii_case(what));
    let shown = get("OnlyShowIn").is_empty() || has("OnlyShowIn", "XFCE");
    if get("Type") != "Application"
        || get("NoDisplay") == "true"
        || get("Hidden") == "true"
        || get("Terminal") == "true"
        || !shown
        || has("NotShowIn", "XFCE")
        // Would end the session the desktop lives in.
        || id.contains("logout")
    {
        return None;
    }
    let exec = split(get("Exec"));
    let name = ["Name[zh_CN]", "Name[zh]", "Name"]
        .iter()
        .find_map(|k| keys.get(k).filter(|v| !v.is_empty()))?;
    (!exec.is_empty()).then(|| App {
        id: id.into(),
        name: name.to_string(),
        exec,
        icon: get("Icon").into(),
        class: get("StartupWMClass").to_lowercase(),
        settings: has("Categories", "Settings"),
        browser: has("Categories", "WebBrowser"),
        common: false,
    })
}

fn home_dir() -> PathBuf {
    std::env::var_os("HOME").map_or("/".into(), PathBuf::from)
}

/// Where programs and icons are described, the user's own first.
fn data_dirs() -> Vec<PathBuf> {
    let own = std::env::var_os("XDG_DATA_HOME").map(PathBuf::from);
    let mut dirs = vec![own.unwrap_or_else(|| home_dir().join(".local/share"))];
    let shared = std::env::var("XDG_DATA_DIRS").unwrap_or_default();
    let usual = "/usr/local/share:/usr/share:/var/lib/snapd/desktop";
    let secondary = std::env::var_os("VOXL_WORKSPACE").is_some();
    for dir in shared.split(':').chain(usual.split(':')) {
        if secondary && dir.trim_end_matches('/') == "/var/lib/snapd/desktop" {
            continue;
        }
        let dir = PathBuf::from(dir.trim_end_matches('/'));
        if dir.is_absolute() && !dirs.contains(&dir) {
            dirs.push(dir);
        }
    }
    dirs
}

fn read_apps(dir: &Path) -> Vec<App> {
    let files = std::fs::read_dir(dir).into_iter().flatten().flatten();
    let mut apps: Vec<App> = files
        .filter_map(|f| {
            let name = f.file_name().into_string().ok()?;
            let id = name.strip_suffix(".desktop")?;
            parse(id, &std::fs::read_to_string(f.path()).ok()?)
        })
        .collect();
    apps.sort_by(|a, b| a.id.cmp(&b.id));
    apps
}

/// Xfce's names for whichever terminal, file manager and browser is preferred.
const TERMINAL: &str = "xfce4-terminal-emulator";
const FILES: &str = "xfce4-file-manager";
const BROWSER: &str = "xfce4-web-browser";

/// The programs people start most come first: those they put on the desktop or installed
/// themselves, and a browser, a terminal and a file manager.
fn choose(desktop: Vec<App>, own: Vec<App>, shared: Vec<App>) -> Vec<App> {
    let mut list: Vec<App> = Vec::new();
    let mut add = |app: App, common: bool| {
        if !list.iter().any(|a| a.id == app.id || a.name == app.name) {
            list.push(App { common, ..app });
        }
    };
    let put = desktop.into_iter().chain(own);
    let mut browser = false;
    for app in put {
        browser |= app.browser;
        add(app, true);
    }
    for id in [BROWSER, TERMINAL, FILES] {
        if id != BROWSER || !browser {
            if let Some(app) = shared.iter().find(|a| a.id == id) {
                add(app.clone(), true);
            }
        }
    }
    let (settings, mut rest): (Vec<App>, Vec<App>) = shared
        .into_iter()
        .filter(|a| a.id != BROWSER)
        .partition(|a| a.settings);
    rest.extend(settings);
    for app in rest {
        add(app, false);
    }
    list
}

/// How well an icon file suits: large enough comes first, then the generic theme.
fn suits(path: &Path) -> u32 {
    let text = path.to_string_lossy();
    let size = if text.ends_with(".svg") {
        // Drawings are made for a size, too: small ones are coarse.
        text.split(['/', 'x', '@'])
            .filter_map(|p| p.parse().ok())
            .next()
            .unwrap_or(ICON)
    } else {
        text.split(['/', 'x', '@'])
            .filter_map(|p| p.parse().ok())
            .next()
            .unwrap_or(1)
    };
    let size = if size > 4 * ICON {
        ICON
    } else {
        size.min(ICON)
    };
    size * 2 + u32::from(text.contains("/hicolor/"))
}

/// Finds the files of icons given by name in the themes' folders.
fn find_icons(names: HashSet<&str>) -> HashMap<String, PathBuf> {
    let mut found: HashMap<String, PathBuf> = HashMap::new();
    let mut dirs: Vec<(PathBuf, u32)> = Vec::new();
    for dir in data_dirs() {
        dirs.push((dir.join("icons"), 0));
        dirs.push((dir.join("pixmaps"), 0));
    }
    while let Some((dir, depth)) = dirs.pop() {
        for f in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            let path = f.path();
            let Ok(kind) = f.file_type() else { continue };
            if kind.is_dir() {
                if depth < 5 {
                    dirs.push((path, depth + 1));
                }
                continue;
            }
            let Some(name) = path.file_stem().and_then(|n| n.to_str()) else {
                continue;
            };
            let usable = path.extension().is_some_and(|e| e == "png" || e == "svg");
            if !usable || !names.contains(name) {
                continue;
            }
            if found.get(name).is_none_or(|old| suits(old) < suits(&path)) {
                found.insert(name.into(), path);
            }
        }
    }
    found
}

/// Where .desktop files are: on the desktop, the user's own and then everyone's.
fn app_dirs() -> Vec<PathBuf> {
    let menus = data_dirs().into_iter().map(|d| d.join("applications"));
    let desktop = std::env::var_os("VOXL_WORKSPACE_DESKTOP")
        .map(PathBuf::from)
        .unwrap_or_else(|| home_dir().join("Desktop"));
    std::iter::once(desktop)
        .chain(menus)
        .collect()
}

/// When files were last added to these folders or removed from them.
fn changed(dirs: &[PathBuf]) -> Vec<Option<SystemTime>> {
    let time = |d: &PathBuf| d.metadata().and_then(|m| m.modified()).ok();
    dirs.iter().map(time).collect()
}

fn load_apps(dirs: &[PathBuf]) -> Apps {
    let mut dirs = dirs.iter().map(|d| read_apps(d));
    let desktop = dirs.next().unwrap_or_default();
    let own = dirs.next().unwrap_or_default();
    let list = choose(desktop, own, dirs.flatten().collect());
    let names = list.iter().map(|a| a.icon.as_str());
    let found = find_icons(names.filter(|i| !i.starts_with('/')).collect());
    let icon = |a: &App| {
        let path = match a.icon.starts_with('/') {
            true => Some(PathBuf::from(&a.icon)).filter(|p| p.is_file()),
            false => found.get(&a.icon).cloned(),
        };
        Some((a.id.clone(), path?))
    };
    let icons = list.iter().filter_map(icon).collect();
    Apps { list, icons }
}

impl App {
    /// Whether a window of this class (in lower case) is this program's.
    fn owns(&self, class: &[String]) -> bool {
        let id = self.id.to_lowercase();
        if class.contains(&id) {
            return true;
        }
        // Chromium's web apps: their first class is their .desktop file's name, whatever
        // StartupWMClass that has, or this class. The second is the browser's, which they
        // are not to be taken for.
        let first = class.first().map_or("", |c| c);
        if first.starts_with("chrome-") || first.starts_with("crx_") {
            return first == self.class;
        }
        let any = |test: fn(&str) -> bool| class.iter().any(|c| test(c));
        match self.id.as_str() {
            TERMINAL => return any(is_terminal),
            BROWSER => return any(is_browser),
            FILES => {
                return any(|c| ["thunar", "pcmanfm", "nautilus", "nemo", "caja"].contains(&c))
            }
            _ => {}
        }
        if !self.class.is_empty() {
            return class.contains(&self.class);
        }
        let command = self.exec[0].rsplit('/').next().unwrap_or("");
        class.iter().any(|c| c == command)
    }
}

impl Home {
    fn apps(&self) -> Arc<Apps> {
        let mut kept = self.apps.lock();
        let dirs = app_dirs();
        // Before reading them, so that nothing added meanwhile is missed.
        let changed = changed(&dirs);
        match &*kept {
            Some(k) if k.at.elapsed() < KEEP && k.changed == changed => k.apps.clone(),
            _ => {
                let apps = Arc::new(load_apps(&dirs));
                *kept = Some(Kept {
                    at: Instant::now(),
                    changed,
                    apps: apps.clone(),
                });
                apps
            }
        }
    }

    fn list(&self) -> Result<serde_json::Value, String> {
        let windows = Windows::open(self.display.as_deref())?;
        let apps = self.apps();
        let open: Vec<_> = windows
            .switchable()
            .into_iter()
            .map(|w| {
                let class = windows.class(w);
                let app = apps.list.iter().find(|a| a.owns(&class));
                let title = windows.title(w);
                let name = app.map_or(class.last().cloned().unwrap_or_default(), |a| {
                    a.name.clone()
                });
                serde_json::json!({"id": w, "title": title, "name": name, "workspace": windows.workspace(w)})
            })
            .collect();
        let programs: Vec<_> = apps
            .list
            .iter()
            .map(|a| serde_json::json!({"id": a.id, "name": a.name, "icon": apps.icons.contains_key(&a.id)}))
            .collect();
        let ids: Vec<_> = apps.list.iter().map(|a| (&*a.id, a.common)).collect();
        let (shortcuts, chosen) = self.shortcuts.first(&ids, now());
        let (count, current) = windows.workspaces();
        Ok(
            serde_json::json!({"windows": open, "apps": programs, "shortcuts": shortcuts, "chosen": chosen, "workspaces": count, "workspace": current}),
        )
    }

    /// Starts a program, or brings its window to the front if it has one.
    fn start(&self, id: &str) -> Result<(), String> {
        let apps = self.apps();
        let app = apps
            .list
            .iter()
            .find(|a| a.id == id)
            .ok_or("no such program")?;
        let windows = Windows::open(self.display.as_deref())?;
        self.shortcuts.started(id, now());
        let mut open = windows.switchable().into_iter();
        if let Some(w) = open.find(|&w| app.owns(&windows.class(w))) {
            windows.activate(w);
            return Ok(());
        }
        launch(&app.exec, session(&windows), self.display.as_deref())
    }
}

/// The environment of the desktop's session, which has the input method and such, unlike
/// voxl's own.
fn session(windows: &Windows) -> Option<HashMap<String, String>> {
    let desktop = windows.atom("_NET_WM_WINDOW_TYPE_DESKTOP");
    let list = windows.values(windows.root, "_NET_CLIENT_LIST");
    let mut parts = list
        .into_iter()
        .filter(|&w| windows.values(w, "_NET_WM_WINDOW_TYPE").contains(&desktop));
    let pid = *windows.values(parts.next()?, "_NET_WM_PID").first()?;
    let env = std::fs::read(format!("/proc/{pid}/environ")).ok()?;
    let pairs = env.split(|&b| b == 0).filter_map(|v| {
        let (name, value) = std::str::from_utf8(v).ok()?.split_once('=')?;
        Some((name.to_string(), value.to_string()))
    });
    Some(pairs.collect())
}

fn launch(
    exec: &[String],
    session: Option<HashMap<String, String>>,
    display: Option<&str>,
) -> Result<(), String> {
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};
    // As a part of voxl's service it would end with that.
    let service = std::env::var_os("VOXL_WORKSPACE").is_none()
        && std::fs::read_to_string("/proc/self/cgroup").is_ok_and(|c| c.contains(".service"));
    let mut command = if service {
        let mut c = Command::new("systemd-run");
        c.args(["--user", "--scope", "--collect", "--quiet", "--"])
            .args(exec);
        c
    } else {
        let mut c = Command::new(&exec[0]);
        c.args(&exec[1..]);
        c
    };
    // Snaps have a home directory of their own and would look in there for the key to the
    // display. Few sessions name the file, since other programs find it by themselves.
    let key = std::env::var_os("XAUTHORITY");
    let key = key.unwrap_or_else(|| home_dir().join(".Xauthority").into());
    if let Some(env) = session {
        let sound = std::env::var_os("PULSE_SERVER");
        command.env_clear().envs(sound.map(|s| ("PULSE_SERVER", s)));
        command.env("XAUTHORITY", key).envs(env);
    } else {
        command.env("XAUTHORITY", key);
    }
    for (name, _) in std::env::vars_os() {
        if name.to_string_lossy().starts_with("VOXL_") {
            command.env_remove(name);
        }
    }
    if let Some(display) = display {
        command.env("DISPLAY", display);
    }
    let mut child = command
        .current_dir(home_dir())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0)
        .spawn()
        .map_err(|e| format!("{}: {e}", exec[0]))?;
    std::thread::spawn(move || child.wait());
    Ok(())
}

fn png(width: usize, height: usize, color: png::ColorType, data: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    let mut enc = png::Encoder::new(&mut out, width as u32, height as u32);
    enc.set_color(color);
    enc.set_depth(png::BitDepth::Eight);
    let mut writer = enc.write_header().ok()?;
    writer.write_image_data(data).ok()?;
    writer.finish().ok()?;
    Some(out)
}

/// Scales a picture down to fit `most`, averaging, without the fourth channel.
fn shrink(
    data: &[u8],
    width: usize,
    height: usize,
    most: (usize, usize),
) -> (usize, usize, Vec<u8>) {
    let scale = (most.0 as f64 / width as f64)
        .min(most.1 as f64 / height as f64)
        .min(1.0);
    let size = |n: usize| ((n as f64 * scale) as usize).max(1);
    let (w, h) = (size(width), size(height));
    let mut out = Vec::with_capacity(w * h * 3);
    for y in 0..h {
        let rows = y * height / h..((y + 1) * height / h).max(y * height / h + 1);
        for x in 0..w {
            let columns = x * width / w..((x + 1) * width / w).max(x * width / w + 1);
            let mut sum = [0u32; 3];
            for row in rows.clone() {
                for column in columns.clone() {
                    let i = (row * width + column) * 4;
                    // X has blue first.
                    for (s, c) in sum.iter_mut().zip([2, 1, 0]) {
                        *s += u32::from(data[i + c]);
                    }
                }
            }
            let n = (rows.len() * columns.len()) as u32;
            out.extend(sum.map(|s| (s / n) as u8));
        }
    }
    (w, h, out)
}

/// What a window shows, also behind others: a compositing window manager keeps that.
fn picture(windows: &Windows, window: u32) -> Option<Vec<u8>> {
    let conn = &windows.conn;
    // The window manager's frame around it.
    let mut frame = window;
    loop {
        let parent = conn.query_tree(frame).ok()?.reply().ok()?.parent;
        if parent == windows.root || parent == x11rb::NONE {
            break;
        }
        frame = parent;
    }
    let size = conn.get_geometry(frame).ok()?.reply().ok()?;
    let pixmap = x11rb::connection::Connection::generate_id(conn).ok()?;
    conn.composite_query_version(0, 4).ok()?.reply().ok()?;
    conn.composite_name_window_pixmap(frame, pixmap)
        .ok()?
        .check()
        .ok()?;
    let (w, h) = (size.width, size.height);
    let image = conn.get_image(ImageFormat::Z_PIXMAP, pixmap, 0, 0, w, h, !0);
    let image = image.ok()?.reply();
    let _ = conn.free_pixmap(pixmap);
    let data = image.ok()?.data;
    let (w, h) = (usize::from(w), usize::from(h));
    if data.len() < w * h * 4 {
        return None;
    }
    let (w, h, small) = shrink(&data, w, h, PICTURE);
    png(w, h, png::ColorType::Rgb, &small)
}

/// The icon a window brings along.
fn window_icon(windows: &Windows, window: u32) -> Option<Vec<u8>> {
    let conn = &windows.conn;
    let any = x11rb::protocol::xproto::AtomEnum::ANY;
    let atom = windows.atom("_NET_WM_ICON");
    let reply = conn.get_property(false, window, atom, any, 0, 1 << 20);
    let data: Vec<u32> = reply.ok()?.reply().ok()?.value32()?.collect();
    // One after the other: width, height, pixels.
    let mut best: Option<(usize, &[u32])> = None;
    let mut rest = &data[..];
    while let [w, h, more @ ..] = rest {
        let (w, h) = (*w as usize, *h as usize);
        let pixels = more.get(..w.checked_mul(h)?).filter(|p| !p.is_empty())?;
        let better = |old: usize| match old < ICON as usize {
            true => w > old,
            false => w >= ICON as usize && w < old,
        };
        if w == h && best.is_none_or(|(old, _)| better(old)) {
            best = Some((w, pixels));
        }
        rest = &more[pixels.len()..];
    }
    let (size, pixels) = best?;
    let rgba: Vec<u8> = pixels
        .iter()
        .flat_map(|p| p.rotate_left(8).to_be_bytes())
        .collect();
    png(size, size, png::ColorType::Rgba, &rgba)
}

pub fn router(display: Option<String>) -> Router {
    let home = Arc::new(Home {
        display,
        apps: Mutex::new(None),
        shortcuts: Shortcuts::load(),
    });
    Router::new()
        .route("/home", get(list))
        .route("/home/picture", get(window_picture))
        .route("/home/icon", get(icon))
        .route("/home/act", post(act))
        .with_state(home)
}

/// Runs `f`, which waits for the X server or the disk.
async fn blocking<T: Send + 'static>(
    home: Arc<Home>,
    f: impl FnOnce(&Home) -> T + Send + 'static,
) -> Option<T> {
    tokio::task::spawn_blocking(move || f(&home)).await.ok()
}

async fn list(State(home): State<Arc<Home>>) -> Response {
    match blocking(home, Home::list).await {
        Some(Ok(list)) => ([(header::CACHE_CONTROL, "no-store")], Json(list)).into_response(),
        Some(Err(e)) => (StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
        None => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

#[derive(Deserialize)]
struct Which {
    window: Option<u32>,
    app: Option<String>,
}

fn image(found: Option<(Vec<u8>, &'static str)>, cache: &'static str) -> Response {
    let Some((bytes, kind)) = found else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let headers = [(header::CONTENT_TYPE, kind), (header::CACHE_CONTROL, cache)];
    (headers, bytes).into_response()
}

async fn window_picture(State(home): State<Arc<Home>>, Query(q): Query<Which>) -> Response {
    let found = blocking(home, move |home| {
        let windows = Windows::open(home.display.as_deref()).ok()?;
        let window = q.window.filter(|w| windows.switchable().contains(w))?;
        Some((picture(&windows, window)?, "image/png"))
    });
    image(found.await.flatten(), "no-store")
}

async fn icon(State(home): State<Arc<Home>>, Query(q): Query<Which>) -> Response {
    let found = blocking(home, move |home| {
        if let Some(window) = q.window {
            let windows = Windows::open(home.display.as_deref()).ok()?;
            let window = Some(window).filter(|w| windows.switchable().contains(w))?;
            return Some((window_icon(&windows, window)?, "image/png"));
        }
        let apps = home.apps();
        let path = apps.icons.get(&q.app?)?;
        let svg = path.extension().is_some_and(|e| e == "svg");
        let kind = if svg { "image/svg+xml" } else { "image/png" };
        Some((std::fs::read(path).ok()?, kind))
    });
    image(found.await.flatten(), "private, max-age=3600")
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Act {
    Activate(u32),
    Close(u32),
    Start(String),
    /// Shows another workspace.
    Workspace(u32),
    /// Which programs to show first; none for those started most.
    Shortcuts(Vec<String>),
}

async fn act(State(home): State<Arc<Home>>, Json(act): Json<Act>) -> Response {
    let done = blocking(home, move |home| -> Result<(), String> {
        let window = |w: u32| {
            let windows = Windows::open(home.display.as_deref())?;
            match windows.switchable().contains(&w) {
                true => Ok(windows),
                false => Err("the window is gone".to_string()),
            }
        };
        match act {
            Act::Activate(w) => window(w)?.activate(w),
            Act::Close(w) => window(w)?.close(w),
            Act::Start(id) => home.start(&id)?,
            Act::Workspace(n) => {
                let windows = Windows::open(home.display.as_deref())?;
                if n >= windows.workspaces().0 {
                    return Err("no such workspace".into());
                }
                windows.show_workspace(n);
            }
            Act::Shortcuts(ids) => home.shortcuts.choose(ids)?,
        }
        Ok(())
    });
    match done.await {
        Some(Ok(())) => StatusCode::NO_CONTENT.into_response(),
        Some(Err(e)) => {
            log::warn!("switching programs: {e}");
            (StatusCode::NOT_FOUND, e).into_response()
        }
        None => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_commands() {
        let args = |s| split(s);
        assert_eq!(args("a --x=%U  b %f"), ["a", "--x=", "b"]);
        assert_eq!(
            args(r#""/opt/my app/run" "a \"b\"" 100%%"#),
            ["/opt/my app/run", r#"a "b""#, "100%"]
        );
        assert_eq!(args(r#"a """#), ["a", ""]);
    }

    fn entry(id: &str, more: &str) -> Option<App> {
        parse(id, &format!("[Desktop Entry]\nType=Application\nName=N{id}\nExec=/bin/{id} %U\n{more}\n[Desktop Action x]\nName=Other"))
    }

    #[test]
    fn reads_menu_entries() {
        let app = entry(
            "a",
            "Name[zh_CN]=名\nStartupWMClass=Crx_A\nCategories=X;WebBrowser;",
        )
        .unwrap();
        assert_eq!(
            (app.name.as_str(), &app.exec[..]),
            ("名", &["/bin/a".to_string()][..])
        );
        assert!(app.browser && app.owns(&["x".into(), "crx_a".into()]) && !app.owns(&["b".into()]));
        assert!(entry("b", "").unwrap().owns(&["b".into()]));
        for no in [
            "NoDisplay=true",
            "OnlyShowIn=GNOME;Unity;",
            "NotShowIn=XFCE;",
            "Terminal=true",
        ] {
            assert_eq!(entry("c", no), None);
        }
        assert!(entry("c", "OnlyShowIn=XFCE;").is_some());
    }

    #[test]
    fn tells_web_apps_from_their_browser() {
        let muse = entry("chrome-abc-Default", "StartupWMClass=crx_abc").unwrap();
        let other = entry("chrome-xyz-Default", "StartupWMClass=crx_xyz").unwrap();
        let chromium = entry("chromium_chromium", "StartupWMClass=chromium").unwrap();
        let preferred = entry(BROWSER, "").unwrap();
        for first in ["chrome-abc-default", "crx_abc"] {
            let class = [first.to_string(), "chromium".into()];
            assert!(muse.owns(&class));
            assert!(!other.owns(&class) && !chromium.owns(&class) && !preferred.owns(&class));
        }
        let class = ["chromium".to_string(), "chromium".into()];
        assert!(chromium.owns(&class) && preferred.owns(&class) && !muse.owns(&class));
    }

    #[test]
    fn puts_the_usual_programs_first() {
        let app = |id: &str, more: &str| entry(id, more).unwrap();
        let web = "Categories=WebBrowser;";
        let shared = || {
            vec![
                app("set", "Categories=Settings;"),
                app("edit", ""),
                app(FILES, ""),
                app(BROWSER, web),
                app(TERMINAL, ""),
            ]
        };
        let ids = |list: Vec<App>| {
            list.iter()
                .map(|a| format!("{}{}", a.id, if a.common { "!" } else { "" }))
                .collect::<Vec<_>>()
        };
        let with = ids(choose(
            vec![app("chromium", web)],
            vec![app("muse", ""), app("chromium", "")],
            shared(),
        ));
        assert_eq!(
            with,
            [
                "chromium!",
                "muse!",
                "xfce4-terminal-emulator!",
                "xfce4-file-manager!",
                "edit",
                "set"
            ]
        );
        assert_eq!(
            ids(choose(vec![], vec![], shared()))[0],
            "xfce4-web-browser!"
        );
    }

    #[test]
    fn shrinks_pictures() {
        let data: Vec<u8> = (0..16)
            .flat_map(|i| [0, 10, if i % 4 < 2 { 100 } else { 200 }, 0])
            .collect();
        let (w, h, small) = shrink(&data, 4, 4, (2, 9));
        assert_eq!((w, h), (2, 2));
        assert_eq!(small[..6], [100, 10, 0, 200, 10, 0]);
    }
}
