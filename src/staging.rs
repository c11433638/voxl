//! Private Linux browser transfers. Staged paths are never accepted from a client.
use crate::{
    file_drop::nonce,
    files::{self, Files},
};
use axum::{
    extract::{Query, State},
    http::{HeaderMap, Method, StatusCode},
    response::Response,
};
use std::{
    collections::HashMap, os::unix::fs::DirBuilderExt, path::PathBuf, sync::Arc, time::Duration,
};

pub(crate) struct Directory(pub PathBuf);

impl Directory {
    pub fn new() -> Option<Self> {
        let base = std::env::var_os("VOXL_TRANSFER_TMP")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("/dev/shm"));
        let path = base.canonicalize().ok()?.join(format!("voxl-{}", nonce()?));
        std::fs::DirBuilder::new().mode(0o700).create(&path).ok()?;
        Some(Self(path))
    }
}

impl Drop for Directory {
    fn drop(&mut self) {
        // Also discard abandoned .crdownload, upload parts and lane maps.
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[derive(Default)]
pub(crate) struct Downloads(parking_lot::Mutex<HashMap<String, (Directory, String)>>);

impl Downloads {
    pub fn register(files: &Arc<Files>, dir: Directory, name: String) -> Option<String> {
        let id = nonce()?;
        files.staged.0.lock().insert(id.clone(), (dir, name));
        let weak = Arc::downgrade(files);
        let key = id.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(1800)).await;
            if let Some(files) = weak.upgrade() {
                files.staged.0.lock().remove(&key);
            }
        });
        Some(id)
    }
}

pub(crate) async fn download(
    State(files): State<Arc<Files>>,
    Query(q): Query<HashMap<String, String>>,
    method: Method,
    headers: HeaderMap,
) -> Result<Response, StatusCode> {
    if !files.download {
        return Err(StatusCode::FORBIDDEN);
    }
    let id = q.get("path").ok_or(StatusCode::BAD_REQUEST)?;
    let path = files
        .staged
        .0
        .lock()
        .get(id)
        .map(|(dir, name)| dir.0.join(name))
        .ok_or(StatusCode::GONE)?;
    if !tokio::fs::symlink_metadata(&path)
        .await
        .is_ok_and(|m| m.is_file())
        || tokio::fs::canonicalize(&path).await.ok().as_ref() != Some(&path)
    {
        return Err(StatusCode::NOT_FOUND);
    }
    let response = files::send(path, &headers).await;
    // HEAD only checks readiness. After a GET has its own open descriptor
    // unlink the file immediately; Linux keeps it alive for the stream.
    if method == Method::GET && response.status().is_success() {
        files.staged.0.lock().remove(id);
    }
    Ok(files.downloads.follow(q.get("id"), response))
}
