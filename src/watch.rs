//! Videos in an iPhone's own player: the part of the screen where a video plays, and the
//! sound, as a live stream (HLS) made by ffmpeg.
//!
//! The page (web/src/client/watch.ts) makes up a token, has the stream started with
//! `POST /watch/start` and gives the player `/watch/<token>/live.m3u8` once that is there.
//! The player's own requests may come without the session's cookie, so the token is what
//! they are let in by (login.rs).
//!
//! There is one stream at a time. It ends with `POST /watch/stop`, or once nobody has asked
//! for anything for a while.
//!
//! With voxl's extension in the desktop's browser (browser.rs), the phone gets the video's
//! own playlist, passed on as it is, or its own file, in pieces (original.rs), or what the
//! page puts it together from, if there is that. All else is recorded.
//!
//! When it is known how long the video is, for one that is recorded from the desktop's
//! player (media.rs), the list has all of it from the start, so that the phone's player has
//! its usual bar. Its pieces are made as they are asked for: going somewhere else on the
//! phone takes a recorded video there on the desktop. Else the list is a live one, which
//! grows.

use crate::browser::Browser;
use crate::hub::Hub;
use crate::media::{self, Media};
use crate::original::{self, Input, Original, HLS};
use crate::phone::Phone;
use crate::wait::Area;
use crate::windows::Windows;
use axum::extract::{Path, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use parking_lot::Mutex;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::process::Command;
use tokio::sync::oneshot;

const LIST: &str = "live.m3u8";
/// What ffmpeg complains about.
const SAID: &str = "said";
/// Followed by voxl's process and a number.
const FOLDER: &str = "voxl-watch-";
/// Seconds of video in one recorded file. Players start about 3 of them behind.
const PIECE: u32 = 1;
/// The same for pieces of a video's own file, which are there sooner than they play. Each
/// one takes a round trip.
const CUT: u32 = 3;
/// How far back one can go, or how long pause (seconds).
const KEEP: u32 = 600;
/// Pieces there have to be before the player hears of the stream: some refuse shorter ones.
const FIRST: usize = 3;
/// With a longer video, one can't move in it: its list would get too big (seconds).
const LONGEST: f64 = 6.0 * 3600.0;
/// Seconds recorded ahead of the player, as while it is paused, before the desktop's video
/// is paused too; and seconds made ahead from a file.
const AHEAD: u32 = 60;
const CUT_AHEAD: u32 = 150;
/// How many pieces beyond the last one a player may ask and just has to wait: going there
/// takes longer.
const REACH: u32 = 4;
/// A finger on the player's bar asks for many places: the one it stays at counts.
const SETTLED: Duration = Duration::from_millis(400);
/// Shorter if the desktop's video needn't go there.
const CUT_SETTLED: Duration = Duration::from_millis(150);
/// How long the player waits for a piece.
const PATIENCE: Duration = Duration::from_secs(20);
/// The stream ends when the page and the player were silent for so long.
const IDLE: Duration = Duration::from_secs(90);
/// How long the page waits for the stream to begin. It asks before `start` may be there.
const BEGIN: Duration = Duration::from_secs(20);
/// The page may be slow to get the beginning and the end of a large file.
const BEGIN_FILE: Duration = Duration::from_secs(45);
const UNKNOWN: Duration = Duration::from_secs(5);
/// Requests that may wait for a stream that doesn't exist (yet).
const WAITING: u32 = 8;
/// The desktop's size while a video fills it: a phone's is upright and narrow.
const WIDE: (u32, u32) = (1280, 720);
const FPS: u32 = 30;
/// Pieces of a video itself that are small at first.
const COARSE: u32 = 3;
/// Seconds that a page has to get in advance: about as many as it would by itself.
const PAGE_AHEAD: u32 = 40;
/// A page that hasn't brought a video's beginning by then goes on from where it was.
const BEGINNING: Duration = Duration::from_secs(7);
const FIRST_ONES: usize = 16;

pub struct Watch {
    hub: Arc<Hub>,
    browser: Arc<Browser>,
    display: Option<String>,
    /// PulseAudio's source with the desktop's sound.
    sound: Option<String>,
    phone: Option<Arc<Phone>>,
    now: Mutex<Option<Stream>>,
    /// Held by a stream until it has put everything back.
    turn: tokio::sync::Mutex<()>,
    waiting: AtomicU32,
}

struct Stream {
    token: String,
    dir: PathBuf,
    /// When it was last asked for.
    asked: Instant,
    /// Set if one can move in the video.
    timeline: Option<Arc<Timeline>>,
    /// Set if the video itself is to be had.
    original: Option<Arc<Original>>,
    /// Bytes that the player got.
    sent: usize,
    since: Instant,
    /// The first things that it asked for, for the log: they tell what a start waits for.
    first: Vec<String>,
    /// Ends the stream when dropped.
    _stop: oneshot::Sender<()>,
}

/// A video of known length.
struct Timeline {
    source: Source,
    length: f64,
    /// Seconds in each piece, but for the last one.
    piece: u32,
    pieces: u32,
    /// Where it was before (seconds).
    before: f64,
    /// The piece that the player begins with.
    first: AtomicU32,
    run: Mutex<Run>,
}

/// One request that waits, for as long as this lives: when a player goes away, what answers it
/// is dropped halfway.
struct Waits<'a>(&'a AtomicU32);

impl<'a> Waits<'a> {
    fn new(all: &'a AtomicU32) -> Self {
        all.fetch_add(1, Ordering::Relaxed);
        Self(all)
    }
}

impl Drop for Waits<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

/// Where a timeline's pieces come from.
enum Source {
    /// This part of the screen, while the desktop's player plays there.
    Screen(Media, Area),
    /// The video's own file, at this address.
    File(String),
    /// The browser's page, which has to get what is wanted.
    Page(Arc<Browser>),
}

/// What is being recorded, and what the player wants.
#[derive(Default)]
struct Run {
    /// The pieces from `start` up to `next`, which is being made, if `recording`.
    start: u32,
    next: u32,
    recording: bool,
    /// Where the player wants to go on, and since when.
    wanted: Option<(u32, Instant)>,
    /// The last piece it asked for; none before it came to where the video is.
    asked: Option<u32>,
    /// The desktop went on to another video.
    changed: bool,
    playing: bool,
}

/// What the page hears when it asks whether the stream is still there.
#[derive(serde::Serialize, Default)]
struct Still {
    changed: bool,
    playing: bool,
}

impl Run {
    /// The player asked for piece `n`.
    fn want(&mut self, n: u32, there: bool) {
        self.asked = Some(n);
        let near = |w: u32| w.abs_diff(n) <= REACH;
        if there || (self.recording && (self.start..=self.next + REACH).contains(&n)) {
            // It has thought better of going somewhere else.
            self.wanted.take_if(|(w, _)| !near(*w));
            return;
        }
        // Players ask for several pieces in a row at once, in any order.
        let n = self
            .wanted
            .map_or(n, |(w, _)| if near(w) { w.min(n) } else { n });
        self.wanted = Some((n, Instant::now()));
    }

    /// Where to go on recording, if the player has wanted that for so long.
    fn go(&mut self, settled: Duration) -> Option<u32> {
        self.wanted
            .take_if(|(_, since)| since.elapsed() > settled)
            .map(|(n, _)| n)
    }
}

impl Timeline {
    /// The desktop's video, if one plays that one can move in.
    async fn find(area: Area) -> Option<Self> {
        let (media, now) = media::playing().await?;
        let pieces = (now.length / f64::from(PIECE)).ceil();
        if now.length > LONGEST || pieces < FIRST as f64 {
            return None;
        }
        let pieces = pieces as u32;
        Some(Self {
            source: Source::Screen(media, area),
            length: now.length,
            piece: PIECE,
            pieces,
            before: now.position,
            first: AtomicU32::new(0),
            run: Mutex::new(Run {
                playing: true,
                ..Run::default()
            }),
        })
    }

    /// That of the video itself.
    async fn cut(o: &Original) -> Result<Self, String> {
        let length = o.video.length;
        if !(0.5..=LONGEST).contains(&length) {
            return Err(format!("it takes {length} s"));
        }
        let at = o.video.at;
        let source = if o.is_file() {
            let (address, size) = o.file().await?;
            let size = size as f64 / 1e6;
            log::info!(
                "the phone's player gets a file of {length:.0} s, {size:.1} MB, at {at:.0} s"
            );
            Source::File(address)
        } else {
            log::info!("the phone's player gets a page's pieces of {length:.0} s, at {at:.0} s");
            Source::Page(o.browser.clone())
        };
        // What is left at the end may be too short for a picture.
        let pieces = ((length - 0.3) / f64::from(CUT)).ceil().max(1.0) as u32;
        Ok(Self {
            source,
            length,
            piece: CUT,
            pieces,
            before: at,
            first: AtomicU32::new(0),
            run: Mutex::new(Run {
                playing: o.video.repeats,
                ..Run::default()
            }),
        })
    }

    fn list(&self) -> Vec<u8> {
        use std::fmt::Write;
        // The time that pieces may take is more than they last: some are waited for.
        let first = self.first() * self.piece;
        let mut list = format!(
            "#EXTM3U\n#EXT-X-VERSION:6\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n\
             #EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-INDEPENDENT-SEGMENTS\n\
             #EXT-X-START:TIME-OFFSET={first},PRECISE=YES\n"
        );
        for n in 0..self.pieces {
            let mut long = f64::from(self.piece);
            if self.is_cut() && n + 1 == self.pieces {
                long = self.length - f64::from(n * self.piece);
            }
            let _ = write!(list, "#EXTINF:{long:.3},\n{n}.ts\n");
        }
        list.push_str("#EXT-X-ENDLIST\n");
        list.into_bytes()
    }

    /// Whether the player looks at another piece than where the video is, before it began.
    /// Some do that, wherever they are told to start.
    fn is_elsewhere(&self, n: u32) -> bool {
        let first = self.first();
        let there = (first..=first + REACH).contains(&n);
        n < self.pieces && !there && self.run.lock().asked.is_none()
    }

    /// Piece `n` for such a look.
    async fn glance(&self, n: u32) -> std::io::Result<Vec<u8>> {
        match &self.source {
            Source::File(address) => {
                let input = Input::File(address);
                output(original::arguments(&input, n, self.piece, 0, true)).await
            }
            // The desktop's video would have to go there.
            _ => black(self.size(), self.piece, n).await,
        }
    }

    fn first(&self) -> u32 {
        self.first.load(Ordering::Relaxed)
    }

    /// Whether the pieces are made from the video itself.
    fn is_cut(&self) -> bool {
        !matches!(self.source, Source::Screen(..))
    }

    fn is_page(&self) -> bool {
        matches!(self.source, Source::Page(_))
    }

    fn size(&self) -> (u32, u32) {
        match &self.source {
            Source::Screen(_, area) => (area.w, area.h),
            _ => WIDE,
        }
    }

    /// Whether the player may have piece `n`, if it exists. After a jump it gets the first
    /// ones together, to have something in hand: the others come only as fast as they play.
    fn ready(&self, n: u32) -> bool {
        if let Source::Page(browser) = &self.source {
            // The last one before a new beginning may not be whole.
            let end = f64::from((n + 1) * self.piece);
            return browser.cut().is_none_or(|cut| end <= cut);
        }
        if self.is_cut() {
            return true;
        }
        let run = self.run.lock();
        let some = if run.start == 0 { FIRST } else { FIRST - 1 };
        let enough = (run.start + some as u32).min(self.pieces);
        !run.recording || n < run.start || run.next >= enough
    }
}

/// Whether this machine can do it.
pub fn possible() -> bool {
    let paths = std::env::var_os("PATH").unwrap_or_default();
    std::env::split_paths(&paths).any(|p| p.join("ffmpeg").is_file())
}

pub fn router(
    hub: Arc<Hub>,
    browser: Arc<Browser>,
    display: Option<String>,
    sound: Option<String>,
    phone: Option<Arc<Phone>>,
) -> Router {
    sweep();
    let watch = Arc::new(Watch {
        hub,
        browser,
        display,
        sound,
        phone,
        now: Mutex::new(None),
        turn: tokio::sync::Mutex::new(()),
        waiting: AtomicU32::new(0),
    });
    Router::new()
        .route("/watch/detect", post(detect))
        .route("/watch/start", post(start))
        .route("/watch/stay", post(stay))
        .route("/watch/stop", post(stop))
        .route("/watch/note", post(note))
        .route("/watch/{token}/{file}", get(noted))
        .with_state(watch)
}

// The extension's video selection is also used by the player. Never change
// its selection while a stream is running.
async fn detect(State(w): State<Arc<Watch>>) -> axum::Json<bool> {
    if w.now.lock().is_some() {
        return axum::Json(true);
    }
    // A lightbox can cover a video that is still playing (even in another
    // frame). Check before selecting a player or falling back to media keys.
    if w.browser
        .page_query(serde_json::json!({"what": "foregroundImage"}))
        .await
        .is_some_and(|(answer, _)| answer.as_bool() == Some(true))
    {
        return axum::Json(false);
    }
    let playing = match w.browser.video().await {
        Some(v) => v.playing,
        None => w.hub.activity.moving().is_some() && media::playing().await.is_some(),
    };
    axum::Json(playing)
}

/// What streams leave behind when voxl is killed.
fn sweep() {
    let folders = std::fs::read_dir(std::env::temp_dir())
        .into_iter()
        .flatten();
    for f in folders.flatten() {
        let name = f.file_name();
        let owner = name
            .to_str()
            .and_then(|n| n.strip_prefix(FOLDER)?.split('-').next());
        if owner.is_some_and(|pid| !PathBuf::from("/proc").join(pid).exists()) {
            let _ = std::fs::remove_dir_all(f.path());
        }
    }
}

/// Whether a request is for a stream's files, which `file` checks the token of.
pub fn is_file(path: &str) -> bool {
    let mut parts = path.split('/').skip(1);
    parts.next() == Some("watch") && parts.next().is_some_and(is_token) && parts.count() == 1
}

fn is_token(s: &str) -> bool {
    s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// `live` after the token: without a timeline, should the player not get on with it.
async fn start(State(w): State<Arc<Watch>>, body: String) -> Response {
    static COUNT: AtomicU32 = AtomicU32::new(0);
    let (token, how) = body.split_once(' ').unwrap_or((&body, ""));
    let (token, live) = (token.to_string(), how == "live");
    if !is_token(&token) {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let n = COUNT.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("{FOLDER}{}-{n}", std::process::id()));
    let (stop, stopped) = oneshot::channel();
    let before = w.now.lock().as_ref().and_then(|s| s.original.clone());
    if let Some(o) = before.filter(|_| live) {
        // To be recorded, it has to play.
        o.browser.go(Some(o.video.at), true).await;
    }
    // The one before ends with this.
    *w.now.lock() = Some(Stream {
        token: token.clone(),
        dir: dir.clone(),
        asked: Instant::now(),
        timeline: None,
        original: None,
        sent: 0,
        since: Instant::now(),
        first: Vec::new(),
        _stop: stop,
    });
    tokio::spawn(w.run(token, dir, live, stopped));
    StatusCode::NO_CONTENT.into_response()
}

/// The page is still there, though the player is paused and asks for nothing.
async fn stay(State(w): State<Arc<Watch>>, token: String) -> Response {
    if w.dir(&token).is_none() {
        return StatusCode::NOT_FOUND.into_response();
    }
    let recorded = w.timeline(&token).map(|t| {
        let run = t.run.lock();
        Still {
            changed: run.changed,
            playing: run.playing,
        }
    });
    let original = w.original(&token).map(|o| Still {
        changed: false,
        playing: o.video.repeats,
    });
    let still = recorded.or(original);
    axum::Json(still.unwrap_or_default()).into_response()
}

/// After the token: where the player was, for the desktop to go on from there.
async fn stop(State(w): State<Arc<Watch>>, body: String) -> StatusCode {
    let (token, at) = body.split_once(' ').unwrap_or((&body, ""));
    let (timeline, original) = (w.timeline(token), w.original(token));
    if let Some(s) = w.now.lock().as_ref().filter(|s| s.token == token) {
        let (mb, first) = (s.sent as f64 / 1e6, s.first.join(", "));
        log::info!("the phone's player got {mb:.1} MB: {first}");
        if s.sent == 0 {
            // It was put away before anything came: how far that was.
            let said = std::fs::read_to_string(s.dir.join(SAID)).unwrap_or_default();
            let said: String = said.trim().chars().take(400).collect();
            let made = timeline.as_ref().map_or(0, |t| t.run.lock().next);
            let after = s.since.elapsed().as_secs_f32();
            log::info!("nothing had come after {after:.1} s; {made} pieces made; ffmpeg: {said:?}");
        }
    }
    w.end(token);
    let at = at.parse().ok().filter(|t: &f64| t.is_finite() && *t >= 0.0);
    // Never back from where it was before: phones begin at the start.
    if let Some(o) = original {
        let to = at.map_or(o.video.at, |t| t.max(o.video.at));
        o.browser.go(Some(to), o.video.playing).await;
    }
    if let (Some(t), Some(at)) = (timeline, at) {
        let at = at.max(t.before);
        let changed = t.run.lock().changed;
        if let Source::Screen(media, _) = &t.source {
            if !changed && at + 1.0 < t.length {
                media.play_from(at).await;
            }
        }
    }
    StatusCode::NO_CONTENT
}

/// Files of the stream, and a note of when they were asked for and how long that took.
async fn noted(
    State(w): State<Arc<Watch>>,
    Path((token, name)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let since = Instant::now();
    let answer = file(&w, &token, &name, &headers).await;
    let bytes = axum::body::HttpBody::size_hint(answer.body()).lower() as usize;
    let mut now = w.now.lock();
    if let Some(s) = now.as_mut().filter(|s| s.token == token) {
        s.sent += bytes;
        if s.first.len() < FIRST_ONES {
            s.first.push(format!(
                "{name} {} KB {:.1}+{:.1} s",
                bytes / 1000,
                since.duration_since(s.since).as_secs_f32(),
                since.elapsed().as_secs_f32()
            ));
        }
    }
    drop(now);
    answer
}

/// How it went on the phone, for the log.
async fn note(text: String) -> StatusCode {
    let text: String = text.chars().take(200).collect();
    log::info!("the phone's player: {text:?}");
    StatusCode::NO_CONTENT
}

async fn file(w: &Watch, token: &str, name: &str, headers: &HeaderMap) -> Response {
    if name == LIST {
        let Some(list) = w.list(&token).await else {
            return StatusCode::NOT_FOUND.into_response();
        };
        return crate::page::fresh(HLS, &headers, list);
    }
    if let Some(o) = w.original(&token).filter(|o| o.is_list()) {
        // Counts as asking for the stream.
        w.dir(&token);
        return o.answer(name, headers).await.unwrap_or_else(|e| {
            log::warn!("video from the browser, {name}: {e}");
            StatusCode::BAD_GATEWAY.into_response()
        });
    }
    let n = name.strip_suffix(".ts").and_then(|n| n.parse::<u32>().ok());
    let (Some(n), Some(dir)) = (n, w.dir(&token)) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let read = match w.timeline(&token) {
        Some(t) if t.is_elsewhere(n) => t.glance(n).await,
        Some(t) if !w.piece(&token, &t, n, &dir).await => {
            return StatusCode::NOT_FOUND.into_response();
        }
        _ => tokio::fs::read(dir.join(format!("{n}.ts"))).await,
    };
    match read {
        Ok(bytes) => {
            let head = [
                (header::CONTENT_TYPE, "video/mp2t"),
                (header::CACHE_CONTROL, "no-store"),
            ];
            (head, bytes).into_response()
        }
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}

impl Watch {
    /// The stream's folder, if there is one of that name. Counts as asking for it.
    fn dir(&self, token: &str) -> Option<PathBuf> {
        let mut now = self.now.lock();
        let stream = now
            .as_mut()
            .filter(|s| crate::login::same(&s.token, token))?;
        stream.asked = Instant::now();
        Some(stream.dir.clone())
    }

    fn timeline(&self, token: &str) -> Option<Arc<Timeline>> {
        let now = self.now.lock();
        let stream = now.as_ref()?;
        let same = crate::login::same(&stream.token, token);
        stream.timeline.clone().filter(|_| same)
    }

    fn original(&self, token: &str) -> Option<Arc<Original>> {
        let now = self.now.lock();
        let stream = now.as_ref()?;
        let same = crate::login::same(&stream.token, token);
        stream.original.clone().filter(|_| same)
    }

    /// Waits for piece `n`, having it recorded if need be. Whether it is there.
    async fn piece(&self, token: &str, t: &Timeline, n: u32, dir: &std::path::Path) -> bool {
        if n >= t.pieces {
            return false;
        }
        let file = dir.join(format!("{n}.ts"));
        let since = Instant::now();
        t.run.lock().want(n, file.exists());
        while since.elapsed() < PATIENCE {
            if file.exists() && t.ready(n) {
                return true;
            }
            if self.dir(token).is_none() {
                return false;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        false
    }

    fn end(&self, token: &str) {
        let mut now = self.now.lock();
        if now.as_ref().is_some_and(|s| s.token == token) {
            *now = None;
        }
    }

    /// The list of the stream's files, once there are enough.
    async fn list(&self, token: &str) -> Option<Vec<u8>> {
        let since = Instant::now();
        if self.dir(token).is_none() && self.waiting.load(Ordering::Relaxed) >= WAITING {
            return None;
        }
        let _one = Waits::new(&self.waiting);
        loop {
            let dir = self.dir(token);
            let patience = match self.timeline(token) {
                Some(t) if matches!(t.source, Source::File(_)) => BEGIN_FILE,
                _ if dir.is_some() => BEGIN,
                _ => UNKNOWN,
            };
            if let Some(o) = self.original(token).filter(|o| o.is_list()) {
                break o.list().await.ok();
            } else if let (Some(dir), Some(t)) = (&dir, self.timeline(token)) {
                let first = t.first();
                if dir.join(format!("{first}.ts")).exists() && t.ready(first) {
                    break Some(t.list());
                }
            } else if let Some(dir) = dir {
                let list = tokio::fs::read(dir.join(LIST)).await.unwrap_or_default();
                let pieces = list.windows(8).filter(|w| w == b"#EXTINF:").count();
                if pieces >= FIRST {
                    // Going back needs a bar, which iPhones have for live streams only if
                    // their pieces take longer than a second.
                    let list = String::from_utf8_lossy(&list);
                    let longer = list.replace("TARGETDURATION:1\n", "TARGETDURATION:2\n");
                    break Some(longer.into_bytes());
                }
            }
            if since.elapsed() > patience {
                break None;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    fn size(&self) -> (u32, u32) {
        (
            self.hub.width.load(Ordering::Relaxed),
            self.hub.height.load(Ordering::Relaxed),
        )
    }

    async fn run(
        self: Arc<Self>,
        token: String,
        dir: PathBuf,
        live: bool,
        stopped: oneshot::Receiver<()>,
    ) {
        // The one before has put back the desktop's size by then.
        let _turn = self.turn.lock().await;
        let before = self.size();
        self.hub.watching.store(true, Ordering::Relaxed);
        tokio::select! {
            r = self.stream(&dir, &token, live) => if let Err(e) = r {
                log::warn!("video for the phone's player: {e}");
            },
            _ = stopped => {}
        }
        self.end(&token);
        if let Some(p) = &self.phone {
            if self.size() == WIDE && before != WIDE {
                p.enter(&self.hub, before);
            }
        }
        self.hub.watching.store(false, Ordering::Relaxed);
        let _ = tokio::fs::remove_dir_all(&dir).await;
        log::info!("the phone's player is done");
    }

    /// Streams until nobody asks for it any more or the desktop changes its size.
    async fn stream(&self, dir: &std::path::Path, token: &str, live: bool) -> Result<(), String> {
        if !live {
            if let Some(o) = Original::find(&self.browser).await {
                match self.pass_on(dir, token, o).await {
                    Err(e) => log::warn!("the video itself can't be had: {e}"),
                    Ok(()) => return Ok(()),
                }
            }
        }
        let area = self.area().await;
        let size = self.size();
        let timeline = if live {
            None
        } else {
            Timeline::find(area).await
        };
        log::info!(
            "video for the phone's player: {}x{} at {},{} of {}x{}, {}",
            area.w,
            area.h,
            area.x,
            area.y,
            size.0,
            size.1,
            match &timeline {
                Some(t) => format!("all {:.0} s", t.length),
                None => "live".into(),
            }
        );
        create(dir).await?;
        if let Some(t) = timeline {
            return self.follow(dir, token, Some(size), t).await;
        }
        let mut recorder = Recorder::start(dir, self.arguments(area, None))?;
        loop {
            tokio::time::sleep(Duration::from_secs(1)).await;
            if recorder.is_done()? {
                return Err("ffmpeg ended".into());
            }
            if self.is_over(token, Some(size))? {
                return Ok(());
            }
        }
    }

    /// Gives the player the video itself, which the desktop needn't play meanwhile. If that
    /// fails, the player may still get a recorded one.
    async fn pass_on(&self, dir: &std::path::Path, token: &str, o: Original) -> Result<(), String> {
        let v = o.video.clone();
        let timeline = if o.is_list() {
            o.list().await?;
            let (length, at) = (v.length, v.at);
            log::info!("the phone's player gets a playlist of {length:.0} s, at {at:.0} s");
            None
        } else {
            let t = Timeline::cut(&o).await?;
            create(dir).await?;
            Some(t)
        };
        let browser = o.browser.clone();
        browser.go(None, false).await;
        let o = Arc::new(o);
        if let Some(s) = self.now.lock().as_mut().filter(|s| s.token == token) {
            s.original = Some(o.clone());
        }
        if o.is_list() {
            tokio::spawn(o.prepare());
        }
        let Some(t) = timeline else {
            while !self.is_over(token, None)? {
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
            return Ok(());
        };
        let went = self.follow(dir, token, None, t).await;
        if let Err(e) = &went {
            if let Some(s) = self.now.lock().as_mut().filter(|s| s.token == token) {
                if s.sent > 0 {
                    // The player has the list, and will ask for another stream.
                    log::warn!("the video's file: {e}");
                    return Ok(());
                }
                (s.original, s.timeline) = (None, None);
            }
            // To be recorded, it has to play.
            browser.go(Some(v.at), v.playing).await;
            let _ = tokio::fs::remove_dir_all(dir).await;
        }
        went
    }

    /// Makes what the player asks for of a video of known length. If that is recorded, the
    /// desktop has to stay as large as it is.
    async fn follow(
        &self,
        dir: &std::path::Path,
        token: &str,
        size: Option<(u32, u32)>,
        t: Timeline,
    ) -> Result<(), String> {
        let t = Arc::new(t);
        if let Some(s) = self.now.lock().as_mut().filter(|s| s.token == token) {
            s.timeline = Some(t.clone());
        }
        let media = match &t.source {
            Source::Screen(media, _) => Some(media),
            _ => None,
        };
        let (settled, ahead) = match media {
            Some(_) => (SETTLED, AHEAD),
            None => (CUT_SETTLED, CUT_AHEAD),
        };
        let behind = KEEP / t.piece;
        if let Some(media) = media.filter(|_| t.before > 0.5) {
            media.play_from(0.0).await;
        }
        let mut at = 0u32;
        let mut coarse = COARSE;
        let mut in_vain = 0;
        let mut looked = Instant::now();
        loop {
            // What there is from here on is of an earlier time there.
            keep(dir, at.saturating_sub(behind)..at).await;
            let arguments = match &t.source {
                Source::Screen(_, area) => self.arguments(*area, Some(at)),
                Source::File(address) => {
                    original::arguments(&Input::File(address), at, t.piece, coarse, false)
                }
                Source::Page(browser) => {
                    let from = f64::from(at * t.piece);
                    let (address, sound) =
                        browser.pieces(from, from + f64::from(PAGE_AHEAD)).await?;
                    let input = Input::Tracks(&address, sound);
                    original::arguments(&input, at, t.piece, coarse, false)
                }
            };
            let mut recorder = Some(Recorder::start(dir, arguments)?);
            let began = Instant::now();
            {
                let mut run = t.run.lock();
                (run.start, run.next, run.recording) = (at, at, true);
                // Asked for on the way there.
                run.wanted.take_if(|(n, _)| (at..=at + REACH).contains(n));
            }
            at = loop {
                tokio::time::sleep(Duration::from_millis(100)).await;
                let all = match &mut recorder {
                    Some(r) => r.is_done()?,
                    None => false,
                };
                if self.is_over(token, size)? {
                    return Ok(());
                }
                let (to, enough) = {
                    let mut run = t.run.lock();
                    while run.recording && dir.join(format!("{}.ts", run.next)).exists() {
                        run.next += 1;
                    }
                    let asked = run.asked.unwrap_or(0);
                    let ahead = run.next > asked.max(run.start) + ahead / t.piece;
                    // Not in the desktop's next video: the page asks for a stream of that.
                    let to = run.go(settled).filter(|_| !run.changed);
                    (to, run.next >= t.pieces || ahead)
                };
                let there = (t.before / f64::from(t.piece)) as u32;
                let nothing = at == 0 && t.run.lock().next == 0 && t.first() == 0;
                if nothing && there > 0 && t.is_page() && began.elapsed() > BEGINNING {
                    log::warn!("the page doesn't bring the video's beginning");
                    t.first.store(there, Ordering::Relaxed);
                    coarse = COARSE;
                    break there;
                }
                if all && !enough {
                    // A file may be a little shorter than it says.
                    let next = t.run.lock().next;
                    if media.is_some() || next + 2 < t.pieces {
                        let small = std::mem::take(&mut coarse);
                        if small > 0 && next >= at + small {
                            break next;
                        }
                        let cut = match &t.source {
                            Source::Page(browser) => browser.cut(),
                            _ => None,
                        };
                        if let Some(cut) = cut {
                            let whole = (cut / f64::from(t.piece)) as u32;
                            let next = next.min(whole).max(at);
                            in_vain = if next > at { 0 } else { in_vain + 1 };
                            if in_vain < 3 {
                                break next;
                            }
                        }
                        return Err(format!("ffmpeg ended before piece {next}"));
                    }
                    let rest = black(t.size(), t.piece, next).await;
                    let there = dir.join(format!("{next}.ts"));
                    let rest = rest.and_then(|b| std::fs::write(there, b));
                    rest.map_err(|e| e.to_string())?;
                }
                if to.is_some() || (enough && recorder.is_some()) {
                    recorder = None;
                    let done = {
                        let mut run = t.run.lock();
                        run.recording = false;
                        run.next >= t.pieces
                    };
                    match to {
                        Some(n) => {
                            // Nothing new for the connection, if it just goes on.
                            coarse = u32::from(n != t.run.lock().next);
                            break n;
                        }
                        None if !done => {
                            if let Some(media) = media {
                                media.pause().await;
                            }
                        }
                        None => {}
                    }
                }
                if looked.elapsed() > Duration::from_secs(1) {
                    looked = Instant::now();
                    if let Some(media) = media {
                        let now = media.now().await;
                        let mut run = t.run.lock();
                        run.playing = now.as_ref().is_some_and(|n| n.playing);
                        run.changed = now.is_some_and(|n| (n.length - t.length).abs() > 1.0);
                    }
                    let asked = t.run.lock().asked.unwrap_or(0);
                    if let Source::Page(browser) = &t.source {
                        let to = (asked.max(at) * t.piece + PAGE_AHEAD).into();
                        browser.until(to).await;
                    }
                    keep(dir, asked.saturating_sub(behind)..u32::MAX).await;
                }
            };
            log::info!("the phone's player goes on from {} s", at * t.piece);
            if let Some(media) = media {
                // A little before, as recording begins a little later.
                let to = f64::from(at * t.piece) - 0.3;
                media.play_from(to.max(0.0)).await;
            }
        }
    }

    /// Whether nobody wants the stream any more. Fails if the desktop had `size` and hasn't
    /// any longer.
    fn is_over(&self, token: &str, size: Option<(u32, u32)>) -> Result<bool, String> {
        if size.is_some_and(|s| s != self.size()) {
            return Err("the desktop changed its size".into());
        }
        let now = self.now.lock();
        let asked = now.as_ref().filter(|s| s.token == token).map(|s| s.asked);
        Ok(asked.is_none_or(|t| t.elapsed() > IDLE))
    }

    /// The part of the screen to show: where a video plays, or else all of it. For a video
    /// that fills the narrow screen a phone gave the desktop, the desktop gets a wide one.
    async fn area(&self) -> Area {
        let display = self.display.clone();
        let full = tokio::task::spawn_blocking(move || {
            Windows::open(display.as_deref()).is_ok_and(|w| w.fullscreen())
        })
        .await
        .unwrap_or(false);
        let video = self.hub.activity.moving();
        let size = self.size();
        if let Some(p) = &self.phone {
            if full && size.0 < WIDE.0 && self.is_flat(video).await {
                p.enter(&self.hub, WIDE);
                let since = Instant::now();
                while self.size() != WIDE && since.elapsed() < Duration::from_secs(3) {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
                // The program draws itself anew.
                tokio::time::sleep(Duration::from_millis(500)).await;
                let (w, h) = self.size();
                return Area { x: 0, y: 0, w, h };
            }
        }
        let all = Area {
            x: 0,
            y: 0,
            w: size.0,
            h: size.1,
        };
        video.unwrap_or(all).even()
    }

    /// Whether the picture in `area`, or on the whole screen, is wider than it is high,
    /// not counting the bars around it.
    async fn is_flat(&self, area: Option<Area>) -> bool {
        let (tx, rx) = oneshot::channel();
        self.hub.snapshots.lock().push(tx);
        self.hub.wake();
        let Ok(Ok(s)) = tokio::time::timeout(Duration::from_secs(2), rx).await else {
            return true;
        };
        let (w, h) = (s.width as u32, s.height as u32);
        let all = Area { x: 0, y: 0, w, h };
        let area = area.filter(|a| a.x + a.w <= w && a.y + a.h <= h);
        let (w, h) = without_bars(&s.bgrx, s.width, area.unwrap_or(all));
        w > h
    }

    fn arguments(&self, a: Area, at: Option<u32>) -> Vec<String> {
        // Enough for a good picture, little enough for a phone's connection.
        let most = (a.w * a.h * 3 / 1000).clamp(800, 2500);
        let mut args = Vec::new();
        let mut add = |words: &str| args.extend(words.split(' ').map(str::to_string));
        add("-nostdin -hide_banner -loglevel warning");
        add(&format!(
            "-thread_queue_size 256 -f x11grab -draw_mouse 0 -framerate {FPS}"
        ));
        add(&format!(
            "-video_size {}x{} -grab_x {} -grab_y {}",
            a.w, a.h, a.x, a.y
        ));
        let display = self
            .display
            .clone()
            .or_else(|| std::env::var("DISPLAY").ok());
        add(&format!("-i {}", display.as_deref().unwrap_or(":0")));
        if let Some(sound) = &self.sound {
            // Programs show their pictures as late as the sound would be heard, but a device
            // that only passes it on has it sooner: 0.16 s measured with Chrome.
            add("-itsoffset 0.13");
            add("-thread_queue_size 1024 -f pulse -fragment_size 1920 -sample_rate 48000 -channels 2 -i");
            args.push(sound.clone());
        }
        let mut add = |words: &str| args.extend(words.split(' ').map(str::to_string));
        if self.sound.is_some() {
            add("-c:a aac -b:a 96k -af aresample=async=1000");
        }
        // The colors that players assume for all but small videos, and said so.
        add("-vf scale=out_color_matrix=bt709:out_range=tv");
        add("-colorspace bt709 -color_primaries bt709 -color_trc bt709 -color_range tv");
        add("-c:v libx264 -preset veryfast -profile:v high -pix_fmt yuv420p -crf 23");
        add(&format!("-maxrate {most}k -bufsize {}k", most * 2));
        add(&format!(
            "-g {0} -keyint_min {0} -sc_threshold 0",
            FPS * PIECE
        ));
        add(&format!("-f hls -hls_time {PIECE}"));
        match at {
            // Watch has a list of its own.
            Some(n) => add(&format!(
                "-output_ts_offset {} -start_number {n} -hls_list_size 1 -hls_flags temp_file",
                n * PIECE
            )),
            None => add(&format!(
                "-hls_list_size {} -hls_flags delete_segments+independent_segments+omit_endlist+temp_file",
                KEEP / PIECE
            )),
        }
        add(&format!("-hls_segment_filename %d.ts {LIST}"));
        args
    }
}

async fn create(dir: &std::path::Path) -> Result<(), String> {
    let made = tokio::fs::DirBuilder::new().mode(0o700).create(dir).await;
    made.map_err(|e| e.to_string())
}

/// Piece `n` of `piece` seconds each, with nothing in it.
async fn black(size: (u32, u32), piece: u32, n: u32) -> std::io::Result<Vec<u8>> {
    let mut args = format!(
        "-nostdin -loglevel error -f lavfi -i color=black:s={}x{}:r={FPS}",
        size.0, size.1
    );
    args += " -f lavfi -i anullsrc=r=48000:cl=stereo -c:a aac -b:a 96k";
    args += " -c:v libx264 -preset ultrafast -profile:v high -pix_fmt yuv420p";
    args += &format!(" -t {piece} -output_ts_offset {} -f mpegts -", n * piece);
    output(args.split(' ').map(str::to_string).collect()).await
}

/// What ffmpeg makes.
async fn output(args: Vec<String>) -> std::io::Result<Vec<u8>> {
    let out = Command::new("ffmpeg")
        .args(args)
        .env_remove("http_proxy")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .output()
        .await?;
    Ok(out.stdout)
}

/// Ends when dropped.
struct Recorder {
    ffmpeg: tokio::process::Child,
    said: PathBuf,
}

impl Recorder {
    fn start(dir: &std::path::Path, arguments: Vec<String>) -> Result<Self, String> {
        let said = std::fs::File::create(dir.join(SAID)).map_err(|e| e.to_string())?;
        let ffmpeg = Command::new("ffmpeg")
            .args(arguments)
            .env_remove("http_proxy")
            .current_dir(dir)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(said)
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| format!("ffmpeg: {e}"))?;
        Ok(Self {
            ffmpeg,
            said: dir.join(SAID),
        })
    }

    /// Whether it came to the end of what there is.
    fn is_done(&mut self) -> Result<bool, String> {
        if let Some(status) = self.ffmpeg.try_wait().map_err(|e| e.to_string())? {
            if status.success() {
                return Ok(true);
            }
            let said = std::fs::read(&self.said).unwrap_or_default();
            let said = String::from_utf8_lossy(&said);
            let last: Vec<_> = said.lines().rev().take(3).collect();
            return Err(format!("ffmpeg ended, {status}: {}", last.join(" | ")));
        }
        Ok(false)
    }
}

/// Deletes the pieces that are not in `range`.
async fn keep(dir: &std::path::Path, range: std::ops::Range<u32>) {
    let Ok(mut files) = tokio::fs::read_dir(dir).await else {
        return;
    };
    while let Ok(Some(f)) = files.next_entry().await {
        let name = f.file_name();
        let n = name
            .to_str()
            .and_then(|n| n.split_once(".ts")?.0.parse().ok());
        if n.is_some_and(|n: u32| !range.contains(&n)) {
            let _ = tokio::fs::remove_file(f.path()).await;
        }
    }
}

/// The size of what is left of `a` without the rows and columns of a single color around it.
/// `bgrx` has rows of `width` pixels.
fn without_bars(bgrx: &[u8], width: usize, a: Area) -> (u32, u32) {
    let pixel = |x: u32, y: u32| {
        let at = (y as usize * width + x as usize) * 4;
        &bgrx[at..at + 3]
    };
    let one = |mut pixels: Box<dyn Iterator<Item = &[u8]> + '_>| {
        let first = pixels.next();
        pixels.all(|p| Some(p) == first)
    };
    let row = |y: &u32| one(Box::new((a.x..a.x + a.w).map(move |x| pixel(x, *y))));
    let column = |x: &u32| one(Box::new((a.y..a.y + a.h).map(move |y| pixel(*x, y))));
    let left = |bars: usize, all: u32| all.saturating_sub(bars as u32);
    let (rows, columns) = (a.y..a.y + a.h, a.x..a.x + a.w);
    let above = rows.clone().take_while(row).count();
    let below = rows.rev().take_while(row).count();
    let before = columns.clone().take_while(column).count();
    let after = columns.rev().take_while(column).count();
    (left(before + after, a.w), left(above + below, a.h))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn leaves_out_the_bars_around_a_picture() {
        let (w, h) = (20usize, 40usize);
        let mut shot = vec![0u8; w * h * 4];
        for y in 15..25 {
            for x in 2..18 {
                shot[(y * w + x) * 4] = (x + y) as u8;
            }
        }
        let area = |x, y, w, h| Area { x, y, w, h };
        assert_eq!(without_bars(&shot, w, area(0, 0, 20, 40)), (16, 10));
        assert_eq!(without_bars(&shot, w, area(4, 5, 10, 18)), (10, 8));
        assert_eq!(without_bars(&shot, w, area(0, 0, 20, 10)), (0, 0));
    }

    #[test]
    fn lets_in_only_files_of_a_stream() {
        let token = "0123456789abcdef0123456789abcdef";
        assert!(is_file(&format!("/watch/{token}/live.m3u8")));
        assert!(is_file(&format!("/watch/{token}/12.ts")));
        for path in [
            "/watch/start".to_string(),
            format!("/watch/{token}"),
            format!("/watch/{token}/../home"),
            format!("/watch/{token}/a/b"),
            format!("/files/{token}/list"),
            "/watch/0123/live.m3u8".into(),
        ] {
            assert!(!is_file(&path), "{path}");
        }
    }
}
