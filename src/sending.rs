//! What becomes of a download. A browser shows its downloads at the edge of its window, and
//! not at all in an installed app's window or in full screen, and a page isn't told whether
//! a link it clicked did anything. So the page makes up an id for a download and asks here.

use crate::files::{Files, Refusal};
use axum::body::Body;
use axum::extract::{Query, State};
use axum::http::header;
use axum::response::{IntoResponse, Response};
use futures_util::StreamExt;
use parking_lot::Mutex;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// How long the end of a download can be asked for.
const REMEMBER: Duration = Duration::from_secs(600);
/// Downloads kept in mind at once, at most.
const MOST: usize = 256;

#[derive(Clone, Default, PartialEq)]
enum End {
    #[default]
    Going,
    Done,
    /// The connection ended early: cancelled in the browser, or the network broke.
    Broken,
    Refused(String),
}

#[derive(Default)]
struct Sending {
    sent: AtomicU64,
    /// Not known for a folder: its zip is made while it is sent.
    total: Option<u64>,
    end: Mutex<End>,
}

impl Sending {
    fn finish(&self, end: End) {
        let mut now = self.end.lock();
        if *now == End::Going {
            *now = end;
        }
    }
    fn report(&self) -> serde_json::Value {
        let (state, error) = match &*self.end.lock() {
            End::Going => ("going", None),
            End::Done => ("done", None),
            End::Broken => ("broken", None),
            End::Refused(e) => ("refused", Some(e.clone())),
        };
        serde_json::json!({
            "state": state, "sent": self.sent.load(Ordering::Relaxed),
            "total": self.total, "error": error,
        })
    }
}

/// Held by the response: however that ends, this one says so.
struct Watched(Arc<Sending>);
impl Drop for Watched {
    fn drop(&mut self) {
        let s = &self.0;
        let sent = s.sent.load(Ordering::Relaxed);
        // The end of the stream isn't asked for once everything the headers promised is out.
        let all = s.total.is_some_and(|t| sent >= t);
        s.finish(if all { End::Done } else { End::Broken });
        let how = match *s.end.lock() {
            End::Done => "done",
            _ => "ended early",
        };
        match s.total {
            Some(t) => log::info!("download {how}: {sent} of {t} bytes"),
            None => log::info!("download of a folder {how}: {sent} bytes"),
        }
    }
}

/// The downloads the page asked to follow, by the ids it made up.
#[derive(Default)]
pub struct Downloads(Mutex<HashMap<String, (Arc<Sending>, Instant)>>);

impl Downloads {
    /// Follows `response`, a download, under the `id` of the request, if it has one.
    pub fn follow(&self, id: Option<&String>, response: Response) -> Response {
        let Some(id) = id.filter(|id| crate::files::upload_id(id)) else {
            return response;
        };
        let refusal = response.extensions().get::<Refusal>();
        let sending = Arc::new(Sending {
            end: Mutex::new(refusal.map_or(End::Going, |r| End::Refused(r.0.clone()))),
            total: response
                .headers()
                .get(header::CONTENT_LENGTH)
                .and_then(|v| v.to_str().ok()?.parse().ok()),
            ..Default::default()
        });
        let refused = refusal.is_some();
        {
            let mut all = self.0.lock();
            all.retain(|_, (s, at)| Arc::strong_count(s) > 1 || at.elapsed() < REMEMBER);
            if all.len() < MOST {
                all.insert(id.clone(), (sending.clone(), Instant::now()));
            }
        }
        if refused {
            return response;
        }
        response.map(|body| {
            let state = (body.into_data_stream(), Watched(sending));
            Body::from_stream(futures_util::stream::unfold(state, |(mut data, w)| async {
                let next = data.next().await;
                match &next {
                    Some(Ok(b)) => {
                        w.0.sent.fetch_add(b.len() as u64, Ordering::Relaxed);
                    }
                    Some(Err(_)) => w.0.finish(End::Broken),
                    None => w.0.finish(End::Done),
                }
                next.map(|chunk| (chunk, (data, w)))
            }))
        })
    }
}

/// `GET /files/download-state?id=`: how the download is getting on; `{}` while no request
/// for it has come in.
pub async fn state(
    State(f): State<Arc<Files>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let sending = q
        .get("id")
        .and_then(|id| Some(f.downloads.0.lock().get(id)?.0.clone()));
    let body = sending.map_or(serde_json::json!({}), |s| s.report());
    (
        [
            (header::CONTENT_TYPE, "application/json"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        body.to_string(),
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn response(chunks: &[&'static str], length: Option<u64>) -> Response {
        let chunks: Vec<_> = chunks
            .iter()
            .map(|c| Ok::<_, std::io::Error>(bytes::Bytes::from(*c)))
            .collect();
        let mut r = Body::from_stream(futures_util::stream::iter(chunks)).into_response();
        if let Some(n) = length {
            r.headers_mut().insert(header::CONTENT_LENGTH, n.into());
        }
        r
    }
    fn report(d: &Downloads, id: &str) -> serde_json::Value {
        d.0.lock().get(id).unwrap().0.report()
    }

    #[tokio::test]
    async fn a_download_is_followed_to_its_end() {
        let d = Downloads::default();
        let id = "0123456789abcdef".repeat(2);
        let mut body = d
            .follow(Some(&id), response(&["abc", "de"], Some(5)))
            .into_body()
            .into_data_stream();
        assert_eq!(report(&d, &id)["state"], "going");
        body.next().await.unwrap().unwrap();
        assert_eq!(report(&d, &id)["sent"], 3);
        assert_eq!(report(&d, &id)["total"], 5);
        body.next().await.unwrap().unwrap();
        // The server doesn't ask for more than the length it announced.
        drop(body);
        assert_eq!(report(&d, &id)["state"], "done");

        // Cancelled halfway.
        let mut body = d
            .follow(Some(&id), response(&["abc", "de"], Some(5)))
            .into_body()
            .into_data_stream();
        body.next().await.unwrap().unwrap();
        drop(body);
        assert_eq!(report(&d, &id)["state"], "broken");

        // A zip, whose length nobody knows, is done when its stream ends.
        let r = d.follow(Some(&id), response(&["abc"], None));
        axum::body::to_bytes(r.into_body(), 99).await.unwrap();
        let end = report(&d, &id);
        assert!(end["state"] == "done" && end["sent"] == 3 && end["total"].is_null());

        let no = crate::files::err(axum::http::StatusCode::NOT_FOUND, "not found");
        d.follow(Some(&id), no);
        assert_eq!(report(&d, &id)["error"], "not found");
    }
}
