use crate::fnos::{network, validate_path, with_access_code, Session};
use crate::{session, AppState, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use futures_util::StreamExt;
use serde::Serialize;
use std::{sync::OnceLock, time::Duration};
use tauri::State;
use tokio::sync::Semaphore;

static MEDIA_SLOTS: OnceLock<Semaphore> = OnceLock::new();
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Media {
    data_url: String,
    original: bool,
}

fn image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.starts_with(b"BM") {
        Some("image/bmp")
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else if bytes.len() >= 12
        && &bytes[4..8] == b"ftyp"
        && (&bytes[8..12] == b"avif" || &bytes[8..12] == b"avis")
    {
        Some("image/avif")
    } else {
        None
    }
}

async fn fetch(s: &Session, path: &str, original: bool, _preview: bool) -> Result<Media> {
    let path = validate_path(path)?;
    // fnOS exposes a temporary download token for any file, including images.
    let body = serde_json::json!({
        "accessToken": s.access_token,
        "paths": [path],
        "noZipWhenSingleFile": true,
    });
    let token_response = with_access_code(
        s.client
            .post(format!("{}/ogh/ac/h/multiple-download", s.base))
            .bearer_auth(&s.access_token), s)
        .json(&body)
        .timeout(Duration::from_secs(30))
        .send()
        .await
        .map_err(network)?
        .error_for_status()
        .map_err(network)?;
    let value: serde_json::Value = token_response.json().await.map_err(network)?;
    let token = value
        .get("token")
        .and_then(|v| v.as_str())
        .ok_or("NAS 未返回预览令牌")?;
    let limit = if original {
        32 * 1024 * 1024usize
    } else {
        2 * 1024 * 1024usize
    };
    let mut request = with_access_code(
        s.client
            .get(format!("{}/ogh/ac/h/multiple-download", s.base))
            .query(&[("token", token)])
            .bearer_auth(&s.access_token), s);
    if !original {
        request = request.header("Range", format!("bytes=0-{}", limit - 1));
    }
    let response = request
        .timeout(Duration::from_secs(45))
        .send()
        .await
        .map_err(network)?
        .error_for_status()
        .map_err(network)?;
    if response.content_length().is_some_and(|n| n > limit as u64) {
        return Err("图片过大，原图预览上限为 32 MB".into());
    }
    let mut bytes = Vec::new();
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(network)?;
        if bytes.len() + chunk.len() > limit {
            break;
        }
        bytes.extend_from_slice(&chunk);
    }
    let mime = match image_mime(&bytes) {
        Some(mime) => mime,
        None => {
            if let Ok(json) = serde_json::from_slice::<serde_json::Value>(&bytes) {
                if json.get("result").and_then(|v| v.as_str()) == Some("fail") {
                    return Err(format!(
                        "NAS 拒绝预览：{}",
                        json.get("errmsg").and_then(|v| v.as_str()).unwrap_or("未知错误")
                    ));
                }
            }
            return Err("NAS 未生成缩略图，或图片格式无法预览".into());
        }
    };
    Ok(Media {
        data_url: format!("data:{mime};base64,{}", STANDARD.encode(bytes)),
        original,
    })
}

#[tauri::command]
pub async fn load_media(
    state: State<'_, AppState>,
    id: String,
    path: String,
    preview: bool,
) -> Result<Media> {
    let s = session(&state, &id)?;
    let _permit = MEDIA_SLOTS
        .get_or_init(|| Semaphore::new(4))
        .acquire()
        .await
        .map_err(|e| e.to_string())?;
    let ext = path.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    if preview
        && matches!(
            ext.as_str(),
            "jpg" | "jpeg" | "jpe" | "png" | "gif" | "webp" | "bmp" | "avif"
        )
    {
        match fetch(&s, &path, true, true).await {
            Ok(media) => Ok(media),
            Err(original_error) => fetch(&s, &path, false, true)
                .await
                .map_err(|_| original_error),
        }
    } else {
        fetch(&s, &path, false, preview).await
    }
}

#[tauri::command]
pub fn set_appearance(window: tauri::WebviewWindow, dark: bool) -> Result<()> {
    window
        .set_theme(Some(if dark {
            tauri::Theme::Dark
        } else {
            tauri::Theme::Light
        }))
        .map_err(|e| e.to_string())?;
    #[cfg(target_os = "windows")]
    {
        use tauri::window::{Effect, EffectsBuilder};
        // Acrylic is a native backdrop; CSS supplies a readable translucent fallback.
        window
            .set_effects(
                EffectsBuilder::new()
                    .effect(Effect::Acrylic)
                    .color(if dark {
                        (25, 25, 25, 210).into()
                    } else {
                        (243, 243, 243, 215).into()
                    })
                    .build(),
            )
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn preview_requests_token_then_streams_image_bytes() {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let worker = std::thread::spawn(move || {
            let mut requests = Vec::new();
            // First request: token exchange.
            let (mut socket, _) = listener.accept().unwrap();
            socket.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            let mut request = Vec::new();
            let mut buffer = [0; 4096];
            while !request.windows(4).any(|w| w == b"\r\n\r\n") {
                let n = socket.read(&mut buffer).unwrap();
                assert!(n > 0);
                request.extend_from_slice(&buffer[..n]);
                let headers = String::from_utf8_lossy(&request);
                if let Some(end) = headers.find("\r\n\r\n") {
                    let len = headers
                        .lines()
                        .find_map(|line| {
                            line.to_lowercase()
                                .strip_prefix("content-length:")
                                .and_then(|v| v.trim().parse::<usize>().ok())
                        })
                        .unwrap_or(0);
                    if request.len() >= end + 4 + len {
                        break;
                    }
                }
            }
            requests.push(String::from_utf8(request).unwrap());
            let body = br#"{"token":"dl-token"}"#;
            write!(socket,"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",body.len(),std::str::from_utf8(body).unwrap()).unwrap();
            // Second request: image bytes.
            let (mut socket, _) = listener.accept().unwrap();
            socket.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            let mut request = Vec::new();
            while !request.windows(4).any(|w| w == b"\r\n\r\n") {
                let n = socket.read(&mut buffer).unwrap();
                assert!(n > 0);
                request.extend_from_slice(&buffer[..n]);
                break;
            }
            requests.push(String::from_utf8(request).unwrap());
            let bytes = b"\xff\xd8\xff\xe0";
            write!(socket,"HTTP/1.1 200 OK\r\nContent-Type: image/jpeg\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",bytes.len()).unwrap();
            socket.write_all(bytes).unwrap();
            requests
        });
        let s = Session {
            client: reqwest::Client::new(),
            base,
            access_token: "test-session".into(),
            refresh_token: String::new(),
            secret: None,
            si: None,
            back_id: None,
            uid: None,
            username: None,
        };
        let media = fetch(&s, "/vol1/1000/中文.jpg", false, true)
            .await
            .unwrap();
        assert!(media.data_url.starts_with("data:image/jpeg;base64,"));
        assert!(!media.original);
        let requests = worker.join().unwrap();
        assert!(requests[0].contains("/ogh/ac/h/multiple-download"));
        assert!(requests[0].contains("test-session"));
        assert!(requests[1].contains("token=dl-token"));
        assert!(requests[1].to_ascii_lowercase().contains("range: bytes=0-"));
    }

    #[test]
    fn media_signature_rejects_html_svg_and_errors() {
        for b in [
            b"<svg></svg>".as_slice(),
            b"<html>login</html>",
            br#"{"success":false}"#,
        ] {
            assert!(image_mime(b).is_none());
        }
        assert_eq!(image_mime(b"\xff\xd8\xff\xe0"), Some("image/jpeg"));
        assert_eq!(image_mime(b"\x89PNG\r\n\x1a\n"), Some("image/png"));
        assert_eq!(image_mime(b"RIFFabcdWEBP"), Some("image/webp"));
        assert!(image_mime(b"RIFFabcdWAVE").is_none());
    }
}
