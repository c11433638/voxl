//! File transfer over plain HTTP, next to the stream: list a directory, download a
//! file or a folder (zipped on the fly), upload files, folders included. Everything is
//! confined to one root directory (the desktop user's home by default). Transfers use their own connections, so a large upload
//! or download never queues behind (or in front of) video frames.

use axum::body::Body;
use axum::extract::{Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use futures_util::StreamExt;
use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, UNIX_EPOCH};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};

pub struct Files {
    pub root: PathBuf,
    pub upload: bool,
    pub download: bool,
    /// Directory (relative to root) the client opens first and uploads into by default.
    /// Created on the first upload if it does not exist yet.
    pub default_dir: String,
    /// 0 = unlimited.
    pub max_upload_bytes: u64,
    #[cfg(target_os = "linux")]
    pub drops: crate::file_drop::Batches,
    #[cfg(target_os = "linux")]
    pub(crate) staged: crate::staging::Downloads,
    pub chunked: Chunked,
    pub downloads: crate::sending::Downloads,
}

/// Uploads sent in pieces, by the id the page made up for each. Proxies limit how big a
/// request may be (Cloudflare: 100 MB), and a piece can be sent again when a connection
/// breaks.
#[derive(Default)]
pub struct Chunked(parking_lot::Mutex<HashMap<String, (Arc<Piece>, Instant)>>);

/// One upload. A page only sends the next request for it when it gave up on the one
/// before, which may still wait for a connection that is long gone: that one ends then.
#[derive(Default)]
pub(crate) struct Piece {
    /// The reply, once the file is complete: the page may ask again if that got lost.
    pub(crate) done: tokio::sync::Mutex<Option<String>>,
    /// Counts the requests; only the latest goes on.
    turn: tokio::sync::watch::Sender<u64>,
    /// Which chunks are here, for an upload over several connections (see lanes.rs).
    pub(crate) have: parking_lot::Mutex<Option<crate::lanes::Have>>,
}

impl Piece {
    /// Ends the request before this one and waits for it. The receiver tells when it is
    /// this one's turn to end.
    async fn take(
        &self,
    ) -> (
        tokio::sync::MutexGuard<'_, Option<String>>,
        tokio::sync::watch::Receiver<u64>,
    ) {
        self.turn.send_modify(|n| *n += 1);
        let replaced = self.turn.subscribe();
        (self.done.lock().await, replaced)
    }
}

const PART_TTL: Duration = Duration::from_secs(24 * 3600);

impl Chunked {
    pub(crate) fn get(&self, id: &str) -> Arc<Piece> {
        let mut all = self.0.lock();
        all.retain(|_, (_, at)| at.elapsed() < PART_TTL);
        let entry = all
            .entry(id.to_string())
            .or_insert_with(|| (Default::default(), Instant::now()));
        entry.1 = Instant::now();
        entry.0.clone()
    }
}

/// Where a chunked upload collects its pieces.
pub(crate) fn part_path(dir: &Path, id: &str) -> PathBuf {
    dir.join(format!(".voxl-{id}.part"))
}

/// Removes pieces of uploads that nobody went on with for long.
pub(crate) fn clean_parts(dir: &Path) {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        let old = match e.metadata().and_then(|m| m.modified()) {
            Ok(t) => t.elapsed().is_ok_and(|a| a > PART_TTL),
            Err(_) => false,
        };
        if old && name.starts_with(".voxl-") && name.ends_with(".part") {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

/// Where pasted files go, in the upload folder: one folder per paste, so files keep their
/// names. The page asks for it (see paste.ts). A paste on the desktop copies them from
/// here, so they are removed after a while.
const CLIPBOARD_DIR: &str = ".voxl-clipboard";
const CLIPBOARD_TTL: Duration = Duration::from_secs(24 * 3600);
/// Older pastes go early when all of them together take more than this.
const CLIPBOARD_BYTES: u64 = 1 << 30;

/// Bytes in a folder; links are not followed.
fn tree_size(dir: &Path) -> u64 {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return 0;
    };
    rd.flatten()
        .filter_map(|e| Some((e.path(), std::fs::symlink_metadata(e.path()).ok()?)))
        .map(|(p, m)| if m.is_dir() { tree_size(&p) } else { m.len() })
        .sum()
}

/// Removes pastes older than `ttl`, then the oldest ones until the rest fit in `max`
/// bytes. The latest is only removed for its age: it may be on its way to an application.
fn sweep_pastes(dir: &Path, ttl: Duration, max: u64) {
    // Only a folder of our own, never what a link points to.
    if !std::fs::symlink_metadata(dir).is_ok_and(|m| m.is_dir()) {
        return;
    }
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    let mut pastes: Vec<_> = rd
        .flatten()
        .filter_map(|e| {
            let m = std::fs::symlink_metadata(e.path()).ok()?;
            m.is_dir().then_some((m.modified().ok()?, e.path()))
        })
        .collect();
    pastes.sort_by(|a, b| b.cmp(a));
    let mut total = 0;
    for (i, (at, path)) in pastes.iter().enumerate() {
        total += tree_size(path);
        let old = at.elapsed().is_ok_and(|a| a > ttl);
        if old || (i > 0 && total > max) {
            if let Err(e) = std::fs::remove_dir_all(path) {
                log::warn!("could not remove an old paste: {e}");
            }
        }
    }
}

/// Uploads must carry this header. Browsers only send custom headers cross-origin
/// after a CORS preflight, which we never answer, so other sites can't upload.
pub const UPLOAD_HEADER: &str = "x-voxl-upload";

type Q = Query<HashMap<String, String>>;

/// What an error response says, for sending.rs.
#[derive(Clone)]
pub(crate) struct Refusal(pub String);

pub(crate) fn err(code: StatusCode, msg: &str) -> Response {
    (
        code,
        [(header::CONTENT_TYPE, "application/json")],
        axum::Extension(Refusal(msg.into())),
        serde_json::json!({ "error": msg }).to_string(),
    )
        .into_response()
}

impl Files {
    /// Resolves a client path ("Downloads/report.pdf") under the root. Absolute paths and
    /// `..` are rejected; symlinks are followed only if they stay inside the root.
    // The error is the HTTP response to send, as is usual with axum.
    #[allow(clippy::result_large_err)]
    pub(crate) fn resolve(&self, rel: &str, must_exist: bool) -> Result<PathBuf, Response> {
        let bad = || err(StatusCode::BAD_REQUEST, "invalid path");
        let mut p = self.root.clone();
        for c in Path::new(rel).components() {
            match c {
                Component::Normal(s) => p.push(s),
                Component::CurDir => {}
                _ => return Err(bad()),
            }
        }
        if rel.contains('\0') {
            return Err(bad());
        }
        match p.canonicalize() {
            Ok(c) if c.starts_with(&self.root) => Ok(c),
            Ok(_) => Err(err(StatusCode::FORBIDDEN, "outside the shared folder")),
            Err(_) if !must_exist => Ok(p),
            Err(_) => Err(err(StatusCode::NOT_FOUND, "not found")),
        }
    }

    pub(crate) fn rel(&self, p: &Path) -> String {
        p.strip_prefix(&self.root)
            .map(|r| r.to_string_lossy().into_owned())
            .unwrap_or_default()
    }
}

/// Folders with more in them are cut short.
const MOST_ENTRIES: usize = 5000;

impl Files {
    /// What is in a folder, and where that is. Hidden files are left out.
    async fn entries(&self, rel: &str) -> Result<(PathBuf, Vec<serde_json::Value>), Response> {
        let dir = self.resolve(rel, rel != self.default_dir)?;
        let mut entries = Vec::new();
        let mut rd = match tokio::fs::read_dir(&dir).await {
            Ok(rd) => rd,
            // The default upload folder may not exist until something is uploaded.
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && rel == self.default_dir => {
                return Ok((dir, entries))
            }
            Err(_) => return Err(err(StatusCode::NOT_FOUND, "not a folder")),
        };
        while let Ok(Some(e)) = rd.next_entry().await {
            let name = e.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') {
                continue;
            }
            // Follow symlinks for type and size, as a file manager would, but
            // hide links that lead outside the shared folder.
            let Ok(md) = tokio::fs::metadata(e.path()).await else {
                continue;
            };
            if e.file_type().await.is_ok_and(|t| t.is_symlink())
                && !tokio::fs::canonicalize(e.path())
                    .await
                    .is_ok_and(|c| c.starts_with(&self.root))
            {
                continue;
            }
            if !md.is_dir() && !md.is_file() {
                continue;
            }
            let mtime = md
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            entries.push(serde_json::json!({ "name": name, "dir": md.is_dir(), "size": md.len(), "mtime": mtime }));
            if entries.len() >= MOST_ENTRIES {
                break;
            }
        }
        Ok((dir, entries))
    }
}

fn fresh_json(body: serde_json::Value) -> Response {
    (
        [(header::CACHE_CONTROL, "no-store")],
        json(body.to_string()),
    )
        .into_response()
}

pub async fn list(State(f): State<Arc<Files>>, Query(q): Q) -> Response {
    if !f.download && !f.upload {
        return err(StatusCode::FORBIDDEN, "file transfer is disabled");
    }
    let rel = q.get("path").map(String::as_str).unwrap_or("");
    match f.entries(rel).await {
        Ok((dir, entries)) => fresh_json(serde_json::json!({
            "path": f.rel(&dir).trim_start_matches('/'), "entries": entries
        })),
        Err(e) => e,
    }
}

#[derive(serde::Deserialize)]
pub struct TreeRequest {
    /// The folders shown open, by their paths; "" is the shared folder itself.
    open: Vec<String>,
    /// The `key` of the reply the page has.
    #[serde(default)]
    have: String,
}

/// `POST /files/tree`: what is in several folders at once, `{key, folders: {path: entries}}`,
/// or only the key if the page has that already: it asks every few seconds. Folders that
/// are gone are left out.
pub async fn tree(State(f): State<Arc<Files>>, axum::Json(r): axum::Json<TreeRequest>) -> Response {
    if !f.download && !f.upload {
        return err(StatusCode::FORBIDDEN, "file transfer is disabled");
    }
    let mut folders = serde_json::Map::new();
    let mut total = 0;
    for rel in r.open.iter().take(500) {
        // Enough for any screen; what doesn't fit shows as closed.
        if total > 4 * MOST_ENTRIES {
            break;
        }
        match f.entries(rel).await {
            Ok((_, entries)) => {
                total += entries.len();
                folders.insert(rel.clone(), entries.into());
            }
            Err(e) if rel.is_empty() => return e,
            Err(_) => {}
        }
    }
    let folders = serde_json::Value::from(folders);
    let key = {
        use std::hash::{Hash, Hasher};
        let mut h = std::collections::hash_map::DefaultHasher::new();
        folders.to_string().hash(&mut h);
        format!("{:016x}", h.finish())
    };
    if key == r.have {
        return fresh_json(serde_json::json!({ "key": key }));
    }
    fresh_json(serde_json::json!({ "key": key, "folders": folders }))
}

pub async fn download(State(f): State<Arc<Files>>, Query(q): Q, headers: HeaderMap) -> Response {
    let response = if !f.download {
        err(StatusCode::FORBIDDEN, "downloads are disabled")
    } else {
        match f.resolve(q.get("path").map(String::as_str).unwrap_or(""), true) {
            Ok(p) => send(p, &headers).await,
            Err(e) => e,
        }
    };
    f.downloads.follow(q.get("id"), response)
}

/// A file, or a folder as a zip, as a download. A file can be had from some byte on, to go
/// on with a download that was interrupted.
pub async fn send(path: PathBuf, asked: &HeaderMap) -> Response {
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "Home".into());
    if tokio::fs::metadata(&path).await.is_ok_and(|m| m.is_dir()) {
        return zip_folder(path, name);
    }
    let Ok(file) = tokio::fs::File::open(&path).await else {
        return err(StatusCode::NOT_FOUND, "not found");
    };
    send_file(file, &name, asked).await
}
pub(crate) async fn send_file(
    mut file: tokio::fs::File,
    name: &str,
    asked: &HeaderMap,
) -> Response {
    let Ok(md) = file.metadata().await else {
        return err(StatusCode::NOT_FOUND, "not found");
    };
    if !md.is_file() {
        return err(StatusCode::BAD_REQUEST, "not a file");
    }
    let changed = md.modified().ok();
    let changed = changed.and_then(|t| t.duration_since(UNIX_EPOCH).ok());
    let tag = format!(
        "\"{:x}-{:x}\"",
        md.len(),
        changed.unwrap_or_default().as_nanos()
    );
    let from = resume_at(asked, &tag, md.len());
    if from > 0 && file.seek(std::io::SeekFrom::Start(from)).await.is_err() {
        return err(StatusCode::NOT_FOUND, "not found");
    }
    let stream = futures_util::stream::unfold(Some(file), |file| async move {
        let mut file = file?;
        let mut buf = Vec::with_capacity(256 << 10);
        match file.read_buf(&mut buf).await {
            Ok(0) => None,
            Ok(_) => Some((Ok::<_, std::io::Error>(bytes::Bytes::from(buf)), Some(file))),
            Err(e) => Some((Err(e), None)),
        }
    });
    let mut h = attachment(name, "application/octet-stream");
    h.insert(header::CONTENT_LENGTH, (md.len() - from).into());
    h.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    if let Ok(v) = tag.parse() {
        h.insert(header::ETAG, v);
    }
    let mut status = StatusCode::OK;
    if from > 0 {
        let range = format!("bytes {from}-{}/{}", md.len() - 1, md.len());
        h.insert(header::CONTENT_RANGE, range.parse().unwrap());
        status = StatusCode::PARTIAL_CONTENT;
    }
    (status, h, Body::from_stream(stream)).into_response()
}

/// Where to go on with a file: `Range: bytes=N-`, if `If-Range` says that the first part is
/// of the same file. Anything else gets all of it, which is always allowed.
fn resume_at(asked: &HeaderMap, tag: &str, len: u64) -> u64 {
    let text = |h| asked.get(h).and_then(|v: &HeaderValue| v.to_str().ok());
    let from = text(header::RANGE)
        .and_then(|r| r.strip_prefix("bytes=")?.strip_suffix('-')?.parse().ok())
        .filter(|&from| from < len);
    match from {
        Some(from) if text(header::IF_RANGE) == Some(tag) => from,
        _ => 0,
    }
}

/// Headers for a download saved as `name`.
fn attachment(name: &str, content_type: &'static str) -> HeaderMap {
    let ascii: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_graphic() && c != '"' && c != '\\' || c == ' ' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let disposition = format!(
        "attachment; filename=\"{ascii}\"; filename*=UTF-8''{}",
        pct_encode(name)
    );
    let mut h = HeaderMap::new();
    h.insert(header::CONTENT_TYPE, content_type.parse().unwrap());
    h.insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    if let Ok(v) = disposition.parse() {
        h.insert(header::CONTENT_DISPOSITION, v);
    }
    h
}

/// Streams a folder as a zip, built while it downloads: nothing is staged on disk and
/// memory stays at a few chunks however big the folder is. Symlinks are left out (they
/// could lead outside the shared folder, or loop).
fn zip_folder(dir: PathBuf, name: String) -> Response {
    let (tx, rx) = tokio::sync::mpsc::channel::<std::io::Result<bytes::Bytes>>(4);
    let top = name.clone();
    tokio::task::spawn_blocking(move || {
        let out = ChunkWriter {
            tx: tx.clone(),
            buf: Vec::with_capacity(CHUNK),
        };
        if let Err(e) = write_zip(&dir, &top, out) {
            log::warn!("zipping {}: {e}", dir.display());
            // Ends the response with an error, so the browser marks the download failed.
            let _ = tx.blocking_send(Err(std::io::Error::other(e.to_string())));
        }
    });
    let stream =
        futures_util::stream::unfold(rx, |mut rx| async move { rx.recv().await.map(|c| (c, rx)) });
    (
        attachment(&format!("{name}.zip"), "application/zip"),
        Body::from_stream(stream),
    )
        .into_response()
}

const CHUNK: usize = 256 << 10;

/// Hands the zip to the HTTP response in chunks; blocks while the client catches up.
struct ChunkWriter {
    tx: tokio::sync::mpsc::Sender<std::io::Result<bytes::Bytes>>,
    buf: Vec<u8>,
}

impl ChunkWriter {
    fn send(&mut self) -> std::io::Result<()> {
        if self.buf.is_empty() {
            return Ok(());
        }
        let chunk = std::mem::replace(&mut self.buf, Vec::with_capacity(CHUNK));
        self.tx
            .blocking_send(Ok(chunk.into()))
            .map_err(|_| std::io::Error::new(std::io::ErrorKind::BrokenPipe, "download cancelled"))
    }
}

impl std::io::Write for ChunkWriter {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        self.buf.extend_from_slice(data);
        if self.buf.len() >= CHUNK {
            self.send()?;
        }
        Ok(data.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.send()
    }
}

impl Drop for ChunkWriter {
    fn drop(&mut self) {
        let _ = self.send();
    }
}

/// Formats that are already compressed: stored as they are rather than deflated again.
const COMPRESSED: &[&str] = &[
    "zip", "gz", "tgz", "bz2", "xz", "zst", "7z", "rar", "br", "jar", "whl", "apk", "dmg", "iso",
    "jpg", "jpeg", "png", "gif", "webp", "avif", "heic", "mp3", "m4a", "aac", "ogg", "opus",
    "flac", "mp4", "m4v", "mov", "mkv", "webm", "avi", "woff", "woff2", "pdf", "docx", "xlsx",
    "pptx",
];

/// Zip time (local fields, no zone) for a modification time, read as UTC.
fn zip_time(t: std::time::SystemTime) -> Option<zip::DateTime> {
    let secs = t.duration_since(UNIX_EPOCH).ok()?.as_secs() as i64;
    let (days, rem) = (secs.div_euclid(86400), secs.rem_euclid(86400));
    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u8;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u8;
    let year = (yoe + era * 400 + i64::from(month <= 2)) as u16;
    zip::DateTime::from_date_and_time(
        year,
        month,
        day,
        (rem / 3600) as u8,
        (rem % 3600 / 60) as u8,
        (rem % 60) as u8,
    )
    .ok()
}

fn write_zip(dir: &Path, top: &str, out: ChunkWriter) -> zip::result::ZipResult<()> {
    use zip::write::SimpleFileOptions;
    let mut z = zip::ZipWriter::new_stream(out);
    let base = SimpleFileOptions::default();
    let mut todo = vec![(dir.to_path_buf(), top.to_string())];
    while let Some((path, rel)) = todo.pop() {
        z.add_directory(format!("{rel}/"), base)?;
        let mut entries: Vec<_> = match std::fs::read_dir(&path) {
            Ok(rd) => rd.filter_map(Result::ok).collect(),
            // Unreadable folders are left empty rather than failing the whole download.
            Err(_) => continue,
        };
        entries.sort_by_key(|e| e.file_name());
        // Pushed in reverse so folders come out in name order.
        let mut dirs = Vec::new();
        for e in entries {
            let Ok(md) = e.path().symlink_metadata() else {
                continue;
            };
            let name = e.file_name().to_string_lossy().into_owned();
            let rel = format!("{rel}/{name}");
            if md.is_dir() {
                dirs.push((e.path(), rel));
                continue;
            }
            if !md.is_file() {
                continue;
            }
            let Ok(mut file) = std::fs::File::open(e.path()) else {
                continue;
            };
            let stored = Path::new(&name)
                .extension()
                .and_then(|x| x.to_str())
                .is_some_and(|x| COMPRESSED.contains(&x.to_ascii_lowercase().as_str()));
            let mut opts = base.large_file(md.len() >= u32::MAX as u64);
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                opts = opts.unix_permissions(md.permissions().mode() & 0o777);
            }
            opts = if stored {
                opts.compression_method(zip::CompressionMethod::Stored)
            } else {
                // Fastest level: the VM's CPU is busy streaming the desktop.
                opts.compression_method(zip::CompressionMethod::Deflated)
                    .compression_level(Some(1))
            };
            if let Some(t) = md.modified().ok().and_then(zip_time) {
                opts = opts.last_modified_time(t);
            }
            z.start_file(rel, opts)?;
            std::io::copy(&mut file, &mut z)?;
        }
        todo.extend(dirs.into_iter().rev());
    }
    z.finish()?;
    Ok(())
}

fn pct_encode(s: &str) -> String {
    s.bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || b"-._~".contains(&b) {
                (b as char).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect()
}

/// A plain file name: no separators, no `.`/`..`, no control characters.
pub(crate) fn clean_name(name: &str) -> Option<&str> {
    let name = name.trim();
    let ok = !name.is_empty()
        && name != "."
        && name != ".."
        && name.len() <= 255
        && !name
            .chars()
            .any(|c| c == '/' || c == '\\' || c.is_control());
    ok.then_some(name)
}

/// `name`, or `name (1).ext`, `name (2).ext`, ... if taken.
pub(crate) fn unique(dir: &Path, name: &str) -> PathBuf {
    let p = dir.join(name);
    if !p.exists() {
        return p;
    }
    let (stem, ext) = match name.rfind('.') {
        Some(i) if i > 0 => (&name[..i], &name[i..]),
        _ => (name, ""),
    };
    (1..)
        .map(|n| dir.join(format!("{stem} ({n}){ext}")))
        .find(|p| !p.exists())
        .unwrap()
}

#[cfg(target_os = "linux")]
#[allow(clippy::result_large_err)]
fn batch_directory(f: &Files, q: &HashMap<String, String>) -> Result<Option<PathBuf>, Response> {
    let Some(id) = q.get("batch") else {
        return Ok(None);
    };
    f.drops
        .directory(id)
        .ok_or_else(|| err(StatusCode::BAD_REQUEST, "expired upload batch"))
}

/// The folder an upload goes to, created as needed, and the file's name.
#[allow(clippy::result_large_err)]
pub(crate) async fn destination(
    f: &Files,
    q: &HashMap<String, String>,
) -> Result<(PathBuf, String), Response> {
    let Some(name) = q.get("name").and_then(|n| clean_name(n)) else {
        return Err(err(StatusCode::BAD_REQUEST, "invalid file name"));
    };
    #[cfg(target_os = "linux")]
    if let Some(tmp) = batch_directory(f, q)? {
        return Ok((tmp, name.to_string()));
    }
    let rel = q
        .get("path")
        .cloned()
        .unwrap_or_else(|| f.default_dir.clone());
    let dir = f.resolve(&rel, rel != f.default_dir)?;
    if rel == f.default_dir && tokio::fs::create_dir_all(&dir).await.is_err() {
        return Err(err(
            StatusCode::INTERNAL_SERVER_ERROR,
            "cannot create the upload folder",
        ));
    }
    if !dir.is_dir() {
        return Err(err(StatusCode::NOT_FOUND, "not a folder"));
    }
    // Folder uploads: `sub` is the file's folder inside the upload ("Photos/2024"),
    // created as needed. Folders that already exist are merged into.
    let sub = q.get("sub").map(String::as_str).unwrap_or("");
    let mut dir = dir;
    for part in sub.split('/').filter(|p| !p.is_empty()) {
        let Some(p) = clean_name(part) else {
            return Err(err(StatusCode::BAD_REQUEST, "invalid folder name"));
        };
        // One level at a time, checking each existing step: a symlink on the way could
        // lead outside the shared folder, and nothing may be created out there. `dir` is
        // canonical and `p` a single plain name (clean_name rejects `.` and `..`).
        let next = dir.join(p);
        if let Err(e) = tokio::fs::create_dir(&next).await {
            if e.kind() != std::io::ErrorKind::AlreadyExists {
                return Err(err(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    &format!("cannot create the folder: {e}"),
                ));
            }
        }
        match tokio::fs::canonicalize(&next).await {
            Ok(c) if c.starts_with(&f.root) && c.is_dir() => dir = c,
            Ok(c) if c.starts_with(&f.root) => {
                return Err(err(
                    StatusCode::CONFLICT,
                    "a file is in the way of the folder",
                ))
            }
            _ => return Err(err(StatusCode::FORBIDDEN, "outside the shared folder")),
        }
    }
    Ok((dir, name.to_string()))
}

static UPLOADS: AtomicU64 = AtomicU64::new(0);

pub async fn upload(
    State(f): State<Arc<Files>>,
    Query(q): Q,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if !f.upload {
        return err(StatusCode::FORBIDDEN, "uploads are disabled");
    }
    if !headers.contains_key(UPLOAD_HEADER) {
        return err(StatusCode::FORBIDDEN, "missing upload header");
    }
    #[cfg(target_os = "linux")]
    let q = {
        let mut q = q;
        if let Some(id) = headers
            .get(crate::file_drop::BATCH_HEADER)
            .and_then(|v| v.to_str().ok())
        {
            q.insert("batch".into(), id.to_string());
        }
        q
    };
    let (dir, name) = match destination(&f, &q).await {
        Ok(d) => d,
        Err(e) => return e,
    };
    let name = name.as_str();
    if let Some(id) = q.get("id") {
        if !upload_id(id) {
            return err(StatusCode::BAD_REQUEST, "invalid upload");
        }
        let (name, id) = (name.to_string(), id.clone());
        // On its own, so that what arrived is written down properly when the connection
        // breaks, which would drop this function.
        let run =
            tokio::spawn(
                async move { upload_piece(&f, &q, &headers, body, &dir, &name, &id).await },
            );
        return run
            .await
            .unwrap_or_else(|_| err(StatusCode::INTERNAL_SERVER_ERROR, "cannot write"));
    }
    // Write to a hidden temporary file and rename once complete, so nothing in the
    // VM sees (or opens) a half-uploaded file.
    let part = dir.join(format!(
        ".{name}.{}-{}.part",
        std::process::id(),
        UPLOADS.fetch_add(1, Ordering::Relaxed)
    ));
    let open = tokio::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&part)
        .await;
    let mut out = match open {
        Ok(o) => o,
        Err(e) => {
            return err(
                StatusCode::INTERNAL_SERVER_ERROR,
                &format!("cannot write: {e}"),
            )
        }
    };
    if let Err(e) = receive(&mut out, body, limit(f.max_upload_bytes), None).await {
        drop(out);
        let _ = tokio::fs::remove_file(&part).await;
        return e;
    }
    match finish(&f, &headers, out, &part, &dir, name).await {
        Ok(body) => json(body),
        Err(e) => {
            let _ = tokio::fs::remove_file(&part).await;
            e
        }
    }
}

pub(crate) fn limit(max: u64) -> u64 {
    if max > 0 {
        max
    } else {
        u64::MAX
    }
}

fn json(body: String) -> Response {
    ([(header::CONTENT_TYPE, "application/json")], body).into_response()
}

fn cannot_write(e: std::io::Error) -> Response {
    err(
        StatusCode::INSUFFICIENT_STORAGE,
        &format!("cannot write: {e}"),
    )
}

/// Writes a request's body to `out`: at most `max` bytes, until `replaced` changes. What
/// came before an error is in the file.
async fn receive(
    out: &mut tokio::fs::File,
    body: Body,
    max: u64,
    mut replaced: Option<tokio::sync::watch::Receiver<u64>>,
) -> Result<u64, Response> {
    let mut written: u64 = 0;
    let mut stream = body.into_data_stream();
    let result = loop {
        let chunk = match &mut replaced {
            Some(replaced) => tokio::select! {
                chunk = stream.next() => chunk,
                _ = replaced.changed() => break Err(err(StatusCode::CONFLICT, "upload interrupted")),
            },
            None => stream.next().await,
        };
        let Some(chunk) = chunk else { break Ok(()) };
        let Ok(chunk) = chunk else {
            break Err(err(StatusCode::BAD_REQUEST, "upload interrupted"));
        };
        written += chunk.len() as u64;
        if written > max {
            break Err(err(StatusCode::PAYLOAD_TOO_LARGE, "file is too large"));
        }
        out.write_all(&chunk).await.map_err(cannot_write)?;
    };
    out.flush().await.map_err(cannot_write)?;
    result.map(|()| written)
}

/// Gives a complete upload its name; returns the reply.
#[allow(clippy::result_large_err)]
pub(crate) async fn finish(
    f: &Files,
    headers: &HeaderMap,
    out: tokio::fs::File,
    part: &Path,
    dir: &Path,
    name: &str,
) -> Result<String, Response> {
    /// Two files of the same name may arrive at once: one after the other they get names of
    /// their own, where otherwise the later one would replace the earlier.
    static NAMING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let metadata = out.metadata().await.map_err(cannot_write)?;
    drop(out);
    let naming = NAMING.lock().await;
    let dest = unique(dir, name);
    tokio::fs::rename(part, &dest).await.map_err(|e| {
        err(
            StatusCode::INTERNAL_SERVER_ERROR,
            &format!("cannot save: {e}"),
        )
    })?;
    drop(naming);
    log::info!("uploaded {} ({} bytes)", dest.display(), metadata.len());
    #[allow(unused_mut)]
    let mut body =
        serde_json::json!({ "path": f.rel(&dest).trim_start_matches('/'), "size": metadata.len() });
    #[cfg(target_os = "linux")]
    if let Some(batch) = headers
        .get(crate::file_drop::BATCH_HEADER)
        .and_then(|h| h.to_str().ok())
    {
        if let Some(receipt) = f.drops.record(batch, dest, &metadata) {
            body["dropReceipt"] = receipt.into();
        }
    }
    #[cfg(not(target_os = "linux"))]
    let _ = headers;
    Ok(body.to_string())
}

/// One piece of a chunked upload: `offset` is where it goes, `total` the file's size.
/// Sending a piece again just writes it again; after an interruption the page asks how much
/// arrived (`upload_state`) and goes on from there.
async fn upload_piece(
    f: &Files,
    q: &HashMap<String, String>,
    headers: &HeaderMap,
    body: Body,
    dir: &Path,
    name: &str,
    id: &str,
) -> Response {
    let number = |k: &str| q.get(k).and_then(|v| v.parse::<u64>().ok());
    let (Some(offset), Some(total)) = (number("offset"), number("total")) else {
        return err(StatusCode::BAD_REQUEST, "invalid piece");
    };
    if total > limit(f.max_upload_bytes) {
        return err(StatusCode::PAYLOAD_TOO_LARGE, "file is too large");
    }
    let piece = f.chunked.get(id);
    let (mut done, replaced) = piece.take().await;
    if let Some(reply) = &*done {
        return json(reply.clone());
    }
    let part = part_path(dir, id);
    if offset == 0 {
        clean_parts(dir);
    }
    let open = tokio::fs::OpenOptions::new()
        .write(true)
        .create(offset == 0)
        .truncate(offset == 0)
        .open(&part)
        .await;
    let mut out = match open {
        Ok(o) => o,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return err(StatusCode::CONFLICT, "the upload is gone, start over")
        }
        Err(e) => return cannot_write(e),
    };
    if !out.metadata().await.is_ok_and(|m| m.len() >= offset) {
        return err(StatusCode::CONFLICT, "a piece is missing, start over");
    }
    // Drops what an interrupted try of this piece left.
    if let Err(e) = out.set_len(offset).await {
        return cannot_write(e);
    }
    if let Err(e) = out.seek(std::io::SeekFrom::Start(offset)).await {
        return cannot_write(e);
    }
    let written = match receive(&mut out, body, total.saturating_sub(offset), Some(replaced)).await
    {
        Ok(n) => n,
        Err(e) => return e,
    };
    if offset + written < total {
        return json(serde_json::json!({ "offset": offset + written }).to_string());
    }
    match finish(f, headers, out, &part, dir, name).await {
        Ok(reply) => {
            *done = Some(reply.clone());
            json(reply)
        }
        Err(e) => e,
    }
}

/// The folder and id a request about a chunked upload names.
#[allow(clippy::result_large_err)]
fn which_upload(
    f: &Files,
    q: &HashMap<String, String>,
    headers: &HeaderMap,
) -> Result<(PathBuf, String), Response> {
    if !f.upload || !headers.contains_key(UPLOAD_HEADER) {
        return Err(err(StatusCode::FORBIDDEN, "uploads are disabled"));
    }
    let Some(id) = q.get("id").filter(|id| upload_id(id)) else {
        return Err(err(StatusCode::BAD_REQUEST, "invalid upload"));
    };
    #[cfg(target_os = "linux")]
    if let Some(tmp) = batch_directory(f, q)? {
        return Ok((tmp, id.clone()));
    }
    let rel = q.get("path").unwrap_or(&f.default_dir);
    let sub = q.get("sub").map_or("", String::as_str);
    // The shared folder itself is "", which must not turn the path absolute.
    let dir = f.resolve(format!("{rel}/{sub}").trim_start_matches('/'), false)?;
    Ok((dir, id.clone()))
}

/// How much of a chunked upload is here, or the reply its last piece got.
pub async fn upload_state(
    State(f): State<Arc<Files>>,
    Query(q): Q,
    headers: HeaderMap,
) -> Response {
    let (dir, id) = match which_upload(&f, &q, &headers) {
        Ok(u) => u,
        Err(e) => return e,
    };
    let piece = f.chunked.get(&id);
    let (done, _) = piece.take().await;
    if let Some(reply) = &*done {
        return json(reply.clone());
    }
    let size = tokio::fs::metadata(part_path(&dir, &id))
        .await
        .map_or(0, |m| m.len());
    json(serde_json::json!({ "offset": size }).to_string())
}

/// Gives up a chunked upload.
pub async fn cancel_upload(
    State(f): State<Arc<Files>>,
    Query(q): Q,
    headers: HeaderMap,
) -> Response {
    let (dir, id) = match which_upload(&f, &q, &headers) {
        Ok(u) => u,
        Err(e) => return e,
    };
    let piece = f.chunked.get(&id);
    let _lock = piece.take().await;
    *piece.have.lock() = None;
    let _ = tokio::fs::remove_file(part_path(&dir, &id)).await;
    let _ = tokio::fs::remove_file(crate::lanes::map_path(&dir, &id)).await;
    json("{}".into())
}

pub(crate) fn upload_id(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit())
}

#[derive(serde::Deserialize)]
pub struct TrashRequest {
    path: String,
}

/// Moves a file to the desktop's trash, where its file manager can restore it.
#[cfg(target_os = "linux")]
pub async fn trash(
    State(f): State<Arc<Files>>,
    headers: HeaderMap,
    axum::Json(r): axum::Json<TrashRequest>,
) -> Response {
    if !f.upload || !headers.contains_key(UPLOAD_HEADER) {
        return err(StatusCode::FORBIDDEN, "changing files is disabled");
    }
    let path = match f.resolve(&r.path, true) {
        Ok(p) => p,
        Err(e) => return e,
    };
    if !path.is_file() {
        return err(StatusCode::BAD_REQUEST, "not a file");
    }
    let run = tokio::process::Command::new("gio")
        .args(["trash", "--"])
        .arg(&path)
        .kill_on_drop(true)
        .output();
    let failed = match tokio::time::timeout(Duration::from_secs(15), run).await {
        Ok(Ok(o)) if o.status.success() => return json("{}".into()),
        Ok(Ok(o)) => String::from_utf8_lossy(&o.stderr).trim().to_string(),
        Ok(Err(e)) => e.to_string(),
        Err(_) => "timed out".into(),
    };
    log::warn!("trash {}: {failed}", path.display());
    err(
        StatusCode::INTERNAL_SERVER_ERROR,
        "cannot move the file to the trash",
    )
}

impl Files {
    /// Removes pasted files and pieces of uploads that are no longer needed.
    pub fn sweep(&self) {
        let dir = self.root.join(&self.default_dir);
        clean_parts(&dir);
        sweep_pastes(&dir.join(CLIPBOARD_DIR), CLIPBOARD_TTL, CLIPBOARD_BYTES);
    }

    /// The files behind paths an upload returned; `None` if one is gone.
    pub fn uploaded(&self, paths: &[String]) -> Option<Vec<String>> {
        paths
            .iter()
            .map(|p| {
                let p = self.resolve(p, true).ok().filter(|p| p.is_file())?;
                Some(p.to_string_lossy().into_owned())
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[tokio::test]
    async fn a_tree_shows_open_folders_and_nothing_outside() {
        let root = std::env::temp_dir().join(format!("voxl-tree-{}", std::process::id()));
        std::fs::create_dir_all(root.join("a/b")).unwrap();
        std::fs::write(root.join("a/b/x.txt"), "x").unwrap();
        std::fs::write(root.join(".hidden"), "x").unwrap();
        std::os::unix::fs::symlink("/etc", root.join("etc")).unwrap();
        let files = Arc::new(Files {
            root: root.canonicalize().unwrap(),
            upload: false,
            download: true,
            default_dir: String::new(),
            max_upload_bytes: 0,
            #[cfg(target_os = "linux")]
            drops: Default::default(),
            #[cfg(target_os = "linux")]
            staged: Default::default(),
            chunked: Default::default(),
            downloads: Default::default(),
        });
        let ask = |open: &[&str], have: &str| {
            let r = TreeRequest {
                open: open.iter().map(|s| s.to_string()).collect(),
                have: have.into(),
            };
            let files = files.clone();
            async move {
                let r = tree(State(files), axum::Json(r)).await;
                let b = axum::body::to_bytes(r.into_body(), 1 << 20).await.unwrap();
                serde_json::from_slice::<serde_json::Value>(&b).unwrap()
            }
        };
        let open = ["", "a/b", "gone", "etc", "../etc"];
        let all = ask(&open, "").await;
        let folders = all["folders"].as_object().unwrap();
        assert_eq!(folders.keys().collect::<Vec<_>>(), ["", "a/b"]);
        assert_eq!(folders[""].as_array().unwrap().len(), 1);
        assert_eq!(folders["a/b"][0]["name"], "x.txt");
        let key = all["key"].as_str().unwrap();
        assert!(ask(&open, key).await.get("folders").is_none());

        // Going on with a file, but not if it is another one by now.
        let part = |range: &'static str, tag: HeaderValue| {
            let q = HashMap::from([("path".to_string(), "a/b/x.txt".to_string())]);
            let mut h = HeaderMap::new();
            h.insert(header::RANGE, HeaderValue::from_static(range));
            h.insert(header::IF_RANGE, tag);
            download(State(files.clone()), Query(q), h)
        };
        std::fs::write(root.join("a/b/x.txt"), "0123456789").unwrap();
        let whole = part("bytes=4-", HeaderValue::from_static("other")).await;
        assert_eq!(whole.status(), StatusCode::OK);
        let tag = whole.headers()[header::ETAG].clone();
        let rest = part("bytes=4-", tag.clone()).await;
        assert_eq!(rest.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(rest.headers()[header::CONTENT_RANGE], "bytes 4-9/10");
        let b = axum::body::to_bytes(rest.into_body(), 99).await.unwrap();
        assert_eq!(b, "456789");
        assert_eq!(part("bytes=10-", tag).await.status(), StatusCode::OK);

        std::fs::write(root.join("new.txt"), "x").unwrap();
        assert!(ask(&open, key).await.get("folders").is_some());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn old_pastes_are_removed_and_nothing_else() {
        let root = std::env::temp_dir().join(format!("voxl-pastes-{}", std::process::id()));
        let dir = root.join(CLIPBOARD_DIR);
        let keep = root.join("keep.txt");
        let paste = |name: &str, bytes: usize, age_h: u64| {
            let d = dir.join(name);
            std::fs::create_dir_all(&d).unwrap();
            std::fs::write(d.join("a.txt"), vec![0; bytes]).unwrap();
            let at = std::time::SystemTime::now() - Duration::from_secs(age_h * 3600);
            std::fs::File::open(&d).unwrap().set_modified(at).unwrap();
        };
        paste("expired", 1, 25);
        paste("oldest", 60, 3);
        paste("older", 60, 2);
        paste("latest", 60, 1);
        std::fs::write(&keep, "x").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&root, dir.join("latest/link")).unwrap();
        let left = || {
            let mut v: Vec<_> = std::fs::read_dir(&dir)
                .unwrap()
                .map(|e| e.unwrap().file_name().into_string().unwrap())
                .collect();
            v.sort();
            v
        };
        sweep_pastes(&dir, CLIPBOARD_TTL, 10_000);
        assert_eq!(left(), ["latest", "older", "oldest"]);
        // Too much altogether: oldest first, and never the latest.
        sweep_pastes(&dir, CLIPBOARD_TTL, 500);
        sweep_pastes(&dir, CLIPBOARD_TTL, 0);
        assert_eq!(left(), ["latest"]);
        sweep_pastes(&dir, Duration::ZERO, 10_000);
        assert!(left().is_empty() && keep.exists());
        let _ = std::fs::remove_dir_all(root);
    }
}
