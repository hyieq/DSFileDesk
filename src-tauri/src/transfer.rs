use crate::{
    fnos::{decode, network, validate_name, validate_path, with_access_code, Session},
    session, AppState, Result,
};
use futures_util::StreamExt;
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
};
use tauri::{Emitter, Manager, State};
use tokio::io::AsyncWriteExt;
use tokio_util::sync::CancellationToken;
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress {
    id: String,
    name: String,
    done: u64,
    total: u64,
    status: String,
}
fn progress(app: &tauri::AppHandle, id: &str, name: &str, done: u64, total: u64, status: &str) {
    let _ = app.emit(
        "transfer-progress",
        Progress {
            id: id.into(),
            name: name.into(),
            done,
            total,
            status: status.into(),
        },
    );
}
fn begin(state: &AppState, id: &str) -> Result<Arc<CancellationToken>> {
    let mut tasks = state.cancellations.lock().unwrap();
    if tasks.contains_key(id) {
        return Err("任务 ID 已存在".into());
    }
    let token = Arc::new(CancellationToken::new());
    tasks.insert(id.into(), token.clone());
    Ok(token)
}
#[tauri::command]
pub fn cancel_transfer(state: State<AppState>, task_id: String) {
    if let Some(token) = state.cancellations.lock().unwrap().get(&task_id) {
        token.cancel();
    }
}

/// Request a temporary download token for one or more fnOS paths.
async fn download_token(s: &Session, paths: &[String]) -> Result<String> {
    let mut checked = Vec::new();
    for p in paths {
        checked.push(fnos_path(p)?);
    }
    let body = json!({
        "accessToken": s.access_token,
        "paths": checked,
        "noZipWhenSingleFile": true,
        "zipFileName": Path::new(&paths[0])
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| "download".into()),
    });
    let response = with_access_code(
        s.client
            .post(format!("{}/ogh/ac/h/multiple-download", s.base))
            .bearer_auth(&s.access_token),
        s,
    )
    .json(&body)
    .timeout(std::time::Duration::from_secs(60))
    .send()
        .await
        .map_err(network)?
        .error_for_status()
        .map_err(network)?;
    let value: Value = response.json().await.map_err(network)?;
    value
        .get("token")
        .and_then(Value::as_str)
        .map(|t| t.to_string())
        .ok_or_else(|| format!("fnOS 未返回下载令牌：{value}"))
}

fn fnos_path(path: &str) -> Result<String> {
    validate_path(path)
}

async fn save_download(
    s: &Session,
    paths: &[String],
    dest: &Path,
    app: &tauri::AppHandle,
    task: &str,
    cancel: &CancellationToken,
) -> Result<()> {
    let token = download_token(s, paths).await?;
    let name = dest
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .to_string();
    let response = tokio::select! {
        _=cancel.cancelled()=>return Err("已取消".into()),
        r=with_access_code(
            s.client.get(format!("{}/ogh/ac/h/multiple-download",s.base))
                .query(&[("token",token)])
                .bearer_auth(&s.access_token), s).send()=>r.map_err(network)?.error_for_status().map_err(network)?
    };
    let content_type = response
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if content_type.contains("application/json")
        && response.headers().get("content-disposition").is_none()
    {
        let v: Value = response.json().await.map_err(network)?;
        decode(v)?;
        return Err("NAS 未返回下载内容".into());
    }
    let total = response.content_length().unwrap_or(0);
    let mut file = tokio::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(dest)
        .await
        .map_err(|e| format!("无法创建目标文件（不覆盖已有文件）：{e}"))?;
    let result = async {
        let mut stream = response.bytes_stream();
        let mut done = 0u64;
        loop {
            tokio::select! {
                _=cancel.cancelled()=>return Err("已取消".into()),
                chunk=stream.next()=>match chunk {
                    None=>break,
                    Some(chunk)=>{ let bytes=chunk.map_err(network)?; file.write_all(&bytes).await.map_err(|e|e.to_string())?; let previous=done; done+=bytes.len() as u64; if done/524288 != previous/524288 || done==total { progress(app,task,&name,done,total,"running"); } }
                }
            }
        }
        file.flush().await.map_err(|e| e.to_string())?;
        Ok(())
    }
    .await;
    drop(file);
    if result.is_err() {
        let _ = tokio::fs::remove_file(dest).await;
    }
    result
}
#[tauri::command]
pub async fn download(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
    paths: Vec<String>,
    destination: String,
    task_id: String,
) -> Result<()> {
    if paths.is_empty() {
        return Err("请选择文件".into());
    }
    let s = session(&state, &id)?;
    let token = begin(&state, &task_id)?;
    let result = save_download(&s, &paths, Path::new(&destination), &app, &task_id, &token).await;
    state.cancellations.lock().unwrap().remove(&task_id);
    result
}

/// Preflight an upload; returns the effective upload name and resume offset.
async fn check_upload(
    s: &Session,
    target: &str,
    size: u64,
    overwrite: u8,
) -> Result<(String, u64)> {
    let value = s
        .call(
            "file.checkUpload",
            json!({ "path": validate_path(target)?, "size": size, "overwrite": overwrite }),
        )
        .await?;
    let upload_name = value
        .get("uploadName")
        .and_then(Value::as_str)
        .map(|s| s.to_string())
        .unwrap_or_else(|| {
            Path::new(target)
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_default()
        });
    let from = value
        .get("from")
        .and_then(Value::as_u64)
        .or_else(|| value.get("completed").and_then(Value::as_u64))
        .unwrap_or(0);
    Ok((upload_name, from))
}

/// RFC 3986 percent-encoding for a single URI path segment (space becomes %20,
/// unlike form encoding where it becomes `+`).
fn encode_segment(seg: &str) -> String {
    let mut out = String::with_capacity(seg.len());
    for &b in seg.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn upload_request(
    s: &Session,
    remote_dir: &str,
    upload_name: &str,
    from: u64,
    mtime: u64,
    part: reqwest::multipart::Part,
) -> Result<reqwest::RequestBuilder> {
    // URI-encode each path segment while preserving the leading slash.
    let trimmed = remote_dir.trim_end_matches('/');
    let encoded = trimmed
        .split('/')
        .map(|seg| {
            if seg.is_empty() {
                String::new()
            } else {
                encode_segment(seg)
            }
        })
        .collect::<Vec<_>>()
        .join("/");
    let name_encoded = encode_segment(upload_name);
    let trim_path = format!("{encoded}/{name_encoded}");
    let form = reqwest::multipart::Form::new().part("trim-upload-file", part);
    Ok(with_access_code(
        s.client
            .post(format!("{}/ogh/ac/h/upload", s.base))
            .bearer_auth(&s.access_token), s)
        .header("Trim-Path", trim_path)
        .header("Trim-From", from.to_string())
        .header("Trim-Overwrite", "2")
        .header("Trim-Mtim", mtime.to_string())
        .multipart(form))
}
#[tauri::command]
pub async fn reveal_download(path: String) -> Result<()> {
    let path = PathBuf::from(path);
    if !path.is_absolute() || !path.is_file() {
        return Err("下载文件不存在，可能已被移动或删除".into());
    }
    #[cfg(target_os = "windows")]
    let mut command = {
        let mut command = std::process::Command::new("explorer.exe");
        command.arg("/select,").arg(&path);
        command
    };
    #[cfg(target_os = "macos")]
    let mut command = {
        let mut command = std::process::Command::new("open");
        command.arg("-R").arg(&path);
        command
    };
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    let mut command = {
        let mut command = std::process::Command::new("xdg-open");
        command.arg(path.parent().ok_or("无法定位下载目录")?);
        command
    };
    command
        .spawn()
        .map_err(|e| format!("无法打开文件位置：{e}"))?;
    Ok(())
}

#[tauri::command]
pub async fn upload(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
    paths: Vec<String>,
    destination: String,
    task_id: String,
) -> Result<()> {
    let s = session(&state, &id)?;
    let token = begin(&state, &task_id)?;
    let result = async {
        for source in paths {
            let source = PathBuf::from(source);
            let parent = source.parent().ok_or("无效的上传路径")?;
            for entry in walkdir::WalkDir::new(&source).follow_links(false) {
                if token.is_cancelled() {
                    return Err("已取消".into());
                }
                let entry = entry.map_err(|e| e.to_string())?;
                if entry.file_type().is_symlink() {
                    return Err("上传不支持符号链接，请选择实际文件".into());
                }
                let relative = entry
                    .path()
                    .strip_prefix(parent)
                    .map_err(|e| e.to_string())?
                    .to_string_lossy()
                    .replace('\\', "/");
                let remote = format!("{}/{}", destination.trim_end_matches('/'), relative);
                if entry.file_type().is_dir() {
                    let target = fnos_path(&remote)?;
                    s.call("file.mkdir", json!({ "path": target })).await?;
                    continue;
                }
                let file = tokio::fs::File::open(entry.path())
                    .await
                    .map_err(|e| e.to_string())?;
                let metadata = file.metadata().await.map_err(|e| e.to_string())?;
                let total = metadata.len();
                let mtime = metadata
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_secs())
                    .unwrap_or(0);
                let name = entry.file_name().to_string_lossy().to_string();
                let (upload_name, from) = check_upload(&s, &remote, total, 2).await?;
                if from >= total && total > 0 {
                    progress(&app, &task_id, &name, total, total, "done");
                    continue;
                }
                let mut reader = file;
                if from > 0 {
                    use tokio::io::AsyncSeekExt;
                    reader.seek(std::io::SeekFrom::Start(from)).await.map_err(|e| e.to_string())?;
                }
                let remaining = total.saturating_sub(from);
                let done = Arc::new(AtomicU64::new(from));
                let counter = done.clone();
                let app2 = app.clone();
                let task2 = task_id.clone();
                let name2 = name.clone();
                let stream = tokio_util::io::ReaderStream::new(reader).map(move |chunk| {
                    if let Ok(bytes) = &chunk {
                        let previous = counter.fetch_add(bytes.len() as u64, Ordering::Relaxed);
                        let n = previous + bytes.len() as u64;
                        if n / 524288 != previous / 524288 || n >= total {
                            progress(&app2, &task2, &name2, n, total, "running");
                        }
                    }
                    chunk
                });
                let part = reqwest::multipart::Part::stream_with_length(
                    reqwest::Body::wrap_stream(stream),
                    remaining,
                )
                .file_name(name.clone());
                let dir = remote.rsplit_once('/').ok_or("无效路径")?.0;
                let request = upload_request(&s, dir, &upload_name, from, mtime, part)?;
                tokio::select! {
                    _=token.cancelled()=>return Err("已取消；NAS 可能保留未完成上传，请刷新检查".into()),
                    r=request.send()=>{ let r=r.map_err(network)?.error_for_status().map_err(network)?; let v:Value=r.json().await.map_err(network)?; decode(v)?; }
                }
            }
        }
        Ok(())
    }
    .await;
    state.cancellations.lock().unwrap().remove(&task_id);
    result
}
#[tauri::command]
pub async fn prepare_drag(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
    path: String,
    name: String,
    task_id: String,
) -> Result<String> {
    validate_name(&name)?;
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| e.to_string())?
        .join("drag")
        .join(uuid::Uuid::new_v4().to_string());
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|e| e.to_string())?;
    let target = dir.join(name);
    download(
        app,
        state,
        id,
        vec![path],
        target.to_string_lossy().into(),
        task_id,
    )
    .await?;
    Ok(target.to_string_lossy().into())
}
#[tauri::command]
pub async fn native_drag(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    paths: Vec<String>,
) -> Result<()> {
    let root = app
        .path()
        .app_cache_dir()
        .map_err(|e| e.to_string())?
        .join("drag")
        .canonicalize()
        .map_err(|e| e.to_string())?;
    let files: Vec<PathBuf> = paths
        .into_iter()
        .map(|p| {
            let p = PathBuf::from(p).canonicalize().map_err(|e| e.to_string())?;
            if !p.starts_with(&root) || !p.is_file() {
                return Err("只能拖出已缓存的文件".into());
            }
            Ok(p)
        })
        .collect::<Result<_>>()?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    let handle = window.clone();
    window
        .run_on_main_thread(move || {
            #[cfg(any(target_os = "windows", target_os = "macos"))]
            let result = drag::start_drag(
                &handle,
                drag::DragItem::Files(files),
                drag::Image::Raw(include_bytes!("../icons/32x32.png").to_vec()),
                |_, _| {},
                Default::default(),
            )
            .map_err(|e| e.to_string());
            #[cfg(not(any(target_os = "windows", target_os = "macos")))]
            let result = Err("当前平台暂不支持原生拖出".into());
            let _ = tx.send(result);
        })
        .map_err(|e| e.to_string())?;
    rx.await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fnos_paths_are_validated() {
        assert!(fnos_path("/vol1/1000/照片").is_ok());
        assert!(fnos_path("/home/user").is_err());
        assert!(fnos_path("/vol1/../vol2").is_err());
    }

    #[test]
    fn upload_headers_encode_path_segments() {
        let session = Session {
            client: reqwest::Client::new(),
            base: "http://nas".into(),
            access_token: "token".into(),
            refresh_token: String::new(),
            secret: None,
            si: None,
            back_id: None,
            uid: None,
            username: None,
        };
        let part = reqwest::multipart::Part::bytes(vec![1, 2]).file_name("a.txt");
        let request = upload_request(&session, "/vol1/1000/中文 目录", "a.txt", 0, 123, part)
            .unwrap()
            .build()
            .unwrap();
        let headers = request.headers();
        assert_eq!(headers["Trim-From"], "0");
        assert_eq!(headers["Trim-Overwrite"], "2");
        assert_eq!(headers["Trim-Mtim"], "123");
        let path = headers["Trim-Path"].to_str().unwrap();
        assert!(path.ends_with("/a.txt"));
        assert!(path.contains("%E4%B8%AD%E6%96%87"));
        assert!(path.contains("%20"));
        assert_eq!(request.url().path(), "/ogh/ac/h/upload");
    }

    #[tokio::test]
    async fn reveal_missing_download_reports_actionable_error() {
        let path = std::env::temp_dir().join(format!("filedesk-missing-{}", uuid::Uuid::new_v4()));
        assert!(reveal_download(path.to_string_lossy().into_owned())
            .await
            .unwrap_err()
            .contains("已被移动或删除"));
    }
}
