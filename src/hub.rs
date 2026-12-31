//! Shared state between media producers (video/audio/cursor/clipboard) and websocket clients.

use bytes::Bytes;
use parking_lot::Mutex;
use std::collections::{HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::mpsc;

pub enum Out {
    Link(Box<crate::transport::Link>),
    Repair {
        id: u32,
        tcp: bool,
        requested: Instant,
    },
    Recover(u32),
    InputMark(u32),
    Tcp(&'static str),
    Bin(Bytes),
    Text(String),
}

pub struct Inflight {
    pub id: u32,
    pub sent: Instant,
    pub bytes: usize,
}

/// What a viewer keeps pressed on the desktop.
#[derive(Default)]
pub struct Held {
    pub keys: HashSet<u32>,
    pub buttons: HashSet<u8>,
    /// The left button, pressed for a finger (gesture.rs).
    pub grip: bool,
}

/// A viewer whose connection works but who shows nothing of what it gets, such as a page
/// whose decoder is stuck. The others don't wait for it: it gets only a keyframe now and
/// then, until it confirms one.
#[derive(Default)]
pub struct Stuck {
    /// How often in a row nothing was confirmed in time, and when it last was so.
    times: u32,
    at: Option<Instant>,
    now: bool,
    /// When it last got a keyframe.
    keyed: Option<Instant>,
}

/// It is stuck once nothing was confirmed so often in a row.
const STUCK: u32 = 2;
/// When a viewer that was stuck counts as well again.
const WELL: Duration = Duration::from_secs(20);

pub struct Client {
    pub id: u64,
    pub tx: mpsc::UnboundedSender<Out>,
    pub video: AtomicBool,
    pub audio: AtomicBool,
    /// Asked for the low-data picture: gray, coarser and capped (see video.rs).
    pub eco: AtomicBool,
    pub profile: AtomicU32,
    pub inflight: Mutex<VecDeque<Inflight>>,
    /// Smoothed min RTT (ms), from pings.
    pub min_rtt_ms: AtomicU32,
    /// The round trip lately (ms), an average; 0 = not known yet.
    pub rtt_ms: AtomicU32,
    /// Exponentially-weighted estimate of delivered bytes/sec, from acks.
    pub delivered: Mutex<RateEst>,
    /// Asked for a desktop that fits a phone (phone.rs).
    pub phone: AtomicBool,
    /// When it last said anything; it answers each ping, which are sent twice a second.
    pub heard: Mutex<Instant>,
    pub needs_keyframe: AtomicBool,
    /// Has received a keyframe since (re)starting video.
    pub started: AtomicBool,
    pub delay: Mutex<DelayEst>,
    /// The page it belongs to: one has two connections, one of them for the sound.
    pub page: std::sync::OnceLock<String>,
    /// It is that page's connection for the picture and the input, not the one for sound.
    pub main: AtomicBool,
    /// It was used for that: a page makes some more in doubt, and drops them again.
    pub watched: AtomicBool,
    /// The page has made a new one instead.
    pub replaced: tokio::sync::Notify,
    /// Somebody looks at its page, if only at a video in the phone's player.
    pub here: AtomicBool,
    /// Another device is in use, and only that one gets anything (`Hub::settle`).
    pub waits: AtomicBool,
    /// When it was last clicked, typed or scrolled in, at first when it came.
    pub used: Mutex<Instant>,
    pub held: Mutex<Held>,
    pub stuck: Mutex<Stuck>,
}

/// Send->ack delay tracking: `base` is the (slowly expiring) minimum, the excess over
/// it is queueing somewhere on the path (network buffers or a slow decoder).
pub struct DelayEst {
    pub base_ms: f64,
    pub base_at: Instant,
    pub queue_ms: f64,
    pub ack_total_ms: f64,
    pub ack_count: u32,
}

pub struct RateEst {
    pub window_start: Instant,
    pub bytes: usize,
    pub rate_bps: f64,
}

/// A viewer that said nothing for so long doesn't hold up others.
const AWAY: Duration = Duration::from_secs(3);
/// A viewer that said nothing for so long is gone.
const SILENT: Duration = Duration::from_secs(8);

impl Client {
    pub fn send(&self, m: Out) {
        let _ = self.tx.send(m);
    }

    /// The picture starts, with a keyframe.
    pub fn begin(&self) {
        *self.stuck.lock() = Default::default();
        self.inflight.lock().clear();
        self.started.store(false, Ordering::Relaxed);
        self.needs_keyframe.store(true, Ordering::Relaxed);
    }

    pub fn say_waits(&self) {
        let on = self.waits.load(Ordering::Relaxed);
        self.send(Out::Text(format!("{{\"t\":\"wait\",\"on\":{on}}}")));
    }

    /// Nothing of what it got was confirmed in time: start over with a keyframe.
    pub fn stalled(&self) {
        let mut s = self.stuck.lock();
        s.times += 1;
        s.at = Some(Instant::now());
        s.now = s.times >= STUCK;
        self.inflight.lock().clear();
        self.started.store(false, Ordering::Relaxed);
        self.needs_keyframe.store(!s.now, Ordering::Relaxed);
    }

    /// Whether the others shouldn't wait for it.
    pub fn is_stuck(&self) -> bool {
        self.stuck.lock().now
    }

    /// Sends a stuck viewer a keyframe again, waiting longer each time (4 to 16 s).
    pub fn try_stuck(&self) {
        let mut s = self.stuck.lock();
        let wait = Duration::from_secs(4 << s.times.saturating_sub(STUCK).min(2));
        if s.now && s.at.is_none_or(|t| t.elapsed() >= wait) {
            s.times += 1;
            s.at = Some(Instant::now());
            self.needs_keyframe.store(true, Ordering::Relaxed);
        }
    }

    /// Whether to make a keyframe for it now. All viewers get the same ones, and see the
    /// picture go coarse for a moment if something moves meanwhile. So one that can't keep up
    /// waits longer each time (4 to 64 s) while another keeps up that was used later. A stuck
    /// one asks seldom enough itself.
    pub fn wants_keyframe(&self, all: &[Arc<Client>]) -> bool {
        if !self.needs_keyframe.load(Ordering::Relaxed) {
            return false;
        }
        let s = self.stuck.lock();
        let Some(keyed) = s.keyed.filter(|_| s.times > 0 && !s.now) else {
            return true;
        };
        let wait = Duration::from_secs(4 << (s.times - 1).min(4));
        drop(s);
        keyed.elapsed() >= wait || !self.is_second(all)
    }

    /// Whether another one keeps up that was used later: that one is being looked at, and must
    /// not suffer from this one's connection.
    pub fn is_second(&self, all: &[Arc<Client>]) -> bool {
        all.iter().any(|c| c.keeps_up() && c.used_after(self))
    }

    /// Whether it couldn't keep up lately.
    pub fn lagged(&self) -> bool {
        self.stuck.lock().times > 0
    }

    /// Whether somebody has the whole picture who should not see it go coarse for a moment
    /// because this one needs a keyframe.
    pub fn disturbs(&self, all: &[Arc<Client>]) -> bool {
        all.iter().any(|c| {
            c.keeps_up()
                && !c.needs_keyframe.load(Ordering::Relaxed)
                && (c.used_after(self) || (c.id != self.id && c.page.get() == self.page.get()))
        })
    }

    fn keeps_up(&self) -> bool {
        self.started.load(Ordering::Relaxed) && self.stuck.lock().times == 0
    }

    fn used_after(&self, other: &Client) -> bool {
        self.id != other.id && *self.used.lock() > *other.used.lock()
    }

    /// One was made.
    pub fn keyed(&self) {
        if self.needs_keyframe.swap(false, Ordering::Relaxed) {
            self.stuck.lock().keyed = Some(Instant::now());
        }
    }

    pub fn on_ack(&self, id: u32) {
        {
            let mut s = self.stuck.lock();
            if s.now {
                // It got nothing but keyframes, so it has to begin with one.
                s.now = false;
                s.times = 1;
                s.at = Some(Instant::now());
                self.started.store(false, Ordering::Relaxed);
                self.needs_keyframe.store(true, Ordering::Relaxed);
            } else if s.at.is_some_and(|t| t.elapsed() > WELL) {
                *s = Stuck::default();
            }
        }
        let mut q = self.inflight.lock();
        let mut acked = 0;
        let mut sample = None;
        while let Some(f) = q.front() {
            if wrapping_le(f.id, id) {
                acked += f.bytes;
                if f.id == id {
                    sample = Some(f.sent.elapsed().as_secs_f64() * 1000.0);
                }
                q.pop_front();
            } else {
                break;
            }
        }
        drop(q);
        if let Some(ms) = sample {
            let mut e = self.delay.lock();
            if ms < e.base_ms || e.base_at.elapsed().as_secs() >= 10 {
                e.base_ms = ms;
                e.base_at = Instant::now();
            }
            e.ack_total_ms += ms;
            e.ack_count += 1;
            let qd = ms - e.base_ms;
            e.queue_ms = e.queue_ms * 0.7 + qd * 0.3;
        }
        let mut d = self.delivered.lock();
        d.bytes += acked;
        let el = d.window_start.elapsed().as_secs_f64();
        if el >= 0.5 {
            let r = d.bytes as f64 * 8.0 / el;
            d.rate_bps = if d.rate_bps == 0.0 {
                r
            } else {
                d.rate_bps * 0.6 + r * 0.4
            };
            d.bytes = 0;
            d.window_start = Instant::now();
        }
    }

    /// Whether someone has the picture in front of them. A phone that was put away may
    /// just fall silent, its connection staying open.
    pub fn looking(&self) -> bool {
        self.video.load(Ordering::Relaxed) && self.heard.lock().elapsed() < SILENT
    }

    /// Frames in flight and age of the oldest unacknowledged one.
    pub fn backlog(&self) -> (usize, u128) {
        let q = self.inflight.lock();
        (
            q.len(),
            q.front().map(|f| f.sent.elapsed().as_millis()).unwrap_or(0),
        )
    }
}

/// A non-blocking, close-on-exec pipe for waking a thread that polls file descriptors
/// (`pipe2` with those flags, which macOS lacks).
#[cfg(unix)]
pub fn wake_pipe() -> nix::Result<(std::os::fd::OwnedFd, std::os::fd::OwnedFd)> {
    use nix::fcntl::{fcntl, FcntlArg, FdFlag, OFlag};
    let (r, w) = nix::unistd::pipe()?;
    for fd in [&r, &w] {
        fcntl(fd, FcntlArg::F_SETFL(OFlag::O_NONBLOCK))?;
        fcntl(fd, FcntlArg::F_SETFD(FdFlag::FD_CLOEXEC))?;
    }
    Ok((r, w))
}

/// Something `wait_any` can wait for: a file descriptor on Unix, a handle on Windows.
#[cfg(unix)]
pub type Waitable<'a> = std::os::fd::BorrowedFd<'a>;
#[cfg(windows)]
pub type Waitable<'a> = std::os::windows::io::BorrowedHandle<'a>;

/// Wakes a thread blocked in `wait_any`: a pipe on Unix, an event on Windows.
pub struct Wake {
    #[cfg(unix)]
    r: std::os::fd::OwnedFd,
    #[cfg(unix)]
    w: std::os::fd::OwnedFd,
    #[cfg(windows)]
    event: std::os::windows::io::OwnedHandle,
}

impl Wake {
    #[cfg(unix)]
    pub fn new() -> std::io::Result<Self> {
        let (r, w) = wake_pipe()?;
        Ok(Wake { r, w })
    }

    #[cfg(windows)]
    pub fn new() -> std::io::Result<Self> {
        use std::os::windows::io::FromRawHandle;
        // Manual reset: signalled until drained, however many wakes came in between.
        let h = unsafe { windows::Win32::System::Threading::CreateEventW(None, true, false, None) }
            .map_err(std::io::Error::other)?;
        Ok(Wake {
            event: unsafe { std::os::windows::io::OwnedHandle::from_raw_handle(h.0) },
        })
    }

    pub fn signal(&self) {
        #[cfg(unix)]
        let _ = nix::unistd::write(&self.w, &[1u8]);
        #[cfg(windows)]
        unsafe {
            use std::os::windows::io::AsRawHandle;
            let _ = windows::Win32::System::Threading::SetEvent(
                windows::Win32::Foundation::HANDLE(self.event.as_raw_handle()),
            );
        }
    }

    pub fn drain(&self) {
        #[cfg(unix)]
        {
            let mut buf = [0u8; 64];
            while matches!(nix::unistd::read(&self.r, &mut buf), Ok(n) if n > 0) {}
        }
        #[cfg(windows)]
        unsafe {
            use std::os::windows::io::AsRawHandle;
            let _ = windows::Win32::System::Threading::ResetEvent(
                windows::Win32::Foundation::HANDLE(self.event.as_raw_handle()),
            );
        }
    }

    pub fn waitable(&self) -> Waitable<'_> {
        #[cfg(unix)]
        return std::os::fd::AsFd::as_fd(&self.r);
        #[cfg(windows)]
        return std::os::windows::io::AsHandle::as_handle(&self.event);
    }
}

/// Blocks until one of `w` is ready or `timeout_ms` passes (negative: no timeout).
pub fn wait_any(w: &[Waitable], timeout_ms: i32) {
    #[cfg(unix)]
    {
        use nix::poll::{poll, PollFd, PollFlags, PollTimeout};
        let mut p: Vec<PollFd> = w
            .iter()
            .map(|&fd| PollFd::new(fd, PollFlags::POLLIN))
            .collect();
        let _ = poll(
            &mut p,
            PollTimeout::try_from(timeout_ms).unwrap_or(PollTimeout::NONE),
        );
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::Foundation::HANDLE;
        let hs: Vec<HANDLE> = w.iter().map(|h| HANDLE(h.as_raw_handle())).collect();
        let ms = if timeout_ms < 0 {
            windows::Win32::System::Threading::INFINITE
        } else {
            timeout_ms as u32
        };
        unsafe { windows::Win32::System::Threading::WaitForMultipleObjects(&hs, false, ms) };
    }
}

fn wrapping_le(a: u32, b: u32) -> bool {
    b.wrapping_sub(a) < 0x8000_0000
}

#[derive(Default)]
pub struct Stats {
    pub captured: AtomicU64,
    pub encoded: AtomicU64,
    pub bytes: AtomicU64,
    pub encode_us: AtomicU64,
    pub grab_us: AtomicU64,
    pub convert_us: AtomicU64,
    pub flow_blocked: AtomicU64,
    pub paintovers: AtomicU64,
    pub keyframes: AtomicU64,
    pub refines: AtomicU64,
    pub damage_wait_us: AtomicU64,
    pub send_lat_us: AtomicU64,
}

pub struct Hub {
    #[cfg(target_os = "macos")]
    pub display_req: Mutex<Option<crate::mac::DisplayRequest>>,
    /// Connections older than this may no longer inject input after a display switch.
    #[cfg(target_os = "macos")]
    pub input_floor: AtomicU64,
    pub clients: Mutex<Vec<Arc<Client>>>,
    pub next_id: AtomicU64,
    pub stats: Stats,
    pub width: AtomicU32,
    pub height: AtomicU32,
    /// Encoded stripes as (y, height).
    pub stripes: Mutex<Vec<(u32, u32)>>,
    /// Adaptive bitrate cap applied by the encoder (kbit/s).
    pub target_kbps: AtomicU32,
    pub workspace_fps: AtomicU32,
    /// Last cursor message, replayed to new clients.
    pub cursor: Mutex<Option<Bytes>>,
    /// Wakes the capture thread (acks, joins, keyframe requests).
    pub waker: Wake,
    /// Someone pressed a key or a button since the capture thread last looked.
    pub touched: AtomicBool,
    pub input: Mutex<Option<std::sync::mpsc::Sender<crate::input::InputEvent>>>,
    pub last_clipboard: Mutex<Option<String>>,
    /// Files and folders on the desktop's clipboard: what /files/clip-download may send.
    pub clip_files: Mutex<Vec<std::path::PathBuf>>,
    /// The stream is in the low-data mode now.
    pub gray: AtomicBool,
    /// Settings viewers can change, and whether the video thread has yet to apply them.
    pub tuning: std::sync::OnceLock<crate::tuning::Tuning>,
    pub retune: AtomicBool,
    /// Desktop size a client asked for (dynamic resolution), applied by the video thread.
    pub resize_req: Mutex<Option<(u32, u32)>>,
    /// Largest desktop size (Some when dynamic resolution is on).
    pub resize_max: Mutex<Option<(u32, u32)>>,
    /// Server settings sent in every `hello` besides the geometry (audio, files, ...).
    pub hello_extra: Mutex<serde_json::Map<String, serde_json::Value>>,
    /// Screenshot requests, answered by the capture thread with the current screen.
    pub snapshots: Mutex<Vec<tokio::sync::oneshot::Sender<Arc<crate::record::Snapshot>>>>,
    /// When each part of the screen last changed (`/wait`).
    pub activity: crate::wait::Activity,
    /// A phone shows a video of the desktop in its own player (watch.rs).
    pub watching: AtomicBool,
}

impl Hub {
    pub fn new() -> Arc<Self> {
        Arc::new(Hub {
            #[cfg(target_os = "macos")]
            display_req: Mutex::new(None),
            #[cfg(target_os = "macos")]
            input_floor: AtomicU64::new(0),
            clients: Mutex::new(Vec::new()),
            next_id: AtomicU64::new(1),
            stats: Stats::default(),
            width: AtomicU32::new(0),
            height: AtomicU32::new(0),
            target_kbps: AtomicU32::new(0),
            workspace_fps: AtomicU32::new(0),
            stripes: Mutex::new(Vec::new()),
            cursor: Mutex::new(None),
            waker: Wake::new().expect("wake"),
            touched: AtomicBool::new(false),
            input: Mutex::new(None),
            last_clipboard: Mutex::new(None),
            clip_files: Mutex::new(Vec::new()),
            gray: AtomicBool::new(false),
            tuning: Default::default(),
            retune: AtomicBool::new(false),
            resize_req: Mutex::new(None),
            resize_max: Mutex::new(None),
            hello_extra: Mutex::new(serde_json::Map::new()),
            snapshots: Mutex::new(Vec::new()),
            activity: Default::default(),
            watching: AtomicBool::new(false),
        })
    }

    pub fn wake(&self) {
        self.waker.signal();
    }

    pub fn drain_wake(&self) {
        self.waker.drain();
    }

    pub fn add_client(&self, tx: mpsc::UnboundedSender<Out>) -> Arc<Client> {
        let c = Arc::new(Client {
            id: self.next_id.fetch_add(1, Ordering::Relaxed),
            tx,
            video: AtomicBool::new(false),
            eco: AtomicBool::new(false),
            profile: AtomicU32::new(0),
            audio: AtomicBool::new(false),
            inflight: Mutex::new(VecDeque::new()),
            min_rtt_ms: AtomicU32::new(0),
            rtt_ms: AtomicU32::new(0),
            delivered: Mutex::new(RateEst {
                window_start: Instant::now(),
                bytes: 0,
                rate_bps: 0.0,
            }),
            phone: AtomicBool::new(false),
            heard: Mutex::new(Instant::now()),
            needs_keyframe: AtomicBool::new(true),
            started: AtomicBool::new(false),
            delay: Mutex::new(DelayEst {
                base_ms: f64::MAX,
                base_at: Instant::now(),
                queue_ms: 0.0,
                ack_total_ms: 0.0,
                ack_count: 0,
            }),
            page: Default::default(),
            main: AtomicBool::new(false),
            watched: AtomicBool::new(false),
            here: AtomicBool::new(false),
            waits: AtomicBool::new(false),
            replaced: Default::default(),
            used: Mutex::new(Instant::now()),
            held: Default::default(),
            stuck: Default::default(),
        });
        self.clients.lock().push(c.clone());
        c
    }

    pub fn remove_client(&self, id: u64) {
        let mut clients = self.clients.lock();
        clients.retain(|c| c.id != id);
        drop(clients);
        self.wake();
    }

    pub fn is_here(&self, id: u64) -> bool {
        self.clients.lock().iter().any(|c| c.id == id)
    }

    /// Who gets the sound. With the desktop open twice, on a computer and a phone or in two
    /// windows, both would play it, one a moment after the other: so only the page that was
    /// used last does, for as long as it is there.
    pub fn listener(&self) -> Option<u64> {
        let clients = self.clients.lock();
        clients
            .iter()
            .filter_map(|c| {
                if !c.audio.load(Ordering::Relaxed) {
                    return None;
                }
                // Audio may reconnect after a handover. Consult the current main socket
                // every time, including when the previous main is still closing. One made in
                // doubt isn't that yet: a page drops most of them again.
                let page = match c.page.get() {
                    Some(name) => {
                        let mut mains = clients.iter().rev().filter(|p| {
                            p.main.load(Ordering::Relaxed) && p.page.get() == Some(name)
                        });
                        let newest = mains.clone().next()?;
                        mains
                            .find(|p| p.watched.load(Ordering::Relaxed))
                            .unwrap_or(newest)
                    }
                    None => c,
                };
                if page.waits.load(Ordering::Relaxed)
                    || (c.main.load(Ordering::Relaxed) && c.id != page.id)
                {
                    return None;
                }
                let there = page.heard.lock().elapsed() < SILENT;
                let used = *page.used.lock();
                Some((there, used, c.id))
            })
            .max()
            .map(|(_, _, id)| id)
    }

    /// The page's earlier connection, should it still be here, is dead: nothing waits for it.
    pub fn replace(&self, c: &Client) {
        let Some(page) = c.page.get() else { return };
        for old in self.clients.lock().iter() {
            let main = old.id < c.id && old.main.load(Ordering::Relaxed);
            if main && old.page.get() == Some(page) {
                old.video.store(false, Ordering::Relaxed);
                old.here.store(false, Ordering::Relaxed);
                old.replaced.notify_one();
            }
        }
    }

    /// With the setting "only the device in use", the page used last has picture and sound, of
    /// those that are looked at. The others are told to wait.
    pub fn settle(&self) {
        self.take_turns(self.tuning.get().is_some_and(|t| t.values().one == 1));
    }

    fn take_turns(&self, on: bool) {
        let clients = self.clients.lock();
        let first = clients
            .iter()
            .filter(|c| on && c.here.load(Ordering::Relaxed))
            .max_by_key(|c| *c.used.lock())
            .and_then(|c| c.page.get());
        for c in clients.iter() {
            let Some(page) = c.page.get() else { continue };
            let waits = first.is_some_and(|f| f != page);
            if c.waits.swap(waits, Ordering::Relaxed) == waits || !c.main.load(Ordering::Relaxed) {
                continue;
            }
            c.begin();
            c.say_waits();
            if let (false, Some(cursor)) = (waits, self.cursor.lock().clone()) {
                c.send(Out::Bin(cursor));
            }
        }
        drop(clients);
        self.wake();
    }

    /// Those who are watching. One that fell silent, such as a computer gone to sleep, is
    /// left out while there are others, who would have to wait for it; should it wake up, it
    /// starts over with a keyframe.
    pub fn video_clients(&self) -> Vec<Arc<Client>> {
        let clients = self.clients.lock();
        let on = clients
            .iter()
            .filter(|c| c.video.load(Ordering::Relaxed) && !c.waits.load(Ordering::Relaxed));
        let (away, here): (Vec<_>, Vec<_>) = on
            .cloned()
            .partition(|c| c.main.load(Ordering::Relaxed) && c.heard.lock().elapsed() > AWAY);
        if here.is_empty() {
            return away;
        }
        for c in away {
            c.inflight.lock().clear();
            c.started.store(false, Ordering::Relaxed);
            c.needs_keyframe.store(true, Ordering::Relaxed);
        }
        here
    }

    /// The `hello` message: current geometry plus the server's settings.
    pub fn hello(&self) -> String {
        let mut m = self.hello_extra.lock().clone();
        m.insert("t".into(), "hello".into());
        m.insert("w".into(), self.width.load(Ordering::Relaxed).into());
        m.insert("h".into(), self.height.load(Ordering::Relaxed).into());
        if let Some(t) = self.tuning.get() {
            m.insert("tuning".into(), t.describe());
        }
        m.insert("stripes".into(), serde_json::json!(*self.stripes.lock()));
        serde_json::Value::Object(m).to_string()
    }

    /// After the stream restarts (new size): every client needs the new geometry and
    /// a keyframe, and acks for the old stream's frames no longer apply.
    pub fn restart_clients(&self) {
        let hello = self.hello();
        for c in self.clients.lock().iter() {
            c.inflight.lock().clear();
            c.started.store(false, Ordering::Relaxed);
            c.needs_keyframe.store(true, Ordering::Relaxed);
            c.send(Out::Text(hello.clone()));
        }
    }

    /// Also remembers it, for those who come or go on later.
    pub fn show_cursor(&self, cursor: Bytes) {
        *self.cursor.lock() = Some(cursor.clone());
        for c in self.clients.lock().iter() {
            if !c.waits.load(Ordering::Relaxed) {
                c.send(Out::Bin(cursor.clone()));
            }
        }
    }

    pub fn broadcast(&self, m: impl Fn() -> Out) {
        for c in self.clients.lock().iter() {
            c.send(m());
        }
    }

    /// Share the admission lock with input senders, so the barrier cannot overtake input.
    #[cfg(target_os = "macos")]
    pub fn pause_display_input(&self, id: u32, client: u64) -> Option<crate::mac::DisplayRequest> {
        let mut input = self.input.lock();
        if client < self.input_floor.load(Ordering::Relaxed) {
            return None;
        }
        let sender = input.take()?;
        let (done, ready) = std::sync::mpsc::channel();
        if sender
            .send(crate::input::InputEvent::DisplayBarrier(done))
            .is_err()
        {
            *input = Some(sender);
            return None;
        }
        self.input_floor
            .store(self.next_id.load(Ordering::Relaxed), Ordering::Relaxed);
        // Retire their subscriptions too: an old client ignoring close must not
        // stall flow control for the replacement connections.
        for client in self.clients.lock().drain(..) {
            client.send(Out::Text("{\"t\":\"close\"}".into()));
        }
        Some(crate::mac::DisplayRequest { id, sender, ready })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_viewer_that_confirms_nothing_is_not_waited_for() {
        let hub = Hub::new();
        let c = hub.add_client(mpsc::unbounded_channel().0);
        let wants = || c.needs_keyframe.swap(false, Ordering::Relaxed);
        // Once may be the network: it starts over right away.
        c.stalled();
        assert!(!c.is_stuck() && wants());
        c.stalled();
        assert!(c.is_stuck() && !wants());
        c.try_stuck();
        assert!(!wants(), "asked again too early");
        c.stuck.lock().at = Instant::now().checked_sub(Duration::from_secs(5));
        c.try_stuck();
        assert!(c.is_stuck() && wants());
        c.started.store(true, Ordering::Relaxed);
        c.on_ack(1);
        assert!(!c.is_stuck() && wants());
        assert!(!c.started.load(Ordering::Relaxed));
        // Soon after, once is enough; later it isn't any more.
        c.stalled();
        assert!(c.is_stuck());
        c.on_ack(2);
        c.stuck.lock().at = Instant::now().checked_sub(WELL * 2);
        c.on_ack(3);
        c.stalled();
        assert!(!c.is_stuck());
    }

    #[test]
    fn only_the_device_in_use_gets_the_picture() {
        let hub = Hub::new();
        let [computer, computer_sound] = page(&hub, "computer");
        let [phone, phone_sound] = page(&hub, "phone");
        for c in [&computer, &phone] {
            c.main.store(true, Ordering::Relaxed);
            c.video.store(true, Ordering::Relaxed);
            c.here.store(true, Ordering::Relaxed);
        }
        let watching = || hub.video_clients().iter().map(|c| c.id).collect::<Vec<_>>();
        hub.take_turns(false);
        assert_eq!(watching(), [computer.id, phone.id]);
        hub.take_turns(true);
        assert_eq!(watching(), [phone.id]);
        assert_eq!(hub.listener(), Some(phone_sound.id));
        *computer.used.lock() = Instant::now();
        computer.needs_keyframe.store(false, Ordering::Relaxed);
        hub.take_turns(true);
        assert_eq!(watching(), [computer.id]);
        assert_eq!(hub.listener(), Some(computer_sound.id));
        assert!(computer.needs_keyframe.load(Ordering::Relaxed));
        // Its page was put away: the other one goes on.
        computer.video.store(false, Ordering::Relaxed);
        computer.here.store(false, Ordering::Relaxed);
        hub.take_turns(true);
        assert_eq!(watching(), [phone.id]);
        // With nobody there, nobody waits.
        phone.here.store(false, Ordering::Relaxed);
        hub.take_turns(true);
        assert!(!phone.waits.load(Ordering::Relaxed));
        assert!(!computer.waits.load(Ordering::Relaxed));
    }

    #[test]
    fn one_that_cannot_keep_up_waits_for_its_keyframe_while_another_is_used() {
        let hub = Hub::new();
        let [phone, computer] = [(); 2].map(|()| hub.add_client(mpsc::unbounded_channel().0));
        let all = [phone.clone(), computer.clone()];
        computer.started.store(true, Ordering::Relaxed);
        *computer.used.lock() = Instant::now() + Duration::from_secs(1);
        phone.needs_keyframe.store(true, Ordering::Relaxed);
        assert!(phone.wants_keyframe(&all), "the first one comes at once");
        phone.keyed();
        assert!(!phone.wants_keyframe(&all));
        phone.stalled();
        assert!(!phone.wants_keyframe(&all), "it just had one");
        let ago = |s| Instant::now().checked_sub(Duration::from_secs(s));
        phone.stuck.lock().keyed = ago(5);
        assert!(phone.wants_keyframe(&all));
        phone.stuck.lock().times = 2;
        assert!(!phone.wants_keyframe(&all), "longer each time");
        // The one used last never waits, nor does one that is alone.
        *phone.used.lock() = Instant::now() + Duration::from_secs(2);
        assert!(phone.wants_keyframe(&all));
        *phone.used.lock() = Instant::now();
        assert!(phone.wants_keyframe(&all[..1]));
    }

    /// A page with both its connections; answers them.
    fn page(hub: &Hub, name: &str) -> [Arc<Client>; 2] {
        [false, true].map(|sound| {
            let c = hub.add_client(mpsc::unbounded_channel().0);
            c.page.set(name.into()).unwrap();
            c.main.store(!sound, Ordering::Relaxed);
            c.audio.store(sound, Ordering::Relaxed);
            c
        })
    }

    #[test]
    fn late_sound_follows_its_main_socket() {
        let hub = Hub::new();
        let [a, old] = page(&hub, "a");
        let [b, other] = page(&hub, "b");
        for c in [&a, &b] {
            c.here.store(true, Ordering::Relaxed);
        }
        hub.take_turns(true);
        hub.remove_client(old.id);
        other.audio.store(false, Ordering::Relaxed);
        let late = hub.add_client(mpsc::unbounded_channel().0);
        late.page.set("a".into()).unwrap();
        late.audio.store(true, Ordering::Relaxed);
        assert_eq!(hub.listener(), None);
        hub.take_turns(false);
        assert_eq!(hub.listener(), Some(late.id));
        hub.remove_client(a.id);
        assert_eq!(hub.listener(), None);
    }

    #[test]
    fn a_connection_made_in_doubt_leaves_the_sound_alone() {
        let hub = Hub::new();
        let [phone, _phone_sound] = page(&hub, "phone");
        let [computer, computer_sound] = page(&hub, "computer");
        for c in [&phone, &computer] {
            c.watched.store(true, Ordering::Relaxed);
        }
        assert_eq!(hub.listener(), Some(computer_sound.id));
        let spare = hub.add_client(mpsc::unbounded_channel().0);
        spare.page.set("computer".into()).unwrap();
        spare.main.store(true, Ordering::Relaxed);
        *spare.used.lock() = *phone.used.lock() - Duration::from_secs(9);
        // Neither to the other page, nor away with the sound on the main connection.
        assert_eq!(hub.listener(), Some(computer_sound.id));
        hub.remove_client(computer_sound.id);
        computer.audio.store(true, Ordering::Relaxed);
        assert_eq!(hub.listener(), Some(computer.id));
        // It takes over.
        spare.watched.store(true, Ordering::Relaxed);
        spare.audio.store(true, Ordering::Relaxed);
        *spare.used.lock() = Instant::now();
        assert_eq!(hub.listener(), Some(spare.id));
    }

    #[test]
    fn only_the_page_used_last_gets_the_sound() {
        let hub = Hub::new();
        assert_eq!(hub.listener(), None);
        let [computer, computer_sound] = page(&hub, "computer");
        assert_eq!(hub.listener(), Some(computer_sound.id));
        let [phone, phone_sound] = page(&hub, "phone");
        assert_eq!(hub.listener(), Some(phone_sound.id));
        *computer.used.lock() = Instant::now();
        assert_eq!(hub.listener(), Some(computer_sound.id));
        *phone.used.lock() = Instant::now();
        assert_eq!(hub.listener(), Some(phone_sound.id));
        // Put away, its connection still open.
        let long_ago = Instant::now().checked_sub(SILENT * 2).unwrap();
        *phone.heard.lock() = long_ago;
        assert_eq!(hub.listener(), Some(computer_sound.id));
        *phone.heard.lock() = Instant::now();
        hub.remove_client(phone_sound.id);
        assert_eq!(hub.listener(), Some(computer_sound.id));
    }

    #[tokio::test]
    async fn a_page_that_connects_again_replaces_its_old_connection() {
        let hub = Hub::new();
        let watching = |name| {
            let [main, sound] = page(&hub, name);
            main.main.store(true, Ordering::Relaxed);
            main.video.store(true, Ordering::Relaxed);
            (main, sound)
        };
        let ended = |c: &Client| {
            use futures_util::FutureExt;
            c.replaced.notified().now_or_never().is_some()
        };
        let (other, _) = watching("computer");
        let (old, old_sound) = watching("phone");
        let (new, _) = watching("phone");
        hub.replace(&new);
        assert!(ended(&old));
        assert!(!ended(&old_sound) && !ended(&new) && !ended(&other));
        let ids: Vec<_> = hub.video_clients().iter().map(|c| c.id).collect();
        assert_eq!(ids, [other.id, new.id]);
        // The old one's last words must not end the new one.
        hub.replace(&old);
        assert!(!ended(&new));
    }

    #[test]
    fn a_silent_viewer_does_not_hold_up_the_others() {
        let hub = Hub::new();
        let [computer, phone] = ["computer", "phone"].map(|name| {
            let [main, _] = page(&hub, name);
            main.main.store(true, Ordering::Relaxed);
            main.video.store(true, Ordering::Relaxed);
            main.needs_keyframe.store(false, Ordering::Relaxed);
            main
        });
        let ids = || hub.video_clients().iter().map(|c| c.id).collect::<Vec<_>>();
        assert_eq!(ids(), [computer.id, phone.id]);
        *computer.heard.lock() = Instant::now().checked_sub(AWAY * 2).unwrap();
        assert_eq!(ids(), [phone.id]);
        *computer.heard.lock() = Instant::now();
        assert_eq!(ids(), [computer.id, phone.id]);
        assert!(computer.needs_keyframe.load(Ordering::Relaxed));
        assert!(!phone.needs_keyframe.load(Ordering::Relaxed));
        // Alone, it goes on being asked.
        hub.remove_client(phone.id);
        *computer.heard.lock() = Instant::now().checked_sub(AWAY * 2).unwrap();
        assert_eq!(ids(), [computer.id]);
    }
}
