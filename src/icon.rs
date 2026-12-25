//! The app's icon on the home screen and in the tab, as chosen in the settings. The page
//! cuts and scales the picture (web/src/client/icon.ts), so all that is done here is to
//! check, keep and serve it. Without one, voxl's own icons and --favicon apply.

use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use base64::Engine;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

/// Widths of the square pictures every icon consists of; the first is for the tab.
const SIZES: [u32; 4] = [64, 180, 192, 512];
const MAX_BYTES: usize = 6 << 20;

struct Icon {
    /// Goes into the addresses: browsers hold on to icons they have seen.
    version: String,
    images: HashMap<u32, Bytes>,
}

pub struct Icons {
    file: Option<PathBuf>,
    read_only: bool,
    favicon: (Bytes, &'static str),
    title: String,
    own: parking_lot::RwLock<Option<Icon>>,
}

fn parse(json: &[u8]) -> Result<Icon, String> {
    let sent: HashMap<String, String> =
        serde_json::from_slice(json).map_err(|_| "not an icon".to_string())?;
    let mut images = HashMap::new();
    for size in SIZES {
        let text = sent
            .get(&size.to_string())
            .ok_or(format!("size {size} is missing"))?;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(text)
            .map_err(|e| e.to_string())?;
        let png = png::Decoder::new(std::io::Cursor::new(&bytes))
            .read_info()
            .map_err(|e| e.to_string())?;
        if (png.info().width, png.info().height) != (size, size) {
            return Err(format!("size {size} has other dimensions"));
        }
        images.insert(size, Bytes::from(bytes));
    }
    let hash = ring::digest::digest(&ring::digest::SHA256, json);
    let version = hash.as_ref()[..6]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    Ok(Icon { version, images })
}

impl Icons {
    pub fn load(read_only: bool, title: &str, favicon: (Bytes, &'static str)) -> Self {
        let dir = std::env::var_os("XDG_STATE_HOME")
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/state")));
        Self::open(
            dir.map(|d| d.join("voxl/icon.json")),
            read_only,
            title,
            favicon,
        )
    }

    fn open(
        file: Option<PathBuf>,
        read_only: bool,
        title: &str,
        favicon: (Bytes, &'static str),
    ) -> Self {
        let saved = file.as_ref().and_then(|f| std::fs::read(f).ok());
        let own = saved.and_then(|json| {
            parse(&json)
                .inspect_err(|e| log::warn!("the saved icon is unusable: {e}"))
                .ok()
        });
        Icons {
            file,
            read_only,
            favicon,
            title: title.into(),
            own: own.into(),
        }
    }

    /// `text` with the addresses of the icons in it changed to those of the current ones.
    pub fn link(&self, text: &str) -> String {
        let Some(version) = self.own.read().as_ref().map(|i| i.version.clone()) else {
            return text.into();
        };
        [
            "manifest.webmanifest",
            "favicon.ico",
            "icon-180.png",
            "icon-192.png",
            "icon-512.png",
        ]
        .iter()
        .fold(text.into(), |t: String, name| {
            t.replace(&format!("{name}\""), &format!("{name}?v={version}\""))
        })
    }

    /// Changes the icon, or with `None` goes back to voxl's own; answers the version.
    fn set(&self, json: Option<&[u8]>) -> Result<String, String> {
        let icon = json.map(parse).transpose()?;
        let mut own = self.own.write();
        if let Some(file) = &self.file {
            let write = || match json {
                Some(json) => {
                    file.parent().map(std::fs::create_dir_all).transpose()?;
                    let part = file.with_extension("json.part");
                    std::fs::write(&part, json)?;
                    std::fs::rename(&part, file)
                }
                None if file.exists() => std::fs::remove_file(file),
                None => Ok(()),
            };
            write().map_err(|e: std::io::Error| format!("cannot keep the icon: {e}"))?;
        }
        let version = icon.as_ref().map(|i| i.version.clone());
        *own = icon;
        Ok(version.unwrap_or_default())
    }

    fn image(&self, size: u32) -> (Bytes, &'static str) {
        if let Some(icon) = &*self.own.read() {
            return (icon.images[&size].clone(), "image/png");
        }
        let built_in: &'static [u8] = match size {
            180 => include_bytes!("../web/icon-180.png"),
            192 => include_bytes!("../web/icon-192.png"),
            512 => include_bytes!("../web/icon-512.png"),
            _ => return self.favicon.clone(),
        };
        (Bytes::from_static(built_in), "image/png")
    }
}

fn serve((bytes, kind): (Bytes, &'static str)) -> Response {
    let headers = [
        (header::CONTENT_TYPE, kind),
        (header::CACHE_CONTROL, "no-cache"),
    ];
    (headers, bytes).into_response()
}

async fn manifest(State(icons): State<Arc<Icons>>) -> Response {
    let text = icons.link(&crate::server::manifest(&icons.title));
    serve((Bytes::from(text), "application/manifest+json"))
}

async fn change(State(icons): State<Arc<Icons>>, body: Bytes) -> Response {
    answer(&icons, Some(&body))
}

async fn reset(State(icons): State<Arc<Icons>>) -> Response {
    answer(&icons, None)
}

fn answer(icons: &Icons, json: Option<&[u8]>) -> Response {
    if icons.read_only {
        return (StatusCode::FORBIDDEN, "read-only").into_response();
    }
    match icons.set(json) {
        Ok(version) => version.into_response(),
        Err(e) => (StatusCode::BAD_REQUEST, e).into_response(),
    }
}

pub fn router(icons: Arc<Icons>) -> Router {
    let image = |size: u32| {
        get(move |State(icons): State<Arc<Icons>>| async move { serve(icons.image(size)) })
    };
    Router::new()
        .route("/favicon.ico", image(64))
        .route("/icon-180.png", image(180))
        .route("/icon-192.png", image(192))
        .route("/icon-512.png", image(512))
        .route("/manifest.webmanifest", get(manifest))
        .route("/icon", post(change).delete(reset))
        .layer(DefaultBodyLimit::max(MAX_BYTES))
        .with_state(icons)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn png(size: u32) -> String {
        let mut out = Vec::new();
        let mut enc = png::Encoder::new(&mut out, size, size);
        enc.set_color(png::ColorType::Rgb);
        let mut writer = enc.write_header().unwrap();
        let pixels = vec![9; (size * size * 3) as usize];
        writer.write_image_data(&pixels).unwrap();
        writer.finish().unwrap();
        base64::engine::general_purpose::STANDARD.encode(out)
    }

    #[test]
    fn a_chosen_icon_lasts_until_it_is_reset() {
        let dir = std::env::temp_dir().join(format!("voxl-icon-{}", std::process::id()));
        let file = dir.join("voxl/icon.json");
        let own = (Bytes::from_static(b"ico"), "image/x-icon");
        let open = || Icons::open(Some(file.clone()), false, "T", own.clone());
        let page = r#"<link href="icon-180.png" />"#;
        let icons = open();
        assert_eq!(icons.link(page), page);
        assert_eq!(icons.image(64), own);

        let mut sent: HashMap<String, String> =
            SIZES.iter().map(|&s| (s.to_string(), png(s))).collect();
        let good = serde_json::to_vec(&sent).unwrap();
        let version = icons.set(Some(&good)).unwrap();
        for icons in [&icons, &open()] {
            let href = format!("icon-180.png?v={version}\"");
            assert!(icons.link(page).contains(&href));
            assert_eq!(icons.image(64).1, "image/png");
        }

        sent.insert("180".into(), png(64));
        let bad = serde_json::to_vec(&sent).unwrap();
        assert!(icons.set(Some(&bad)).is_err());
        assert!(icons.set(Some(b"{}")).is_err());
        assert!(open().link(page).contains(&version));

        icons.set(None).unwrap();
        assert_eq!(icons.link(page), page);
        assert_eq!(open().image(64), own);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
