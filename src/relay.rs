//! Account-wide, short-lived device transfers. Files have no directory entry
//! while shared and disappear when their final reader closes.
use crate::login::{now, Login};
use axum::{
    body::Body,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use futures_util::StreamExt;
use std::{collections::VecDeque, os::fd::AsRawFd, sync::Arc, time::Duration};
use tokio::io::AsyncWriteExt;
const TTL: u64 = 86400;
const TOTAL: u64 = 512 << 20;
const MAX_ITEMS: usize = 24;
const MAX_TEXT: u64 = 256 << 10;
#[derive(Clone, serde::Serialize)]
struct Item {
    id: String,
    at: u64,
    name: String,
    device: String,
    size: u64,
    pinned: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<String>,
    #[serde(skip)]
    file: Option<Arc<tokio::fs::File>>,
}
#[derive(serde::Deserialize)]
struct Upload {
    device: String,
    name: Option<String>,
}
struct Pool {
    login: Arc<Login>,
    limit: u64,
    items: parking_lot::Mutex<VecDeque<Arc<Item>>>,
    uploads: tokio::sync::Semaphore,
}
type Shared = Arc<Pool>;
impl Pool {
    fn check(&self, h: &HeaderMap, mutation: bool) -> Result<(), StatusCode> {
        if !self.login.has_session(h, now())
            || !h.contains_key("x-voxl-relay")
            || (mutation && !crate::terminal::same_origin(h))
        {
            return Err(StatusCode::FORBIDDEN);
        }
        Ok(())
    }
    fn active(&self) -> parking_lot::MutexGuard<'_, VecDeque<Arc<Item>>> {
        let mut items = self.items.lock();
        let at = now();
        items.retain(|i| i.at + TTL > at);
        items
    }
}
pub fn router(login: Arc<Login>, files: &crate::files::Files) -> Router {
    let limit = if files.upload && files.download {
        crate::files::limit(files.max_upload_bytes).min(96 << 20)
    } else {
        0
    };
    let pool = Arc::new(Pool {
        login,
        limit,
        items: Default::default(),
        uploads: tokio::sync::Semaphore::new(3),
    });
    let weak = Arc::downgrade(&pool);
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(60)).await;
            let Some(p) = weak.upgrade() else { break };
            drop(p.active());
        }
    });
    Router::new()
        .route("/relay", get(list).post(add))
        .route("/relay/{id}", get(download).delete(remove).post(pin))
        .with_state(pool)
}
async fn list(State(p): State<Shared>, h: HeaderMap) -> Result<Response, StatusCode> {
    p.check(&h, false)?;
    let items = p.active();
    let mut version = String::with_capacity(items.len() * 33 + 1);
    for item in items.iter() {
        version.push_str(&item.id);
        version.push(if item.pinned { '1' } else { '0' });
    }
    version.push('-');
    if h.get("x-voxl-version")
        .is_some_and(|v| v.as_bytes() == version.as_bytes())
    {
        return Ok(StatusCode::NO_CONTENT.into_response());
    }
    // Encode outside the lock. Pinning uses copy-on-write for concurrent readers.
    let snapshot = items.clone();
    drop(items);
    #[derive(serde::Serialize)]
    struct Snapshot<'a> {
        items: Vec<&'a Item>,
        limit: u64,
        now: u64,
    }
    Ok((
        [
            ("cache-control", "no-store"),
            ("x-voxl-version", version.as_str()),
        ],
        Json(Snapshot {
            items: snapshot.iter().map(Arc::as_ref).collect(),
            limit: p.limit,
            now: now(),
        }),
    )
        .into_response())
}
async fn add(
    State(p): State<Shared>,
    h: HeaderMap,
    Query(q): Query<Upload>,
    body: Body,
) -> Result<StatusCode, StatusCode> {
    p.check(&h, true)?;
    let _permit = p
        .uploads
        .try_acquire()
        .map_err(|_| StatusCode::TOO_MANY_REQUESTS)?;
    let bad = StatusCode::BAD_REQUEST;
    let large = StatusCode::PAYLOAD_TOO_LARGE;
    let error = StatusCode::INSUFFICIENT_STORAGE;
    let mut random = [0u8; 16];
    getrandom::fill(&mut random).map_err(|_| error)?;
    let id = format!("{:032x}", u128::from_le_bytes(random));
    let mut item = Item {
        id,
        at: now(),
        device: q
            .device
            .chars()
            .filter(|c| !c.is_control())
            .take(32)
            .collect(),
        name: String::new(),
        pinned: false,
        size: 0,
        file: None,
        text: None,
    };
    if let Some(name) = q.name {
        if p.limit == 0 {
            return Err(StatusCode::FORBIDDEN);
        }
        if name.is_empty()
            || name.len() > 512
            || name.contains(['/', '\\'])
            || name.chars().any(char::is_control)
        {
            return Err(bad);
        }
        let path = std::env::temp_dir().join(format!("voxl-relay-{}", item.id));
        let mut file = tokio::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .read(true)
            .mode(0o600)
            .open(&path)
            .await
            .map_err(|_| error)?;
        tokio::fs::remove_file(path).await.map_err(|_| error)?;
        let mut stream = body.into_data_stream();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|_| bad)?;
            item.size += chunk.len() as u64;
            if item.size > p.limit {
                return Err(large);
            }
            file.write_all(&chunk).await.map_err(|_| error)?;
        }
        file.flush().await.map_err(|_| error)?;
        item.name = name;
        item.file = Some(Arc::new(file));
    } else {
        let data = axum::body::to_bytes(body, MAX_TEXT as usize)
            .await
            .map_err(|_| large)?;
        if data.is_empty() {
            return Err(bad);
        }
        item.size = data.len() as u64;
        item.text = Some(String::from_utf8(data.to_vec()).map_err(|_| bad)?);
    }
    item.at = now();
    let mut items = p.active();
    if items
        .iter()
        .filter(|i| i.pinned)
        .map(|i| i.size)
        .sum::<u64>()
        + item.size
        > TOTAL
    {
        return Err(error);
    }
    while items.len() >= MAX_ITEMS || items.iter().map(|i| i.size).sum::<u64>() + item.size > TOTAL
    {
        let n = items.iter().rposition(|i| !i.pinned).ok_or(error)?;
        items.remove(n);
    }
    items.push_front(Arc::new(item));
    Ok(StatusCode::CREATED)
}
async fn download(
    State(p): State<Shared>,
    h: HeaderMap,
    Path(id): Path<String>,
) -> Result<Response, StatusCode> {
    p.check(&h, false)?;
    let item = p
        .active()
        .iter()
        .find(|i| i.id == id)
        .cloned()
        .ok_or(StatusCode::NOT_FOUND)?;
    let f = item.file.as_ref().ok_or(StatusCode::NOT_FOUND)?;
    // Reopening once gives simultaneous readers independent offsets.
    let file = tokio::fs::File::open(format!("/proc/self/fd/{}", f.as_raw_fd()))
        .await
        .map_err(|_| StatusCode::NOT_FOUND)?;
    Ok(crate::files::send_file(file, &item.name, &h).await)
}
async fn remove(
    State(p): State<Shared>,
    h: HeaderMap,
    Path(id): Path<String>,
) -> Result<StatusCode, StatusCode> {
    p.check(&h, true)?;
    p.active().retain(|i| i.id != id);
    Ok(StatusCode::NO_CONTENT)
}
async fn pin(
    State(p): State<Shared>,
    h: HeaderMap,
    Path(id): Path<String>,
    Json(value): Json<bool>,
) -> Result<StatusCode, StatusCode> {
    p.check(&h, true)?;
    let mut items = p.active();
    let index = items
        .iter()
        .position(|i| i.id == id)
        .ok_or(StatusCode::NOT_FOUND)?;
    if items[index].pinned == value {
        return Ok(StatusCode::NO_CONTENT);
    }
    if value && items.iter().filter(|i| i.pinned).count() >= 6 {
        return Err(StatusCode::CONFLICT);
    }
    Arc::make_mut(&mut items[index]).pinned = value;
    Ok(StatusCode::NO_CONTENT)
}
