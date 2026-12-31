//! Browser terminals attach to a separate tmux server. Dropping the PTY
//! detaches just this view, so work survives reloads and network changes.
use crate::{
    hub::Hub,
    login::{now, Login},
};
use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Query, State,
    },
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Router,
};
use std::{
    fs::File,
    io::{self, Read, Write},
    os::fd::{AsRawFd, FromRawFd},
    sync::{atomic::Ordering, Arc},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::{io::unix::AsyncFd, process::Command};

#[derive(serde::Deserialize)]
struct View {
    page: String,
    #[serde(default)]
    standalone: bool,
    id: Option<String>,
    slot: u8,
    cols: u16,
    rows: u16,
}
#[derive(Clone)]
struct Shared {
    login: Arc<Login>,
    hub: Arc<Hub>,
    port: u16,
    lock: Arc<tokio::sync::Mutex<()>>,
    upload_root: Option<std::path::PathBuf>,
}
pub fn router(
    login: Arc<Login>,
    hub: Arc<Hub>,
    port: u16,
    upload_root: Option<std::path::PathBuf>,
) -> Router {
    let mut app = Router::new().route("/terminal", get(open));
    if std::env::var_os("VOXL_WORKSPACE").is_none() {
        app = app.route("/terminals", axum::routing::post(manage))
    }
    app.with_state(Shared {
        login,
        hub,
        port,
        upload_root,
        lock: Arc::new(tokio::sync::Mutex::new(())),
    })
}
fn allowed(Shared { login, hub, .. }: &Shared, h: &HeaderMap, v: &View) -> bool {
    login.has_session(h, now())
        && if v.standalone {
            std::env::var_os("VOXL_WORKSPACE").is_none()
                && !hub.tuning.get().is_some_and(|t| t.values().one == 1)
        } else {
            hub.clients.lock().iter().any(|c| {
                c.main.load(Ordering::Relaxed)
                    && c.page.get() == Some(&v.page)
                    && !c.waits.load(Ordering::Relaxed)
            })
        }
}
async fn open(
    ws: WebSocketUpgrade,
    State(s): State<Shared>,
    Query(v): Query<View>,
    h: HeaderMap,
) -> Response {
    // WebSocket handshakes include Origin but may omit Sec-Fetch-Site.
    // A cross-origin desktop allowlist never grants access to a shell.
    if !(1..=6).contains(&v.slot) || !same_origin(&h) || !allowed(&s, &h, &v) {
        return StatusCode::FORBIDDEN.into_response();
    }
    ws.max_message_size(256 * 1024)
        .on_upgrade(move |mut socket| async move {
            if let Err(e) = run(&mut socket, &v, &s, &h).await {
                log::debug!("terminal: {e}");
                let _ = socket.send(Message::Text("error".into())).await;
            }
        })
}
fn size(cols: u16, rows: u16) -> libc::winsize {
    libc::winsize {
        ws_col: cols.clamp(2, 500),
        ws_row: rows.clamp(1, 250),
        ws_xpixel: 0,
        ws_ypixel: 0,
    }
}
pub(crate) fn native_env(env: &[u8]) -> bool {
    env.split(|b| *b == 0).any(|v| {
        v.starts_with(b"TMUX=")
            && v.split(|b| *b == b',')
                .next()
                .is_some_and(|p| p.ends_with(b"/voxl-native"))
    })
}

#[derive(serde::Serialize)]
struct Entry {
    slot: u8,
    id: String,
    name: String,
    busy: bool,
    program: String,
    project: String,
    activity: &'static str,
    shortcut: String,
    result: Option<(u8, u64)>,
    #[serde(skip)]
    source: u8,
    #[serde(skip)]
    target: String,
}
#[derive(serde::Deserialize)]
#[serde(tag = "action", rename_all = "lowercase")]
enum Action {
    List,
    Ensure,
    Create,
    Project {
        directory: String,
        tool: String,
        key: String,
    },
    Rename {
        id: String,
        name: String,
    },
}

pub(crate) fn same_origin(h: &HeaderMap) -> bool {
    let origin = h.get("origin").and_then(|x| x.to_str().ok()).and_then(|x| {
        x.strip_prefix("https://")
            .or_else(|| x.strip_prefix("http://"))
    });
    origin.is_some() && origin == h.get("host").and_then(|x| x.to_str().ok())
}
fn directory(port: u16, source: u8) -> Option<std::path::PathBuf> {
    if source == 1 {
        return Some(
            std::env::var_os("VOXL_TERMINAL_TMP")
                .or_else(|| std::env::var_os("TMUX_TMPDIR"))
                .unwrap_or_else(|| "/tmp".into())
                .into(),
        );
    }
    let root = std::env::var_os("VOXL_TERMINAL_ROOMS")
        .map(std::path::PathBuf::from)
        .or_else(|| {
            std::env::var_os("XDG_RUNTIME_DIR")
                .map(|p| std::path::PathBuf::from(p).join(format!("voxl-{port}")))
        })?;
    Some(root.join(source.to_string()))
}
#[derive(Clone, Copy)]
struct Server(u16, u8);
impl Server {
    fn tmux(self, create: bool) -> Command {
        let mut cmd = if create
            && std::fs::read_to_string("/proc/self/cgroup").is_ok_and(|s| s.contains(".service"))
            && std::path::Path::new("/usr/bin/systemd-run").exists()
            && std::env::var_os("XDG_RUNTIME_DIR")
                .is_some_and(|d| std::path::Path::new(&d).join("bus").exists())
        {
            let mut c = Command::new("/usr/bin/systemd-run");
            c.args([
                "--user",
                "--scope",
                "--quiet",
                "--collect",
                "--",
                "/usr/bin/tmux",
            ]);
            c
        } else {
            Command::new("/usr/bin/tmux")
        };
        cmd.env("TMUX_TMPDIR", directory(self.0, self.1).unwrap());
        cmd.args(["-u", "-L", "voxl-native", "-f", "/dev/null"])
            .env_remove("TMUX")
            .env_remove("VOXL_PASSWORD")
            .env_remove("SELKIES_BASIC_AUTH_PASSWORD")
            .env("TERM", "xterm-256color")
            .kill_on_drop(true);
        if let Some(home) = std::env::var_os("HOME") {
            cmd.current_dir(home);
        }
        cmd
    }
}
// Read only the visible pane for interactive tools. Never return screen
// contents, prompts, command arguments or absolute working directories.
async fn inspect(server: Server, target: &str) -> &'static str {
    let Ok(Ok(out)) = tokio::time::timeout(
        Duration::from_millis(500),
        server
            .tmux(false)
            .args(["capture-pane", "-p", "-t", target])
            .output(),
    )
    .await
    else {
        return "";
    };
    let text = String::from_utf8_lossy(&out.stdout);
    let tail = text
        .lines()
        .rev()
        .filter(|s| !s.trim().is_empty())
        .take(7)
        .collect::<Vec<_>>()
        .join("\n")
        .to_lowercase();
    classify(&tail)
}
fn classify(text: &str) -> &'static str {
    let any = |keys: &[&str]| keys.iter().any(|s| text.contains(s));
    if any(&[
        "[y/n]",
        "(y/n)",
        "yes, proceed",
        "allow once",
        "press enter to confirm",
        "是否允许",
        "是否继续",
        "请确认",
        "等待确认",
    ]) {
        "待确认"
    } else if any(&[
        "running command",
        "running shell",
        "executing command",
        "执行命令中",
        "正在执行命令",
    ]) {
        "执行中"
    } else if any(&[
        "thinking…",
        "thinking...",
        "reasoning…",
        "思考中",
        "thinking (",
    ]) {
        "思考中"
    } else if any(&["esc to interrupt", "esc to cancel", "working (", "正在处理"]) {
        "运行中"
    } else if any(&["worked for ", "task completed", "任务已完成"]) {
        "完成"
    } else if any(&[
        "? for shortcuts",
        "? for help",
        "send a message",
        "type your message",
        "ask anything",
    ]) {
        "待输入"
    } else {
        ""
    }
}

async fn entries(port: u16, with_activity: bool) -> io::Result<Vec<Entry>> {
    let mut items = vec![];
    for source in 1..=8 {
        let Some(dir) = directory(port, source) else {
            continue;
        };
        if !dir
            .join(format!("tmux-{}/voxl-native", unsafe { libc::geteuid() }))
            .exists()
        {
            continue;
        }
        let server = Server(port, source);
        let format = concat!(
            "#{session_name}\t#{pid}\t#{session_id}\t#{@voxl_slot}\t",
            "#{@voxl_name}\t#{pane_current_command}\t#{@voxl_result}\t#{@voxl_shortcut}\t#{b:pane_current_path}"
        );
        // A suspended legacy server must not block the entire catalog indefinitely.
        let out = tokio::time::timeout(
            Duration::from_secs(2),
            server
                .tmux(false)
                .args(["list-sessions", "-F", format])
                .output(),
        )
        .await??;
        if !out.status.success() {
            continue;
        }
        for line in String::from_utf8_lossy(&out.stdout).lines() {
            let parts: Vec<_> = line.splitn(9, '\t').collect();
            let [target, pid, sid, alias, name, command, status, shortcut, project] =
                parts.as_slice()
            else {
                continue;
            };
            let Some(original) = target
                .strip_prefix("terminal")
                .and_then(|n| n.parse::<u8>().ok())
                .filter(|n| (1..=6).contains(n))
            else {
                continue;
            };
            let slot = alias
                .parse()
                .ok()
                .filter(|n| (1..=6).contains(n))
                .unwrap_or(original);
            let result = status.split_once(':').and_then(|(code, time)| {
                Some((
                    code.parse().ok()?,
                    (time.replace(',', ".").parse::<f64>().ok()? * 1000.) as u64,
                ))
            });
            let busy = !matches!(*command, "bash" | "sh" | "zsh" | "fish");
            let program = match *command {
                "codex" => "Codex",
                "claude" => "Claude",
                "agy" => "Antigravity",
                "gemini" => "Gemini",
                "opencode" => "OpenCode",
                _ => command,
            };
            let activity = if with_activity
                && matches!(
                    *command,
                    "codex"
                        | "claude"
                        | "agy"
                        | "gemini"
                        | "opencode"
                        | "node"
                        | "python"
                        | "python3"
                ) {
                inspect(server, target).await
            } else {
                ""
            };
            items.push(Entry {
                slot,
                id: format!("{source}-{pid}-{sid}"),
                name: name.to_string(),
                busy,
                program: program.chars().take(24).collect(),
                project: project.chars().take(48).collect(),
                activity,
                shortcut: shortcut.to_string(),
                result,
                source,
                target: target.to_string(),
            });
        }
    }
    // Keep the original numbers wherever possible, even across old private servers.
    for i in 0..items.len() {
        if items[..i].iter().any(|v| v.slot == items[i].slot) {
            let Some(n) = (1..=6).find(|n| !items.iter().any(|v| v.slot == *n)) else {
                items[i].slot = 0;
                continue;
            };
            let e = &mut items[i];
            if Server(port, e.source)
                .tmux(false)
                .args(["set-option", "-t", &e.target, "@voxl_slot", &n.to_string()])
                .status()
                .await?
                .success()
            {
                e.slot = n
            } else {
                return Err(io::Error::other("terminal numbering"));
            }
        }
    }
    items.retain(|e| e.slot != 0);
    items.sort_by_key(|e| e.slot);
    Ok(items)
}
async fn manage(
    State(s): State<Shared>,
    h: HeaderMap,
    axum::Json(action): axum::Json<Action>,
) -> Result<axum::Json<serde_json::Value>, StatusCode> {
    if !same_origin(&h) || !s.login.has_session(&h, now()) || !h.contains_key("x-voxl-terminal") {
        return Err(StatusCode::FORBIDDEN);
    }
    let _lock = s.lock.lock().await;
    let err = StatusCode::SERVICE_UNAVAILABLE;
    let mut list = entries(s.port, true).await.map_err(|_| err)?;
    let mut selected = None;
    match action {
        Action::List => (),
        Action::Ensure if !list.is_empty() => (),
        Action::Project { ref key, .. }
            if list.iter().any(|e| !key.is_empty() && e.shortcut == *key) =>
        {
            selected = list.iter().find(|e| e.shortcut == *key).map(|e| e.slot);
        }
        Action::Ensure | Action::Create | Action::Project { .. } => {
            let slot = (1..=6)
                .find(|n| !list.iter().any(|e| e.slot == *n))
                .ok_or(StatusCode::CONFLICT)?;
            let name = format!("terminal{slot}");
            // Only the main server creates shells, so desktop sleep cannot freeze them.
            let prompt = r#"PROMPT_COMMAND=tmux set-option -p -t "$TMUX_PANE" @voxl_result "$?:$EPOCHREALTIME""#;
            let mut create = Server(s.port, 1).tmux(true);
            create.args(["new-session", "-d", "-s", &name, "-e", prompt]);
            if let Action::Project {
                directory,
                tool,
                key,
            } = action
            {
                let bad = StatusCode::BAD_REQUEST;
                if key.len() != 32
                    || !key.bytes().all(|b| b.is_ascii_hexdigit())
                    || directory.contains(['#', ';', '\n', '\r'])
                {
                    return Err(bad);
                }
                let home = std::env::var_os("HOME")
                    .map(std::path::PathBuf::from)
                    .ok_or(bad)?;
                let path = if directory == "~" {
                    home
                } else if let Some(sub) = directory.strip_prefix("~/") {
                    home.join(sub)
                } else {
                    std::path::PathBuf::from(directory)
                };
                if !path.is_absolute() || !path.is_dir() {
                    return Err(bad);
                }
                create.arg("-c").arg(path).args(["/bin/bash", "-i"]);
                match tool.as_str() {
                    "bash" => (),
                    "codex" | "gemini" | "claude" | "agy" | "opencode" => {
                        create.args(["-c", &format!("{tool}; exec /bin/bash -i")]);
                    }
                    _ => return Err(bad),
                }
                create.args([";", "set-option", "-t", &name, "@voxl_shortcut", &key]);
            } else {
                create.args(["/bin/bash", "-i"]);
            }
            let out = create
                .args([";", "set-option", "-t", &name, "status", "off"])
                .output()
                .await
                .map_err(|_| err)?;
            if !out.status.success() {
                return Err(err);
            }
            list = entries(s.port, true).await.map_err(|_| err)?;
            selected = Some(slot);
        }
        Action::Rename { id, name } => {
            let e = list
                .iter_mut()
                .find(|v| v.id == id)
                .ok_or(StatusCode::CONFLICT)?;
            let name = name.trim();
            if name.chars().count() > 24
                || name.contains(['#', ';'])
                || name.chars().any(char::is_control)
            {
                return Err(StatusCode::BAD_REQUEST);
            }
            if !Server(s.port, e.source)
                .tmux(false)
                .args(["set-option", "-t", &e.target, "--", "@voxl_name", name])
                .status()
                .await
                .map_err(|_| err)?
                .success()
            {
                return Err(err);
            }
            e.name = name.into();
        }
    }
    Ok(axum::Json(serde_json::json!({
        "items":list,
        "selected":selected,
        "uploadRoot":s.upload_root,
            "exclusive":s.hub.tuning.get().is_some_and(|t|t.values().one==1),
            "relay":s.hub.hello_extra.lock().contains_key("relay"),
        "now":SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis()
    })))
}
async fn run(ws: &mut WebSocket, v: &View, s: &Shared, h: &HeaderMap) -> io::Result<()> {
    let (mut master, mut slave) = (-1, -1);
    // SAFETY: openpty fills both descriptors on success. Own each once.
    let (master, slave) = unsafe {
        if libc::openpty(
            &mut master,
            &mut slave,
            std::ptr::null_mut(),
            std::ptr::null(),
            &size(v.cols, v.rows),
        ) < 0
        {
            return Err(io::Error::last_os_error());
        }
        (File::from_raw_fd(master), File::from_raw_fd(slave))
    };
    let fd = master.as_raw_fd();
    unsafe {
        if libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) < 0
            || libc::fcntl(fd, libc::F_SETFL, libc::O_NONBLOCK) < 0
        {
            return Err(io::Error::last_os_error());
        }
    }
    // SAFETY: File owns the nonblocking descriptor until AsyncFd drops it.
    let pty = unsafe { AsyncFd::register(master) }.map_err(|e| e.into_parts().1)?;
    let entry = entries(s.port, false)
        .await?
        .into_iter()
        .find(|e| e.slot == v.slot && v.id.as_ref().is_none_or(|id| id == &e.id))
        .ok_or_else(|| io::Error::other("terminal gone"))?;
    let server = Server(s.port, entry.source);
    let session_id = entry.id.rsplit('-').next().unwrap();
    let name = entry.target;
    let mut cmd = server.tmux(false);
    cmd.args([
        "attach-session",
        "-E",
        "-t",
        session_id,
        ";",
        "set-window-option",
        "-t",
        session_id,
        "window-size",
        "latest",
    ])
    .stdin(slave.try_clone()?)
    .stdout(slave.try_clone()?)
    .stderr(slave);
    // SAFETY: only async-signal-safe calls between fork and exec.
    unsafe {
        cmd.pre_exec(|| {
            if libc::setsid() < 0 || libc::ioctl(0, libc::TIOCSCTTY, 0) < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let mut child = cmd.spawn()?;
    drop(cmd);
    let mut buf = [0; 16384];
    let mut check = tokio::time::interval(Duration::from_secs(2));
    let mut last = Instant::now() - Duration::from_secs(2);
    // A tmux capture or status check must never hold up typing and PTY output.
    let mut captures = tokio::task::JoinSet::<Option<String>>::new();
    let mut statuses = tokio::task::JoinSet::<(Duration, Option<String>)>::new();
    let mut previous_history = None;
    let mut wheel_at = Instant::now() - Duration::from_secs(1);
    let mut history_at = Instant::now() - Duration::from_secs(1);
    let mut entered = None;
    let mut pending = bytes::Bytes::new();
    loop {
        tokio::select! {
            _ = check.tick() => if !allowed(s,h,v) { return Ok(()) },
            _ = child.wait() => break,
            Some(result) = captures.join_next() => {
                let Ok(Some(reply)) = result else {continue};
                if previous_history.as_ref() == Some(&reply) { continue; }
                previous_history = Some(reply.clone());
                if ws.send(Message::Text(reply.into())).await.is_err() {return Ok(())}
            },
            Some(result) = statuses.join_next() => {
                let Ok((stamp,Some(reply))) = result else {continue};
                if entered == Some(stamp) {
                    entered = None;
                    if ws.send(Message::Text(reply.into())).await.is_err() {return Ok(())}
                }
            },
            ready = pty.readable() => {
                let mut ready = ready?;
                let Ok(n) = ready.try_io(|p| p.get_ref().read(&mut buf)) else { continue };
                let Ok(n @ 1..) = n else { break };
                if ws.send(Message::Binary(buf[..n].to_vec().into())).await.is_err() {
                    return Ok(());
                }
            },
            // Keep draining echoed output even during a large paste.
            ready = pty.writable(), if !pending.is_empty() => {
                let mut ready = ready?;
                if let Ok(n) = ready.try_io(|p| p.get_ref().write(&pending)) {
                    let n = n?;
                    if n == 0 { break }
                    pending = pending.slice(n..);
                }
            },
            msg = ws.recv(), if pending.is_empty() => {
                if !allowed(s,h,v) { return Ok(()) }
                match msg {
                    Some(Ok(Message::Binary(data))) => {
                        if data.contains(&b'\r') || data.contains(&b'\n') {
                            entered = SystemTime::now().duration_since(UNIX_EPOCH).ok();
                        }
                        pending = data;
                    }
                    Some(Ok(Message::Text(text))) => {
                        if let Ok([cols, rows]) = serde_json::from_str::<[u16;2]>(&text) {
                            // SAFETY: the live PTY and the winsize remain valid for ioctl.
                            unsafe { libc::ioctl(fd, libc::TIOCSWINSZ, &size(cols, rows)); }
                        } else if let Some(data)=text.strip_prefix("wheel ") {
                            if data.len()<48&&wheel_at.elapsed()>=Duration::from_millis(8){
                                wheel_at=Instant::now();
                                wheel(server,&name,data,previous_history.as_deref()).await;
                            }
                        } else if text.starts_with("ack ") && text.len()<64 {
                            // This branch only runs after preceding input has drained to the PTY.
                            if ws.send(Message::Text(text)).await.is_err(){return Ok(())}
                        } else if text == "end-session" {
                            if let Some(pid) = child.id() {
                                if end_attached(server, pid, &name).await {
                                    break;
                                }
                            }
                            let _ = ws.send(Message::Text("end-failed".into())).await;
                        } else if text == "history" && history_at.elapsed() >= Duration::from_millis(250) {
                            history_at = Instant::now();
                            // tmux owns scrollback in the alternate screen. Read it
                            // without putting other attached clients in copy mode.
                            if captures.is_empty() {
                                let name = name.clone();
                                captures.spawn(async move { history(server, &name).await });
                            }
                        } else if text == "status" && last.elapsed() >= Duration::from_secs(1) {
                            last = Instant::now();
                            if let Some(start) = entered {
                                if statuses.is_empty() {
                                    let name = name.clone();
                                    statuses.spawn(async move { (start, result_since(server, &name, start).await) });
                                }
                            }
                        }
                    }
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => (),
                    _ => return Ok(()),
                }
            }
        }
    }
    let _ = ws.send(Message::Text("ended".into())).await;
    Ok(())
}

// Resolve the exact tmux client attached to this authenticated socket. A
// delayed click must not kill a replacement session with the same slot name.
async fn end_attached(server: Server, pid: u32, name: &str) -> bool {
    let Ok(list) = server
        .tmux(false)
        .args([
            "list-clients",
            "-F",
            "#{client_pid} #{session_name} #{session_id}",
        ])
        .output()
        .await
    else {
        return false;
    };
    let prefix = format!("{pid} {name} ");
    let clients = String::from_utf8_lossy(&list.stdout);
    let Some(id) = clients.lines().find_map(|line| line.strip_prefix(&prefix)) else {
        return false;
    };
    server
        .tmux(false)
        .args(["kill-session", "-t", id])
        .status()
        .await
        .is_ok_and(|s| s.success())
}

// Codex accepts SGR wheel reports in its owned screen even when it leaves
// mouse capture off for text selection. tmux would discard such reports on
// its client PTY, so deliver them to the pane after rechecking its mode.
const NATIVE_WHEEL: &str = concat!(
    "#{||:#{&&:#{mouse_any_flag},#{mouse_sgr_flag}},",
    "#{&&:#{alternate_on},#{==:#{pane_current_command},codex}}}"
);
// After the producer in a pipe exits, the process group leader can be
// gone. tmux may then report bash for an active "… | less" pipeline.
fn foreground_less(shell: u32) -> bool {
    let Ok(stat) = std::fs::read_to_string(format!("/proc/{shell}/stat")) else {
        return false;
    };
    let Some(group) = stat
        .rsplit_once(") ")
        .and_then(|(_, tail)| tail.split_whitespace().nth(5))
    else {
        return false;
    };
    if group == "-1" || group == shell.to_string() {
        return false;
    }
    let Ok(children) = std::fs::read_to_string(format!("/proc/{shell}/task/{shell}/children"))
    else {
        return false;
    };
    children.split_whitespace().any(|pid| {
        std::fs::read_to_string(format!("/proc/{pid}/stat")).is_ok_and(|child| {
            child.rsplit_once(") ").is_some_and(|(head, tail)| {
                head.ends_with(" (less") && tail.split_whitespace().nth(2) == Some(group)
            })
        })
    })
}

async fn wheel(server: Server, name: &str, request: &str, mode: Option<&str>) {
    let Ok([steps, x, y]) = serde_json::from_str::<[i32; 3]>(request) else {
        return;
    };
    if steps == 0
        || !(-12..=12).contains(&steps)
        || !(0..=500).contains(&x)
        || !(1..=250).contains(&y)
    {
        return;
    }
    if mode != Some(if x == 0 { "lines" } else { "wheel" }) {
        return;
    }
    let up = steps < 0;
    let times = steps.abs();
    let (condition, keys) = if x == 0 {
        (
            "#{alternate_on}",
            if up {
                "Up".to_string()
            } else {
                "Down".to_string()
            },
        )
    } else {
        let code = if up { 64 } else { 65 };
        let report = format!("\x1b[<{code};{x};{y}M");
        let mut keys = String::from("-H");
        for byte in report.bytes() {
            keys.push_str(&format!(" {byte:02x}"))
        }
        (NATIVE_WHEEL, keys)
    };
    // The target is generated by Voxl. Never interpret client text as a
    // tmux command. A late wheel after leaving the pager must not recall
    // a command at the shell prompt.
    let action = format!("send-keys -t {name} -N {times} {keys}");
    let _ = tokio::time::timeout(
        Duration::from_millis(300),
        server
            .tmux(false)
            .args(["if-shell", "-F", "-t", name, condition, &action])
            .status(),
    )
    .await;
}

async fn history(server: Server, name: &str) -> Option<String> {
    let out = tokio::time::timeout(
        Duration::from_secs(2),
        server
            .tmux(false)
            .args([
                "display-message",
                "-p",
                "-t",
                name,
                &format!("{NATIVE_WHEEL} #{{alternate_on}} #{{history_size}} #{{pane_pid}} #{{pane_current_command}}"),
                ";",
                "capture-pane",
                "-p",
                "-t",
                name,
                "-S",
                "-1500",
                "-E",
                "-1",
            ])
            .output(),
    )
    .await
    .ok()?
    .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let (count, lines) = text.split_once('\n')?;
    let mut flags = count.split_whitespace();
    if flags.next()? == "1" {
        return Some("wheel".into());
    }
    let alternate = flags.next()? == "1";
    let count = flags.next()?;
    if alternate {
        let pid = flags.next()?.parse::<u32>().ok()?;
        let command = flags.next().unwrap_or_default();
        let lines = command == "less"
            || (matches!(command, "bash" | "sh" | "zsh" | "fish") && foreground_less(pid));
        return Some(if lines { "lines" } else { "paging" }.into());
    }
    if count.parse::<usize>().ok()? == 0 {
        return Some("history ".into());
    }
    // Keep a bounded tail, starting at a line boundary.
    let mut start = lines.len().saturating_sub(256 * 1024);
    if start > 0 {
        start += lines.as_bytes()[start..].iter().position(|&c| c == b'\n')? + 1;
    }
    Some(format!("history {}", &lines[start..]))
}

// Compare timestamps on the server so the first prompt and previous commands
// cannot be mistaken for completion, even if a browser timer was suspended.
async fn result_since(server: Server, name: &str, start: Duration) -> Option<String> {
    let status = server
        .tmux(false)
        .args(["display-message", "-p", "-t", name, "#{@voxl_result}"])
        .output()
        .await
        .ok()?;
    let result = std::str::from_utf8(&status.stdout).ok()?.trim();
    let (code, stamp) = result.split_once(':')?;
    let code = code.parse::<u8>().ok()?;
    let end = Duration::try_from_secs_f64(stamp.replace(',', ".").parse().ok()?).ok()?;
    let elapsed = end.checked_sub(start)?;
    Some(format!("status {code} {}", elapsed.as_millis()))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn interactive_states() {
        assert_eq!(
            classify("working (esc to interrupt) yes, proceed"),
            "待确认"
        );
        assert_eq!(classify("thinking… esc to interrupt"), "思考中");
        assert_eq!(classify("running command"), "执行中");
        assert_eq!(classify("worked for 8s"), "完成");
        assert_eq!(classify("unrecognized output"), "");
    }
}
