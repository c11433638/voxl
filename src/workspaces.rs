//! Linux workspaces. Each X server has its own user service and each encoder
//! its own private socket. Only the front router accepts public connections.
use crate::{hub::Hub, login::Login};
use axum::{
    body::Body,
    extract::{Path, Request, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    routing::{any, get, post},
    Json, Router,
};
use futures_util::StreamExt;
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io,
    os::unix::fs::{DirBuilderExt, PermissionsExt},
    path::{Path as FsPath, PathBuf},
    sync::{atomic::Ordering, Arc},
    time::{Duration, Instant},
};
use tokio::{
    net::UnixStream,
    process::{Child, Command},
    sync::Mutex,
    time::{sleep, timeout},
};

fn directory(p: &FsPath) -> io::Result<()> {
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(p)?;
    let m = std::fs::symlink_metadata(p)?;
    if !m.is_dir() || m.permissions().mode() & 0o077 != 0 {
        return Err(io::Error::other("workspace directory must be private"));
    }
    Ok(())
}
fn recommended(cpu: u32, mb: u64) -> usize {
    match (cpu, mb) {
        (0..=3, _) | (_, 0..=7499) => 1,
        (16.., 30000..) => 8,
        (4.., 15000..) => 4,
        _ => 2,
    }
}
fn free_mb() -> u64 {
    let available = std::fs::read_to_string("/proc/meminfo")
        .unwrap_or_default()
        .lines()
        .find_map(|l| {
            l.strip_prefix("MemAvailable:")?
                .split_whitespace()
                .next()?
                .parse::<u64>()
                .ok()
        })
        .unwrap_or(0)
        / 1024;
    let read = |key: &str| {
        std::fs::read_to_string(format!("/sys/fs/cgroup/{key}"))
            .ok()?
            .trim()
            .parse::<u64>()
            .ok()
    };
    match (read("memory.max"), read("memory.current")) {
        (Some(total), Some(used)) => available.min(total.saturating_sub(used) >> 20),
        _ => available,
    }
}
struct Manager {
    args: HashMap<String, String>,
    port: u16,
    root: PathBuf,
    run: PathBuf,
    files: PathBuf,
    login: Arc<Login>,
    hub: Arc<Hub>,
    children: Vec<Mutex<Option<Child>>>,
    power: Vec<Mutex<Power>>,
    launch: Mutex<()>,
    limit: usize,
    active: usize,
}
type Shared = Arc<Manager>;
fn viewers(hub: &Hub) -> (usize, u64) {
    let all = hub.clients.lock();
    let mut count = 0;
    let mut age = u64::MAX;
    for c in all.iter().filter(|c| {
        c.main.load(Ordering::Relaxed)
            && c.video.load(Ordering::Relaxed)
            && !c.waits.load(Ordering::Relaxed)
    }) {
        count += 1;
        age = age.min(c.used.lock().elapsed().as_millis() as u64);
    }
    (count, age)
}
fn cpu() -> Option<(u64, u64)> {
    let stat = std::fs::read_to_string("/proc/stat").ok()?;
    let values: Vec<u64> = stat
        .lines()
        .next()?
        .split_whitespace()
        .skip(1)
        .take(8)
        .map(|n| n.parse())
        .collect::<Result<_, _>>()
        .ok()?;
    Some((values.iter().sum(), *values.get(3)? + *values.get(4)?))
}
fn cap(load: u64, position: usize, budget: usize) -> u32 {
    if position >= budget {
        return if load >= 75 { 5 } else { 10 };
    }
    match load {
        95.. => 8,
        85.. => 15,
        75.. => 24,
        60.. if position > 0 => 20,
        _ => 30,
    }
}
async fn schedule(m: Shared) {
    let mut before = cpu();
    let mut load = 0;
    let mut last = vec![0; m.limit + 1];
    loop {
        sleep(Duration::from_secs(2)).await;
        let after = cpu();
        if let (Some((old, idle)), Some((new, free))) = (before, after) {
            let total = new.saturating_sub(old).max(1);
            let sample = 100 - (100 * free.saturating_sub(idle) / total).min(100);
            load = (2 * load + sample) / 3;
        }
        before = after;
        let mut visible = Vec::new();
        for n in 1..=m.limit {
            let (count, age) = m.seen(n);
            if count > 0 {
                visible.push((age, n))
            }
        }
        visible.sort_unstable();
        for n in 1..=m.limit {
            let rank = visible.iter().position(|&(_, id)| id == n);
            let fps = if visible.len() > 1 {
                rank.map_or(0, |r| cap(load, r, m.active))
            } else {
                0
            };
            if n == 1 {
                m.hub.workspace_fps.store(fps, Ordering::Relaxed);
            } else {
                let cap_file = m.dir(n).join("cap");
                if last[n] != fps || (fps > 0 && !cap_file.exists()) {
                    let _ = std::fs::write(cap_file, fps.to_string());
                }
            }
            last[n] = fps;
        }
    }
}
fn child_report(hub: Arc<Hub>, dir: PathBuf) {
    tokio::spawn(async move {
        loop {
            let (count, age) = viewers(&hub);
            let _ = std::fs::write(dir.join("viewers"), format!("{count} {age}"));
            let limit = std::fs::read_to_string(dir.join("cap"))
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(0);
            hub.workspace_fps.store(limit, Ordering::Relaxed);
            sleep(Duration::from_secs(1)).await;
        }
    });
}

pub fn mount(
    app: Router,
    a: &HashMap<String, String>,
    port: u16,
    cpu: u32,
    files: PathBuf,
    hub: Arc<Hub>,
    login: Arc<Login>,
) -> Router {
    if let Some(sock) = a.get("workspace-socket") {
        if let Some(limit) = a.get("workspaces").and_then(|s| s.parse::<usize>().ok()) {
            hub.hello_extra
                .lock()
                .insert("workspaces".into(), limit.into());
        }
        child_report(hub, PathBuf::from(sock).parent().unwrap().to_owned());
        return app;
    }
    let default = if crate::truthy(a.get("small"), false) {
        1
    } else {
        recommended(cpu, crate::small::memory_mb().unwrap_or(0))
    };
    let limit = a
        .get("workspaces")
        .and_then(|v| v.parse().ok())
        .unwrap_or(default)
        .clamp(1, 8);
    if limit == 1
        || ![
            "Xvfb",
            "xfwm4",
            "xfdesktop",
            "xfce4-panel",
            "dbus-daemon",
            "systemd-run",
            "busctl",
            "xauth",
            "xrandr",
        ]
        .iter()
        .all(|c| FsPath::new("/usr/bin").join(c).is_file())
    {
        return app;
    }
    let Some(runtime) = std::env::var_os("XDG_RUNTIME_DIR") else {
        return app;
    };
    let runtime = PathBuf::from(runtime);
    if !runtime.join("bus").exists() {
        return app;
    }
    let run = runtime.join(format!("voxl-{port}"));
    let Some(root) = crate::login::state_file(&format!("workspaces-{port}")) else {
        return app;
    };
    if directory(&run).and_then(|_| directory(&root)).is_err() {
        return app;
    }
    let active = a
        .get("active-workspaces")
        .and_then(|v| v.parse().ok())
        .unwrap_or((cpu / 2) as usize)
        .clamp(1, limit);
    let m = Arc::new(Manager {
        args: a.clone(),
        port,
        root,
        run,
        files,
        login,
        hub: hub.clone(),
        children: (0..=limit).map(|_| Mutex::new(None)).collect(),
        power: (0..=limit).map(|_| Mutex::new(Power::default())).collect(),
        launch: Mutex::new(()),
        limit,
        active,
    });
    hub.hello_extra
        .lock()
        .insert("workspaces".into(), limit.into());
    tokio::spawn(schedule(m.clone()));
    for n in 2..=limit {
        let m = m.clone();
        tokio::spawn(async move {
            loop {
                if let Err(e) = m.idle(n).await {
                    log::warn!("workspace {n} sleep: {e}");
                    sleep(Duration::from_secs(30)).await;
                }
                sleep(Duration::from_secs(2)).await;
            }
        });
    }
    log::info!("up to {limit} independent desktops, {active} at full speed");
    app.merge(
        Router::new()
            .route("/workspaces", get(list))
            .route("/workspaces/{id}", post(start))
            .route("/workspaces/{id}/{action}", post(control))
            .route("/w/{id}", get(slash))
            .route("/w/{id}/", any(proxy))
            .route("/w/{id}/{*path}", any(proxy))
            .with_state(m),
    )
}
impl Manager {
    fn dir(&self, n: usize) -> PathBuf {
        self.run.join(n.to_string())
    }
    fn seen(&self, n: usize) -> (usize, u64) {
        if n == 1 {
            return viewers(&self.hub);
        }
        let path = self.dir(n).join("viewers");
        if let Some((a, b)) = std::fs::metadata(&path)
            .ok()
            .and_then(|m| m.modified().ok()?.elapsed().ok())
            .filter(|t| t.as_secs() < 5)
            .and_then(|_| std::fs::read_to_string(path).ok())
            .and_then(|s| {
                let (a, b) = s.split_once(' ')?;
                Some((a.parse().ok()?, b.parse().ok()?))
            })
        {
            return (a, b);
        }
        (0, u64::MAX)
    }
    async fn launch(&self, n: usize) -> io::Result<()> {
        let mut slot = self.children[n].lock().await;
        let run = self.dir(n);
        let sock = run.join("stream.sock");
        let base = self.root.join(n.to_string());
        let unit = format!("voxl-desktop-{}-{n}", self.port);
        if let Some(child) = slot.as_mut() {
            if child.try_wait()?.is_none() && sock.exists() {
                return Ok(());
            }
            child.kill().await.ok();
        }
        // Serialize only cold starts, so display allocation cannot race.
        let _launch = self.launch.lock().await;
        directory(&run)?;
        directory(&base)?;
        let download = format!("Workspace-{n}");
        let folder = self.files.join(&download);
        if self.args.get("file-transfers").is_none_or(|s| s != "none") {
            std::fs::create_dir_all(&folder)?;
            if !folder.canonicalize()?.starts_with(&self.files) {
                return Err(io::Error::other("invalid workspace folder"));
            }
        }
        if let Some(update) = crate::login::state_file("extension/update.xml")
            .and_then(|p| std::fs::read_to_string(p).ok())
        {
            if let Some(id) = update
                .split("appid=\"")
                .nth(1)
                .and_then(|v| v.split('"').next())
                .filter(|v| v.len() == 32 && v.bytes().all(|b| (b'a'..=b'p').contains(&b)))
            {
                install_bridge(&base, id)?;
            }
        }
        let live = run.join("ready").is_file()
            && Command::new("systemctl")
                .args(["--user", "is-active", "--quiet", &unit])
                .status()
                .await?
                .success();
        if !live {
            if free_mb() < 1800 {
                return Err(io::Error::other("low memory"));
            }
            let display = (100..900)
                .find(|d| {
                    !FsPath::new(&format!("/tmp/.X11-unix/X{d}")).exists()
                        && !FsPath::new(&format!("/tmp/.X{d}-lock")).exists()
                })
                .ok_or_else(|| io::Error::other("no display available"))?;
            let display = format!(":{display}");
            let _ = std::fs::remove_file(run.join("ready"));
            std::fs::write(run.join("display"), &display)?;
            std::fs::write(base.join("desktop.sh"), include_str!("workspace.sh"))?;
            let ok = Command::new("systemd-run")
                .args([
                    "--user",
                    "--collect",
                    "--quiet",
                    "--unit",
                    &unit,
                    "/bin/bash",
                ])
                .arg(base.join("desktop.sh"))
                .arg(&run)
                .arg(&base)
                .arg(display)
                .arg(&folder)
                .status()
                .await?;
            if !ok.success() {
                return Err(io::Error::other("could not start desktop"));
            }
            for _ in 0..100 {
                if run.join("ready").exists() {
                    break;
                }
                sleep(Duration::from_millis(100)).await
            }
            if !run.join("ready").exists() {
                let _ = system("stop", &self.desktop(n)).await;
                return Err(io::Error::other("desktop timed out"));
            }
        }
        let display = std::fs::read_to_string(run.join("display"))?;
        let _ = std::fs::remove_file(&sock);
        let _ = std::fs::remove_file(run.join("cap"));
        // Start the worker inside a separate systemd slice. Its GUI launches
        // and terminal sessions must sleep with it, never with workspace 1.
        let mut cmd = Command::new("/bin/bash");
        cmd.args(["-c", r#"read -r && exec "$@""#, "voxl-worker"])
            .arg(std::env::current_exe()?)
            .stdin(std::process::Stdio::piped());
        for (key, value) in &self.args {
            if !matches!(
                key.as_str(),
                "port"
                    | "addr"
                    | "display"
                    | "basic-auth-password"
                    | "wt-bind"
                    | "wt-origins"
                    | "tls"
                    | "tls-key"
                    | "tls-cert"
                    | "microphone-fifo"
                    | "audio-device-name"
                    | "upload-dir"
                    | "workspaces"
                    | "title"
            ) {
                cmd.arg(format!("--{key}={value}"));
            }
        }
        let title = self.args.get("title").map_or("Voxl", String::as_str);
        cmd.arg(format!("--title={title} · 工作区 {n}"))
            .arg(format!("--workspaces={}", self.limit))
            .arg(format!("--workspace-socket={}", sock.display()))
            .arg(format!("--upload-dir={download}"))
            .arg("--audio-device-name=output.monitor")
            .arg(format!("--microphone-fifo={}", run.join("mic").display()))
            .env("VOXL_PASSWORD", self.login.password())
            .env_remove("VOXL_WT_BIND")
            .env_remove("VOXL_WT_ORIGINS")
            .env_remove("SELKIES_BASIC_AUTH_PASSWORD")
            .env("DISPLAY", display)
            .env("XAUTHORITY", run.join("Xauthority"))
            .env("XDG_DATA_HOME", base.join("data"))
            .env("VOXL_WORKSPACE_DESKTOP", base.join("Desktop"))
            .env("XDG_CONFIG_HOME", base.join("config"))
            .env("CHROME_CONFIG_HOME", base.join("config"))
            .env("CHROME_USER_DATA_DIR", base.join("config/google-chrome"))
            .env("XDG_STATE_HOME", base.join("state"))
            .env("XDG_CACHE_HOME", base.join("cache"))
            .env("XDG_RUNTIME_DIR", &run)
            .env(
                "DBUS_SESSION_BUS_ADDRESS",
                format!("unix:path={}", run.join("bus").display()),
            )
            .env(
                "PULSE_SERVER",
                format!("unix:{}", run.join("pulse/native").display()),
            )
            .env(
                "VOXL_TERMINAL_TMP",
                std::env::var_os("TMUX_TMPDIR").unwrap_or_else(|| "/tmp".into()),
            )
            .env("VOXL_TERMINAL_ROOMS", &self.run)
            .env("TMUX_TMPDIR", &run)
            .env("VOXL_WORKSPACE", n.to_string())
            .env("VOXL_TRANSFER_TMP", &run)
            .kill_on_drop(true);
        let parent = std::process::id();
        // SAFETY: only async-signal-safe Linux calls before exec. The X11
        // service outlives the controller, the private HTTP worker must not.
        unsafe {
            cmd.pre_exec(move || {
                if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL) < 0 {
                    return Err(io::Error::last_os_error());
                }
                if libc::getppid() as u32 != parent {
                    return Err(io::Error::from_raw_os_error(libc::ESRCH));
                }
                Ok(())
            });
        }
        let mut child = cmd.spawn()?;
        let pid = child
            .id()
            .ok_or_else(|| io::Error::other("worker exited"))?;
        let status = Command::new("busctl")
            .args([
                "--user",
                "call",
                "org.freedesktop.systemd1",
                "/org/freedesktop/systemd1",
                "org.freedesktop.systemd1.Manager",
                "StartTransientUnit",
                "ssa(sv)a(sa(sv))",
                &format!("voxl-encoder-{pid}.scope"),
                "fail",
                "2",
                "PIDs",
                "au",
                "1",
                &pid.to_string(),
                "Slice",
                "s",
                &self.slice(n),
                "0",
            ])
            .stdout(std::process::Stdio::null())
            .status()
            .await?;
        if !status.success() {
            return Err(io::Error::other("cannot isolate encoder"));
        }
        use tokio::io::AsyncWriteExt;
        child.stdin.take().unwrap().write_all(b"start\n").await?;
        for _ in 0..100 {
            if child.try_wait()?.is_some() {
                break;
            }
            if UnixStream::connect(&sock).await.is_ok() {
                *slot = Some(child);
                return Ok(());
            }
            sleep(Duration::from_millis(50)).await;
        }
        Err(io::Error::other("encoder unavailable"))
    }
}
// An upgraded socket counts even if its tab pauses video. A file response
// keeps its lease until the last byte is sent or the receiver disconnects.
#[derive(Default)]
struct Activity {
    count: usize,
    idle: Option<Instant>,
}
type Usage = Arc<parking_lot::Mutex<Activity>>;
struct Lease(Usage);
impl Drop for Lease {
    fn drop(&mut self) {
        let mut a = self.0.lock();
        a.count -= 1;
        if a.count == 0 {
            a.idle = Some(Instant::now());
        }
    }
}
#[derive(Default)]
struct Power {
    initialized: bool,
    mode: String,
    frozen: bool,
    usage: Usage,
    task: bool,
    checked: Option<Instant>,
}
impl Power {
    fn busy(&self) -> bool {
        self.usage.lock().count > 0
    }
    fn due(&self) -> bool {
        let a = self.usage.lock();
        !self.frozen
            && a.count == 0
            && a.idle.is_some_and(|t| match self.mode.as_str() {
                "smart" => t.elapsed() >= Duration::from_secs(600),
                "instant" => t.elapsed() >= Duration::from_secs(3),
                _ => false,
            })
    }
}
fn task_process(name: &str, tty: &str, pid: &str, sid: &str) -> bool {
    // Ignore an idle interactive shell, but keep scripts and background
    // commands, including those whose process group is not in front.
    match name {
        "bash" | "sh" | "fish" | "zsh" | "dash" | "ksh" => tty != "0" && pid != sid,
        "tmux: server" | "tmux: client" | "voxl" | "busctl" => false,
        "codex" | "claude" | "opencode" | "gemini" | "aider" | "copilot" | "cargo" | "rustc"
        | "make" | "ninja" | "gcc" | "g++" | "cc1" | "cc1plus" | "cmake" | "curl" | "wget"
        | "rsync" | "scp" | "aria2c" | "yt-dlp" | "ffmpeg" | "rclone" => true,
        _ => tty != "0",
    }
}
fn has_task(display: String, folder: PathBuf) -> io::Result<bool> {
    use std::os::unix::fs::MetadataExt;
    // Browser downloads, including those not initiated by the Voxl page.
    if let Ok(entries) = std::fs::read_dir(folder) {
        for entry in entries.flatten() {
            if matches!(
                entry.path().extension().and_then(|s| s.to_str()),
                Some("crdownload" | "part" | "aria2")
            ) {
                return Ok(true);
            }
        }
    }
    let user = std::fs::metadata("/proc/self")?.uid();
    let env = format!("DISPLAY={display}");
    for entry in std::fs::read_dir("/proc")?.flatten() {
        let pid = entry.file_name();
        let Some(pid) = pid.to_str().filter(|v| v.parse::<u32>().is_ok()) else {
            continue;
        };
        if !entry.metadata().is_ok_and(|m| m.uid() == user) {
            continue;
        }
        let path = entry.path();
        let Ok(stat) = std::fs::read_to_string(path.join("stat")) else {
            continue;
        };
        let Some((head, tail)) = stat.rsplit_once(") ") else {
            continue;
        };
        let f: Vec<_> = tail.split_whitespace().take(5).collect();
        if f.len() != 5 || matches!(f[0], "Z" | "X") {
            continue;
        }
        let name = head.split_once('(').map_or("", |(_, n)| n);
        if task_process(name, f[4], pid, f[3])
            && std::fs::read(path.join("environ")).is_ok_and(|bytes| {
                !crate::terminal::native_env(&bytes)
                    && bytes.split(|b| *b == 0).any(|v| v == env.as_bytes())
            })
        {
            return Ok(true);
        }
    }
    Ok(false)
}
async fn system(action: &str, unit: &str) -> io::Result<()> {
    let status = timeout(
        Duration::from_secs(20),
        Command::new("systemctl")
            .args(["--user", action, unit])
            .kill_on_drop(true)
            .status(),
    )
    .await??;
    if status.success() {
        Ok(())
    } else {
        Err(io::Error::other(format!("{action} {unit} failed")))
    }
}
async fn unit_state(unit: &str) -> io::Result<(bool, bool)> {
    let output = Command::new("systemctl")
        .args([
            "--user",
            "show",
            "-p",
            "ActiveState",
            "-p",
            "FreezerState",
            unit,
        ])
        .output()
        .await?;
    let s = String::from_utf8_lossy(&output.stdout);
    if !s.contains("ActiveState=") {
        return Err(io::Error::other("systemd unavailable"));
    }
    Ok((
        s.contains("ActiveState=active"),
        s.contains("FreezerState=frozen"),
    ))
}
impl Manager {
    fn desktop(&self, n: usize) -> String {
        format!("voxl-desktop-{}-{n}.service", self.port)
    }
    fn slice(&self, n: usize) -> String {
        format!("voxlws{}x{n}.slice", self.port)
    }
    fn mode_path(&self, n: usize) -> PathBuf {
        self.root.join(format!("mode-{n}"))
    }
    async fn power(&self, n: usize) -> io::Result<tokio::sync::MutexGuard<'_, Power>> {
        let mut p = self.power[n].lock().await;
        if !p.initialized {
            p.mode = std::fs::read_to_string(self.mode_path(n))
                .ok()
                .filter(|s| matches!(s.as_str(), "instant" | "keep" | "smart"))
                .unwrap_or_else(|| "smart".into());
            let ready = self.dir(n).join("ready");
            if ready.exists() {
                let (live, frozen) = unit_state(&self.desktop(n)).await?;
                if !live {
                    std::fs::remove_file(ready)?;
                } else {
                    p.frozen = frozen || unit_state(&self.slice(n)).await?.1;
                }
            }
            p.usage.lock().idle = Some(Instant::now());
            p.initialized = true;
        }
        Ok(p)
    }
    async fn change(&self, n: usize, p: &mut Power, freeze: bool) -> io::Result<()> {
        if p.frozen == freeze {
            return Ok(());
        }
        let desktop = self.desktop(n);
        let slice = self.slice(n);
        let (apps, _) = unit_state(&slice).await?;
        let action = if freeze { "freeze" } else { "thaw" };
        if let Err(e) = system(action, &desktop).await {
            // systemctl may time out while the kernel still has a pending freeze.
            if freeze {
                let _ = system("thaw", &desktop).await;
            }
            return Err(e);
        }
        if apps {
            if let Err(e) = system(action, &slice).await {
                if freeze {
                    let _ = system("thaw", &slice).await;
                    let _ = system("thaw", &desktop).await;
                }
                return Err(e);
            }
        }
        p.frozen = freeze;
        p.task = false;
        p.checked = None;
        p.usage.lock().idle = Some(Instant::now());
        log::info!("workspace {n}: {action}");
        Ok(())
    }
    async fn connect(&self, n: usize, wake: bool) -> io::Result<Lease> {
        let lease = {
            let mut p = self.power(n).await?;
            if !wake
                && (p.frozen
                    || !self.dir(n).join("stream.sock").exists()
                    || !self.dir(n).join("ready").exists())
            {
                return Err(io::ErrorKind::NotFound.into());
            }
            self.change(n, &mut p, false).await?;
            p.task = false;
            p.checked = None;
            p.usage.lock().count += 1;
            Lease(p.usage.clone())
        };
        if wake {
            self.launch(n).await?;
        } else if self.children[n]
            .lock()
            .await
            .as_mut()
            .is_none_or(|c| !matches!(c.try_wait(), Ok(None)))
        {
            // A stale media URL or a background service worker must never
            // relaunch a desktop or encoder after a controller restart.
            return Err(io::ErrorKind::NotFound.into());
        }
        Ok(lease)
    }
    async fn idle(&self, n: usize) -> io::Result<()> {
        let mut p = self.power(n).await?;
        if !p.due() || !self.dir(n).join("ready").exists() {
            return Ok(());
        }
        if p.mode == "smart" {
            if p.checked
                .is_some_and(|t| t.elapsed() < Duration::from_secs(15))
            {
                return Ok(());
            }
            let display = std::fs::read_to_string(self.dir(n).join("display"))?;
            let folder = self.files.join(format!("Workspace-{n}"));
            p.checked = Some(Instant::now());
            p.task = tokio::task::spawn_blocking(move || has_task(display, folder)).await??;
            if p.task {
                return Ok(());
            }
        }
        self.change(n, &mut p, true).await
    }
    async fn close_room(&self, n: usize, p: &mut Power) -> io::Result<()> {
        self.change(n, p, false).await?;
        let slice = self.slice(n);
        if unit_state(&slice).await?.0 {
            system("stop", &slice).await?;
        }
        system("stop", &self.desktop(n)).await?;
        self.children[n].lock().await.take();
        for file in ["ready", "stream.sock", "viewers", "cap"] {
            let _ = std::fs::remove_file(self.dir(n).join(file));
        }
        p.task = false;
        Ok(())
    }
}
async fn list(State(m): State<Shared>) -> Result<Json<Value>, StatusCode> {
    let mut rooms =
        vec![json!({"id":1,"online":m.seen(1).0,"running":true,"mode":"keep","busy":true})];
    for n in 2..=m.limit {
        let p = m
            .power(n)
            .await
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        rooms.push(json!({
            "id": n,
            "online": if p.frozen || !p.busy() {0} else {m.seen(n).0},
            "running": m.dir(n).join("ready").exists(),
            "mode": p.mode,
            "busy": p.busy(),
            "frozen": p.frozen,
            "task": p.task,
        }));
    }
    Ok(Json(json!({"rooms":rooms,"active":m.active})))
}
async fn control(
    State(m): State<Shared>,
    Path((n, action)): Path<(usize, String)>,
    headers: axum::http::HeaderMap,
) -> StatusCode {
    if !(2..=m.limit).contains(&n) || !headers.get("x-voxl-workspace").is_some_and(|v| v == "1") {
        return StatusCode::BAD_REQUEST;
    }
    let Ok(mut p) = m.power(n).await else {
        return StatusCode::SERVICE_UNAVAILABLE;
    };
    let result = match action.as_str() {
        "smart" | "instant" | "keep" => {
            let file = m.mode_path(n);
            let tmp = file.with_extension("tmp");
            if std::fs::write(&tmp, &action)
                .and_then(|_| std::fs::rename(tmp, file))
                .is_err()
            {
                return StatusCode::INTERNAL_SERVER_ERROR;
            }
            p.mode = action.clone();
            p.task = false;
            p.checked = None;
            if action == "keep" {
                m.change(n, &mut p, false).await
            } else {
                Ok(())
            }
        }
        "freeze" | "wake" | "close" => {
            if !m.dir(n).join("ready").exists() {
                return StatusCode::NOT_FOUND;
            }
            if p.busy() {
                return StatusCode::CONFLICT;
            }
            if action == "close" {
                m.close_room(n, &mut p).await
            } else {
                m.change(n, &mut p, action == "freeze").await
            }
        }
        _ => return StatusCode::BAD_REQUEST,
    };
    match result {
        Ok(()) => StatusCode::NO_CONTENT,
        Err(e) => {
            log::warn!("workspace {n}: {e}");
            StatusCode::SERVICE_UNAVAILABLE
        }
    }
}
async fn start(
    State(m): State<Shared>,
    Path(n): Path<usize>,
    headers: axum::http::HeaderMap,
) -> StatusCode {
    if !(1..=m.limit).contains(&n) || !headers.get("x-voxl-workspace").is_some_and(|v| v == "1") {
        return StatusCode::BAD_REQUEST;
    }
    if n == 1 {
        return StatusCode::NO_CONTENT;
    }
    match m.connect(n, true).await {
        Ok(_) => StatusCode::NO_CONTENT,
        Err(e) => {
            log::warn!("workspace {n}: {e}");
            StatusCode::SERVICE_UNAVAILABLE
        }
    }
}

async fn slash(State(m): State<Shared>, Path(id): Path<String>, req: Request) -> Response {
    let Some(n) = id
        .parse::<usize>()
        .ok()
        .filter(|id| (2..=m.limit).contains(id))
    else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let to = match req.uri().query() {
        Some(q) => format!("/w/{n}/?{q}"),
        None => format!("/w/{n}/"),
    };
    axum::response::Redirect::temporary(&to).into_response()
}

async fn proxy(
    State(m): State<Shared>,
    Path(params): Path<HashMap<String, String>>,
    mut req: Request,
) -> Response {
    let Some(n) = params["id"]
        .parse::<usize>()
        .ok()
        .filter(|id| (2..=m.limit).contains(id))
    else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let uri = req.uri().path_and_query().unwrap().as_str();
    let Some(rest) = uri.strip_prefix(&format!("/w/{n}")) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let Ok(uri) = rest.parse::<axum::http::Uri>() else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    if !req.headers().contains_key(header::HOST) {
        if let Some(authority) = req.uri().authority().and_then(|s| s.as_str().parse().ok()) {
            req.headers_mut().insert(header::HOST, authority);
        }
    }
    *req.uri_mut() = uri;
    // A native player may only fetch files of an already active stream.
    // A token-shaped URL must never start an X server or encoder.
    let path = req.uri().path();
    let wake = matches!(path, "/" | "/index.html" | "/ws");
    let lease = match m.connect(n, wake).await {
        Ok(lease) => lease,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            return StatusCode::NOT_FOUND.into_response()
        }
        Err(e) => {
            log::warn!("workspace {n}: {e}");
            return (
                StatusCode::SERVICE_UNAVAILABLE,
                axum::response::Html(
                    "工作区暂时不可用。<a href='../../?workspace=1'>返回工作区 1</a>",
                ),
            )
                .into_response();
        }
    };
    let result = forward(m.dir(n).join("stream.sock"), req, lease).await;
    result.unwrap_or_else(|e| {
        log::warn!("workspace {n} forwarding: {e}");
        StatusCode::BAD_GATEWAY.into_response()
    })
}

// Stream uploads and downloads with backpressure. Relay upgrades byte-for-byte,
// including terminal, sound and multi-lane uploads.
async fn forward(
    path: PathBuf,
    mut req: Request,
    lease: Lease,
) -> Result<Response, Box<dyn std::error::Error + Send + Sync>> {
    let stream = timeout(Duration::from_secs(3), UnixStream::connect(path)).await??;
    let (mut tx, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream)).await?;
    tokio::spawn(async move {
        let _ = conn.with_upgrades().await;
    });
    let upgrade = req
        .headers()
        .contains_key(header::UPGRADE)
        .then(|| hyper::upgrade::on(&mut req));
    *req.version_mut() = axum::http::Version::HTTP_11;
    let mut res = tx.send_request(req).await?;
    if res.status() == StatusCode::SWITCHING_PROTOCOLS {
        if let Some(down) = upgrade {
            let up = hyper::upgrade::on(&mut res);
            tokio::spawn(async move {
                let _lease = lease;
                if let Ok((a, b)) = tokio::try_join!(down, up) {
                    let _ =
                        tokio::io::copy_bidirectional(&mut TokioIo::new(a), &mut TokioIo::new(b))
                            .await;
                }
            });
            return Ok(res.map(Body::new));
        }
    }
    Ok(res.map(|body| {
        Body::from_stream(Body::new(body).into_data_stream().map(move |data| {
            let _keep = &lease;
            data
        }))
    }))
}

// Install only in secondary, remote browser profiles. The extension can ask
// this helper for its own media address, never for arbitrary files.
fn install_bridge(base: &FsPath, id: &str) -> io::Result<()> {
    let helper = base.join("workspace-browser");
    std::fs::write(&helper, include_str!("workspace-browser.py"))?;
    std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o700))?;
    let manifest = json!({"name":"org.voxl.workspace","description":"Voxl workspace media endpoint","path":helper,"type":"stdio","allowed_origins":[format!("chrome-extension://{id}/")]});
    for browser in ["google-chrome", "chromium"] {
        let hosts = base
            .join("config")
            .join(browser)
            .join("NativeMessagingHosts");
        std::fs::create_dir_all(&hosts)?;
        std::fs::write(hosts.join("org.voxl.workspace.json"), manifest.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sleep_only_when_last_connection_leaves() {
        let mut p = Power {
            mode: "smart".into(),
            ..Power::default()
        };
        let age =
            |seconds| p.usage.lock().idle = Some(Instant::now() - Duration::from_secs(seconds));
        age(599);
        assert!(!p.due());
        age(600);
        assert!(p.due());
        p.usage.lock().count = 2;
        let first = Lease(p.usage.clone());
        let second = Lease(p.usage.clone());
        drop(first);
        assert!(!p.due());
        drop(second);
        assert!(!p.due());
        p.mode = "instant".into();
        age(4);
        assert!(p.due());
        p.mode = "keep".into();
        age(86400);
        assert!(!p.due());
    }
    #[test]
    fn task_detection() {
        assert!(!task_process("bash", "123", "8", "8"));
        assert!(!task_process("chrome", "0", "10", "8"));
        assert!(task_process("sleep", "123", "10", "8"));
        assert!(task_process("codex", "0", "10", "8"));
        assert!(task_process("rustc", "0", "10", "8"));
        let dir = std::env::temp_dir().join(format!("voxl-download-test-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let file = dir.join("test.crdownload");
        std::fs::write(&file, b"partial").unwrap();
        assert!(has_task(":test".into(), dir.clone()).unwrap());
        std::fs::remove_file(file).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }
    #[test]
    fn size_limits() {
        assert_eq!(recommended(2, 32768), 1);
        assert_eq!(recommended(8, 4096), 1);
        assert_eq!(recommended(4, 8192), 2);
        assert_eq!(recommended(4, 24000), 4);
        assert_eq!(recommended(16, 32768), 8);
    }
    #[test]
    fn simultaneous_video_budget() {
        assert_eq!(cap(35, 1, 2), 30);
        assert_eq!(cap(35, 2, 2), 10);
        assert_eq!(cap(70, 1, 2), 20);
        assert_eq!(cap(90, 0, 2), 15);
        assert_eq!(cap(96, 0, 2), 8);
        assert_eq!(cap(96, 2, 2), 5);
    }
}
