//! Regular drops stay in Files. Browser selections live only in a private
//! staging directory tied to the original chooser batch.
use crate::{files::UPLOAD_HEADER, server::AppState, staging::Directory, xdnd};
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    Json,
};
use serde::Deserialize;
use std::{
    collections::HashMap,
    fs::Metadata,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    sync::{atomic::Ordering, Arc},
    time::{Duration, Instant},
};

pub(crate) const BATCH_HEADER: &str = "x-voxl-drop-batch";
const BATCH_TTL: Duration = Duration::from_secs(600);
const MAX_BATCHES: usize = 64;
const MAX_FILES: usize = 256;

#[derive(Default)]
pub(crate) struct Batches(Arc<parking_lot::Mutex<HashMap<String, Batch>>>);

struct Batch {
    since: Instant,
    staging: Option<Directory>,
    target: xdnd::Target,
    files: HashMap<String, SavedFile>,
}

struct SavedFile {
    path: PathBuf,
    dev: u64,
    ino: u64,
}

impl SavedFile {
    fn verified_path(&self, root: &Path) -> Option<PathBuf> {
        let canonical = self.path.canonicalize().ok()?;
        let metadata = canonical.metadata().ok()?;
        (canonical == self.path
            && canonical.starts_with(root)
            && metadata.is_file()
            && metadata.dev() == self.dev
            && metadata.ino() == self.ino)
            .then_some(canonical)
    }
}

pub(crate) fn nonce() -> Option<String> {
    use std::fmt::Write;
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).ok()?;
    let mut hex = String::with_capacity(32);
    for byte in bytes {
        write!(hex, "{byte:02x}").ok()?;
    }
    Some(hex)
}

impl Batches {
    fn start(&self, target: xdnd::Target) -> Option<String> {
        let id = nonce()?;
        let mut batches = self.0.lock();
        batches.retain(|_, b| b.since.elapsed() < BATCH_TTL);
        if batches.len() >= MAX_BATCHES {
            return None;
        }
        let staging = if target.chooser.is_some() {
            let dir = Directory::new()?;
            let weak = Arc::downgrade(&self.0);
            let key = id.clone();
            tokio::spawn(async move {
                tokio::time::sleep(BATCH_TTL).await;
                if let Some(batches) = weak.upgrade() {
                    batches.lock().remove(&key);
                }
            });
            Some(dir)
        } else {
            None
        };
        batches.insert(
            id.clone(),
            Batch {
                since: Instant::now(),
                staging,
                target,
                files: HashMap::new(),
            },
        );
        Some(id)
    }

    /// Unknown batches must never silently fall back to permanent storage.
    pub(crate) fn directory(&self, id: &str) -> Option<Option<PathBuf>> {
        let batches = self.0.lock();
        let batch = batches.get(id)?;
        if batch.since.elapsed() >= BATCH_TTL {
            return None;
        }
        Some(batch.staging.as_ref().map(|d| d.0.clone()))
    }

    pub(crate) fn record(&self, id: &str, path: PathBuf, metadata: &Metadata) -> Option<String> {
        let mut batches = self.0.lock();
        let batch = batches.get_mut(id)?;
        if batch.since.elapsed() >= BATCH_TTL || batch.files.len() >= MAX_FILES {
            return None;
        }
        let receipt = nonce()?;
        batch.files.insert(
            receipt.clone(),
            SavedFile {
                path,
                dev: metadata.dev(),
                ino: metadata.ino(),
            },
        );
        Some(receipt)
    }

    fn claim(
        &self,
        id: &str,
        receipts: &[String],
    ) -> Option<(xdnd::Target, Vec<SavedFile>, Option<Directory>)> {
        let mut batch = self.0.lock().remove(id)?;
        if batch.since.elapsed() >= BATCH_TTL {
            return None;
        }
        let files = receipts
            .iter()
            .map(|receipt| batch.files.remove(receipt))
            .collect::<Option<Vec<_>>>()?;
        Some((batch.target, files, batch.staging))
    }
}

#[derive(Deserialize)]
#[serde(untagged)]
pub(crate) enum Destination {
    Point { x: i16, y: i16 },
    Chooser { chooser: u32 },
}

#[derive(Deserialize)]
pub(crate) struct Handoff {
    batch: String,
    receipts: Vec<String>,
    #[serde(default)]
    auto_open: bool,
}

fn allowed(s: &AppState, headers: &HeaderMap) -> bool {
    !s.read_only && s.files.upload && headers.contains_key(UPLOAD_HEADER)
}

pub(crate) async fn start(
    State(s): State<AppState>,
    headers: HeaderMap,
    Json(destination): Json<Destination>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    if !allowed(&s, &headers) {
        return Err(StatusCode::FORBIDDEN);
    }
    let w = s.hub.width.load(Ordering::Relaxed);
    let h = s.hub.height.load(Ordering::Relaxed);
    if let Destination::Point { x, y } = destination {
        if x < 0 || y < 0 || x as u32 >= w || y as u32 >= h {
            return Err(StatusCode::BAD_REQUEST);
        }
    }
    let batch = tokio::task::spawn_blocking(move || {
        let target = match destination {
            Destination::Point { x, y } => xdnd::capture_target(s.display.as_deref(), x, y)?,
            Destination::Chooser { chooser } => {
                xdnd::chooser_target(s.display.as_deref(), chooser)?
            }
        };
        s.files.drops.start(target)
    })
    .await
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(Json(serde_json::json!({ "batch": batch })))
}

pub(crate) async fn finish(
    State(s): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<Handoff>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    if !allowed(&s, &headers) {
        return Err(StatusCode::FORBIDDEN);
    }
    if req.receipts.len() > MAX_FILES {
        return Err(StatusCode::BAD_REQUEST);
    }
    let (target, files, staging) = s
        .files
        .drops
        .claim(&req.batch, &req.receipts)
        .ok_or(StatusCode::BAD_REQUEST)?;
    if files.is_empty() {
        return Ok(Json(serde_json::json!({ "dropped": false })));
    }
    // One XDnD selection per display. Don't queue stale drop coordinates.
    static DROP: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
    let permit = DROP.try_acquire().map_err(|_| StatusCode::CONFLICT)?;
    let root = staging
        .as_ref()
        .map_or_else(|| s.files.root.clone(), |d| d.0.clone());
    let (dropped, opened) = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        if let (true, Some(window), [file]) = (req.auto_open, target.chooser, files.as_slice()) {
            if crate::chooser::activate(&s, window, &file.path, None, || {
                file.verified_path(&root).is_some()
            }) == Some(true)
            {
                return Some((true, true));
            }
        }
        let paths = files
            .into_iter()
            .map(|file| file.verified_path(&root))
            .collect::<Option<Vec<_>>>()?;
        xdnd::drop_files(s.display.as_deref(), &paths, target).map(|ok| (ok, false))
    })
    .await
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
    .unwrap_or_default();
    // Chrome may read the file again when the form is submitted after preview.
    if dropped {
        if let Some(tmp) = staging {
            tokio::spawn(async move {
                tokio::time::sleep(BATCH_TTL).await;
                drop(tmp);
            });
        }
    }
    let mut result = serde_json::json!({ "dropped": dropped });
    if opened {
        result["opened"] = true.into();
    }
    Ok(Json(result))
}
