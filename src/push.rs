//! Notifications of the desktop's programs, passed on to browsers that asked for them: as
//! web pushes, which arrive on a phone (as an app on its home screen) with the page closed.
//! The desktop's notifications are read off its D-Bus session bus. Each is encrypted for
//! its browser (RFC 8291), so the push service in between only sees that there is one.
//! Tapped, it brings the program's window to the front (raise.rs).

use crate::raise::Program;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64;
use base64::Engine;
use parking_lot::Mutex;
use ring::signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_FIXED_SIGNING};
use ring::{aead, agreement, hmac, rand};
use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt};

/// Browsers remembered; the oldest goes first.
const MAX_SUBSCRIPTIONS: usize = 20;
/// Longer than this many characters, texts are cut: a push holds about 4 KB.
const MAX_TITLE: usize = 120;
const MAX_BODY: usize = 700;
/// The same notification again within this time is one.
const REPEAT: Duration = Duration::from_secs(3);
/// At most this many a minute, should a program go wild.
const PER_MINUTE: usize = 20;
/// How long the push service keeps a notification for a phone it can't reach.
const TTL_SECONDS: u32 = 24 * 3600;
/// Programs remembered for when their notification is tapped.
const MAX_PROGRAMS: usize = 100;

#[derive(Clone, serde::Serialize, serde::Deserialize)]
struct Keys {
    p256dh: String,
    auth: String,
}

/// What a browser's PushSubscription is as JSON.
#[derive(Clone, serde::Serialize, serde::Deserialize)]
struct Subscription {
    endpoint: String,
    keys: Keys,
}

/// push.json in the state folder.
#[derive(Default, serde::Serialize, serde::Deserialize)]
struct Saved {
    /// This server's key pair (PKCS #8), which browsers tie their subscription to.
    key: String,
    /// Stands for the password: with another one, everybody has to sign in again.
    login: String,
    subscriptions: Vec<Subscription>,
}

pub struct Push {
    key: EcdsaKeyPair,
    saved: Mutex<Saved>,
    file: Option<PathBuf>,
    tls: tokio_rustls::TlsConnector,
    display: Option<String>,
    /// Who sent the last notifications, by `Note::from`.
    programs: Mutex<VecDeque<(u64, Program)>>,
    next: AtomicU64,
}

#[derive(Debug, PartialEq, Clone, serde::Serialize)]
struct Note {
    title: String,
    body: String,
    /// A notification with the same tag takes the earlier one's place.
    tag: String,
    /// Tells the server which program to show when it is tapped; 0 for none.
    from: u64,
}

/// A notification as it came in.
#[derive(Debug, PartialEq)]
struct Incoming {
    note: Note,
    sender: String,
    /// Names of the program, in lower case.
    names: Vec<String>,
}

impl Push {
    /// `login` stands for the password (see `Saved`).
    pub fn load(login: String, display: Option<String>) -> Option<Arc<Self>> {
        let dir = std::env::var_os("XDG_STATE_HOME")
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/state")));
        Self::open(login, dir.map(|d| d.join("voxl/push.json")), display)
            .inspect_err(|e| log::warn!("notifications are off: {e}"))
            .ok()
            .map(Arc::new)
    }

    fn open(login: String, file: Option<PathBuf>, display: Option<String>) -> Result<Self, String> {
        let rng = rand::SystemRandom::new();
        let read = file.as_ref().and_then(|f| std::fs::read(f).ok());
        let mut saved: Saved = read
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        if saved.login != login {
            saved.subscriptions.clear();
            saved.login = login;
        }
        let algorithm = &ECDSA_P256_SHA256_FIXED_SIGNING;
        let pair = |key: &str| {
            let der = B64.decode(key).ok()?;
            EcdsaKeyPair::from_pkcs8(algorithm, &der, &rng).ok()
        };
        let key = match pair(&saved.key) {
            Some(k) => k,
            None => {
                let der = EcdsaKeyPair::generate_pkcs8(algorithm, &rng)
                    .map_err(|_| "cannot make a key")?;
                saved.key = B64.encode(der.as_ref());
                saved.subscriptions.clear();
                pair(&saved.key).ok_or("cannot use the key")?
            }
        };
        let roots = tokio_rustls::rustls::RootCertStore {
            roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
        };
        let provider = tokio_rustls::rustls::crypto::ring::default_provider();
        let tls = tokio_rustls::rustls::ClientConfig::builder_with_provider(Arc::new(provider))
            .with_safe_default_protocol_versions()
            .map_err(|e| e.to_string())?
            .with_root_certificates(roots)
            .with_no_client_auth();
        let push = Push {
            key,
            saved: Mutex::new(saved),
            file,
            tls: Arc::new(tls).into(),
            display,
            programs: Default::default(),
            // Not from 1 again after a restart: old notifications can still be tapped.
            next: AtomicU64::new(
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map_or(1, |d| d.as_millis() as u64),
            ),
        };
        push.save(&push.saved.lock());
        Ok(push)
    }

    /// Only for the server's user: it holds a private key.
    fn save(&self, saved: &Saved) {
        use std::os::unix::fs::OpenOptionsExt;
        let Some(file) = &self.file else { return };
        let _ = file.parent().map(std::fs::create_dir_all);
        let part = file.with_extension("json.part");
        let write = || {
            let mut f = std::fs::OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .mode(0o600)
                .open(&part)?;
            std::io::Write::write_all(&mut f, &serde_json::to_vec(saved)?)?;
            std::fs::rename(&part, file)
        };
        if let Err(e) = write() {
            log::warn!("remembering who wants notifications: {e}");
        }
    }

    /// Whether any browser asked for notifications.
    pub fn wanted(&self) -> bool {
        !self.saved.lock().subscriptions.is_empty()
    }

    /// What browsers need to subscribe.
    pub fn public_key(&self) -> String {
        B64.encode(self.key.public_key())
    }

    fn add(&self, s: Subscription) {
        let mut saved = self.saved.lock();
        saved.subscriptions.retain(|o| o.endpoint != s.endpoint);
        saved.subscriptions.push(s);
        let over = saved.subscriptions.len().saturating_sub(MAX_SUBSCRIPTIONS);
        saved.subscriptions.drain(..over);
        self.save(&saved);
    }

    fn remove(&self, endpoint: &str) {
        let mut saved = self.saved.lock();
        saved.subscriptions.retain(|o| o.endpoint != endpoint);
        self.save(&saved);
    }

    /// Remembers a program; the number stands for it in `Note::from`.
    fn remember(&self, program: Program) -> u64 {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let mut programs = self.programs.lock();
        programs.push_back((id, program));
        while programs.len() > MAX_PROGRAMS {
            programs.pop_front();
        }
        id
    }

    /// Finds out who sent a notification, and passes it on.
    async fn forward(&self, i: Incoming) {
        let pid = process_of(&i.sender).await;
        let program = Program {
            pids: pid.map(crate::raise::with_parents).unwrap_or_default(),
            names: i.names,
        };
        let from = self.remember(program);
        self.send_all(&Note { from, ..i.note }).await;
    }

    async fn send_all(&self, note: &Note) {
        let all = self.saved.lock().subscriptions.clone();
        futures_util::future::join_all(all.iter().map(|s| self.send(s, note))).await;
    }

    /// The push service's status, or why there is none.
    async fn send(&self, s: &Subscription, note: &Note) -> Result<u16, String> {
        let deliver = async {
            let url: axum::http::Uri = s.endpoint.parse().map_err(|_| "invalid address")?;
            let body = encrypt(&s.keys, &serde_json::to_vec(note).unwrap_or_default())?;
            self.post(&url, &body).await
        };
        let result = tokio::time::timeout(Duration::from_secs(20), deliver)
            .await
            .unwrap_or_else(|_| Err("timed out".into()));
        match &result {
            // The browser took it back, or the app is gone.
            Ok(404 | 410) => self.remove(&s.endpoint),
            Ok(200..=299) => {}
            Ok(status) => log::warn!("the push service refused a notification: {status}"),
            Err(e) => log::warn!("sending a notification: {e}"),
        }
        result
    }

    async fn post(&self, url: &axum::http::Uri, body: &[u8]) -> Result<u16, String> {
        let host = url.host().ok_or("invalid address")?;
        let authority = url.authority().map_or(host, |a| a.as_str());
        let path = url.path_and_query().map_or("/", |p| p.as_str());
        let head = format!(
            "POST {path} HTTP/1.1\r\nHost: {authority}\r\nAuthorization: {}\r\nTTL: {TTL_SECONDS}\r\nUrgency: high\r\nContent-Encoding: aes128gcm\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            self.authorization(&format!("https://{authority}"))?,
            body.len()
        );
        let port = url.port_u16().unwrap_or(443);
        let tcp = tokio::net::TcpStream::connect((host, port))
            .await
            .map_err(|e| e.to_string())?;
        let name = tokio_rustls::rustls::pki_types::ServerName::try_from(host.to_string())
            .map_err(|e| e.to_string())?;
        let mut tls = self
            .tls
            .connect(name, tcp)
            .await
            .map_err(|e| e.to_string())?;
        let request = [head.as_bytes(), body].concat();
        tls.write_all(&request).await.map_err(|e| e.to_string())?;
        tls.flush().await.map_err(|e| e.to_string())?;
        let mut line = Vec::new();
        let mut reply = tokio::io::BufReader::new(tls).take(1024);
        let read = reply.read_until(b'\n', &mut line).await;
        read.map_err(|e| e.to_string())?;
        // "HTTP/1.1 201 Created"
        String::from_utf8_lossy(&line)
            .split(' ')
            .nth(1)
            .and_then(|s| s.parse().ok())
            .ok_or_else(|| "no answer".into())
    }

    /// Says who sends (VAPID, RFC 8292); `audience` is the push service.
    fn authorization(&self, audience: &str) -> Result<String, String> {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_secs());
        let claims = serde_json::json!({
            "aud": audience,
            "exp": now + 12 * 3600,
            "sub": env!("CARGO_PKG_REPOSITORY"),
        });
        let signed = format!(
            "{}.{}",
            B64.encode(r#"{"typ":"JWT","alg":"ES256"}"#),
            B64.encode(claims.to_string())
        );
        let signature = self
            .key
            .sign(&rand::SystemRandom::new(), signed.as_bytes())
            .map_err(|_| "cannot sign")?;
        Ok(format!(
            "vapid t={signed}.{}, k={}",
            B64.encode(signature),
            self.public_key()
        ))
    }
}

/// HKDF for outputs of at most 32 bytes: extract, then one round of expand.
fn hkdf(salt: &[u8], secret: &[u8], info: &[&[u8]]) -> [u8; 32] {
    let mac = |key: &[u8], data: &[u8]| hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, key), data);
    let mut info = info.concat();
    info.push(1);
    let mut out = [0; 32];
    out.copy_from_slice(mac(mac(salt, secret).as_ref(), &info).as_ref());
    out
}

/// A push message only the browser with these keys can read (RFC 8291).
fn encrypt(keys: &Keys, text: &[u8]) -> Result<Vec<u8>, String> {
    let decode = |s: &str| B64.decode(s.trim_end_matches('=')).ok();
    let theirs = decode(&keys.p256dh).ok_or("invalid key")?;
    let auth = decode(&keys.auth).ok_or("invalid key")?;
    let rng = rand::SystemRandom::new();
    let private = agreement::EphemeralPrivateKey::generate(&agreement::ECDH_P256, &rng)
        .map_err(|_| "cannot make a key")?;
    let ours = private
        .compute_public_key()
        .map_err(|_| "cannot make a key")?;
    let mut salt = [0; 16];
    getrandom::fill(&mut salt).map_err(|e| e.to_string())?;
    let peer = agreement::UnparsedPublicKey::new(&agreement::ECDH_P256, &theirs);
    let secret = agreement::agree_ephemeral(private, &peer, |shared| {
        hkdf(&auth, shared, &[b"WebPush: info\0", &theirs, ours.as_ref()])
    })
    .map_err(|_| "invalid key")?;
    let key = hkdf(&salt, &secret, &[b"Content-Encoding: aes128gcm\0"]);
    let nonce = hkdf(&salt, &secret, &[b"Content-Encoding: nonce\0"]);
    let key = aead::UnboundKey::new(&aead::AES_128_GCM, &key[..16]).map_err(|_| "invalid key")?;
    let nonce = aead::Nonce::try_assume_unique_for_key(&nonce[..12]).map_err(|_| "invalid key")?;
    // 2 marks the last (here: only) record.
    let mut sealed = [text, &[2]].concat();
    aead::LessSafeKey::new(key)
        .seal_in_place_append_tag(nonce, aead::Aad::empty(), &mut sealed)
        .map_err(|_| "cannot encrypt")?;
    let mut out = salt.to_vec();
    out.extend_from_slice(&4096u32.to_be_bytes());
    out.push(ours.as_ref().len() as u8);
    out.extend_from_slice(ours.as_ref());
    out.extend_from_slice(&sealed);
    Ok(out)
}

/// A notification's text without its markup (`<b>`, `<a href=...>`, `&amp;`).
fn plain(s: &str) -> String {
    let mut out = String::new();
    let mut rest = s;
    while let Some(i) = rest.find('<') {
        out.push_str(&rest[..i]);
        rest = &rest[i..];
        // Only what looks like a tag: programs also write "1 < 2".
        let tag = rest[1..].starts_with(|c: char| c == '/' || c.is_ascii_alphabetic());
        match rest.find('>').filter(|_| tag) {
            Some(end) => rest = &rest[end + 1..],
            None => {
                out.push('<');
                rest = &rest[1..];
            }
        }
    }
    out.push_str(rest);
    let text = out
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&#39;", "'")
        .replace("&amp;", "&");
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    lines.join("\n")
}

fn cut(s: &str, max: usize) -> String {
    match s.char_indices().nth(max) {
        Some((i, _)) => format!("{}…", &s[..i]),
        None => s.to_string(),
    }
}

/// The notification in a line of `busctl monitor`, if there is one worth passing on.
fn parse(line: &str) -> Option<Incoming> {
    let m: serde_json::Value = serde_json::from_str(line).ok()?;
    if m["member"] != "Notify" {
        return None;
    }
    // (app name, id it replaces, icon, summary, body, actions, hints, timeout)
    let args = m["payload"]["data"].as_array()?;
    let text = |i: usize| args.get(i).and_then(|v| v.as_str()).unwrap_or("").trim();
    let (app, summary, body) = (text(0), text(3), plain(text(4)));
    // The little displays for volume and brightness.
    let hints = args.get(6);
    let has = |k: &str| hints.is_some_and(|h| h.get(k).is_some());
    if has("x-canonical-private-synchronous") || has("synchronous") {
        return None;
    }
    let title = if summary.is_empty() { app } else { summary };
    if title.is_empty() && body.is_empty() {
        return None;
    }
    // Updates of one notification (a download's progress) replace each other.
    let tag = match args.get(1).and_then(|v| v.as_u64()) {
        Some(id) if id > 0 => format!("{app}-{id}"),
        _ => String::new(),
    };
    let entry = hints.and_then(|h| h["desktop-entry"]["data"].as_str());
    let mut names = Vec::new();
    for name in [entry.unwrap_or(""), app] {
        // Both "org.gnome.Evolution" and "evolution"; snaps: "chromium_chromium".
        let last = name.rsplit(['.', '_']).next().unwrap_or("");
        names.extend([name, last].map(str::to_lowercase));
    }
    names.retain(|n| !n.is_empty());
    names.dedup();
    Some(Incoming {
        note: Note {
            title: cut(title, MAX_TITLE),
            body: cut(&body, MAX_BODY),
            tag,
            from: 0,
        },
        sender: m["sender"].as_str().unwrap_or("").to_string(),
        names,
    })
}

/// Keeps repeats and floods back.
#[derive(Default)]
struct Filter {
    sent: VecDeque<(Instant, Note)>,
}

impl Filter {
    fn passes(&mut self, note: &Note, now: Instant) -> bool {
        while let Some((at, _)) = self.sent.front() {
            if now.duration_since(*at) < Duration::from_secs(60) {
                break;
            }
            self.sent.pop_front();
        }
        let repeated = |(at, n): &(Instant, Note)| n == note && now.duration_since(*at) < REPEAT;
        if self.sent.len() >= PER_MINUTE || self.sent.iter().any(repeated) {
            return false;
        }
        self.sent.push_back((now, note.clone()));
        true
    }
}

/// The process behind a name on the session bus.
async fn process_of(sender: &str) -> Option<u32> {
    let bus = "org.freedesktop.DBus";
    let out = tokio::process::Command::new("busctl")
        .args(["--user", "call", bus, "/org/freedesktop/DBus", bus])
        .args(["GetConnectionUnixProcessID", "s", sender])
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true)
        .output();
    let out = tokio::time::timeout(Duration::from_secs(5), out).await;
    // "u 1234"
    let out = String::from_utf8(out.ok()?.ok()?.stdout).ok()?;
    out.trim().strip_prefix("u ")?.parse().ok()
}

/// Reads the desktop's notifications for as long as the server runs.
pub fn spawn(push: Arc<Push>) {
    tokio::spawn(async move {
        let mut filter = Filter::default();
        let mut wait = 5;
        loop {
            let began = Instant::now();
            if let Err(e) = watch(&push, &mut filter).await {
                log::warn!("cannot read the desktop's notifications: {e}");
            }
            // The bus went away, or there is no busctl.
            wait = if began.elapsed().as_secs() > 60 {
                5
            } else {
                (wait * 2).min(600)
            };
            tokio::time::sleep(Duration::from_secs(wait)).await;
        }
    });
}

async fn watch(push: &Arc<Push>, filter: &mut Filter) -> Result<(), String> {
    let mut child = tokio::process::Command::new("busctl")
        .args(["--user", "--json=short", "monitor"])
        .arg("--match=type='method_call',interface='org.freedesktop.Notifications',member='Notify'")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("busctl: {e}"))?;
    let out = child.stdout.take().ok_or("busctl: no output")?;
    let mut lines = tokio::io::BufReader::new(out).lines();
    while let Some(line) = lines.next_line().await.map_err(|e| e.to_string())? {
        let Some(incoming) = parse(&line) else {
            continue;
        };
        if !push.wanted() {
            continue;
        }
        if filter.passes(&incoming.note, Instant::now()) {
            // On its own: a slow push service must not hold up the next one.
            let push = push.clone();
            tokio::spawn(async move { push.forward(incoming).await });
        }
    }
    let status = child.wait().await.map_err(|e| e.to_string())?;
    Err(format!("busctl ended: {status}"))
}

pub fn router(push: Arc<Push>) -> Router {
    Router::new()
        .route("/push/subscribe", post(subscribe))
        .route("/push/unsubscribe", post(unsubscribe))
        .route("/push/test", post(test))
        .route("/push/open", post(open))
        .with_state(push)
}

async fn subscribe(State(p): State<Arc<Push>>, Json(s): Json<Subscription>) -> Response {
    // Tries the keys, so that a wrong one shows now.
    if !s.endpoint.starts_with("https://") || encrypt(&s.keys, b"").is_err() {
        return (StatusCode::BAD_REQUEST, "invalid subscription").into_response();
    }
    p.add(s);
    StatusCode::NO_CONTENT.into_response()
}

#[derive(serde::Deserialize)]
struct Which {
    endpoint: String,
}

async fn unsubscribe(State(p): State<Arc<Push>>, Json(w): Json<Which>) -> StatusCode {
    p.remove(&w.endpoint);
    StatusCode::NO_CONTENT
}

#[derive(serde::Deserialize)]
struct Tapped {
    from: u64,
}

/// A notification was tapped: shows the window it came from.
async fn open(State(p): State<Arc<Push>>, Json(t): Json<Tapped>) -> StatusCode {
    let programs = p.programs.lock().clone();
    let Some((_, program)) = programs.into_iter().find(|(id, _)| *id == t.from) else {
        return StatusCode::NOT_FOUND;
    };
    let display = p.display.clone();
    let names = program.names.clone();
    let raise = move || crate::raise::raise(display.as_deref(), &program);
    match tokio::task::spawn_blocking(raise).await {
        Ok(Ok(true)) => StatusCode::NO_CONTENT,
        Ok(Ok(false)) => {
            // No window to raise (browser closed): launch it on the Muse page.
            if names.iter().any(|n| n == "chromium") {
                let mut cmd = std::process::Command::new("chromium");
                cmd.args(["--new-window", "https://muse.ai/"]);
                if let Some(d) = &p.display { cmd.env("DISPLAY", d); }
                match cmd.spawn() {
                    Ok(_) => return StatusCode::NO_CONTENT,
                    Err(e) => log::warn!("launching chromium for a notification: {e}"),
                }
            }
            StatusCode::NOT_FOUND
        }
        Ok(Err(e)) => {
            log::warn!("showing a notification's window: {e}");
            StatusCode::INTERNAL_SERVER_ERROR
        }
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR,
    }
}

/// Sends one to the browser that asks.
async fn test(State(p): State<Arc<Push>>, Json(w): Json<Which>) -> Response {
    let known = p.saved.lock().subscriptions.clone();
    let Some(s) = known.iter().find(|s| s.endpoint == w.endpoint) else {
        return (StatusCode::NOT_FOUND, "not subscribed").into_response();
    };
    let note = Note {
        title: "测试通知".into(),
        body: "桌面上的通知会像这样显示。".into(),
        tag: "voxl-test".into(),
        from: 0,
    };
    match p.send(s, &note).await {
        Ok(200..=299) => StatusCode::NO_CONTENT.into_response(),
        Ok(status) => (
            StatusCode::BAD_GATEWAY,
            format!("the push service said {status}"),
        )
            .into_response(),
        Err(e) => (StatusCode::BAD_GATEWAY, e).into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(app: &str, id: u32, summary: &str, body: &str, hints: serde_json::Value) -> String {
        serde_json::json!({
            "type": "method_call", "member": "Notify", "sender": ":1.5",
            "payload": {"type": "susssasa{sv}i", "data": [app, id, "", summary, body, [], hints, -1]},
        })
        .to_string()
    }

    #[test]
    fn reads_notifications() {
        let none = serde_json::json!({});
        let body = "<a href=\"https://a.example/\">a.example</a>\n\nTom &amp; <b>Jerry</b>: 1 < 2";
        let entry =
            serde_json::json!({"desktop-entry": {"type": "s", "data": "chromium_chromium"}});
        let i = parse(&line("Chromium", 0, "New message", body, entry)).unwrap();
        assert_eq!(i.sender, ":1.5");
        assert_eq!(i.names, ["chromium_chromium", "chromium"]);
        let n = i.note;
        assert_eq!(n.title, "New message");
        assert_eq!(n.body, "a.example\nTom & Jerry: 1 < 2");
        assert_eq!(n.tag, "");
        let n = parse(&line("app", 7, "", "x", none.clone())).unwrap().note;
        assert_eq!((n.title.as_str(), n.tag.as_str()), ("app", "app-7"));
        assert_eq!(parse(&line("", 0, " ", "", none.clone())), None);
        let volume = serde_json::json!({"synchronous": {"type": "s", "data": "volume"}});
        assert_eq!(parse(&line("volume", 0, "50%", "", volume)), None);
        assert_eq!(parse("not json"), None);
        // Fits into a push however long it is.
        let long = "长".repeat(5000);
        let n = parse(&line("app", 0, &long, &long, none)).unwrap().note;
        assert!(serde_json::to_vec(&n).unwrap().len() < 3500);
    }

    #[test]
    fn keeps_floods_back() {
        let note = |n: usize| Note {
            title: n.to_string(),
            body: String::new(),
            tag: String::new(),
            from: 0,
        };
        let mut f = Filter::default();
        let now = Instant::now();
        assert!(f.passes(&note(0), now));
        assert!(!f.passes(&note(0), now + Duration::from_secs(1)));
        assert!(f.passes(&note(0), now + Duration::from_secs(5)));
        let sent = (1..100).filter(|&n| f.passes(&note(n), now + Duration::from_secs(6)));
        assert_eq!(sent.count(), PER_MINUTE - 2);
        assert!(f.passes(&note(0), now + Duration::from_secs(70)));
    }

    #[test]
    fn remembers_who_subscribed_until_the_password_changes() {
        let file = std::env::temp_dir().join(format!("voxl-push-{}.json", std::process::id()));
        let open = |login: &str| Push::open(login.into(), Some(file.clone()), None).unwrap();
        let s = Subscription {
            endpoint: "https://push.example/1".into(),
            keys: Keys {
                p256dh: String::new(),
                auth: String::new(),
            },
        };
        let first = open("a");
        first.add(s.clone());
        first.add(s);
        let again = open("a");
        assert_eq!(again.public_key(), first.public_key());
        assert_eq!(again.saved.lock().subscriptions.len(), 1);
        assert!(open("b").saved.lock().subscriptions.is_empty());
        let _ = std::fs::remove_file(file);
    }
}

impl Push {
    // Only the device which explicitly requested this reminder.
    pub async fn reminder(&self, endpoint: &str, body: &str, tag: &str) {
        let sub = self
            .saved
            .lock()
            .subscriptions
            .iter()
            .find(|s| s.endpoint == endpoint)
            .cloned();
        if let Some(sub) = sub {
            let note = Note {
                title: "Voxl 任务提醒".into(),
                body: body.into(),
                tag: tag.into(),
                from: 0,
            };
            let _ = self.send(&sub, &note).await;
        }
    }
}
