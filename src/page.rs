//! The web client's files as browsers get them: compressed, and kept by the browser for as
//! long as they stay the same. Phones open the page anew many times a day, often over long
//! paths, where each file asked for again is a wait.

use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use std::io::Write;
use std::sync::LazyLock;

/// A script bundled from web/src by build.rs, or another file the page needs.
pub struct File {
    pub name: &'static str,
    kind: &'static str,
    bytes: &'static [u8],
}

macro_rules! script {
    ($name:literal) => {
        File {
            name: $name,
            kind: "text/javascript",
            bytes: include_bytes!(concat!(env!("OUT_DIR"), "/web/", $name)),
        }
    };
}

pub static FILES: [File; 8] = [
    script!("client.js"),
    script!("worker.js"),
    script!("audio.js"),
    script!("mic.js"),
    script!("sw.js"),
    File {
        name: "terminal.js",
        kind: "text/javascript",
        bytes: include_bytes!("../web/vendor/terminal.js"),
    },
    File {
        name: "hls.js",
        kind: "text/javascript",
        bytes: include_bytes!("../web/vendor/hls.js"),
    },
    File {
        name: "inter.woff2",
        kind: "font/woff2",
        bytes: include_bytes!("../web/inter.woff2"),
    },
];

fn hash(bytes: &[u8]) -> String {
    let digest = ring::digest::digest(&ring::digest::SHA256, bytes);
    let hex = digest.as_ref().iter().take(8);
    hex.map(|b| format!("{b:02x}")).collect()
}

/// Changes with any of the files. In their addresses it lets browsers keep them for good.
static VERSION: LazyLock<String> = LazyLock::new(|| {
    let hashes: String = FILES.iter().map(|f| hash(f.bytes)).collect();
    hash(hashes.as_bytes())
});

/// The page with the version in the addresses of its files; the script hands it on to those
/// that it loads itself (web/src/client/app.ts).
pub fn versioned(html: &str) -> String {
    ["client.js", "inter.woff2"]
        .iter()
        .fold(html.into(), |t: String, name| {
            t.replace(name, &format!("{name}?v={}", *VERSION))
        })
}

fn zip(bytes: &[u8]) -> Vec<u8> {
    let mut out = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    let _ = out.write_all(bytes);
    out.finish().unwrap_or_default()
}
static ZIPPED: LazyLock<Vec<Vec<u8>>> = LazyLock::new(|| {
    let zipped = |f: &File| match f.kind {
        // Compressed already.
        "font/woff2" => Vec::new(),
        _ => zip(f.bytes),
    };
    FILES.iter().map(zipped).collect()
});

fn accepts_gzip(headers: &HeaderMap) -> bool {
    let accepted = headers.get(header::ACCEPT_ENCODING);
    let accepted = accepted.and_then(|v| v.to_str().ok()).unwrap_or("");
    accepted
        .split(',')
        .any(|e| e.trim().split(';').next() == Some("gzip"))
}

fn send(
    kind: &'static str,
    tag: &str,
    cache: &'static str,
    body: Vec<u8>,
    zipped: bool,
) -> Response {
    let mut response = (
        [
            (header::CONTENT_TYPE, kind),
            (header::CACHE_CONTROL, cache),
            (header::ETAG, tag),
            (header::VARY, "accept-encoding"),
        ],
        body,
    )
        .into_response();
    if zipped {
        let gzip = header::HeaderValue::from_static("gzip");
        response
            .headers_mut()
            .insert(header::CONTENT_ENCODING, gzip);
    }
    response
}

/// Something that is different each time.
#[cfg(target_os = "linux")]
pub fn fresh(kind: &'static str, headers: &HeaderMap, body: Vec<u8>) -> Response {
    let kind = [
        (header::CONTENT_TYPE, kind),
        (header::CACHE_CONTROL, "no-store"),
    ];
    if !accepts_gzip(headers) {
        return (kind, body).into_response();
    }
    (kind, [(header::CONTENT_ENCODING, "gzip")], zip(&body)).into_response()
}

/// Whether the browser has just this already.
fn has(headers: &HeaderMap, tag: &str) -> bool {
    let tags = headers.get(header::IF_NONE_MATCH);
    let tags = tags.and_then(|v| v.to_str().ok()).unwrap_or("");
    tags.split(',').any(|t| t.trim() == tag)
}

/// Asked for again each time, but only sent if it changed.
const ASK: &str = "no-cache";

pub fn html(headers: &HeaderMap, page: &str) -> Response {
    let tag = format!("W/\"{}\"", hash(page.as_bytes()));
    if has(headers, &tag) {
        return send_unchanged(&tag, ASK);
    }
    let gzip = accepts_gzip(headers);
    let body = match gzip {
        true => zip(page.as_bytes()),
        false => page.into(),
    };
    send("text/html; charset=utf-8", &tag, ASK, body, gzip)
}

fn send_unchanged(tag: &str, cache: &'static str) -> Response {
    let headers = [(header::CACHE_CONTROL, cache), (header::ETAG, tag)];
    (StatusCode::NOT_MODIFIED, headers).into_response()
}

/// Serves the file of that number. `query` is the address's.
pub fn file(number: usize, headers: &HeaderMap, query: Option<&str>) -> Response {
    let file = &FILES[number];
    // Not for another version's address, as from a page opened before an update.
    let current = query.is_some_and(|q| {
        let version = q.split('&').find_map(|p| p.strip_prefix("v="));
        version == Some(VERSION.as_str())
    });
    let cache = match current {
        true => "private, max-age=31536000, immutable",
        false => ASK,
    };
    let tag = format!("W/\"{}\"", hash(file.bytes));
    if has(headers, &tag) {
        return send_unchanged(&tag, cache);
    }
    let zipped = &ZIPPED[number];
    let gzip = !zipped.is_empty() && accepts_gzip(headers);
    let body = match gzip {
        true => zipped.clone(),
        false => file.bytes.into(),
    };
    send(file.kind, &tag, cache, body, gzip)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    fn headers(list: &[(header::HeaderName, &str)]) -> HeaderMap {
        let pairs = list.iter().map(|(n, v)| (n.clone(), v.parse().unwrap()));
        pairs.collect()
    }
    fn get(r: &Response, name: header::HeaderName) -> &str {
        r.headers().get(name).map_or("", |v| v.to_str().unwrap())
    }

    #[test]
    fn keeps_files_only_under_their_versions_address() {
        let none = HeaderMap::new();
        let cache = |q: Option<&str>| {
            let r = file(0, &none, q);
            get(&r, header::CACHE_CONTROL).to_string()
        };
        let own = format!("token=x&v={}", *VERSION);
        assert!(cache(Some(&own)).contains("immutable"));
        assert_eq!(cache(Some("v=0123")), ASK);
        assert_eq!(cache(None), ASK);
        let page = versioned("<script src=\"client.js\"></script>");
        assert!(page.contains(&format!("\"client.js?v={}\"", *VERSION)));
    }

    #[test]
    fn sends_nothing_twice() {
        let first = html(&HeaderMap::new(), "<p>page</p>");
        assert_eq!(first.status(), StatusCode::OK);
        let tag = get(&first, header::ETAG).to_string();
        let again = headers(&[(header::IF_NONE_MATCH, &tag)]);
        assert_eq!(
            html(&again, "<p>page</p>").status(),
            StatusCode::NOT_MODIFIED
        );
        assert_eq!(html(&again, "<p>other</p>").status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn compresses_for_browsers_that_take_it() {
        let text = "<p>page</p>".repeat(50);
        let zips = headers(&[(header::ACCEPT_ENCODING, "br, gzip;q=0.8")]);
        let r = html(&zips, &text);
        assert_eq!(get(&r, header::CONTENT_ENCODING), "gzip");
        let body = axum::body::to_bytes(r.into_body(), 1 << 20).await.unwrap();
        assert!(body.len() < 100);
        let mut back = String::new();
        let mut unzip = flate2::read::GzDecoder::new(&body[..]);
        unzip.read_to_string(&mut back).unwrap();
        assert_eq!(back, text);
        let plain = html(&HeaderMap::new(), &text);
        assert_eq!(get(&plain, header::CONTENT_ENCODING), "");
        // The font is compressed as it is.
        let font = FILES.iter().position(|f| f.name == "inter.woff2").unwrap();
        assert_eq!(get(&file(font, &zips, None), header::CONTENT_ENCODING), "");
    }
}
