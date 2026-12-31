//! The login: every request needs voxl's password, except the scripts and assets the page
//! loads before it can present one and the health check. A browser signs in on a page
//! (web/login.html) that gives it a session cookie and can stay signed in for a week (as an
//! app on the home screen, a trusted device, for good: see `trust`), or
//! opens a link with the password in `?token=`, which the page passes on to its socket and its
//! file requests. Programs send `Authorization: Bearer <password>` or Basic credentials
//! (`curl -u :<password>`), with any user name unless --basic-auth-user names one. An
//! address that keeps sending wrong passwords, whichever way, has to wait and is then locked
//! out (guesses.rs); browsers already signed in from there keep working. Who signed in and who
//! failed to is logged (logins.rs).

use crate::guesses::{Guesses, Tried, LOCKED};
use crate::logins::{Entry, How, Kind, Logins};
use axum::extract::{FromRequest, Query, Request, State};
use axum::http::{header, HeaderMap, Method, StatusCode, Uri};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use base64::Engine;
use ring::hmac;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

/// What the page fetches before it has the password, and the health check.
const PUBLIC: &[&str] = &[
    "/client.js",
    "/hls.js",
    "/worker.js",
    "/audio.js",
    "/mic.js",
    "/sw.js",
    "/favicon.ico",
    "/manifest.webmanifest",
    "/icon-180.png",
    "/icon-192.png",
    "/icon-512.png",
    "/inter.woff2",
    "/healthz",
];

/// How long a browser stays signed in, as in the noVNC setup.
const SESSION_SECONDS: u64 = 7 * 24 * 3600;
/// A trusted device's session, renewed whenever it opens the page: the longest browsers
/// keep a cookie.
const DEVICE_SECONDS: u64 = 400 * 24 * 3600;
/// Starts the id of a session that ends with the browser, at its user's wish.
const BRIEF: &str = "brief-";
const SESSION_COOKIE: &str = "voxl_session";

pub struct Login {
    /// The user name Basic credentials have to carry; any name when `None`.
    user: Option<String>,
    password: String,
    /// Sessions signed out before they ran out: id -> expiry. Kept on disk, since the
    /// cookies themselves outlive a restart.
    revoked: parking_lot::Mutex<HashMap<String, u64>>,
    revoked_file: Option<PathBuf>,
    /// Wrong passwords by the address they came from.
    guesses: Guesses,
    logins: Logins,
    /// The log isn't shown to those who may only watch (--read-only).
    read_only: bool,
    /// Which voxl this is (routes.rs): tickets are good for no other, whatever its password.
    pub place: String,
}

/// On a request from another origin's page: only a ticket may let it in, not the cookie the
/// browser sends along whoever asks (access.rs).
#[derive(Clone)]
pub struct Foreign;

/// How long a ticket is good for, unless its session ends before.
const TICKET_SECONDS: u64 = 7 * 24 * 3600;

impl Login {
    pub fn new(user: Option<String>, password: String) -> Self {
        Login {
            user,
            password,
            revoked: Default::default(),
            revoked_file: None,
            guesses: Guesses::default(),
            logins: Logins::default(),
            read_only: false,
            place: String::new(),
        }
    }

    /// From --enable-basic-auth (on unless false), --basic-auth-user and the password:
    /// --basic-auth-password, else VOXL_PASSWORD or SELKIES_BASIC_AUTH_PASSWORD, else a
    /// random one. `None` with the login off; the flag says whether the password was made
    /// up here, so the only way to learn it is the link voxl prints.
    pub fn from_args(a: &HashMap<String, String>) -> Option<(Self, bool)> {
        if !crate::truthy(a.get("enable-basic-auth"), true) {
            return None;
        }
        let given = a
            .get("basic-auth-password")
            .cloned()
            .or_else(|| std::env::var("VOXL_PASSWORD").ok())
            .or_else(|| std::env::var("SELKIES_BASIC_AUTH_PASSWORD").ok())
            .filter(|p| !p.is_empty());
        let generated = given.is_none();
        let password = given.unwrap_or_else(random_password);
        let user = a.get("basic-auth-user").filter(|u| !u.is_empty()).cloned();
        let mut login = Login::new(user, password);
        login.read_only = crate::truthy(a.get("read-only"), false);
        login.load_revoked();
        login.logins = Logins::load(state_file("logins.jsonl"));
        login.guesses.restore(&login.logins.entries());
        Some((login, generated))
    }

    pub fn password(&self) -> &str {
        &self.password
    }

    /// Stands for the user name and password, without giving them away.
    pub fn fingerprint(&self) -> String {
        let tag = hmac::sign(&self.session_key(), b"fingerprint");
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(tag)
    }

    /// Whether a request to `uri` with these headers may go through, wrong guesses aside.
    #[cfg(test)]
    fn admits(&self, uri: &Uri, headers: &HeaderMap) -> bool {
        PUBLIC.contains(&uri.path())
            || self.has_password(uri, headers)
            || self.has_session(headers, now())
    }

    /// The key session cookies are signed with: it follows from the password, so sessions
    /// survive a restart and end when the password changes.
    fn session_key(&self) -> hmac::Key {
        let context = format!(
            "voxl session\0{}\0{}",
            self.user.as_deref().unwrap_or(""),
            self.password
        );
        hmac::Key::new(hmac::HMAC_SHA256, context.as_bytes())
    }

    /// A session value good until `expires` (seconds since the epoch).
    fn session(&self, expires: u64) -> String {
        self.session_of("", expires)
    }

    /// The same, its id starting with `kind`.
    fn session_of(&self, kind: &str, expires: u64) -> String {
        let signed = format!("{expires}.{kind}{}", random_password());
        let tag = hmac::sign(&self.session_key(), signed.as_bytes());
        let tag = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(tag);
        format!("{signed}.{tag}")
    }

    /// The id and expiry of the session the request carries, if this voxl signed it and it
    /// is neither over nor signed out.
    fn current_session(&self, headers: &HeaderMap, now: u64) -> Option<(String, u64)> {
        headers
            .get_all(header::COOKIE)
            .iter()
            .filter_map(|v| v.to_str().ok())
            .flat_map(|v| v.split(';'))
            .filter_map(|c| c.trim().split_once('='))
            .filter(|(name, _)| *name == SESSION_COOKIE)
            .find_map(|(_, value)| {
                let (signed, tag) = value.rsplit_once('.')?;
                let (expires, id) = signed.split_once('.')?;
                let expires = expires.parse::<u64>().ok().filter(|&t| t > now)?;
                let tag = base64::engine::general_purpose::URL_SAFE_NO_PAD
                    .decode(tag)
                    .ok()?;
                hmac::verify(&self.session_key(), signed.as_bytes(), &tag).ok()?;
                (!self.revoked.lock().contains_key(id)).then(|| (id.to_string(), expires))
            })
    }

    fn ticket_tag(&self, signed: &str) -> hmac::Tag {
        let text = format!("ticket\0{}\0{signed}", self.place);
        hmac::sign(&self.session_key(), text.as_bytes())
    }

    /// Lets the page that sends this request open its WebSocket at another address of this
    /// voxl, where it has no cookie. Good for nothing else, and ends with the session. The
    /// flag: whether the browser may remember it.
    pub fn ticket(&self, uri: &Uri, headers: &HeaderMap) -> Option<(String, bool)> {
        let now = now();
        let (id, expires) = match self.current_session(headers, now) {
            Some(session) => session,
            // In a frame there may be no cookie, just the password in the address.
            None if self.has_password(uri, headers) => {
                (format!("{BRIEF}{}", random_password()), now + 24 * 3600)
            }
            None => return None,
        };
        let signed = format!("{}.{id}", expires.min(now + TICKET_SECONDS));
        let tag = self.ticket_tag(&signed);
        let tag = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(tag);
        Some((format!("{signed}.{tag}"), !id.starts_with(BRIEF)))
    }

    fn has_ticket(&self, ticket: &str, now: u64) -> bool {
        let Some((signed, tag)) = ticket.rsplit_once('.') else {
            return false;
        };
        let Some((expires, id)) = signed.split_once('.') else {
            return false;
        };
        let right =
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(self.ticket_tag(signed));
        same(tag, &right)
            && expires.parse::<u64>().is_ok_and(|t| t > now)
            && !self.revoked.lock().contains_key(id)
    }

    pub(crate) fn has_session(&self, headers: &HeaderMap, now: u64) -> bool {
        self.current_session(headers, now).is_some()
    }

    fn load_revoked(&mut self) {
        self.revoked_file = state_file("signed-out.json");
        let saved = self
            .revoked_file
            .as_ref()
            .and_then(|f| std::fs::read(f).ok());
        if let Some(saved) = saved.and_then(|b| serde_json::from_slice(&b).ok()) {
            self.revoked = parking_lot::Mutex::new(saved);
        }
    }

    fn revoke(&self, id: String, expires: u64) {
        let mut revoked = self.revoked.lock();
        let now = now();
        revoked.retain(|_, &mut t| t > now);
        revoked.insert(id, expires);
        if let Some(file) = &self.revoked_file {
            let _ = file.parent().map(std::fs::create_dir_all);
            let saved = serde_json::to_vec(&*revoked).unwrap_or_default();
            if let Err(e) = std::fs::write(file, saved) {
                log::warn!("remembering a sign-out in {}: {e}", file.display());
            }
        }
    }

    /// The Set-Cookie value that signs a browser in.
    fn cookie(&self, headers: &HeaderMap, stay: Stay) -> String {
        let (value, age) = match stay {
            Stay::Brief => (self.session_of(BRIEF, now() + 24 * 3600), String::new()),
            Stay::Week => (
                self.session(now() + SESSION_SECONDS),
                format!("; Max-Age={SESSION_SECONDS}"),
            ),
            Stay::Device => (
                self.session(now() + DEVICE_SECONDS),
                format!("; Max-Age={DEVICE_SECONDS}"),
            ),
        };
        format!(
            "{SESSION_COOKIE}={value}; Path=/; HttpOnly; SameSite=Lax{age}{}",
            secure(headers)
        )
    }

    /// What the request sends as its password, right or wrong, to tell guesses apart.
    fn attempt(uri: &Uri, headers: &HeaderMap) -> Option<String> {
        let authorization = headers
            .get(header::AUTHORIZATION)
            .map(|v| String::from_utf8_lossy(v.as_bytes()).into_owned());
        let token = Query::<HashMap<String, String>>::try_from_uri(uri)
            .ok()
            .and_then(|mut q| q.0.remove("token"));
        match (authorization, token) {
            (None, None) => None,
            (a, t) => Some(format!(
                "{}\0{}",
                a.unwrap_or_default(),
                t.unwrap_or_default()
            )),
        }
    }

    /// Whether the request itself carries the password. Only this may start a session.
    fn has_password(&self, uri: &Uri, headers: &HeaderMap) -> bool {
        let authorization = headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.trim().split_once(' '));
        if let Some((scheme, credentials)) = authorization {
            let credentials = credentials.trim();
            if scheme.eq_ignore_ascii_case("bearer") && same(credentials, &self.password) {
                return true;
            }
            if scheme.eq_ignore_ascii_case("basic") && self.basic(credentials) {
                return true;
            }
        }
        Query::<HashMap<String, String>>::try_from_uri(uri)
            .ok()
            .and_then(|q| q.0.get("token").map(|t| same(t, &self.password)))
            .unwrap_or(false)
    }

    /// Basic credentials (`user:password` in base64) with the password and, if one is
    /// set, the user name.
    fn basic(&self, encoded: &str) -> bool {
        let Some(decoded) = base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .ok()
            .and_then(|b| String::from_utf8(b).ok())
        else {
            return false;
        };
        let Some((user, password)) = decoded.split_once(':') else {
            return false;
        };
        let user_ok = self.user.as_deref().is_none_or(|u| same(user, u));
        same(password, &self.password) && user_ok
    }
}

/// Where voxl keeps a file between restarts.
pub fn state_file(name: &str) -> Option<PathBuf> {
    let dir = std::env::var_os("XDG_STATE_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/state")));
    dir.map(|d| d.join("voxl").join(name))
}

/// How long a browser stays signed in: until it closes, for a week, or for good.
#[derive(Clone, Copy)]
enum Stay {
    Brief,
    Week,
    Device,
}

/// Compares in time that depends only on the lengths, not on where the bytes differ.
pub fn same(a: &str, b: &str) -> bool {
    a.len() == b.len()
        && a.bytes()
            .zip(b.bytes())
            .fold(0, |diff, (x, y)| diff | (x ^ y))
            == 0
}

pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

/// 128 random bits as 32 hex digits.
pub fn random_password() -> String {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).expect("random password");
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Cookies are HTTPS-only when the page came over HTTPS through a proxy.
fn secure(headers: &HeaderMap) -> &'static str {
    match headers.get("x-forwarded-proto").map(|v| v.as_bytes()) {
        Some(b"https") => "; Secure",
        _ => "",
    }
}

fn login_page(problem: Option<&str>) -> Response {
    login_form(problem, false)
}
fn login_form(problem: Option<&str>, cli: bool) -> Response {
    let page = include_str!("../web/login.html")
        .replace(
            "action=\"login\"",
            if cli {
                "action=\"login?cli\""
            } else {
                "action=\"login\""
            },
        )
        .replace("{{hidden}}", if problem.is_some() { "" } else { "hidden" })
        .replace("{{problem}}", problem.unwrap_or(""));
    (
        StatusCode::UNAUTHORIZED,
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        page,
    )
        .into_response()
}

/// The answer to an address that is locked out for another `wait` seconds.
fn locked(wait: u64, html: bool) -> Response {
    let mut resp = if html {
        login_page(Some(&waiting(wait)))
    } else {
        "too many wrong passwords, try again later".into_response()
    };
    *resp.status_mut() = StatusCode::TOO_MANY_REQUESTS;
    resp.headers_mut().insert(header::RETRY_AFTER, wait.into());
    resp
}

/// Tells people how long that is, and what else they can do about a long one.
fn waiting(wait: u64) -> String {
    if wait <= 3600 {
        let minutes = wait.div_ceil(60);
        return format!("密码连续错误,请 {minutes} 分钟后再试。");
    }
    let hours = wait.div_ceil(3600);
    format!(
        "密码连续错误太多次,这个地址已被锁住,请 {hours} 小时后再试,\
         或在已登录的设备上解锁:设置 → 登录记录。"
    )
}

impl Login {
    /// Checks a password against the ones before from that address, and logs it.
    async fn tried(&self, who: &Who, how: How, guess: &str, right: bool) -> Tried {
        let now = now();
        let tried = self.guesses.tried(&who.from, guess, right, now);
        let entry = |kind, times, wait: u64| Entry {
            at: now,
            kind,
            from: who.from.clone(),
            how,
            agent: who.agent.clone(),
            times,
            wait: wait as u32,
        };
        match tried {
            Tried::Right => self.logins.add(entry(Kind::Right, 0, 0)),
            Tried::Wrong { times, wait } => {
                let from = &who.from;
                log::warn!("wrong password from {from}, {times} in a row; {wait} s to wait");
                self.logins.add(entry(Kind::Wrong, times, wait));
            }
            Tried::Again | Tried::Locked(_) => {}
        }
        if matches!(tried, Tried::Wrong { .. } | Tried::Again) {
            // Slows down guessing.
            tokio::time::sleep(std::time::Duration::from_secs(1)).await;
        }
        tried
    }

    /// The log for the settings, the newest first.
    fn log(&self, who: &Who) -> Response {
        let mut entries = self.logins.entries();
        entries.reverse();
        let waiting = self.guesses.waiting(now());
        let log = serde_json::json!({
            "entries": entries, "waiting": waiting, "you": who.from, "locked": LOCKED,
        });
        ([(header::CACHE_CONTROL, "no-store")], axum::Json(log)).into_response()
    }

    fn unlock(&self, who: &Who, from: String) -> Response {
        if !self.guesses.unlock(&from) {
            return StatusCode::NOT_FOUND.into_response();
        }
        log::info!("{} unlocked {from}", who.from);
        self.logins.add(Entry {
            at: now(),
            kind: Kind::Unlocked,
            from,
            how: How::Page,
            agent: who.agent.clone(),
            times: 0,
            wait: 0,
        });
        StatusCode::NO_CONTENT.into_response()
    }
}

/// Who sends a request.
struct Who {
    from: String,
    agent: String,
}

impl Who {
    fn new(req: &Request) -> Self {
        let agent = req.headers().get(header::USER_AGENT);
        Who {
            from: crate::guesses::sender(req),
            agent: agent
                .map(|v| String::from_utf8_lossy(v.as_bytes()).into_owned())
                .unwrap_or_default(),
        }
    }
}

#[derive(serde::Deserialize)]
struct Unlock {
    from: String,
}

#[derive(serde::Deserialize)]
struct SignIn {
    #[serde(default)]
    password: String,
    remember: Option<String>,
}

async fn sign_in(login: &Login, who: &Who, req: Request) -> Response {
    let cli = req.uri().query() == Some("cli");
    let headers = req.headers().clone();
    let Ok(form) = axum::Form::<SignIn>::from_request(req, &()).await else {
        return login_page(None);
    };
    let right = same(&form.password, &login.password);
    match login.tried(who, How::Page, &form.password, right).await {
        Tried::Right => {}
        Tried::Wrong { wait, .. } if wait > 0 => return locked(wait, true),
        Tried::Wrong { .. } | Tried::Again => {
            return login_form(Some("密码不对,请重试。"), cli);
        }
        Tried::Locked(wait) => return locked(wait, true),
    }
    let stay = match form.remember.as_deref() {
        None => Stay::Brief,
        Some("device") => Stay::Device,
        Some(_) => Stay::Week,
    };
    let cookie = login.cookie(&headers, stay);
    (
        StatusCode::SEE_OTHER,
        [
            (
                header::LOCATION,
                if cli { "./cli" } else { "./" }.to_string(),
            ),
            (header::SET_COOKIE, cookie),
        ],
    )
        .into_response()
}

/// The page runs as an app on the home screen: its device stays signed in, unless its user
/// chose not to be remembered. Changing the password ends this, as it does every session.
fn trust(login: &Login, headers: &HeaderMap) -> Response {
    match login.current_session(headers, now()) {
        None => StatusCode::UNAUTHORIZED.into_response(),
        Some((id, _)) if id.starts_with(BRIEF) => StatusCode::NO_CONTENT.into_response(),
        Some(_) => (
            StatusCode::NO_CONTENT,
            [(header::SET_COOKIE, login.cookie(headers, Stay::Device))],
        )
            .into_response(),
    }
}

fn sign_out(login: &Login, headers: &HeaderMap) -> Response {
    if let Some((id, expires)) = login.current_session(headers, now()) {
        login.revoke(id, expires);
    }
    let cookie = format!(
        "{SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0{}",
        secure(headers)
    );
    (StatusCode::NO_CONTENT, [(header::SET_COOKIE, cookie)]).into_response()
}

/// Middleware for every route: a request without the password gets the login page (or, from
/// a program, 401 with a Basic challenge) instead of the handler's answer.
pub async fn check(State(login): State<Arc<Login>>, req: Request, next: Next) -> Response {
    let who = Who::new(&req);
    // Workspace subpaths use the front door's single sign-in and revocation list.
    let path = req.uri().path();
    let auth_path = path
        .strip_prefix("/w/")
        .and_then(|s| s.split_once('/'))
        .filter(|(n, _)| n.parse::<u8>().is_ok())
        .map_or(path, |(_, rest)| &path[path.len() - rest.len() - 1..]);
    if req.method() == Method::POST {
        match auth_path {
            "/login" => return sign_in(&login, &who, req).await,
            "/trust" => return trust(&login, req.headers()),
            "/logout" => return sign_out(&login, req.headers()),
            _ => {}
        }
    }
    // The phone's own player may ask without the cookie; what it asks for has a token.
    #[cfg(target_os = "linux")]
    let player = req.method() == Method::GET && crate::watch::is_file(auth_path);
    #[cfg(not(target_os = "linux"))]
    let player = false;
    if player || PUBLIC.contains(&auth_path) {
        return next.run(req).await;
    }
    if auth_path == "/ws" {
        if crate::routes::probe(req.uri()).is_some() {
            return next.run(req).await;
        }
        if crate::routes::ticket(req.headers()).is_some_and(|t| login.has_ticket(t, now())) {
            return next.run(req).await;
        }
        if req.extensions().get::<Foreign>().is_some() {
            return (StatusCode::UNAUTHORIZED, "sign in again").into_response();
        }
    }
    let html = req
        .headers()
        .get(header::ACCEPT)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.contains("text/html"));
    // A session goes first: a signed-in page isn't held up by the wrong guesses of others
    // behind the same address, nor by an outdated password in its own link.
    let session = login.has_session(req.headers(), now());
    let mut password = false;
    if let Some(attempt) = Login::attempt(req.uri(), req.headers()) {
        password = login.has_password(req.uri(), req.headers());
        if password || !session {
            let how = match req.headers().contains_key(header::AUTHORIZATION) {
                true => How::Program,
                false => How::Link,
            };
            match login.tried(&who, how, &attempt, password).await {
                Tried::Right | Tried::Wrong { .. } | Tried::Again => {}
                Tried::Locked(_) if session => password = false,
                Tried::Locked(wait) => return locked(wait, html),
            }
        }
    }
    if password || session {
        match (req.method(), auth_path) {
            (_, "/logins" | "/logins/unlock") if login.read_only => {
                return StatusCode::FORBIDDEN.into_response();
            }
            (&Method::GET, "/logins") => return login.log(&who),
            (&Method::POST, "/logins/unlock") => {
                return match axum::Json::<Unlock>::from_request(req, &()).await {
                    Ok(axum::Json(Unlock { from })) => login.unlock(&who, from),
                    Err(e) => e.into_response(),
                };
            }
            _ => {}
        }
        // Opening the page with the password signs the browser in.
        let sign_in = password && matches!(auth_path, "/" | "/index.html" | "/cli");
        let cookie = sign_in.then(|| login.cookie(req.headers(), Stay::Week));
        let mut resp = next.run(req).await;
        if let Some(v) = cookie.and_then(|c| c.parse().ok()) {
            resp.headers_mut().append(header::SET_COOKIE, v);
        }
        return resp;
    }
    if html {
        if auth_path == "/cli" {
            return login_form(None, true);
        }
        return login_page(None);
    }
    // The page's own requests after a session ended: a challenge would make the browser
    // open its password prompt over the page, which reloads to the login page itself.
    if req.headers().contains_key("sec-fetch-mode") {
        return (StatusCode::UNAUTHORIZED, "sign in again").into_response();
    }
    log::debug!("no password: {} {}", req.method(), req.uri().path());
    (
        StatusCode::UNAUTHORIZED,
        [(
            header::WWW_AUTHENTICATE,
            r#"Basic realm="voxl", charset="UTF-8""#,
        )],
        "voxl needs its password: open the link voxl printed when it started, sign in when \
         the browser asks, or send Authorization: Bearer <password>",
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    fn admitted(login: &Login, uri: &str, authorization: Option<&str>) -> bool {
        let mut headers = HeaderMap::new();
        if let Some(a) = authorization {
            headers.insert(header::AUTHORIZATION, HeaderValue::from_str(a).unwrap());
        }
        login.admits(&uri.parse().unwrap(), &headers)
    }

    fn basic(user_password: &str) -> String {
        format!(
            "Basic {}",
            base64::engine::general_purpose::STANDARD.encode(user_password)
        )
    }

    /// A login with a password made up at runtime, as voxl makes one, and the password.
    fn with_random_password(user: Option<&str>) -> (Login, String) {
        let password = random_password();
        (
            Login::new(user.map(str::to_string), password.clone()),
            password,
        )
    }

    #[test]
    fn requests_without_the_password_are_refused() {
        let (login, pw) = with_random_password(None);
        let wrong = &pw[1..];
        for uri in [
            "/",
            "/index.html",
            "/ws",
            "/screenshot",
            "/files/list?path=",
            "/wait?idle=500",
            "/stats",
        ] {
            assert!(!admitted(&login, uri, None), "{uri}");
            assert!(
                !admitted(&login, uri, Some(&format!("Bearer {wrong}"))),
                "{uri}"
            );
            assert!(
                !admitted(&login, &format!("{uri}?token={wrong}"), None),
                "{uri}"
            );
        }
        // What the page loads before it can present the password, and health checks.
        for uri in [
            "/client.js",
            "/worker.js?token=x",
            "/inter.woff2",
            "/healthz",
        ] {
            assert!(admitted(&login, uri, None), "{uri}");
        }
    }

    #[test]
    fn each_way_of_sending_the_password_is_accepted() {
        let (login, pw) = with_random_password(None);
        assert!(admitted(
            &login,
            "/screenshot",
            Some(&format!("Bearer {pw}"))
        ));
        assert!(admitted(
            &login,
            "/screenshot",
            Some(&format!("bearer {pw}"))
        ));
        // Basic, with any user name (curl -u :password sends an empty one).
        assert!(admitted(&login, "/", Some(&basic(&format!(":{pw}")))));
        assert!(admitted(&login, "/", Some(&basic(&format!("me:{pw}")))));
        assert!(!admitted(
            &login,
            "/",
            Some(&basic(&format!("me:{}", &pw[1..])))
        ));
        assert!(!admitted(&login, "/", Some("Basic not-base64!")));
        // The link's query, decoded (here every byte is percent-encoded), beside the
        // page's other parameters.
        let encoded: String = pw.bytes().map(|b| format!("%{b:02X}")).collect();
        assert!(admitted(&login, &format!("/?stats&token={encoded}"), None));
        assert!(admitted(&login, &format!("/ws?token={pw}"), None));
        assert!(!admitted(&login, &format!("/ws?token={}", &pw[1..]), None));
    }

    #[test]
    fn sessions_need_the_password_and_run_out() {
        let (login, pw) = with_random_password(Some("ubuntu"));
        let cookie = |v: &str| {
            let mut h = HeaderMap::new();
            h.insert(
                header::COOKIE,
                format!("a=b; voxl_session={v}").parse().unwrap(),
            );
            h
        };
        let good = login.session(1000);
        assert!(login.has_session(&cookie(&good), 999));
        assert!(!login.has_session(&cookie(&good), 1000));
        // A later expiry with the old signature, and values nobody signed.
        assert_ne!(good, login.session(1000));
        let forged = good.replacen("1000", "2000", 1);
        for bad in [forged.as_str(), "", "2000.", "2000"] {
            assert!(!login.has_session(&cookie(bad), 999), "{bad}");
        }
        // Restarting with the same password keeps sessions; changing it ends them.
        let again = Login::new(Some("ubuntu".into()), pw.clone());
        assert!(again.has_session(&cookie(&good), 999));
        let changed = Login::new(Some("ubuntu".into()), format!("{pw}x"));
        assert!(!changed.has_session(&cookie(&good), 999));
        // Signing out ends that session only.
        let other = login.session(1000);
        let (id, _) = login.current_session(&cookie(&good), 999).unwrap();
        login.revoke(id, now() + 60);
        assert!(!login.has_session(&cookie(&good), 999));
        assert!(login.has_session(&cookie(&other), 999));
        // Public paths are served without the password but don't count as having it.
        let none = HeaderMap::new();
        for path in PUBLIC {
            let uri: Uri = path.parse().unwrap();
            assert!(login.admits(&uri, &none) && !login.has_password(&uri, &none));
        }
    }

    #[test]
    fn an_installed_page_stays_signed_in() {
        let (login, _) = with_random_password(None);
        let ask = |value: &str| {
            let mut h = HeaderMap::new();
            let cookie = format!("{SESSION_COOKIE}={value}");
            h.insert(header::COOKIE, cookie.parse().unwrap());
            trust(&login, &h)
        };
        let resp = ask(&login.session(now() + 60));
        let set = resp.headers()[header::SET_COOKIE].to_str().unwrap();
        assert!(set.contains(&format!("Max-Age={DEVICE_SECONDS}")));
        let value = set.split([';', '=']).nth(1).unwrap();
        assert!(ask(value).headers().contains_key(header::SET_COOKIE));
        // Not without a session, nor for one that was to end with the browser.
        assert_eq!(ask("x").status(), StatusCode::UNAUTHORIZED);
        let brief = login.session_of(BRIEF, now() + 60);
        assert_eq!(ask(&brief).status(), StatusCode::NO_CONTENT);
        assert!(!ask(&brief).headers().contains_key(header::SET_COOKIE));
    }

    #[test]
    fn basic_auth_user_has_to_match_when_set() {
        let (login, pw) = with_random_password(Some("ubuntu"));
        assert!(admitted(&login, "/", Some(&basic(&format!("ubuntu:{pw}")))));
        assert!(!admitted(&login, "/", Some(&basic(&format!("root:{pw}")))));
        // The user name only applies to Basic credentials.
        assert!(admitted(&login, "/", Some(&format!("Bearer {pw}"))));
        assert!(admitted(&login, &format!("/?token={pw}"), None));
    }

    #[test]
    fn password_comes_from_the_flag_or_is_generated() {
        let args = |v: &[(&str, &str)]| -> HashMap<String, String> {
            v.iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect()
        };
        assert!(Login::from_args(&args(&[("enable-basic-auth", "false")])).is_none());
        let given = random_password();
        let (login, generated) =
            Login::from_args(&args(&[("basic-auth-password", &given)])).unwrap();
        assert_eq!((login.password(), generated), (given.as_str(), false));
        // Without a password from the environment, an empty one counts as none and each
        // start makes up a different one.
        if std::env::var_os("VOXL_PASSWORD").is_none()
            && std::env::var_os("SELKIES_BASIC_AUTH_PASSWORD").is_none()
        {
            let (a, generated) = Login::from_args(&args(&[("basic-auth-password", "")])).unwrap();
            let (b, _) = Login::from_args(&args(&[])).unwrap();
            assert!(generated);
            assert_eq!(a.password().len(), 32);
            assert_ne!(a.password(), b.password());
        }
    }
}
