//! The ways to this voxl. It may have several addresses: its own, and relays or tunnels that
//! lead to it. Which is the fastest depends on where the viewer is, so the page measures them
//! (web/src/routes.ts) and connects over the best, wherever it was loaded from. The list is
//! made in the settings and kept here.
//!
//! The page has its session's cookie for the address it came from only. To the others it
//! shows a ticket (login.rs), and before it does, voxl proves there that it is the same one.

use crate::login::{same, state_file, Login};
use axum::body::Bytes;
use axum::extract::ws::{Message, WebSocket};
use axum::extract::{DefaultBodyLimit, Query, State};
use axum::http::{header, HeaderMap, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use base64::Engine;
use ring::hmac;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

/// More are not worth measuring.
const MOST: usize = 12;
const NAME_CHARS: usize = 40;
const URL_BYTES: usize = 300;
/// How long a page may measure with one pass: it gets a new one each time it opens.
const PASS_SECONDS: u64 = 7 * 24 * 3600;
/// What a page gets to see how much a way carries: some three round trips' worth.
const LOAD: usize = 64 << 10;

#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Route {
    pub name: String,
    /// Where the page would be, with a `/` at the end.
    pub url: String,
    /// Listed but not used.
    #[serde(default)]
    pub off: bool,
}

#[derive(serde::Serialize, serde::Deserialize)]
struct Saved {
    /// This voxl's, to tell it from others.
    key: String,
    routes: Vec<Route>,
}

pub struct Routes {
    file: Option<PathBuf>,
    read_only: bool,
    key: hmac::Key,
    key_text: String,
    list: parking_lot::RwLock<Vec<Route>>,
}

/// An address as the page writes it: scheme, host, port, path up to the last `/`.
fn address(url: &str) -> Result<String, String> {
    let uri: Uri = url.trim().parse().map_err(|_| "not an address")?;
    let authority = uri.authority().ok_or("not an address")?;
    let host = authority.host().trim_matches(['[', ']']);
    if host.is_empty() || authority.as_str().contains('@') || url.len() > URL_BYTES {
        return Err("not an address".into());
    }
    let here = host == "localhost"
        || host
            .parse::<std::net::IpAddr>()
            .is_ok_and(|a| a.is_loopback());
    // Browsers decode the picture on HTTPS pages and on this machine only.
    match uri.scheme_str() {
        Some("https") => {}
        Some("http") if here => {}
        _ => return Err("not https".into()),
    }
    let path = uri.path();
    let path = &path[..=path.rfind('/').unwrap_or(0)];
    let path = if path.is_empty() { "/" } else { path };
    Ok(format!(
        "{}://{}{path}",
        uri.scheme_str().unwrap_or("https"),
        authority.as_str().to_ascii_lowercase()
    ))
}

impl Routes {
    pub fn load(read_only: bool) -> Self {
        Self::open(state_file("routes.json"), read_only)
    }

    #[cfg(test)]
    pub fn none() -> Self {
        Self::open(None, false)
    }

    fn open(file: Option<PathBuf>, read_only: bool) -> Self {
        let text = file.as_ref().and_then(|f| std::fs::read(f).ok());
        let saved = text.and_then(|json| {
            serde_json::from_slice::<Saved>(&json)
                .inspect_err(|e| log::warn!("the saved routes are unusable: {e}"))
                .ok()
        });
        let new = saved.is_none();
        let saved = saved.unwrap_or_else(|| Saved {
            key: crate::login::random_password(),
            routes: vec![],
        });
        let routes = Routes {
            file,
            read_only,
            key: hmac::Key::new(hmac::HMAC_SHA256, saved.key.as_bytes()),
            key_text: saved.key,
            list: saved.routes.into(),
        };
        if new {
            // Kept, so that what the pages have stays good after a restart.
            if let Err(e) = routes.write(&[]) {
                log::warn!("keeping the routes: {e}");
            }
        }
        routes
    }

    fn write(&self, routes: &[Route]) -> std::io::Result<()> {
        let Some(file) = &self.file else {
            return Ok(());
        };
        file.parent().map(std::fs::create_dir_all).transpose()?;
        let saved = serde_json::to_vec_pretty(&Saved {
            key: self.key_text.clone(),
            routes: routes.to_vec(),
        })?;
        let part = file.with_extension("json.part");
        let _ = std::fs::remove_file(&part);
        let mut options = std::fs::OpenOptions::new();
        let out = crate::logins::private(options.write(true).create_new(true)).open(&part)?;
        std::io::Write::write_all(&mut &out, &saved)?;
        std::fs::rename(&part, file)
    }

    fn set(&self, sent: Vec<Route>) -> Result<(), String> {
        if sent.len() > MOST {
            return Err("too many".into());
        }
        let mut routes: Vec<Route> = vec![];
        for r in sent {
            let url = address(&r.url)?;
            if routes.iter().any(|o| o.url == url) {
                return Err("twice".into());
            }
            let name: String = r.name.trim().chars().take(NAME_CHARS).collect();
            let off = r.off;
            routes.push(Route { name, url, off });
        }
        let mut list = self.list.write();
        self.write(&routes).map_err(|e| {
            log::warn!("keeping the routes: {e}");
            "cannot save".to_string()
        })?;
        *list = routes;
        Ok(())
    }

    fn sign(&self, what: &str) -> String {
        base64::engine::general_purpose::URL_SAFE_NO_PAD
            .encode(hmac::sign(&self.key, what.as_bytes()))
    }

    /// Names this voxl, without giving its key away.
    pub fn place(&self) -> String {
        self.sign("place")
    }

    /// Whether the list has an address with this host name.
    pub fn has_host(&self, name: &str) -> bool {
        self.list.read().iter().any(|r| {
            let uri = r.url.parse::<Uri>().ok();
            uri.and_then(|u| u.host().map(|h| h == name)) == Some(true)
        })
    }

    /// Whether one of the list's pages has this origin (`scheme://host[:port]`).
    pub fn has_origin(&self, origin: &str) -> bool {
        let list = self.list.read();
        list.iter().any(|r| {
            let rest = r.url.strip_prefix(origin);
            rest.is_some_and(|rest| rest.starts_with('/'))
        })
    }

    fn pass(&self, now: u64) -> String {
        let signed = format!("{}.{}", now + PASS_SECONDS, crate::login::random_password());
        format!("{signed}.{}", self.sign(&format!("pass\0{signed}")))
    }

    /// What this voxl answers to a page that measures with one of its passes.
    fn proof(&self, pass: &str, now: u64) -> Option<String> {
        let (signed, tag) = pass.rsplit_once('.')?;
        let expires: u64 = signed.split_once('.')?.0.parse().ok()?;
        let good = expires > now && same(tag, &self.sign(&format!("pass\0{signed}")));
        good.then(|| self.sign(&format!("proof\0{pass}")))
    }
}

/// `/ws?probe=…` only measures a way. It gives nothing away, so it needs no login.
pub fn probe(uri: &Uri) -> Option<String> {
    let query = Query::<HashMap<String, String>>::try_from_uri(uri).ok()?;
    query.0.get("probe").cloned()
}

/// The ticket a page shows with its WebSocket. Browsers let it send no header but the
/// protocols it speaks, and in the address it would end up in the logs of proxies.
pub fn ticket(headers: &HeaderMap) -> Option<&str> {
    headers
        .get_all(header::SEC_WEBSOCKET_PROTOCOL)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .find_map(|p| p.trim().strip_prefix("ticket."))
}

/// Answers what the page sends, at once, for as long as measuring takes.
pub async fn answer(mut socket: WebSocket, routes: Arc<Routes>, pass: String) {
    static NOISE: OnceLock<Bytes> = OnceLock::new();
    let proof = routes.proof(&pass, crate::login::now());
    let known = proof.is_some();
    let first = proof.unwrap_or_else(|| "other".into());
    if socket.send(Message::Text(first.into())).await.is_err() || !known {
        return;
    }
    let mut loads = 0;
    let talk = async {
        for _ in 0..64 {
            let Some(Ok(msg)) = socket.recv().await else {
                break;
            };
            let reply = match msg {
                Message::Text(t) if t.as_str() == "load" && loads < 2 => {
                    loads += 1;
                    Message::Binary(
                        NOISE
                            .get_or_init(|| {
                                let mut noise = vec![0; LOAD];
                                let _ = getrandom::fill(&mut noise);
                                noise.into()
                            })
                            .clone(),
                    )
                }
                Message::Text(t) if t.len() <= 32 => Message::Text(t),
                Message::Ping(_) | Message::Pong(_) => continue,
                _ => break,
            };
            if socket.send(reply).await.is_err() {
                break;
            }
        }
    };
    let _ = tokio::time::timeout(Duration::from_secs(20), talk).await;
}

struct Kit {
    routes: Arc<Routes>,
    login: Option<Arc<Login>>,
}

/// The list, and what the page needs to measure and use it.
fn describe(kit: &Kit, uri: &Uri, headers: &HeaderMap) -> Response {
    let now = crate::login::now();
    let pass = kit.routes.pass(now);
    let ticket = kit.login.as_ref().and_then(|l| l.ticket(uri, headers));
    let (ticket, keep) = ticket.map_or((None, true), |(t, keep)| (Some(t), keep));
    let body = serde_json::json!({
        "routes": *kit.routes.list.read(),
        "proof": kit.routes.proof(&pass, now),
        "pass": pass,
        "ticket": ticket,
        // Whether the browser may remember the ticket, as it does its session.
        "keep": keep,
        "readOnly": kit.routes.read_only,
    });
    ([(header::CACHE_CONTROL, "no-store")], axum::Json(body)).into_response()
}

async fn list(State(kit): State<Arc<Kit>>, uri: Uri, headers: HeaderMap) -> Response {
    describe(&kit, &uri, &headers)
}

async fn change(
    State(kit): State<Arc<Kit>>,
    uri: Uri,
    headers: HeaderMap,
    axum::Json(sent): axum::Json<Vec<Route>>,
) -> Response {
    if kit.routes.read_only {
        return (StatusCode::FORBIDDEN, "read-only").into_response();
    }
    match kit.routes.set(sent) {
        Ok(()) => describe(&kit, &uri, &headers),
        Err(e) => (StatusCode::BAD_REQUEST, e).into_response(),
    }
}

pub fn router(routes: Arc<Routes>, login: Option<Arc<Login>>) -> Router {
    Router::new()
        .route("/routes", get(list).post(change))
        .layer(DefaultBodyLimit::max(16 << 10))
        .with_state(Arc::new(Kit { routes, login }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn route(name: &str, url: &str) -> Route {
        Route {
            name: name.into(),
            url: url.into(),
            off: false,
        }
    }

    #[test]
    fn addresses_are_written_one_way() {
        for (sent, kept) in [
            ("https://a.example", "https://a.example/"),
            ("https://A.Example:8443/", "https://a.example:8443/"),
            (
                "https://a.example/desk/index.html?token=x",
                "https://a.example/desk/",
            ),
            ("https://[2001:db8::1]:8443", "https://[2001:db8::1]:8443/"),
            ("http://127.0.0.1:7011/", "http://127.0.0.1:7011/"),
        ] {
            assert_eq!(address(sent).as_deref(), Ok(kept));
        }
        for bad in [
            "",
            "a.example",
            "http://a.example/",
            "ftp://a.example/",
            "https://user@a.example/",
            "https:///x",
        ] {
            assert!(address(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn the_list_is_kept_with_the_key() {
        let dir = std::env::temp_dir().join(format!("voxl-routes-{}", std::process::id()));
        let file = dir.join("routes.json");
        let routes = Routes::open(Some(file.clone()), false);
        let pass = routes.pass(1000);
        let proof = routes.proof(&pass, 1000);
        assert!(proof.is_some());
        routes
            .set(vec![
                route(" 直连 ", "https://192.0.2.1:8443"),
                route("中转", "https://relay.example/"),
            ])
            .unwrap();
        assert!(routes
            .set(vec![route("x", "http://relay.example")])
            .is_err());
        assert!(routes
            .set(vec![
                route("x", "https://relay.example"),
                route("y", "https://relay.example/")
            ])
            .is_err());
        let again = Routes::open(Some(file), false);
        assert_eq!(
            *again.list.read(),
            [
                route("直连", "https://192.0.2.1:8443/"),
                route("中转", "https://relay.example/")
            ]
        );
        assert_eq!(again.proof(&pass, 1000), proof);
        assert_eq!(again.place(), routes.place());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn hosts_and_origins_come_from_the_list() {
        let routes = Routes::open(None, false);
        routes
            .set(vec![route("中转", "https://relay.example:8443/desk/")])
            .unwrap();
        assert!(routes.has_host("relay.example"));
        assert!(!routes.has_host("other.example"));
        assert!(routes.has_origin("https://relay.example:8443"));
        for other in [
            "https://relay.example",
            "https://relay.example:844",
            "http://relay.example:8443",
        ] {
            assert!(!routes.has_origin(other), "{other}");
        }
    }

    #[test]
    fn only_its_own_passes_are_answered() {
        let (a, b) = (Routes::open(None, false), Routes::open(None, false));
        let pass = a.pass(1000);
        assert!(a.proof(&pass, 1000).is_some());
        assert!(b.proof(&pass, 1000).is_none());
        assert!(a.proof(&pass, 1000 + PASS_SECONDS).is_none());
        assert!(a.proof("", 1000).is_none());
        assert!(a.proof(&pass.replacen('1', "2", 1), 1000).is_none());
    }
}
