//! HTTP + WebSocket front end. Serves the embedded web client and the media/input socket.

use crate::hub::{Client, Hub, Out};
use crate::input::InputEvent;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{RawQuery, State};
use axum::http::{header, HeaderMap};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use bytes::Bytes;
use std::path::Path;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::mpsc;

#[derive(Clone)]
pub struct AppState {
    pub transport: Option<Arc<crate::transport::Broker>>,
    pub hub: Arc<Hub>,
    #[cfg(target_os = "linux")]
    pub display: Option<String>,
    pub audio: bool,
    pub epoch: Instant,
    pub files: Arc<crate::files::Files>,
    pub mic: Option<std::sync::mpsc::Sender<crate::mic::MicMsg>>,
    /// Resizing was enabled; hub.resize_max tracks the current display's capability.
    pub resize: bool,
    /// Only phones resize the desktop (--enable-resize=phone).
    #[cfg(target_os = "linux")]
    pub phone: Option<Arc<crate::phone::Phone>>,
    /// Viewers only watch: input, clipboard writes and the microphone are refused (--read-only).
    pub read_only: bool,
    pub recorder: Arc<crate::record::Recorder>,
    /// The web client's page, with its title filled in (`index_html`).
    pub index: String,
    pub icons: Arc<crate::icon::Icons>,
    /// This voxl's addresses (routes.rs).
    pub routes: Arc<crate::routes::Routes>,
}

/// The web client's page, titled `title` (--title): the browser tab, and the name of
/// the app if a viewer installs it.
pub fn index_html(title: &str) -> String {
    let mut escaped = String::with_capacity(title.len());
    for c in title.chars() {
        match c {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '"' => escaped.push_str("&quot;"),
            '\'' => escaped.push_str("&#39;"),
            c => escaped.push(c),
        }
    }
    crate::page::versioned(include_str!("../web/index.html")).replace("{{title}}", &escaped)
}

/// What a browser needs to install the page as an app: opened from the home screen, it
/// fills the screen without the browser's bars. Not "fullscreen": Android then lays the
/// on-screen keyboard over the page without telling it, hiding what is being typed.
pub fn manifest(title: &str) -> String {
    let icon = |size: u32, purpose: &str| {
        serde_json::json!({
            "src": format!("icon-{size}.png"),
            "sizes": format!("{size}x{size}"),
            "type": "image/png",
            "purpose": purpose,
        })
    };
    let manifest = serde_json::json!({
        "id": "./",
        "name": title,
        "short_name": title,
        "lang": "zh-CN",
        "start_url": "./",
        "scope": "./",
        "display": "standalone",
        "background_color": "#000000",
        "theme_color": "#000000",
        // The mark sits well inside the safe zone, so launchers may crop the same images.
        "icons": [icon(192, "any"), icon(512, "any"), icon(192, "maskable"), icon(512, "maskable")],
    });
    manifest.to_string()
}

/// The page's icon (--favicon): that file's bytes and content type, or voxl's own icon.
pub fn favicon(path: Option<&str>) -> Result<(Bytes, &'static str), String> {
    let Some(path) = path else {
        return Ok((
            Bytes::from_static(include_bytes!("../web/favicon.ico")),
            "image/x-icon",
        ));
    };
    let ctype = match Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("ico") => "image/x-icon",
        Some("png") => "image/png",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("svg") => "image/svg+xml",
        _ => {
            return Err(format!(
                "--favicon {path}: expected an .ico, .png, .gif, .webp or .svg file"
            ))
        }
    };
    let bytes = std::fs::read(path).map_err(|e| format!("--favicon {path}: {e}"))?;
    Ok((Bytes::from(bytes), ctype))
}

async fn index(
    State(s): State<AppState>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Response {
    // A forced reload also needs fresh URLs for immutable assets. The client
    // propagates the script version to its worker and lazy-loaded modules.
    if let Some(nonce) = query
        .as_deref()
        .and_then(|q| q.rsplit('&').next())
        .and_then(|part| part.strip_prefix("_voxl_refresh="))
        .filter(|v| v.len() == 16 && v.bytes().all(|b| b.is_ascii_hexdigit()))
    {
        let html = s
            .index
            .replace("client.js?v=", &format!("client.js?v={nonce}_"))
            .replace("inter.woff2?v=", &format!("inter.woff2?v={nonce}_"));
        return crate::page::html(&headers, &s.icons.link(&html));
    }
    crate::page::html(&headers, &s.icons.link(&s.index))
}

pub fn router(state: AppState) -> Router {
    use crate::files;
    let file_routes = Router::new()
        .route("/files/list", get(files::list))
        .route("/files/tree", axum::routing::post(files::tree))
        .route("/files/download", get(files::download))
        .route("/files/download-state", get(crate::sending::state))
        .route(
            "/files/upload",
            axum::routing::put(files::upload)
                .get(files::upload_state)
                .delete(files::cancel_upload),
        )
        .route("/files/lane", get(crate::lanes::lane))
        .with_state(state.files.clone());
    #[cfg(target_os = "linux")]
    let file_routes = file_routes.route(
        "/files/browser-download",
        get(crate::staging::download).with_state(state.files.clone()),
    );
    use crate::record;
    let record_routes = Router::new()
        .route("/screenshot", get(record::screenshot))
        .route("/text-layer", get(record::text_layer))
        .route("/record", get(record::record))
        .route("/record/start", axum::routing::post(record::start))
        .route("/record/stop", axum::routing::post(record::stop))
        .with_state(state.recorder.clone());
    let wait_routes = Router::new()
        .route("/wait", get(crate::wait::wait))
        .with_state(state.hub.clone());
    let icon_routes = crate::icon::router(state.icons.clone());
    let app = Router::new();
    #[cfg(target_os = "linux")]
    let app = app
        .route(
            "/files/drop/start",
            axum::routing::post(crate::file_drop::start),
        )
        .route(
            "/files/browser-save",
            axum::routing::post(crate::chooser::save),
        )
        .route("/files/drop", axum::routing::post(crate::file_drop::finish))
        .route(
            "/files/trash",
            axum::routing::post(files::trash).with_state(state.files.clone()),
        )
        .route("/files/clipboard", axum::routing::post(clip_files));
    let page_files = crate::page::FILES.iter().enumerate();
    let app = page_files.fold(app, |app, (n, file)| {
        let serve = move |headers: HeaderMap, RawQuery(query): RawQuery| async move {
            crate::page::file(n, &headers, query.as_deref())
        };
        app.route(&format!("/{}", file.name), get(serve))
    });
    app.route("/", get(index))
        .route("/index.html", get(index))
        .route("/cli", get(index))
        .route("/healthz", get(|| async { "ok" }))
        .route("/stats", get(stats))
        .route("/ws", get(ws_handler))
        .route("/files/clip-download", get(clip_download))
        .with_state(state)
        .merge(file_routes)
        .merge(record_routes)
        .merge(wait_routes)
        .merge(icon_routes)
}

async fn stats(State(s): State<AppState>) -> Response {
    let st = &s.hub.stats;
    let clients: Vec<_> = s
        .hub
        .clients
        .lock()
        .iter()
        .map(|c| {
            let (n, age) = c.backlog();
            serde_json::json!({"id": c.id, "video": c.video.load(Ordering::Relaxed), "waits": c.waits.load(Ordering::Relaxed), "inflight": n, "oldest_ms": age,
                "min_rtt_ms": c.min_rtt_ms.load(Ordering::Relaxed), "queue_ms": c.delay.lock().queue_ms as u64, "delivered_kbps": (c.delivered.lock().rate_bps / 1000.0) as u64})
        })
        .collect();
    let body = serde_json::json!({
        "workspace_fps":s.hub.workspace_fps.load(Ordering::Relaxed),
        "captured": st.captured.load(Ordering::Relaxed),
        "encoded": st.encoded.load(Ordering::Relaxed),
        "bytes": st.bytes.load(Ordering::Relaxed),
        "encode_us_total": st.encode_us.load(Ordering::Relaxed),
        "grab_us_total": st.grab_us.load(Ordering::Relaxed),
        "convert_us_total": st.convert_us.load(Ordering::Relaxed),
        "flow_blocked": st.flow_blocked.load(Ordering::Relaxed),
        "paintovers": st.paintovers.load(Ordering::Relaxed),
        "keyframes": st.keyframes.load(Ordering::Relaxed),
        "refines": st.refines.load(Ordering::Relaxed),
        "target_kbps": s.hub.target_kbps.load(Ordering::Relaxed),
        "damage_events": crate::capture::DAMAGE_EVENTS.load(Ordering::Relaxed),
        "damage_wait_us_total": st.damage_wait_us.load(Ordering::Relaxed),
        "send_lat_us_total": st.send_lat_us.load(Ordering::Relaxed),
        "clients": clients,
    });
    (
        [(header::CONTENT_TYPE, "application/json")],
        body.to_string(),
    )
        .into_response()
}

/// `/ws?sound=1` is a viewer's second connection, for nothing but the sound: on the first
/// one that would wait behind the picture whenever the network is slower than it.
async fn ws_handler(
    ws: WebSocketUpgrade,
    uri: axum::http::Uri,
    axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>,
    State(s): State<AppState>,
    headers: HeaderMap,
) -> Response {
    // The one a page shows its ticket with (routes.rs) if it needs one.
    let ws = ws.protocols(["voxl"]);
    if let Some(pass) = crate::routes::probe(&uri) {
        return ws
            .max_message_size(1 << 10)
            .on_upgrade(move |socket| crate::routes::answer(socket, s.routes, pass));
    }
    let sound = q.get("sound").is_some_and(|v| v == "1");
    let page = q.get("page").cloned();
    let from = from(&headers);
    let origin = headers
        .get(header::ORIGIN)
        .and_then(|h| h.to_str().ok())
        .map(str::to_owned);
    ws.max_message_size(64 << 20)
        .on_upgrade(move |socket| async move {
            if sound {
                handle_sound(socket, s, page).await;
            } else {
                handle_socket(socket, s, page, from, origin).await;
            }
        })
}

/// Sound that waited longer than this many frames (20 ms each) is not worth sending.
const SOUND_BACKLOG: usize = 60;

async fn handle_sound(socket: WebSocket, s: AppState, page: Option<String>) {
    use futures_util::{SinkExt, StreamExt};
    let (mut sink, mut stream) = socket.split();
    let (tx, mut rx) = mpsc::unbounded_channel::<Out>();
    let client = s.hub.add_client(tx);
    if let Some(page) = page {
        let _ = client.page.set(page);
    }
    let writer = tokio::spawn(async move {
        while let Some(m) = rx.recv().await {
            // Every client gets the news about the desktop; here only the sound counts.
            let Out::Bin(b) = m else { continue };
            // The empty message, which announces silence, always goes out.
            if b.first() != Some(&0x02) || (b.len() > 1 && rx.len() > SOUND_BACKLOG) {
                continue;
            }
            if sink.send(Message::Binary(b)).await.is_err() {
                break;
            }
        }
    });
    let mut rtts = Default::default();
    while let Some(Ok(msg)) = stream.next().await {
        match msg {
            Message::Text(t) => {
                let t = t.as_str();
                if t.starts_with("au,") || t.starts_with("so,") {
                    handle_text(&s, &client, t, &mut rtts);
                }
            }
            Message::Close(_) => break,
            _ => {}
        }
    }
    writer.abort();
    s.hub.remove_client(client.id);
}

/// For the log: the kind of device, and the address it came to.
fn from(headers: &HeaderMap) -> String {
    let text = |name| {
        let v = headers.get(name).and_then(|v| v.to_str().ok());
        v.unwrap_or_default()
    };
    let agent = text(header::USER_AGENT);
    let kinds = ["iPhone", "iPad", "Android", "Windows", "Macintosh", "Linux"];
    let kind = kinds.iter().find(|k| agent.contains(**k));
    let host = text(header::HOST).chars().filter(|c| !c.is_control());
    let host: String = host.take(80).collect();
    format!("{} at {host}", kind.unwrap_or(&"other"))
}

/// Absolute motion and microphone packets can arrive out of order. The
/// last motion is also confirmed reliably before a click, using the same id.
#[derive(Default)]
struct InputSequence {
    barrier: u32,
    pointer: u32,
    microphone: u32,
}
impl InputSequence {
    fn receive(&mut self, s: &AppState, client: &Client, d: &[u8]) {
        if s.read_only || client.waits.load(Ordering::Relaxed) || d.len() <= 5 {
            return;
        }
        let n = u32::from_be_bytes(d[1..5].try_into().unwrap());
        match d[0] {
            6 if d.len() == 17 && n > self.pointer => {
                // A motion sent after a button event can arrive before it.
                // Ignore such previews until TCP has passed that event.
                if d[13..] != self.barrier.to_be_bytes() {
                    return;
                }
                self.pointer = n;
                let x = i32::from_be_bytes(d[5..9].try_into().unwrap());
                let y = i32::from_be_bytes(d[9..13].try_into().unwrap());
                send_input(&s.hub, client, InputEvent::Move { x, y });
            }
            0x12 | 0x13 if n > self.microphone => {
                self.microphone = n;
                if let Some(tx) = &s.mic {
                    let data = Bytes::copy_from_slice(&d[5..]);
                    let _ = tx.send(if d[0] == 0x12 {
                        crate::mic::MicMsg::Opus(client.id, data)
                    } else {
                        crate::mic::MicMsg::Pcm(client.id, data)
                    });
                }
            }
            _ => {}
        }
    }
}

async fn handle_socket(
    socket: WebSocket,
    s: AppState,
    page: Option<String>,
    from: String,
    origin: Option<String>,
) {
    use futures_util::{SinkExt, StreamExt};
    let (mut sink, mut stream) = socket.split();
    let (tx, mut rx) = mpsc::unbounded_channel::<Out>();
    let client = {
        // New connections must not receive the old geometry during a display change.
        #[cfg(target_os = "macos")]
        let input = s.hub.input.lock();
        #[cfg(target_os = "macos")]
        if input.is_none() && s.hub.input_floor.load(Ordering::Relaxed) != 0 {
            return;
        }
        s.hub.add_client(tx)
    };
    client.main.store(true, Ordering::Relaxed);
    // Until it says how long ago that was: connecting alone doesn't mean somebody uses it.
    *client.used.lock() = s.epoch;
    if let Some(page) = page {
        let _ = client.page.set(page);
    }
    log::info!(
        "client {} connected: {from}, page {}",
        client.id,
        client.page.get().map_or("-", |p| p.get(..4).unwrap_or(p))
    );
    // A viewer arriving at a dimmed Mac sees its screen, as a local user would.
    #[cfg(target_os = "macos")]
    crate::mac::wake_display();
    client.send(Out::Text(s.hub.hello()));
    if let Some(c) = s.hub.cursor.lock().clone() {
        client.send(Out::Bin(c));
    }
    let (mut offers, mut links) = mpsc::channel(1);
    if let (Some(broker), Some(origin)) = (&s.transport, origin.as_deref()) {
        client.send(Out::Text(broker.offer(origin, offers.clone())));
    }
    let writer_client = client.clone();
    let hub = s.hub.clone();
    let writer = tokio::spawn(async move {
        let mut link: Option<Box<crate::transport::Link>> = None;
        let dbg = std::env::var("VOXL_DEBUG_MARKER").is_ok();
        while let Some(m) = rx.recv().await {
            let t = Instant::now();
            let big = matches!(&m, Out::Bin(b) if b.len() > 2000);
            // The writer is the ordering barrier between the two transports.
            // Old TCP video precedes wtStart. On failure send fresh geometry
            // before asking the encoder for a new reference picture.
            let result = match m {
                Out::Link(next) => {
                    log::info!("client {} switched to QUIC media", writer_client.id);
                    link = Some(next);
                    Ok(Message::Text(r#"{"t":"wtStart"}"#.into()))
                }
                Out::Tcp(reason) => Err(reason),
                // Ordered with video on either path. A later changed frame
                // measures responsiveness without comparing two clocks.
                Out::InputMark(id) => {
                    if let Some(l) = link.as_mut() {
                        match l.input_mark(id).await {
                            Ok(()) => continue,
                            Err(reason) => Err(reason),
                        }
                    } else {
                        Ok(Message::Text(
                            format!(r#"{{"t":"inputMark","id":{id}}}"#).into(),
                        ))
                    }
                }
                Out::Repair { id, .. } | Out::Recover(id) => {
                    let Some(l) = link.as_mut() else { continue };
                    if !l.can_reset(id) {
                        continue;
                    }
                    let repair = if let Out::Repair { tcp, requested, .. } = m {
                        let queued = requested.elapsed().as_millis();
                        let result = l.repair(id, tcp).await;
                        if queued >= 100 || result.is_err() {
                            log::info!("client {} QUIC repair stripe={id} tcp={tcp} queued={queued}ms backlog={}", writer_client.id, rx.len());
                        }
                        result
                    } else {
                        Err("repair-timeout")
                    };
                    match repair {
                        Ok(Some(packet)) => Ok(Message::Binary(packet)),
                        Ok(None) => continue,
                        Err(reason @ ("repair-expired" | "repair-timeout")) => {
                            log::info!(
                                "client {} QUIC recovery: {reason}, stripe={id}, rtt={}ms, reliable video for 8s",
                                writer_client.id, l.conn.rtt().as_millis()
                            );
                            match l.reset(&hub.hello()).await {
                                Ok(()) => {
                                    writer_client.begin();
                                    hub.wake();
                                    continue;
                                }
                                Err(reason) => Err(reason),
                            }
                        }
                        // A partial write cannot be resumed on this stream.
                        Err(reason) => Err(reason),
                    }
                }
                Out::Bin(b) if link.is_some() && matches!(b.first(), Some(1 | 2)) => {
                    match link.as_mut().unwrap().media(b).await {
                        Ok(()) => continue,
                        Err(reason) => Err(reason),
                    }
                }
                Out::Text(t) if link.is_some() && t.contains(r#""t":"hello""#) => {
                    match link.as_mut().unwrap().hello(&t).await {
                        Ok(()) => continue,
                        Err(reason) => Err(reason),
                    }
                }
                Out::Bin(b) => Ok(Message::Binary(b)),
                Out::Text(t) => Ok(Message::Text(t.into())),
            };
            let msg = match result {
                Ok(msg) => msg,
                Err(reason) => {
                    let Some(old) = link.take() else { continue };
                    log::info!(
                        "client {} returned to TCP media: {reason}, QUIC duration={}ms rtt={}ms",
                        writer_client.id,
                        old.elapsed_ms(),
                        old.conn.rtt().as_millis()
                    );
                    drop(old);
                    if sink
                        .send(Message::Text(r#"{"t":"wtEnd"}"#.into()))
                        .await
                        .is_err()
                    {
                        break;
                    }
                    writer_client.begin();
                    hub.wake();
                    Message::Text(hub.hello().into())
                }
            };
            if sink.send(msg).await.is_err() {
                break;
            }
            if dbg && big {
                log::info!(
                    "ws send took {} us (queued {})",
                    t.elapsed().as_micros(),
                    rx.len()
                );
            }
        }
    });
    let pinger = {
        let c = client.clone();
        let epoch = s.epoch;
        tokio::spawn(async move {
            let mut iv = tokio::time::interval(Duration::from_millis(500));
            loop {
                iv.tick().await;
                let t = epoch.elapsed().as_micros() as u64;
                let rtt = c.rtt_ms.load(Ordering::Relaxed);
                let (total, samples) = {
                    let mut d = c.delay.lock();
                    (
                        std::mem::take(&mut d.ack_total_ms),
                        std::mem::take(&mut d.ack_count),
                    )
                };
                let ack = (total / samples.max(1) as f64).round() as u64;
                c.send(Out::Text(format!(
                    r#"{{"t":"ping","s":{t},"rtt":{rtt},"ack":{ack},"samples":{samples}}}"#
                )));
            }
        })
    };
    let mut rtts: std::collections::VecDeque<u32> = Default::default();
    let mut active: Option<wtransport::Connection> = None;
    let mut input_seq = InputSequence::default();
    let mut cancelled = false;
    let mut offered = Instant::now();
    loop {
        let msg = tokio::select! {
            Some(link)=links.recv(), if !cancelled && active.is_none()=>{
                input_seq=InputSequence::default();
                active=Some(link.conn.clone());
                client.send(Out::Link(Box::new(link)));
                continue;
            }
            datagram=async {active.as_ref().unwrap().receive_datagram().await}, if active.is_some()=>{
                match datagram {
                    Ok(d) if d.first()==Some(&5) && d.len()==5=>{
                        let _=active.as_ref().unwrap().send_datagram(&d[..]);
                    }
                    Ok(d)=>input_seq.receive(&s,&client,&d),
                    Err(error)=>{
                        log::info!("client {} QUIC receive ended: {error}",client.id);
                        active=None;
                        cancelled=true;
                        client.send(Out::Tcp("connection-ended"));
                    }
                }
                continue;
            }
            m = stream.next() => m,
            _ = client.replaced.notified() => None,
        };
        let Some(Ok(msg)) = msg else { break };
        *client.heard.lock() = Instant::now();
        match msg {
            Message::Text(t)
                if t == "wt,1"
                    && active.is_none()
                    && offered.elapsed() >= Duration::from_secs(15) =>
            {
                if let (Some(broker), Some(origin)) = (&s.transport, origin.as_deref()) {
                    (offers, links) = mpsc::channel(1);
                    offered = Instant::now();
                    cancelled = false;
                    client.send(Out::Text(broker.offer(origin, offers.clone())));
                }
            }
            Message::Text(t) if t.starts_with("mark,") => {
                if let Ok(id) = t[5..].parse() {
                    client.send(Out::InputMark(id));
                }
            }
            Message::Text(t) if t.starts_with("wtlog,") && t.len() <= 128 => {
                if t[6..]
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b",-=".contains(&b))
                {
                    log::info!("client {} QUIC browser: {}", client.id, &t[6..]);
                }
            }
            Message::Text(t) if t.starts_with("recover,") && active.is_some() => {
                if let Ok(id) = t[8..].parse() {
                    client.send(Out::Recover(id));
                }
            }
            Message::Text(t) if t == "wt,0" => {
                cancelled = true;
                links.close();
                active = None;
                client.send(Out::Tcp("browser-fallback"));
            }
            Message::Text(t)
                if active.is_some() && (t.starts_with("nack,") || t.starts_with("nack-tcp,")) =>
            {
                if let Some((kind, Ok(id))) = t.split_once(',').map(|(k, v)| (k, v.parse())) {
                    client.send(Out::Repair {
                        id,
                        tcp: kind == "nack-tcp",
                        requested: Instant::now(),
                    });
                }
            }
            Message::Text(t) if t.starts_with("mf,") && !s.read_only => {
                if let Some((n, command)) = t[3..].split_once(',') {
                    if let Ok(n) = n.parse() {
                        handle_text(&s, &client, command, &mut rtts);
                        input_seq.barrier = n;
                    }
                }
            }
            Message::Text(t) if t.starts_with("mm,") && !s.read_only => {
                let mut fields = t[3..].split(',');
                if let (Some(n), Some(x), Some(y)) =
                    (num::<u32>(&mut fields), num(&mut fields), num(&mut fields))
                {
                    if n > input_seq.pointer && !client.waits.load(Ordering::Relaxed) {
                        input_seq.pointer = n;
                        send_input(&s.hub, &client, InputEvent::Move { x, y });
                    }
                }
            }
            Message::Text(t) => handle_text(&s, &client, t.as_str(), &mut rtts),
            // Every binary message from a viewer acts on the desktop (clipboard images,
            // microphone audio), so a read-only viewer's are all dropped.
            Message::Binary(_) if s.read_only || client.waits.load(Ordering::Relaxed) => {}
            // 0x11: clipboard image (PNG) pasted on the client.
            Message::Binary(b) if b.first() == Some(&0x11) && b.len() > 1 => {
                send_input(
                    &s.hub,
                    &client,
                    InputEvent::Clipboard(crate::desktop::ClipContent::Image(b[1..].to_vec())),
                );
            }
            // 0x12: microphone Opus packet, 0x13: microphone PCM (s16le mono 16 kHz).
            Message::Binary(b) if matches!(b.first(), Some(0x12 | 0x13)) && b.len() > 1 => {
                if let Some(tx) = &s.mic {
                    let data = b.slice(1..);
                    let _ = tx.send(if b[0] == 0x12 {
                        crate::mic::MicMsg::Opus(client.id, data)
                    } else {
                        crate::mic::MicMsg::Pcm(client.id, data)
                    });
                }
            }
            Message::Close(_) => break,
            _ => {}
        }
    }
    pinger.abort();
    writer.abort();
    s.hub.remove_client(client.id);
    settle_soon(&s.hub);
    let_go(&s.hub, &client);
    if let Some(tx) = &s.mic {
        let _ = tx.send(crate::mic::MicMsg::Stop(client.id));
    }
    log::info!(
        "client {} disconnected (round trip {} ms, at best {})",
        client.id,
        client.rtt_ms.load(Ordering::Relaxed),
        client.min_rtt_ms.load(Ordering::Relaxed)
    );
}

fn num<T: std::str::FromStr>(it: &mut std::str::Split<'_, char>) -> Option<T> {
    it.next()?.trim().parse().ok()
}

/// Releases what a viewer that is gone kept pressed, and only that: connections come and go
/// (the page makes a new one when the network falters) while someone holds a key or drags.
fn let_go(hub: &Arc<Hub>, client: &Client) {
    let held = std::mem::take(&mut *client.held.lock());
    for keysym in held.keys {
        send_input(
            hub,
            client,
            InputEvent::Key {
                keysym,
                down: false,
            },
        );
    }
    for button in held.buttons {
        send_input(
            hub,
            client,
            InputEvent::Button {
                button,
                down: false,
            },
        );
    }
    #[cfg(target_os = "linux")]
    if held.grip {
        crate::gesture::release(hub.clone());
    }
}

fn send_input(hub: &Hub, client: &Client, event: InputEvent) {
    let input = hub.input.lock();
    #[cfg(target_os = "macos")]
    if client.id < hub.input_floor.load(Ordering::Relaxed) {
        return;
    }
    #[cfg(not(target_os = "macos"))]
    let _ = client;
    if let Some(tx) = input.as_ref() {
        let _ = tx.send(event);
    }
}

/// Commands a --read-only viewer may send: acks, video and audio on/off, keyframe
/// requests and ping replies. Everything else acts on the desktop (input, clipboard,
/// microphone, resizing) and is dropped. The web client keeps the same list.
const READ_ONLY_COMMANDS: &[&str] = &["a", "v", "hi", "au", "so", "kf", "po"];

/// How long the device in use may be gone before another one that waits goes on.
const BACK_SOON: Duration = Duration::from_secs(5);

fn settle_soon(hub: &Arc<Hub>) {
    let hub = hub.clone();
    tokio::spawn(async move {
        tokio::time::sleep(BACK_SOON).await;
        hub.settle();
    });
}

fn handle_text(s: &AppState, c: &Arc<Client>, t: &str, rtts: &mut std::collections::VecDeque<u32>) {
    let (cmd, rest) = t.split_once(',').unwrap_or((t, ""));
    // --read-only: accept only what watching needs, right where commands are applied,
    // so a client that ignores the hello flag cannot drive the desktop, whatever
    // commands are added later.
    if s.read_only && !READ_ONLY_COMMANDS.contains(&cmd) {
        return;
    }
    // Clicked, typed, scrolled or set something: this page is in use now.
    if matches!(cmd, "b" | "k" | "t" | "s" | "sp" | "set") {
        *c.used.lock() = Instant::now();
        if c.waits.load(Ordering::Relaxed) {
            s.hub.settle();
        }
    }
    // The desktop's size follows the device in use only.
    if c.waits.load(Ordering::Relaxed) && matches!(cmd, "sz" | "res" | "pd") {
        return;
    }
    if matches!(cmd, "b" | "k" | "t") {
        s.hub.touched.store(true, Ordering::Relaxed);
        s.hub.wake();
    }
    let input = |ev| send_input(&s.hub, c, ev);
    let mut it = rest.split(',');
    match cmd {
        #[cfg(target_os = "macos")]
        "ds" => {
            if let Ok(id) = rest.parse() {
                match crate::mac::request_display(&s.hub, id, c.id) {
                    Ok(true) => {}
                    result => {
                        if let Err(e) = result {
                            log::warn!("display switch: {e}");
                        }
                        c.needs_keyframe.store(true, Ordering::Relaxed);
                        c.send(Out::Text(s.hub.hello()));
                        s.hub.wake();
                    }
                }
            }
        }
        "a" => {
            if let Some(id) = num::<u32>(&mut it) {
                c.on_ack(id);
                s.hub.wake();
            }
        }
        "m" => {
            if let (Some(x), Some(y)) = (num(&mut it), num(&mut it)) {
                input(InputEvent::Move { x, y });
            }
        }
        "b" => {
            if let (Some(button), Some(d)) = (num::<u8>(&mut it), num::<u8>(&mut it)) {
                #[cfg(target_os = "linux")]
                if (button, d) == (1, 1) {
                    crate::gesture::pressed();
                }
                let mut held = c.held.lock();
                if d == 1 {
                    held.buttons.insert(button);
                } else {
                    held.buttons.remove(&button);
                    held.grip &= button != 1;
                }
                drop(held);
                input(InputEvent::Button {
                    button,
                    down: d == 1,
                });
            }
        }
        #[cfg(target_os = "linux")]
        "fc-dir" if s.files.upload && !c.waits.load(Ordering::Relaxed) => {
            if let Ok(window) = rest.parse::<u32>() {
                let state = s.clone();
                tokio::task::spawn_blocking(move || crate::chooser::show_folder(&state, window));
            }
        }
        #[cfg(target_os = "linux")]
        "fc" if (s.files.upload || s.files.download) && !c.waits.load(Ordering::Relaxed) => {
            let (state, client) = (s.clone(), c.clone());
            tokio::task::spawn_blocking(move || {
                if let Some(message) = crate::chooser::offer(&state) {
                    if client.is_second(&state.hub.clients.lock()) {
                        return;
                    }
                    client.send(Out::Text(message.to_string()));
                }
            });
        }
        // A phone tapped: does it need its keyboard?
        #[cfg(target_os = "linux")]
        "fi" => {
            if let Some(n) = num::<u32>(&mut it) {
                let (hub, client) = (s.hub.clone(), c.clone());
                let display = s.display.clone();
                tokio::spawn(async move {
                    let on = crate::field::clicked(hub.clone(), display).await;
                    // An I-beam alone can also be selectable text. Offer a manual
                    // keyboard when the caret was not observable, without forcing it.
                    let hint = !on
                        && hub.cursor.lock().as_ref().is_some_and(|c| crate::field::is_ibeam(c));
                    client.send(Out::Text(format!(
                        "{{\"t\":\"field\",\"n\":{n},\"on\":{on},\"hint\":{hint}}}"
                    )));
                });
            }
        }
        // sb: a double tap is about to select text.
        #[cfg(target_os = "linux")]
        "sb" => crate::gesture::unselected(s.display.as_deref()),
        // se,n,y,y: what did the drag or double click between these heights select?
        #[cfg(target_os = "linux")]
        "se" => {
            if let (Some(n), Some(from), Some(to)) =
                (num::<u32>(&mut it), num(&mut it), num(&mut it))
            {
                let (client, display) = (c.clone(), s.display.clone());
                tokio::spawn(async move {
                    let selected = crate::gesture::selection(display, [from, to]).await;
                    let mut answer = serde_json::json!(selected);
                    answer["t"] = "selected".into();
                    answer["n"] = n.into();
                    client.send(Out::Text(answer.to_string()));
                });
            }
        }
        // ho,n: a finger rests where the pointer is; selects the word there, if any, and
        // keeps the button down.
        // gr,n,x,y,x,y,0: takes hold of the selection's end at the second place, the other
        // one being at the first; 1 if the selection was made starting there. gr,0 lets go.
        #[cfg(target_os = "linux")]
        "ho" | "gr" => {
            let Some(n) = num::<u32>(&mut it) else { return };
            let at: Vec<i32> = it.filter_map(|v| v.parse().ok()).collect();
            let (hub, client, display) = (s.hub.clone(), c.clone(), s.display.clone());
            if cmd == "gr" && n == 0 {
                c.held.lock().grip = false;
                return crate::gesture::release(hub);
            }
            let hold = cmd == "ho";
            tokio::spawn(async move {
                let on = match at[..] {
                    _ if hold => crate::gesture::hold(hub.clone(), display).await,
                    [ax, ay, bx, by, from] => {
                        let (fixed, moving) = ((ax, ay), (bx, by));
                        crate::gesture::grip(hub.clone(), display, fixed, moving, from == 1).await
                    }
                    _ => false,
                };
                client.held.lock().grip |= on;
                // Gone meanwhile: nobody would let go of the button.
                if !hub.is_here(client.id) {
                    let_go(&hub, &client);
                }
                client.send(Out::Text(format!(
                    "{{\"t\":\"pressed\",\"n\":{n},\"on\":{on}}}"
                )));
            });
        }
        // pu,0: a finger starts pulling a page down; pu,1: is that at its top? pu,2: it was,
        // and the finger let go, so reload it, should it still be.
        #[cfg(target_os = "linux")]
        "pu" => match rest {
            // Not later: what scrolls the page follows right behind.
            "0" => crate::gesture::pull(s.display.as_deref()),
            _ => {
                let reload = rest == "2";
                let (hub, client, display) = (s.hub.clone(), c.clone(), s.display.clone());
                tokio::spawn(async move {
                    let on = crate::gesture::at_top(display).await;
                    if !reload {
                        client.send(Out::Text(format!("{{\"t\":\"pull\",\"on\":{on}}}")));
                    } else if on {
                        if let Some(tx) = hub.input.lock().as_ref() {
                            for down in [true, false] {
                                let _ = tx.send(InputEvent::Key { keysym: F5, down });
                            }
                        }
                    }
                });
            }
        },
        "s" => {
            if let (Some(dx), Some(dy)) = (num(&mut it), num(&mut it)) {
                input(InputEvent::Scroll { dx, dy });
            }
        }
        "sp" => {
            if let (Some(dx), Some(dy)) = (num::<f64>(&mut it), num::<f64>(&mut it)) {
                input(InputEvent::ScrollPx { dx, dy });
            }
        }
        "k" => {
            if let (Some(keysym), Some(d)) = (num::<u32>(&mut it), num::<u8>(&mut it)) {
                if d == 1 {
                    c.held.lock().keys.insert(keysym);
                } else {
                    c.held.lock().keys.remove(&keysym);
                }
                input(InputEvent::Key {
                    keysym,
                    down: d == 1,
                });
            }
        }
        "r" => {
            *c.held.lock() = Default::default();
            input(InputEvent::ReleaseAll)
        }
        "c" => input(InputEvent::Clipboard(crate::desktop::ClipContent::Text(
            rest.to_string(),
        ))),
        "ch" => {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(rest) {
                let text = v["t"].as_str().unwrap_or_default().to_string();
                let html = v["h"].as_str().unwrap_or_default().to_string();
                if !html.is_empty() {
                    input(InputEvent::Clipboard(
                        crate::desktop::ClipContent::RichText { text, html },
                    ));
                }
            }
        }
        // t,text: typed as it is, from an input method.
        #[cfg(target_os = "linux")]
        "t" => input(InputEvent::Text(rest.to_string())),
        // Transient preference of this viewer. Never overwrite the shared tuning file.
        "profile" if !c.waits.load(Ordering::Relaxed) => {
            let value = match rest {
                "smooth" => 1,
                "hd" => 2,
                _ => 0,
            };
            c.profile.store(value, Ordering::Relaxed);
        }
        // eco,1: this viewer wants the low-data picture.
        "eco" => {
            c.eco.store(rest == "1", Ordering::Relaxed);
            s.hub.wake();
        }
        // set,<json>: change picture or sound settings for everyone (see tuning.rs).
        "set" => {
            let Some(tuning) = s.hub.tuning.get() else {
                return;
            };
            let one = tuning.values().one;
            if tuning.change(rest) {
                // The video thread restarts the stream, which tells every viewer.
                s.hub.retune.store(true, Ordering::Relaxed);
                s.hub.wake();
            }
            if tuning.values().one != one {
                s.hub.settle();
            }
        }
        // A desktop browser connected: take back what a phone changed.
        #[cfg(target_os = "linux")]
        "pd" => {
            if let Some(p) = &s.phone {
                p.leave(&s.hub);
            }
        }
        // res,w,h: a desktop browser sets the size, where phones may change it too.
        "res" if s.resize => {
            if let (Some(p), Some(w), Some(h), Some(max)) = (
                &s.phone,
                num::<u32>(&mut it),
                num::<u32>(&mut it),
                *s.hub.resize_max.lock(),
            ) {
                p.choose(&s.hub, crate::screen::fit(w, h, max));
            }
        }
        // hi,ms: its page was used so long ago, or came to the front.
        "hi" => {
            if let Some(ms) = num::<u32>(&mut it) {
                let ago = Duration::from_millis(ms.into());
                *c.used.lock() = Instant::now().checked_sub(ago).unwrap_or(s.epoch);
                s.hub.settle();
            }
        }
        // v,1: pictures, please; v,0,1: none, though somebody is there.
        "v" => {
            let on = rest == "1";
            let here = on || rest == "0,1";
            // In this order somebody is watching all the time.
            c.video.store(on, Ordering::Relaxed);
            if !c.watched.swap(true, Ordering::Relaxed) {
                s.hub.replace(c);
            }
            if on {
                c.begin();
            }
            if c.here.swap(here, Ordering::Relaxed) && !here {
                settle_soon(&s.hub);
            } else {
                s.hub.settle();
            }
            if c.page.get().is_some() {
                c.say_waits();
            }
        }
        "au" => c.audio.store(rest == "1" && s.audio, Ordering::Relaxed),
        // so,gaps,ms: how often the sound broke off in the last seconds, and how much of it
        // the viewer keeps back now.
        "so" => {
            if let (Some(gaps), Some(ms)) = (num::<u32>(&mut it), num::<u32>(&mut it)) {
                log::info!("client {}: {gaps} gaps in the sound, buffer {ms} ms", c.id);
            }
        }
        // of,…: a phone's page was scrolled away, which puts touches off, and is put back.
        "of" => {
            let by: Vec<i32> = it.take(5).filter_map(|v| v.parse().ok()).collect();
            log::info!("client {}: its page was off by {by:?}, put back", c.id);
        }
        "mi" if rest != "1" || !c.waits.load(Ordering::Relaxed) => {
            if let Some(tx) = &s.mic {
                let _ = tx.send(if rest == "1" {
                    crate::mic::MicMsg::Start(c.id)
                } else {
                    crate::mic::MicMsg::Stop(c.id)
                });
            }
        }
        // sz,w,h: the desktop size this client's window wants (dynamic resolution).
        // The latest request wins; the video thread clamps it and applies it.
        "sz" if s.resize => {
            #[cfg(target_os = "macos")]
            let input = s.hub.input.lock();
            #[cfg(target_os = "macos")]
            if input.is_none() || c.id < s.hub.input_floor.load(Ordering::Relaxed) {
                return;
            }
            if let (Some(w), Some(h), Some(max)) = (
                num::<u32>(&mut it),
                num::<u32>(&mut it),
                *s.hub.resize_max.lock(),
            ) {
                #[cfg(target_os = "linux")]
                if let Some(p) = &s.phone {
                    c.phone.store(true, Ordering::Relaxed);
                    return p.enter(&s.hub, crate::screen::fit_phone(w, h, max));
                }
                let want = crate::screen::fit(w, h, max);
                let current = (
                    s.hub.width.load(Ordering::Relaxed),
                    s.hub.height.load(Ordering::Relaxed),
                );
                *s.hub.resize_req.lock() = (want != current).then_some(want);
                s.hub.wake();
            }
        }
        "kf" => {
            c.started.store(false, Ordering::Relaxed);
            c.needs_keyframe.store(true, Ordering::Relaxed);
            s.hub.wake();
        }
        "po" => {
            if let Some(sent) = num::<u64>(&mut it) {
                let now = s.epoch.elapsed().as_micros() as u64;
                let rtt = (now.saturating_sub(sent) / 1000) as u32;
                rtts.push_back(rtt.max(1));
                if rtts.len() > 20 {
                    rtts.pop_front();
                }
                c.min_rtt_ms
                    .store(*rtts.iter().min().unwrap(), Ordering::Relaxed);
                let lately = rtts.iter().rev().take(6);
                let n = lately.len() as u32;
                c.rtt_ms.store(lately.sum::<u32>() / n, Ordering::Relaxed);
            }
        }
        _ => {}
    }
}

#[cfg(target_os = "linux")]
const F5: u32 = 0xffc2;

/// Downloads a file (or a folder, zipped) copied on the desktop. Only what is on its
/// clipboard now is sent, not any path.
async fn clip_download(
    State(s): State<AppState>,
    axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>,
    headers: axum::http::HeaderMap,
) -> Response {
    use crate::files::err;
    use axum::http::StatusCode;
    let path = q.get("path").map(std::path::PathBuf::from);
    let response = if !s.files.download {
        err(StatusCode::FORBIDDEN, "downloads are disabled")
    } else {
        match path.filter(|p| s.hub.clip_files.lock().contains(p)) {
            Some(p) => crate::files::send(p, &headers).await,
            None => err(StatusCode::NOT_FOUND, "no longer on the clipboard"),
        }
    };
    s.files.downloads.follow(q.get("id"), response)
}

/// Puts uploaded files on the desktop's clipboard, so a paste there copies them.
#[cfg(target_os = "linux")]
async fn clip_files(
    State(s): State<AppState>,
    headers: axum::http::HeaderMap,
    axum::Json(paths): axum::Json<Vec<String>>,
) -> Response {
    use axum::http::StatusCode;
    if !s.files.upload || !headers.contains_key(crate::files::UPLOAD_HEADER) {
        return (StatusCode::FORBIDDEN, "uploads are disabled").into_response();
    }
    let Some(paths) = s.files.uploaded(&paths).filter(|p| !p.is_empty()) else {
        return (StatusCode::NOT_FOUND, "the files are gone").into_response();
    };
    // Through the input queue, so a paste shortcut sent after this finds them there.
    if let Some(tx) = s.hub.input.lock().as_ref() {
        let _ = tx.send(InputEvent::Clipboard(crate::desktop::ClipContent::Files(
            paths,
        )));
    }
    let files = s.files.clone();
    tokio::task::spawn_blocking(move || files.sweep());
    StatusCode::NO_CONTENT.into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every command the web client sends (web/src/protocol.ts), with arguments.
    const ALL: &[&str] = &[
        "a,1",
        "m,10,20",
        "b,1,1",
        "b,1,0",
        "s,0,1",
        "sp,0.0,12.0",
        "k,65,1",
        "k,65,0",
        "r",
        "c,text",
        "v,1",
        "au,1",
        "mi,1",
        "sz,640,480",
        "kf",
        "po,1",
        "ds,4294967295",
        "ch,{\"t\":\"x\",\"h\":\"<b>x</b>\"}",
        "t,text",
        "eco,1",
        "pd",
        "res,1280,720",
        "set,{\"fps\":20}",
    ];

    type Receiver<T> = std::sync::mpsc::Receiver<T>;

    /// A server that has input, a microphone and resizing wired up, and what gets there.
    fn server(read_only: bool) -> (AppState, Receiver<InputEvent>, Receiver<crate::mic::MicMsg>) {
        let hub = Hub::new();
        hub.width.store(1280, Ordering::Relaxed);
        hub.height.store(800, Ordering::Relaxed);
        *hub.resize_max.lock() = Some((2560, 1600));
        let (input_tx, input_rx) = std::sync::mpsc::channel();
        *hub.input.lock() = Some(input_tx);
        let (mic_tx, mic_rx) = std::sync::mpsc::channel();
        let s = AppState {
            transport: None,
            hub: hub.clone(),
            #[cfg(target_os = "linux")]
            display: None,
            audio: true,
            epoch: Instant::now(),
            files: Arc::new(crate::files::Files {
                #[cfg(target_os = "linux")]
                drops: Default::default(),
                #[cfg(target_os = "linux")]
                staged: Default::default(),
                root: std::env::temp_dir(),
                upload: false,
                download: false,
                default_dir: String::new(),
                max_upload_bytes: 0,
                chunked: Default::default(),
                downloads: Default::default(),
            }),
            mic: Some(mic_tx),
            resize: true,
            #[cfg(target_os = "linux")]
            phone: None,
            read_only,
            recorder: crate::record::Recorder::new(hub.clone(), Duration::from_secs(1)),
            index: String::new(),
            icons: Arc::new(crate::icon::Icons::load(
                true,
                "",
                (Bytes::new(), "image/x-icon"),
            )),
            routes: Arc::new(crate::routes::Routes::none()),
        };
        (s, input_rx, mic_rx)
    }

    /// Sends it every command and returns (input events, microphone messages, a resize was
    /// asked for).
    fn drive(read_only: bool) -> (usize, usize, bool) {
        let (s, input_rx, mic_rx) = server(read_only);
        let client = s.hub.add_client(mpsc::unbounded_channel().0);
        let mut rtts = Default::default();
        for c in ALL {
            handle_text(&s, &client, c, &mut rtts);
        }
        let resized = s.hub.resize_req.lock().is_some();
        (
            input_rx.try_iter().count(),
            mic_rx.try_iter().count(),
            resized,
        )
    }

    #[test]
    fn a_viewer_that_leaves_lets_go_of_its_own_keys_only() {
        let (s, input_rx, _mic) = server(false);
        let [stays, leaves] = [0, 1].map(|_| s.hub.add_client(mpsc::unbounded_channel().0));
        let mut rtts = Default::default();
        for c in ["b,1,1", "k,65505,1"] {
            handle_text(&s, &stays, c, &mut rtts);
        }
        for c in ["b,3,1", "b,3,0", "k,65,1", "k,66,1", "k,66,0"] {
            handle_text(&s, &leaves, c, &mut rtts);
        }
        assert_eq!(input_rx.try_iter().count(), 7);
        let_go(&s.hub, &leaves);
        let left: Vec<_> = input_rx.try_iter().collect();
        assert!(matches!(
            left[..],
            [InputEvent::Key {
                keysym: 65,
                down: false
            }]
        ));
        // One that did nothing, such as a connection made in reserve.
        let_go(&s.hub, &s.hub.add_client(mpsc::unbounded_channel().0));
        assert_eq!(input_rx.try_iter().count(), 0);
        let_go(&s.hub, &stays);
        assert_eq!(input_rx.try_iter().count(), 2);
    }

    #[test]
    fn datagram_input_follows_permissions_and_sequence_numbers() {
        for read_only in [true, false] {
            let (s, input, mic) = server(read_only);
            let c = s.hub.add_client(mpsc::unbounded_channel().0);
            let mut seq = InputSequence::default();
            for waits in [true, false] {
                c.waits.store(waits, Ordering::Relaxed);
                seq.receive(&s, &c, &[6, 0, 0, 0, 5, 0, 0, 0, 1, 0, 0, 0, 2, 0, 0, 0, 1]);
                assert!(input.try_recv().is_err());
                for n in [2, 1, 2] {
                    seq.receive(&s, &c, &[6, 0, 0, 0, n, 0, 0, 0, 1, 0, 0, 0, 2, 0, 0, 0, 0]);
                    seq.receive(&s, &c, &[0x12, 0, 0, 0, n, 1]);
                }
                let count = usize::from(!read_only && !waits);
                assert_eq!(input.try_iter().count(), count);
                assert_eq!(mic.try_iter().count(), count);
            }
        }
    }

    #[test]
    fn read_only_viewers_cannot_act_on_the_desktop() {
        let (input, mic, resized) = drive(true);
        assert_eq!(input, 0, "input events from a read-only viewer");
        assert_eq!(mic, 0, "microphone messages from a read-only viewer");
        assert!(!resized, "a read-only viewer resized the desktop");
    }

    #[test]
    fn other_viewers_still_can() {
        // The same commands do reach the desktop without --read-only, so the test above
        // checks the guard rather than an unwired server.
        let (input, mic, resized) = drive(false);
        assert!(input >= 9, "{input} input events");
        assert_eq!(mic, 1);
        assert!(resized);
    }

    #[test]
    fn favicon_uses_file_extension_for_content_type() {
        let (bytes, content_type) = favicon(None).unwrap();
        assert_eq!(content_type, "image/x-icon");
        assert!(!bytes.is_empty());

        let dir = std::env::temp_dir().join(format!("voxl-favicon-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let png = dir.join("icon.PNG");
        std::fs::write(&png, b"\\x89PNG").unwrap();
        let (bytes, content_type) = favicon(Some(png.to_str().unwrap())).unwrap();
        assert_eq!(content_type, "image/png");
        assert_eq!(&bytes[..], b"\\x89PNG");
        assert!(favicon(Some(dir.join("icon.txt").to_str().unwrap())).is_err());
        assert!(favicon(Some(dir.join("missing.ico").to_str().unwrap())).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn display_switch_drains_input_and_retires_old_connections() {
        let hub = Hub::new();
        let (sender, events) = std::sync::mpsc::channel();
        *hub.input.lock() = Some(sender);
        let (out, _messages) = mpsc::unbounded_channel();
        let old = hub.add_client(out);
        send_input(&hub, &old, InputEvent::Move { x: 1, y: 2 });
        let request = hub.pause_display_input(20, old.id).unwrap();
        assert!(
            hub.clients.lock().is_empty(),
            "old subscriptions were not retired"
        );
        assert!(matches!(
            events.try_recv(),
            Ok(InputEvent::Move { x: 1, y: 2 })
        ));
        let InputEvent::DisplayBarrier(done) = events.try_recv().unwrap() else {
            panic!("missing input barrier")
        };
        send_input(
            &hub,
            &old,
            InputEvent::Key {
                keysym: 65,
                down: true,
            },
        );
        assert!(
            events.try_recv().is_err(),
            "input entered while capture was changing"
        );
        done.send(()).unwrap();
        request.ready.recv().unwrap();
        *hub.input.lock() = Some(request.sender);
        send_input(&hub, &old, InputEvent::Move { x: 100, y: 200 });
        assert!(
            events.try_recv().is_err(),
            "an old connection used the new geometry"
        );
        assert!(hub.pause_display_input(30, old.id).is_none());
        let (out, _messages) = mpsc::unbounded_channel();
        let fresh = hub.add_client(out);
        send_input(&hub, &fresh, InputEvent::Move { x: 3, y: 4 });
        assert!(matches!(
            events.try_recv(),
            Ok(InputEvent::Move { x: 3, y: 4 })
        ));
    }
}
