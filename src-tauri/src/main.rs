#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod fnos;
mod media;
mod resident;
mod transfer;
mod updater;
mod video;
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};
use fnos::Session;
use tauri::{Manager, State};

type Result<T> = std::result::Result<T, String>;
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Account {
    id: String,
    name: String,
    address: String,
    username: String,
    #[serde(default)]
    mode: String,
    #[serde(default)]
    fallback: String,
    #[serde(default)]
    insecure: bool,
    #[serde(default)]
    remember: bool,
}
#[derive(Default)]
pub struct AppState {
    sessions: Mutex<HashMap<String, Session>>,
    cancellations: Mutex<HashMap<String, Arc<tokio_util::sync::CancellationToken>>>,
    accounts_lock: Mutex<()>,
    pending: Mutex<HashMap<String, fnos::PendingAuth>>,
}
fn accounts_path(app: &tauri::AppHandle) -> Result<std::path::PathBuf> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("accounts.json"))
}
fn load_accounts(app: &tauri::AppHandle) -> Result<Vec<Account>> {
    let path = accounts_path(app)?;
    if !path.exists() {
        return Ok(vec![]);
    }
    serde_json::from_slice(&std::fs::read(path).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())
}
fn store_accounts(app: &tauri::AppHandle, items: &[Account]) -> Result<()> {
    let path = accounts_path(app)?;
    let tmp = path.with_extension("tmp");
    std::fs::write(
        &tmp,
        serde_json::to_vec_pretty(items).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    std::fs::rename(tmp, path).map_err(|e| e.to_string())
}
#[tauri::command]
fn accounts(app: tauri::AppHandle, state: State<AppState>) -> Result<Vec<Account>> {
    let _guard = state.accounts_lock.lock().unwrap();
    load_accounts(&app)
}
/// Open an external URL in the user's default browser (OAuth authorization).
#[tauri::command]
fn open_url(url: String) -> Result<()> {
    if !url.starts_with("https://") && !url.starts_with("http://") {
        return Err("只能打开 HTTP/HTTPS 链接".into());
    }
    #[cfg(target_os = "windows")]
    std::process::Command::new("cmd")
        .args(["/C", "start", "", &url])
        .spawn()
        .map_err(|e| e.to_string())?;
    #[cfg(target_os = "macos")]
    std::process::Command::new("open")
        .arg(&url)
        .spawn()
        .map_err(|e| e.to_string())?;
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    std::process::Command::new("xdg-open")
        .arg(&url)
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}

fn token_entry(id: &str) -> Result<keyring::Entry> {
    keyring::Entry::new("FnFileDesk", id).map_err(|e| e.to_string())
}

fn load_tokens(id: &str) -> Option<fnos::TokenSet> {
    let raw = token_entry(id).ok()?.get_password().ok()?;
    serde_json::from_str(&raw).ok()
}

fn store_tokens(id: &str, tokens: &fnos::TokenSet) -> Result<()> {
    let raw = serde_json::to_string(tokens).map_err(|e| e.to_string())?;
    token_entry(id)?
        .set_password(&raw)
        .map_err(|e| format!("授权信息保存失败：{e}"))
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginStart {
    pub id: String,
    pub url: String,
    pub device_id: String,
}

/// Step one: validate the account and return the browser authorization URL.
#[tauri::command]
async fn begin_login(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    mut account: Account,
) -> Result<LoginStart> {
    if account.id.is_empty() {
        account.id = uuid::Uuid::new_v4().to_string();
    }
    if account.name.trim().is_empty() {
        return Err("请填写账号名称".into());
    }
    account.username = "fnOS 用户".into();
    let pending = fnos::begin_auth(&account)?;
    let account_id = account.id.clone();
    {
        let _guard = state.accounts_lock.lock().unwrap();
        let mut items = load_accounts(&app)?;
        items.retain(|a| a.id != account_id);
        items.push(account);
        store_accounts(&app, &items)?;
    }
    state
        .pending
        .lock()
        .unwrap()
        .insert(account_id.clone(), pending.clone());
    Ok(LoginStart {
        id: account_id,
        url: pending.url,
        device_id: pending.device_id,
    })
}

/// Step two: exchange the one-time code and establish a session.
#[tauri::command]
async fn connect(
    _app: tauri::AppHandle,
    state: State<'_, AppState>,
    account: Account,
    code: String,
) -> Result<String> {
    if account.id.is_empty() {
        return Err("请先发起授权".into());
    }
    let pending = state
        .pending
        .lock()
        .unwrap()
        .get(&account.id)
        .cloned()
        .ok_or("授权已过期，请重新发起")?;
    let (tokens, secret, access_code) = fnos::exchange_code(&account, &pending, &code).await?;
    let session = fnos::session_from_tokens(&account, &tokens, secret, access_code)?;
    // Verify the token with a lightweight known-good call before declaring success.
    session.list("").await?;
    store_tokens(&account.id, &tokens)?;
    state
        .pending
        .lock()
        .unwrap()
        .remove(&account.id);
    state.sessions.lock().unwrap().insert(account.id.clone(), session);
    Ok(account.id)
}

/// Reconnect with an explicit account (used on startup for remembered accounts).
#[tauri::command]
async fn reconnect(
    state: State<'_, AppState>,
    account: Account,
) -> Result<()> {
    let tokens = load_tokens(&account.id).ok_or("未找到已保存的授权")?;
    let (tokens, secret, access_code) = if tokens.expires_at > now_secs() + 60 {
        (tokens, None, None)
    } else {
        match fnos::refresh_token(&account, &tokens.refresh_token).await {
            Ok(v) => v,
            Err(_) => (tokens, None, None),
        }
    };
    let session = fnos::session_from_tokens(&account, &tokens, secret, access_code)?;
    session.list("").await?;
    store_tokens(&account.id, &tokens)?;
    state.sessions.lock().unwrap().insert(account.id.clone(), session);
    Ok(())
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
#[tauri::command]
async fn disconnect(state: State<'_, AppState>, id: String) -> Result<()> {
    state.sessions.lock().unwrap().remove(&id);
    state.pending.lock().unwrap().remove(&id);
    Ok(())
}
#[tauri::command]
fn remove_account(app: tauri::AppHandle, state: State<AppState>, id: String) -> Result<()> {
    let _guard = state.accounts_lock.lock().unwrap();
    match token_entry(&id)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => (),
        Err(e) => return Err(e.to_string()),
    }
    let mut items = load_accounts(&app)?;
    items.retain(|a| a.id != id);
    store_accounts(&app, &items)?;
    state.sessions.lock().unwrap().remove(&id);
    state.pending.lock().unwrap().remove(&id);
    Ok(())
}
pub fn session(state: &AppState, id: &str) -> Result<Session> {
    state
        .sessions
        .lock()
        .unwrap()
        .get(id)
        .cloned()
        .ok_or("请先连接此账号".into())
}
#[tauri::command]
async fn list_files(
    state: State<'_, AppState>,
    id: String,
    path: String,
) -> Result<serde_json::Value> {
    session(&state, &id)?.list(&path).await
}
#[tauri::command]
async fn operate(
    state: State<'_, AppState>,
    id: String,
    action: String,
    paths: Vec<String>,
    destination: String,
    name: String,
) -> Result<serde_json::Value> {
    session(&state, &id)?
        .operate(&action, paths, destination, name)
        .await
}
fn main() {
    tauri::Builder::default()
        // Register first so duplicate processes exit before creating a WebView,
        // loading accounts, or establishing another NAS session.
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            resident::show_main(app)
        }))
        .plugin(tauri_plugin_dialog::init())
        .setup(resident::setup)
        .on_window_event(resident::on_window_event)
        .manage(AppState::default())
        .manage(video::VideoState::default())
        .manage(updater::UpdateState::default())
        .invoke_handler(tauri::generate_handler![
            updater::check_update,
            updater::download_update,
            updater::install_update,
            accounts,
            open_url,
            begin_login,
            connect,
            reconnect,
            disconnect,
            remove_account,
            list_files,
            operate,
            transfer::upload,
            transfer::download,
            transfer::reveal_download,
            transfer::cancel_transfer,
            transfer::prepare_drag,
            transfer::native_drag,
            media::load_media,
            media::set_appearance,
            video::video_open,
            video::video_command
        ])
        .run(tauri::generate_context!())
        .expect("无法启动 FileDesk");
}
