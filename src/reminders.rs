// Reminders are observational: no command execution and no access to arguments.
use crate::{browser::Browser, files::Files, push::Push};
use axum::{extract::State, http::StatusCode, routing::post, Json, Router};
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    os::unix::fs::MetadataExt,
    sync::Arc,
    time::{Duration, Instant},
};

struct Service {
    browser: Arc<Browser>,
    files: Arc<Files>,
    push: Option<Arc<Push>>,
    jobs: Mutex<HashMap<String, (Instant, Option<String>)>>,
}
pub fn router(browser: Arc<Browser>, files: Arc<Files>, push: Option<Arc<Push>>) -> Router {
    Router::new()
        .route("/reminder", post(handle))
        .with_state(Arc::new(Service {
            browser,
            files,
            push,
            jobs: Default::default(),
        }))
}

fn process(pid: u32) -> Option<String> {
    let dir = format!("/proc/{pid}");
    if std::fs::metadata(&dir).ok()?.uid() != std::fs::metadata("/proc/self").ok()?.uid() {
        return None;
    }
    let stat = std::fs::read_to_string(format!("{dir}/stat")).ok()?;
    let mut fields = stat.rsplit_once(") ")?.1.split_whitespace();
    if matches!(fields.next()?, "Z" | "X") {
        return None;
    }
    Some(fields.nth(18)?.to_owned())
}
// Linux /proc/PID/stat fields 5, 7 and 8 identify the foreground process
// group on the controlling terminal. Do not inspect argv or terminal text.
#[derive(serde::Serialize)]
struct Terminal {
    key: String,
    name: String,
    interactive: bool,
    #[serde(skip)]
    pid: u32,
    #[serde(skip)]
    start: String,
}
fn terminals() -> Vec<Terminal> {
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return Vec::new();
    };
    let mut groups = std::collections::BTreeMap::new();
    let Ok(owner) = std::fs::metadata("/proc/self") else {
        return Vec::new();
    };
    for entry in entries.flatten() {
        let Ok(pid) = entry.file_name().to_string_lossy().parse::<u32>() else {
            continue;
        };
        let path = entry.path();
        if !entry.metadata().is_ok_and(|m| m.uid() == owner.uid()) {
            continue;
        }
        let Ok(stat) = std::fs::read_to_string(path.join("stat")) else {
            continue;
        };
        let Some((head, tail)) = stat.rsplit_once(") ") else {
            continue;
        };
        let f: Vec<_> = tail.split_whitespace().take(20).collect();
        if f.len() != 20 || f[4] == "0" || f[2] != f[5] || matches!(f[0], "Z" | "X") {
            continue;
        }
        let name = head.split_once('(').map_or("", |(_, n)| n);
        let interactive = matches!(
            name,
            "codex" | "claude" | "gemini" | "opencode" | "aider" | "copilot"
        );
        // A CLI may be a child of a Node launcher in the same process group.
        if !interactive && f[2] != pid.to_string() {
            continue;
        }
        let tty = std::fs::read_link(path.join("fd/0"))
            .ok()
            .and_then(|p| {
                p.strip_prefix("/dev/pts")
                    .ok()
                    .map(|v| format!("pts/{}", v.display()))
            })
            .unwrap_or_else(|| format!("tty {}", f[4]));
        let cwd = std::fs::read_link(path.join("cwd"))
            .ok()
            .and_then(|p| {
                p.file_name()
                    .map(|n| n.to_string_lossy().chars().take(48).collect::<String>())
            })
            .unwrap_or_default();
        // A desktop's terminal list follows its X display. Headless SSH jobs
        // without DISPLAY remain on the original desktop.
        if let Ok(display) = std::env::var("DISPLAY") {
            let env = std::fs::read(path.join("environ")).unwrap_or_default();
            let owner = env
                .split(|b| *b == 0)
                .find_map(|v| v.strip_prefix(b"DISPLAY="));
            if !crate::terminal::native_env(&env)
                && owner.map_or_else(
                    || std::env::var_os("VOXL_WORKSPACE").is_some(),
                    |v| v != display.as_bytes(),
                )
            {
                continue;
            }
        }
        let label = [name, &cwd, &tty]
            .into_iter()
            .filter(|v| !v.is_empty())
            .collect::<Vec<_>>()
            .join(" · ");
        let task = Terminal {
            key: format!("{pid}-{}", f[19]),
            pid,
            start: f[19].into(),
            name: label,
            interactive,
        };
        let group = f[2].parse::<u32>().unwrap_or(pid);
        if interactive {
            groups.insert(group, task);
        } else {
            groups.entry(group).or_insert(task);
        }
    }
    groups.into_values().rev().take(128).collect()
}

// Count writes, including output redirected by the CLI. Never read the
// contents of a terminal or the CLI's conversation logs.
fn writes(pid: u32) -> Option<u64> {
    std::fs::read_to_string(format!("/proc/{pid}/io"))
        .ok()?
        .lines()
        .find_map(|line| line.strip_prefix("wchar:")?.trim().parse().ok())
}

fn relative(files: &Files, name: &str) -> String {
    if files.default_dir.is_empty() {
        name.to_owned()
    } else {
        format!("{}/{name}", files.default_dir)
    }
}

fn partial(files: &Files, name: &str) -> Option<u64> {
    if !files.download || !name.ends_with(".crdownload") || crate::files::clean_name(name)? != name
    {
        return None;
    }
    let p = files.resolve(&relative(files, name), true).ok()?;
    let m = p.metadata().ok()?;
    m.is_file().then_some(m.ino())
}
enum Job {
    Process(u32, String),
    Terminal(Terminal, Option<(u64, u64)>),
    Download(String, u64),
    Generation(Value),
}
#[derive(serde::Deserialize)]
struct Request {
    id: String,
    kind: String,
    #[serde(default)]
    value: String,
    endpoint: Option<String>,
}
async fn handle(
    State(s): State<Arc<Service>>,
    Json(r): Json<Request>,
) -> Result<Json<Value>, StatusCode> {
    let bad = StatusCode::BAD_REQUEST;
    if r.id.len() != 36
        || r.value.len() > 255
        || r.endpoint.as_ref().is_some_and(|v| v.len() > 4096)
    {
        return Err(bad);
    }
    {
        let mut jobs = s.jobs.lock();
        jobs.retain(|_, (start, _)| start.elapsed() < Duration::from_secs(86400));
        if r.kind == "cancel" {
            jobs.remove(&r.id);
            return Ok(Json(json!(true)));
        }
        if r.kind == "check" {
            return jobs
                .get(&r.id)
                .map(|(_, message)| Json(json!(message)))
                .ok_or(StatusCode::NOT_FOUND);
        }
    }
    if r.kind == "terminals" {
        let list = tokio::task::spawn_blocking(terminals)
            .await
            .map_err(|_| bad)?;
        return Ok(Json(json!(list)));
    }
    if r.kind == "downloads" && s.files.download {
        let mut names = Vec::new();
        if let Ok(folder) = s.files.resolve(&s.files.default_dir, true) {
            if let Ok(mut entries) = tokio::fs::read_dir(folder).await {
                while let Ok(Some(entry)) = entries.next_entry().await {
                    let name = entry.file_name().to_string_lossy().into_owned();
                    if !name.starts_with('.') && partial(&s.files, &name).is_some() {
                        names.push(name);
                    }
                    if names.len() >= 100 {
                        break;
                    }
                }
            }
        }
        return Ok(Json(json!(names)));
    }
    let job = match r.kind.as_str() {
        "terminal" | "idle15" | "idle30" | "idle60" => {
            let task = tokio::task::spawn_blocking(terminals)
                .await
                .map_err(|_| bad)?
                .into_iter()
                .find(|t| t.key == r.value)
                .ok_or(bad)?;
            let idle = if let Some(secs) = r.kind.strip_prefix("idle") {
                Some((secs.parse().map_err(|_| bad)?, writes(task.pid).ok_or(bad)?))
            } else {
                None
            };
            Job::Terminal(task, idle)
        }
        "pid" => {
            let pid = r.value.parse().map_err(|_| bad)?;
            Job::Process(pid, process(pid).ok_or(bad)?)
        }
        "download" => Job::Download(r.value.clone(), partial(&s.files, &r.value).ok_or(bad)?),
        "ai" => Job::Generation(
            s.browser
                .page_query(json!({"what":"generation"}))
                .await
                .ok_or(bad)?
                .0,
        ),
        _ => return Err(bad),
    };
    let now = Instant::now();
    {
        let mut jobs = s.jobs.lock();
        if jobs.len() >= 64 {
            jobs.retain(|_, (_, message)| message.is_none())
        }
        if jobs.len() >= 64 || jobs.contains_key(&r.id) {
            return Err(StatusCode::CONFLICT);
        }
        jobs.insert(r.id.clone(), (now, None));
    }
    tokio::spawn(async move {
        let mut absent = 0;
        let mut quiet_since = now;
        let mut written = match &job {
            Job::Terminal(_, Some((_, n))) => *n,
            _ => 0,
        };
        let message = loop {
            tokio::time::sleep(Duration::from_secs(3)).await;
            if s.jobs.lock().get(&r.id).map(|v| v.0) != Some(now) {
                return;
            }
            if now.elapsed() > Duration::from_secs(86390) {
                break "提醒已超时".into();
            }
            match &job {
                Job::Terminal(t, idle) => {
                    if process(t.pid).as_ref() != Some(&t.start) {
                        break format!("{} 已退出", t.name);
                    }
                    if let Some((seconds, _)) = idle {
                        let Some(count) = writes(t.pid) else {
                            break format!("{} 已无法跟踪", t.name);
                        };
                        if count != written {
                            written = count;
                            quiet_since = Instant::now();
                        } else if quiet_since.elapsed().as_secs() >= *seconds {
                            break format!("{} 已有 {seconds} 秒没有新写入，请查看终端", t.name);
                        }
                    }
                }
                Job::Process(pid, start) => {
                    if process(*pid).as_ref() != Some(start) {
                        break format!("进程 {pid} 已结束");
                    }
                }
                Job::Download(name, inode) => {
                    if partial(&s.files, name) != Some(*inode) {
                        let target = name.trim_end_matches(".crdownload");
                        let done = s
                            .files
                            .resolve(&relative(&s.files, target), true)
                            .ok()
                            .and_then(|p| p.metadata().ok())
                            .is_some_and(|m| m.ino() == *inode);
                        break if done {
                            "浏览器下载已完成"
                        } else {
                            "下载已结束，未确认文件是否保存"
                        }
                        .into();
                    }
                }
                Job::Generation(page) => match s
                    .browser
                    .page_query(json!({"what":"generation","ref":page}))
                    .await
                    .and_then(|a| a.0.as_bool())
                {
                    Some(true) => absent = 0,
                    Some(false) => {
                        absent += 1;
                        if absent >= 2 {
                            break "网页已停止生成，请查看结果".into();
                        }
                    }
                    None => break "无法继续跟踪原来的网页".into(),
                },
            }
        };
        {
            let mut jobs = s.jobs.lock();
            let Some((start, done)) = jobs.get_mut(&r.id) else {
                return;
            };
            if *start != now {
                return;
            }
            *done = Some(message.clone());
        }
        if let (Some(push), Some(endpoint)) = (&s.push, r.endpoint) {
            push.reminder(&endpoint, &message, &r.id).await;
        }
    });
    Ok(Json(json!(true)))
}
