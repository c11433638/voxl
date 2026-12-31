//! The desktop's browser, through voxl's extension for it (extension/): which video plays
//! there, and its file as the page itself gets it. For a phone's own player (watch.rs).
//!
//! The extension connects to an address of its own, on this machine only, with a key that
//! was made up when it was set up (extension/install.py). The browser gets the extension
//! itself from there too, and ffmpeg the video's file. Without that there is no such
//! address, and `ask` always fails.

use axum::body::Body;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use base64::prelude::{Engine, BASE64_STANDARD};
use bytes::Bytes;
use futures_util::{stream, StreamExt};
use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, oneshot, OnceCell};

const PATIENCE: Duration = Duration::from_secs(20);
/// Parts of files take longer: those of a page may come one after another, over a slow
/// connection.
const READING: Duration = Duration::from_secs(45);
/// How much of a file is taken from the browser at once, and how many times that together.
const PART: u64 = 512 << 10;
/// Files larger than that are read in blocks of twice the size: pages like Telegram's answer
/// with whole blocks of their own, and those seem to be larger then.
const LARGE: u64 = 75 << 20;
/// So many parts come one by one at first, and then so many at once.
const ALONE: u64 = 3;
const TOGETHER: usize = 3;
/// What is kept of the last file (bytes).
const KEPT: u64 = 48 << 20;
/// Blocks that take longer than this are told of in the log.
const SLOW: Duration = Duration::from_secs(2);

#[derive(Default)]
pub struct Browser {
    port: u16,
    key: String,
    /// What ffmpeg may read, by a name made up for that.
    lent: Mutex<Option<(String, Lent)>>,
    /// The extensions that are connected, for one runs in each browser, and their numbers.
    /// The one whose video is in use comes last.
    out: Mutex<Vec<(u64, mpsc::UnboundedSender<String>)>>,
    count: AtomicU64,
    waiting: Mutex<HashMap<u64, oneshot::Sender<Answer>>>,
    /// Where the pieces of a video go, by the number of the question for them.
    pieces: Mutex<Option<(u64, [Option<mpsc::UnboundedSender<Vec<u8>>>; 2])>>,
    cut: Mutex<Option<f64>>,
    /// Blocks of the last file read, by their numbers.
    blocks: Mutex<VecDeque<(String, u64, Arc<OnceCell<Bytes>>)>>,
}

/// A file at an address that the browser can read.
#[derive(Clone)]
struct File {
    url: String,
    size: u64,
}

impl File {
    /// How much of it is read at once.
    fn block(&self) -> u64 {
        PART << u32::from(self.size > LARGE)
    }
}

enum Lent {
    File(File),
    /// The pictures and the sound of a video as they come, each for one reader.
    Pieces([Option<mpsc::UnboundedReceiver<Vec<u8>>>; 2]),
}

#[derive(Deserialize)]
struct Answer {
    id: Option<u64>,
    #[serde(default)]
    answer: Value,
    error: Option<String>,
    data: Option<String>,
    piece: Option<Piece>,
    /// The extension's, when it has just connected.
    version: Option<String>,
}

/// What a part of a video in pieces is.
#[derive(Deserialize)]
struct Piece {
    /// 0 for pictures, 1 for sound.
    track: usize,
    #[serde(default)]
    end: bool,
    /// It ended here (seconds), before the video does, as that goes on in another quality.
    cut: Option<f64>,
    /// How the page fares, for the log.
    note: Option<String>,
}

/// The video in use in the browser.
#[derive(Deserialize, Clone, Debug)]
pub struct Video {
    /// `file`, `list` (HLS), `pieces` if the page puts it together from those, or `none`.
    pub kind: String,
    pub url: Option<String>,
    /// If `none`, what there is, for the log.
    pub why: Option<String>,
    pub at: f64,
    pub length: f64,
    pub playing: bool,
    #[serde(rename = "loop")]
    pub repeats: bool,
}

/// Part of a file.
pub struct Part {
    pub kind: Option<String>,
    /// Of the whole file.
    pub size: u64,
    /// Where `data` begins, which may be before what was asked for.
    pub start: u64,
    pub data: Vec<u8>,
}

#[derive(Deserialize)]
struct Setup {
    port: u16,
    key: String,
}

impl Browser {
    /// Waits for the extension, if one was set up.
    pub fn spawn() -> Arc<Self> {
        if std::env::var_os("VOXL_WORKSPACE").is_some() {
            // Bind before advertising a random port. No stale port is reused.
            let start = || -> Option<Arc<Self>> {
                let path = crate::login::state_file("browser.json")?;
                std::fs::create_dir_all(path.parent()?).ok()?;
                let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).ok()?;
                listener.set_nonblocking(true).ok()?;
                let listener = tokio::net::TcpListener::from_std(listener).ok()?;
                let port = listener.local_addr().ok()?.port();
                let key = crate::file_drop::nonce()?;
                let browser = Arc::new(Self {
                    port,
                    key: key.clone(),
                    ..Self::default()
                });
                let app = Router::new()
                    .route("/{key}", get(connect))
                    .route("/{key}/{file}", get(package))
                    .with_state(browser.clone());
                let temp = path.with_extension("tmp");
                std::fs::write(&temp, json!({"port":port,"key":key}).to_string()).ok()?;
                std::fs::rename(temp, path).ok()?;
                tokio::spawn(async move {
                    let _ = axum::serve(listener, app).await;
                });
                Some(browser)
            };
            return start().unwrap_or_default();
        }
        let setup = crate::login::state_file("browser.json")
            .and_then(|p| std::fs::read(p).ok())
            .and_then(|b| serde_json::from_slice::<Setup>(&b).ok())
            .filter(|s| s.key.len() >= 32);
        let Some(Setup { port, key }) = setup else {
            return Arc::default();
        };
        let browser = Arc::new(Self {
            port,
            key,
            ..Self::default()
        });
        let app = Router::new()
            .route("/{key}", get(connect))
            .route("/{key}/{file}", get(package))
            .with_state(browser.clone());
        tokio::spawn(async move {
            let served = match tokio::net::TcpListener::bind(("127.0.0.1", port)).await {
                Ok(listener) => axum::serve(listener, app).await,
                Err(e) => Err(e),
            };
            if let Err(e) = served {
                log::warn!("no connection for the browser's extension: {e}");
            }
        });
        browser
    }

    /// Asks the browser with the video in use.
    async fn ask(&self, what: Value) -> Result<(Value, Vec<u8>), String> {
        let out = self.out.lock().last().cloned();
        let id = self.count.fetch_add(1, Ordering::Relaxed);
        self.ask_one(out.ok_or("no browser is connected")?.1, what, id)
            .await
    }

    async fn ask_one(
        &self,
        out: mpsc::UnboundedSender<String>,
        mut what: Value,
        id: u64,
    ) -> Result<(Value, Vec<u8>), String> {
        let patience = match what["what"].as_str() {
            Some("read") => READING,
            _ => PATIENCE,
        };
        what["id"] = id.into();
        let (tx, rx) = oneshot::channel();
        self.waiting.lock().insert(id, tx);
        let answer = match out.send(what.to_string()) {
            Ok(()) => tokio::time::timeout(patience, rx).await,
            Err(_) => {
                self.waiting.lock().remove(&id);
                return Err("the browser went away".into());
            }
        };
        self.waiting.lock().remove(&id);
        match answer {
            Ok(Ok(Answer { error: Some(e), .. })) => Err(e),
            Ok(Ok(a)) => {
                let data = a.data.map(|d| BASE64_STANDARD.decode(d)).transpose();
                Ok((
                    a.answer,
                    data.map_err(|e| e.to_string())?.unwrap_or_default(),
                ))
            }
            _ => Err("the browser doesn't answer".into()),
        }
    }

    /// The video that plays, or else the largest one on the page in front.
    pub async fn video(&self) -> Option<Video> {
        let all = self.out.lock().clone();
        let asked = all.into_iter().map(|(n, out)| async move {
            let id = self.count.fetch_add(1, Ordering::Relaxed);
            let answer = self.ask_one(out, json!({ "what": "find" }), id).await;
            Some((n, answer.ok()?.0.as_f64()?))
        });
        let found = futures_util::future::join_all(asked).await;
        // The surest one.
        let (n, _) = found
            .into_iter()
            .flatten()
            .max_by(|(_, a), (_, b)| a.total_cmp(b))?;
        self.out.lock().sort_by_key(|(m, _)| *m == n);
        let (video, _) = self.ask(json!({ "what": "place" })).await.ok()?;
        serde_json::from_value(video).ok()
    }

    /// Has the pieces of that video come, from a time on and up to another (seconds) until
    /// `until` says otherwise. Where ffmpeg can read them, and whether there is sound.
    pub async fn pieces(&self, from: f64, to: f64) -> Result<(String, bool), String> {
        let (pictures, a) = mpsc::unbounded_channel();
        let (sound, b) = mpsc::unbounded_channel();
        let id = self.count.fetch_add(1, Ordering::Relaxed);
        *self.pieces.lock() = Some((id, [Some(pictures), Some(sound)]));
        *self.cut.lock() = None;
        let out = self.out.lock().last().cloned();
        let what = json!({ "what": "pieces", "from": from, "to": to });
        let (about, _) = self
            .ask_one(out.ok_or("no browser is connected")?.1, what, id)
            .await?;
        log::info!(
            "the page has pieces from {from} s on: {}",
            about["quality"].as_str().unwrap_or("?")
        );
        let address = self.lend(Lent::Pieces([Some(a), Some(b)]));
        Ok((address, about["sound"].as_bool().unwrap_or(false)))
    }

    /// Where those pieces ended early, if they did: they have to be asked for anew.
    pub fn cut(&self) -> Option<f64> {
        *self.cut.lock()
    }

    pub async fn until(&self, to: f64) {
        let _ = self.ask(json!({ "what": "until", "to": to })).await;
    }

    /// Goes to a place in that video, and has it play or pause.
    pub async fn go(&self, to: Option<f64>, play: bool) {
        let mut what = json!({ "what": "go", "play": play });
        if let Some(to) = to {
            what["to"] = to.into();
        }
        let _ = self.ask(what).await;
    }

    /// A file, or the part of it `from..=to`.
    pub async fn read(&self, url: &str, part: Option<(u64, u64)>) -> Result<Part, String> {
        let mut what = json!({ "what": "read", "url": url });
        if let Some((from, to)) = part {
            what["from"] = from.into();
            what["to"] = to.into();
        }
        let (about, data) = self.ask(what).await?;
        let status = about["status"].as_u64().unwrap_or(0);
        if !(200..300).contains(&status) {
            return Err(format!("status {status}"));
        }
        Ok(Part {
            kind: about["type"].as_str().map(str::to_string),
            size: about["size"].as_u64().unwrap_or(0),
            start: about["start"].as_u64().unwrap_or(0),
            data,
        })
    }

    /// `from..=to` of a file, or less if it ends before. Telegram answers with whole blocks
    /// around what it is asked for, or with less.
    pub async fn part(&self, url: &str, from: u64, to: u64) -> Result<Part, String> {
        let mut all: Option<Part> = None;
        loop {
            let at = from + all.as_ref().map_or(0, |a| a.data.len() as u64);
            let mut part = self.read(url, Some((at, to))).await?;
            let before = at.checked_sub(part.start).ok_or("another part")? as usize;
            part.data.drain(..before.min(part.data.len()));
            part.data.truncate((to + 1 - at) as usize);
            let more = part.data.len() as u64;
            let end = at + more >= part.size.min(to + 1);
            match &mut all {
                Some(a) => a.data.append(&mut part.data),
                None => all = Some(part),
            }
            if let Some(all) = all.take_if(|_| end) {
                return Ok(all);
            }
            if more == 0 {
                return Err("nothing more".into());
            }
        }
    }

    /// An address for ffmpeg to read a file at, instead of what was lent before.
    pub fn lend_file(&self, url: &str, size: u64) -> String {
        let url = url.into();
        self.lend(Lent::File(File { url, size })) + "/file"
    }

    fn lend(&self, what: Lent) -> String {
        let name = crate::login::random_password();
        let address = format!("http://127.0.0.1:{}/{name}", self.port);
        *self.lent.lock() = Some((name, what));
        address
    }

    /// Track `n` of the video whose pieces come.
    fn track(&self, name: &str, n: usize) -> Option<Response> {
        let mut lent = self.lent.lock();
        let (_, lent) = lent
            .as_mut()
            .filter(|(own, _)| crate::login::same(own, name))?;
        let Lent::Pieces(tracks) = lent else {
            return None;
        };
        let rx = tracks.get_mut(n)?.take()?;
        let body = stream::unfold(rx, |mut rx| async move {
            let data = rx.recv().await?;
            Some((Ok::<_, std::convert::Infallible>(data), rx))
        });
        let kind = [(header::CONTENT_TYPE, "video/mp4")];
        Some((kind, Body::from_stream(body)).into_response())
    }

    /// Block `n` of a file. It is kept, as ffmpeg reads a file's beginning and end several
    /// times, and comes even if ffmpeg goes elsewhere meanwhile.
    fn block(self: &Arc<Self>, file: &File, n: u64) -> Arc<OnceCell<Bytes>> {
        let mut blocks = self.blocks.lock();
        let of = |(url, m, _): &(String, u64, _)| *m == n && *url == file.url;
        if let Some((_, _, cell)) = blocks.iter().find(|b| of(b)) {
            return cell.clone();
        }
        let cell = Arc::new(OnceCell::new());
        blocks.retain(|(url, ..)| *url == file.url);
        blocks.push_back((file.url.clone(), n, cell.clone()));
        while blocks.len() as u64 * file.block() > KEPT {
            blocks.pop_front();
        }
        let (browser, file, mine) = (self.clone(), file.clone(), cell.clone());
        tokio::spawn(async move { browser.fetch(&file, n, &mine).await.map(|_| ()) });
        cell
    }

    async fn fetch(&self, file: &File, n: u64, cell: &OnceCell<Bytes>) -> Result<Bytes, String> {
        let get = || async {
            let since = Instant::now();
            let from = n * file.block();
            let part = self.part(&file.url, from, from + file.block() - 1).await;
            let (mb, s) = (from as f64 / 1e6, since.elapsed().as_secs_f32());
            match &part {
                Err(e) => log::warn!("the page's file at {mb:.1} MB: {e}, after {s:.1} s"),
                Ok(_) if since.elapsed() > SLOW => {
                    log::info!("the page took {s:.1} s for its file at {mb:.1} MB");
                }
                Ok(_) => {}
            }
            part.map(|p| Bytes::from(p.data))
        };
        cell.get_or_try_init(get).await.cloned()
    }

    /// A file, or what `headers` ask for of it, as it comes.
    async fn file(self: Arc<Self>, file: File, headers: &HeaderMap) -> Result<Response, String> {
        let (size, block) = (file.size, file.block());
        let (from, to) = asked(headers).unwrap_or((0, None));
        if from >= size {
            let all = [(header::CONTENT_RANGE, format!("bytes */{size}"))];
            return Ok((StatusCode::RANGE_NOT_SATISFIABLE, all).into_response());
        }
        let to = to.unwrap_or(size - 1).min(size - 1);
        let (mb, all) = (from as f64 / 1e6, size as f64 / 1e6);
        log::info!("ffmpeg reads the page's file from {mb:.1} of {all:.1} MB on");
        let get = move |n: u64| {
            let (browser, file) = (self.clone(), file.clone());
            async move {
                let cell = browser.block(&file, n);
                let data = browser.fetch(&file, n, &cell).await?;
                let begin = from.saturating_sub(n * block) as usize;
                let end = ((to + 1 - n * block) as usize).min(data.len());
                if begin >= end {
                    return Err("nothing more".to_string());
                }
                Ok(data.slice(begin..end))
            }
        };
        let (first, last) = (from / block, to / block);
        let data = get(first).await?;
        // Several at once only when it reads on: often it wants the end next.
        let alone = (first + 1 + ALONE).min(last + 1);
        let body = stream::iter([Ok(data)])
            .chain(stream::iter(first + 1..alone).then(get.clone()))
            .chain(stream::iter(alone..=last).map(get).buffered(TOGETHER));
        Ok((
            StatusCode::PARTIAL_CONTENT,
            [
                (header::CONTENT_TYPE, "video/mp4".into()),
                (header::ACCEPT_RANGES, "bytes".into()),
                (header::CONTENT_LENGTH, (to + 1 - from).to_string()),
                (header::CONTENT_RANGE, format!("bytes {from}-{to}/{size}")),
            ],
            Body::from_stream(body),
        )
            .into_response())
    }
}

/// The part of a file that a request is for.
pub fn asked(headers: &HeaderMap) -> Option<(u64, Option<u64>)> {
    let range = headers.get(header::RANGE)?.to_str().ok()?;
    let (from, to) = range.strip_prefix("bytes=")?.split_once('-')?;
    let to = to.parse().ok();
    let from = from.parse().ok()?;
    (to.is_none_or(|to| to >= from)).then_some((from, to))
}

/// The extension, for the browser to install; or a file for ffmpeg.
async fn package(
    State(b): State<Arc<Browser>>,
    Path((key, file)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let kind = match file.as_str() {
        "file" => {
            let file = match b.lent.lock().as_ref() {
                Some((name, Lent::File(f))) if crate::login::same(name, &key) => f.clone(),
                _ => return StatusCode::NOT_FOUND.into_response(),
            };
            return b.file(file, &headers).await.unwrap_or_else(|e| {
                log::warn!("video from the browser: {e}");
                StatusCode::BAD_GATEWAY.into_response()
            });
        }
        "0" | "1" => {
            let track = b.track(&key, usize::from(file == "1"));
            return track.unwrap_or(StatusCode::NOT_FOUND.into_response());
        }
        "update.xml" => "text/xml",
        "voxl.crx" => "application/x-chrome-extension",
        _ => return StatusCode::NOT_FOUND.into_response(),
    };
    let path = crate::login::state_file(&format!("extension/{file}"));
    let bytes = path.and_then(|p| std::fs::read(p).ok());
    match bytes.filter(|_| crate::login::same(&key, &b.key)) {
        Some(bytes) => ([(header::CONTENT_TYPE, kind)], bytes).into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn connect(
    State(b): State<Arc<Browser>>,
    Path(key): Path<String>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    let origin = headers.get(header::ORIGIN).and_then(|o| o.to_str().ok());
    let ours = origin.is_some_and(|o| o.starts_with("chrome-extension://"));
    if !ours || !crate::login::same(&key, &b.key) {
        return StatusCode::FORBIDDEN.into_response();
    }
    ws.on_upgrade(move |socket| async move { b.serve(socket).await })
}

impl Browser {
    async fn serve(&self, mut socket: WebSocket) {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mine = self.count.fetch_add(1, Ordering::Relaxed);
        self.out.lock().push((mine, tx));
        log::info!("the browser's extension is connected");
        loop {
            tokio::select! {
                Some(what) = rx.recv() => {
                    if socket.send(Message::Text(what.into())).await.is_err() {
                        break;
                    }
                }
                heard = socket.recv() => match heard {
                    Some(Ok(Message::Text(t))) => self.heard(&t),
                    Some(Ok(Message::Close(_)) | Err(_)) | None => break,
                    Some(Ok(_)) => {}
                }
            }
        }
        self.out.lock().retain(|(n, _)| *n != mine);
    }

    fn heard(&self, text: &str) {
        let Ok(answer) = serde_json::from_str::<Answer>(text) else {
            return;
        };
        if let Some(v) = &answer.version {
            log::info!("the browser's extension is version {v}");
        }
        if let Some(piece) = answer.piece {
            let mut pieces = self.pieces.lock();
            let Some((_, tracks)) = pieces.as_mut().filter(|(n, _)| Some(*n) == answer.id) else {
                return;
            };
            if let Some(note) = piece.note {
                log::info!("the page: {note}");
                return;
            }
            let Some(track) = tracks.get_mut(piece.track) else {
                return;
            };
            let data = answer.data.and_then(|d| BASE64_STANDARD.decode(d).ok());
            if let (Some(out), Some(data)) = (track.as_ref(), data) {
                let _ = out.send(data);
            }
            if piece.end {
                // Before ffmpeg hears of it.
                let mut cut = self.cut.lock();
                *cut = piece.cut.into_iter().chain(*cut).reduce(f64::min);
                *track = None;
            }
            return;
        }
        let waiting = answer.id.and_then(|id| self.waiting.lock().remove(&id));
        if let Some(w) = waiting {
            let _ = w.send(answer);
        }
    }
}

// Keep image requests independent from the browser chosen by the video player.
impl Browser {
    pub async fn page_query(&self, query: Value) -> Option<(Value, Vec<u8>)> {
        let all = self.out.lock().clone();
        let mut asks = futures_util::stream::FuturesUnordered::new();
        for (_, out) in all {
            let id = self.count.fetch_add(1, Ordering::Relaxed);
            asks.push(self.ask_one(out, query.clone(), id));
        }
        let mut result = None;
        while let Some(answer) = asks.next().await {
            if let Ok(reply) = answer {
                result = Some(reply);
            }
        }
        result
    }
}

pub fn image_routes(browser: Arc<Browser>) -> Router {
    Router::new()
        .route("/images", get(image_list))
        .route("/images/{key}", get(image_data))
        .with_state(browser)
}
async fn image_list(State(b): State<Arc<Browser>>) -> Response {
    match b.page_query(json!({"what":"images"})).await {
        Some((list, _)) if list.is_array() => {
            ([(header::CACHE_CONTROL, "no-store")], axum::Json(list)).into_response()
        }
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}
async fn image_data(State(b): State<Arc<Browser>>, Path(key): Path<String>) -> Response {
    if key.len() != 36 {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let Some((kind, data)) = b.page_query(json!({"what":"images","key":key})).await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let mime = match kind.as_str() {
        Some(
            t @ ("image/png" | "image/jpeg" | "image/gif" | "image/webp" | "image/avif"
            | "image/bmp"),
        ) => t,
        _ => return StatusCode::UNSUPPORTED_MEDIA_TYPE.into_response(),
    };
    if data.len() > 16 << 20 {
        return StatusCode::PAYLOAD_TOO_LARGE.into_response();
    }
    (
        [
            (header::CONTENT_TYPE, mime),
            (header::CACHE_CONTROL, "no-store"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        data,
    )
        .into_response()
}
