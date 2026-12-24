//! Microphone: Opus packets (or raw PCM) from a browser -> a FIFO that PulseAudio reads
//! as the VM's microphone (module-pipe-source), or on macOS and Windows an audio
//! output device that loops back to an input (see `mac::mic`, `win::mic`). One client
//! holds the microphone at a time; a client that turns its microphone on takes it over.
//!
//! A writer thread feeds the FIFO a 20 ms frame on its own clock: the user's audio
//! when there is some, silence otherwise, so apps recording the microphone never
//! stall. A pipe source plays whatever arrives, so this clock (not PulseAudio's timer,
//! which runs slow at low latency on some VMs) sets the pace. Audio waits in a jitter
//! queue, as connections deliver unevenly. When it runs dry it holds back more from then
//! on, by as long as it was dry, and slowly less again. What is queued beyond that, after
//! a stall or as clocks drift, is made up for by leaving out silence.

use crate::hub::{Hub, Out};
use bytes::Bytes;
use parking_lot::Mutex;
use std::collections::VecDeque;
use std::ffi::{c_int, c_void};
use std::sync::mpsc;
use std::sync::Arc;
use std::time::Instant;

pub enum MicMsg {
    Start(u64),
    Opus(u64, Bytes),
    Pcm(u64, Bytes),
    Stop(u64),
}

// On Windows, build.rs links the static Opus from vcpkg (a #[link] would ask for a DLL).
#[cfg_attr(not(windows), link(name = "opus"))]
extern "C" {
    fn opus_decoder_create(fs: i32, channels: c_int, error: *mut c_int) -> *mut c_void;
    fn opus_decode(
        st: *mut c_void,
        data: *const u8,
        len: i32,
        pcm: *mut i16,
        frame_size: c_int,
        decode_fec: c_int,
    ) -> c_int;
}

pub const RATE: i32 = 48000;
/// 20 ms, the pace at which the sink takes audio.
pub const FRAME: usize = 960;
/// Start playing once 160 ms is buffered; up to a second on connections that need it.
const PREFILL: usize = 8 * FRAME;
const MAX_PREFILL: usize = 50 * FRAME;
/// How much more than that may wait, at most, even if there is no silence to leave out.
const SLACK: usize = 50 * FRAME;
/// Held back on top of how long it was dry, in frames: the next stall may be longer.
const MARGIN: usize = 4;
/// After this many frames without running dry (10 s), one frame less is held back.
const CALM: usize = 500;
/// Samples below this are as good as silence.
const QUIET: u16 = 250;

pub struct Queue {
    samples: VecDeque<i16>,
    playing: bool,
    dropped: usize,
    /// Times the jitter queue ran dry mid-stream (each one is an audible gap).
    underruns: usize,
    prefill: usize,
    /// Frames played since it last ran dry, or silent ones since then.
    calm: usize,
    dry: usize,
}

impl Default for Queue {
    fn default() -> Self {
        Queue {
            samples: VecDeque::new(),
            playing: false,
            dropped: 0,
            underruns: 0,
            prefill: PREFILL,
            calm: 0,
            dry: 0,
        }
    }
}

impl Queue {
    fn push(&mut self, samples: &[i16]) {
        if self.dry > 0 {
            self.prefill = (self.prefill + (self.dry + MARGIN) * FRAME).min(MAX_PREFILL);
            self.dry = 0;
        }
        self.samples.extend(samples);
        if self.samples.len() > self.prefill + SLACK {
            // All at once: one skip is heard less than one in every packet.
            let over = self.samples.len() - self.prefill;
            self.samples.drain(..over);
            self.dropped += over;
        }
    }
}

/// The next 20 ms to play: queued audio once the jitter buffer has filled, else silence.
pub fn next_frame(queue: &Mutex<Queue>, frame: &mut [i16]) {
    let mut q = queue.lock();
    if !q.playing && q.samples.len() >= q.prefill {
        q.playing = true;
    }
    frame.fill(0);
    if q.playing {
        let excess = q.samples.len().saturating_sub(q.prefill + FRAME) / FRAME;
        for _ in 0..excess {
            let quiet = |s: &i16| s.unsigned_abs() < QUIET;
            // Two frames, so that the pauses between words stay.
            if !q.samples.iter().take(2 * FRAME).all(quiet) {
                break;
            }
            q.samples.drain(..FRAME);
        }
        let n = q.samples.len().min(frame.len());
        for (d, s) in frame.iter_mut().zip(q.samples.drain(..n)) {
            *d = s;
        }
        if n < frame.len() {
            q.playing = false; // ran dry: refill the jitter buffer first
            q.underruns += 1;
            q.calm = 0;
            q.dry = 1;
        } else {
            q.calm += 1;
            if q.calm % CALM == 0 {
                q.prefill = (q.prefill - FRAME).max(PREFILL);
            }
        }
    } else if q.dry > 0 {
        q.dry += 1;
    }
}

/// Opens the FIFO without blocking (fails until PulseAudio has it open for reading)
/// and shrinks its buffer, so audio that piles up while nobody records is at most
/// ~40 ms stale when someone starts.
#[cfg(target_os = "linux")]
fn open_fifo(path: &std::ffi::CStr) -> Option<std::os::fd::OwnedFd> {
    use nix::fcntl::{fcntl, open, FcntlArg, OFlag};
    use nix::sys::stat::Mode;
    let fd = open(
        path,
        OFlag::O_WRONLY | OFlag::O_NONBLOCK | OFlag::O_CLOEXEC,
        Mode::empty(),
    )
    .ok()?;
    let _ = fcntl(&fd, FcntlArg::F_SETPIPE_SZ(4096));
    Some(fd)
}

#[cfg(target_os = "linux")]
fn writer(path: std::ffi::CString, queue: Arc<Mutex<Queue>>) {
    use nix::errno::Errno;
    use nix::unistd::write;
    use std::time::Duration;
    let mut fd: Option<std::os::fd::OwnedFd> = None;
    let mut warned = false;
    let mut frame = vec![0i16; FRAME];
    let mut next = Instant::now();
    loop {
        next += Duration::from_millis(20);
        let now = Instant::now();
        if next > now {
            std::thread::sleep(next - now);
        } else if now - next > Duration::from_millis(200) {
            next = now; // fell behind (suspended?): don't try to catch up
        }
        next_frame(&queue, &mut frame);
        if fd.is_none() {
            fd = open_fifo(&path);
            match fd {
                Some(_) => {
                    log::info!("microphone: writing to {path:?}");
                    warned = false;
                }
                None if !warned => {
                    log::warn!(
                        "microphone: cannot open {path:?} (is PulseAudio's pipe source loaded?)"
                    );
                    warned = true;
                }
                None => {}
            }
        }
        if let Some(f) = &fd {
            let bytes =
                unsafe { std::slice::from_raw_parts(frame.as_ptr() as *const u8, FRAME * 2) };
            // EAGAIN: nobody is reading right now, so the frame isn't needed.
            if matches!(write(f, bytes), Err(e) if e != Errno::EAGAIN) {
                fd = None; // dropping the OwnedFd closes it
            }
        }
    }
}

/// `sink` is the FIFO's path on Linux and the output device's ID on macOS and Windows.
pub fn spawn(sink: String, hub: Arc<Hub>) -> mpsc::Sender<MicMsg> {
    let (tx, rx) = mpsc::channel::<MicMsg>();
    let queue = Arc::new(Mutex::new(Queue::default()));
    {
        let queue = queue.clone();
        #[cfg(target_os = "linux")]
        let run = move || writer(std::ffi::CString::new(sink).unwrap(), queue);
        #[cfg(target_os = "macos")]
        let run = move || crate::mac::mic::play(&sink, queue);
        #[cfg(windows)]
        let run = move || crate::win::mic::play(&sink, queue);
        std::thread::Builder::new()
            .name("mic-out".into())
            .spawn(run)
            .unwrap();
    }
    std::thread::Builder::new()
        .name("mic".into())
        .spawn(move || {
            let mut err = 0;
            let dec = unsafe { opus_decoder_create(RATE, 1, &mut err) };
            if dec.is_null() {
                log::error!("opus decoder init failed: {err}");
                return;
            }
            let mut owner: Option<u64> = None;
            let mut since = Instant::now();
            let mut format = "nothing";
            // The last sample of PCM.
            let mut before = 0i32;
            let mut pcm = vec![0i16; 5760];
            let tell = |id: u64, on: bool| {
                if let Some(c) = hub.clients.lock().iter().find(|c| c.id == id) {
                    c.send(Out::Text(format!("{{\"t\":\"mic\",\"on\":{on}}}")));
                }
            };
            let push = |samples: &[i16]| queue.lock().push(samples);
            let reset = || {
                let mut q = queue.lock();
                let stats = (q.dropped, q.underruns, q.prefill);
                *q = Queue::default();
                stats
            };
            while let Ok(m) = rx.recv() {
                match m {
                    MicMsg::Start(id) => {
                        if let Some(prev) = owner.filter(|&p| p != id) {
                            tell(prev, false);
                        }
                        reset();
                        owner = Some(id);
                        since = Instant::now();
                        tell(id, true);
                        log::info!("microphone on (client {id})");
                    }
                    MicMsg::Opus(id, b) if owner == Some(id) => {
                        let n = unsafe { opus_decode(dec, b.as_ptr(), b.len() as i32, pcm.as_mut_ptr(), pcm.len() as c_int, 0) };
                        if n > 0 {
                            format = "Opus";
                            push(&pcm[..n as usize]);
                        }
                    }
                    MicMsg::Pcm(id, b) if owner == Some(id) => {
                        format = "PCM";
                        // Three for one, on a line from the sample before.
                        let n = (b.len() / 2).min(pcm.len() / 3) * 3;
                        for (d, s) in pcm[..n].chunks_exact_mut(3).zip(b.chunks_exact(2)) {
                            let s = i32::from(i16::from_le_bytes([s[0], s[1]]));
                            for (i, d) in (1..).zip(d) {
                                *d = (before + (s - before) * i / 3) as i16;
                            }
                            before = s;
                        }
                        push(&pcm[..n]);
                    }
                    MicMsg::Stop(id) if owner == Some(id) => {
                        owner = None;
                        let (dropped, underruns, prefill) = reset();
                        let ms = |samples: usize| samples * 1000 / RATE as usize;
                        log::info!("microphone off (client {id}, {:.1} s of {format}, {} ms dropped, {underruns} underruns, buffer {} ms)", since.elapsed().as_secs_f64(), ms(dropped), ms(prefill));
                    }
                    _ => {}
                }
            }
        })
        .unwrap();
    tx
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Plays sound that stops arriving for `len` frames every 5 s, then comes at once.
    fn stalls(len: usize, rounds: usize) -> Queue {
        let queue = Mutex::new(Queue::default());
        let mut frame = [0i16; FRAME];
        for tick in 0..250 * rounds {
            let burst = match tick % 250 {
                t if t < 250 - len => 1,
                249 => len,
                _ => 0,
            };
            if burst > 0 {
                queue.lock().push(&vec![1000; burst * FRAME]);
            }
            next_frame(&queue, &mut frame);
        }
        queue.into_inner()
    }

    #[test]
    fn steady_audio_stays_close() {
        let q = Mutex::new(Queue::default());
        for _ in 0..500 {
            q.lock().push(&[1; FRAME]);
            next_frame(&q, &mut [0; FRAME]);
        }
        let q = q.into_inner();
        assert_eq!((q.underruns, q.dropped, q.prefill), (0, 0, PREFILL));
    }

    #[test]
    fn learns_what_a_stalling_connection_needs() {
        let (short, long) = (stalls(40, 5), stalls(40, 20));
        assert!((1..=2).contains(&short.underruns), "{}", short.underruns);
        assert_eq!((long.underruns, long.dropped), (short.underruns, 0));
    }

    #[test]
    fn leaves_out_silence_to_catch_up() {
        let q = Mutex::new(Queue::default());
        q.lock().push(&[1000; 20 * FRAME]);
        q.lock().push(&[0; 20 * FRAME]);
        for _ in 0..22 {
            q.lock().push(&[0; FRAME]);
            next_frame(&q, &mut [0; FRAME]);
        }
        let q = q.into_inner();
        assert!(q.dropped == 0 && q.samples.len() <= PREFILL + 2 * FRAME);
    }

    #[test]
    fn delay_is_bounded() {
        let mut q = Queue::default();
        q.push(&vec![1; RATE as usize * 5]);
        assert_eq!(q.samples.len(), PREFILL);
    }
}
