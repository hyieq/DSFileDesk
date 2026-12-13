//! fnOS client: OAuth PKCE login, CGI calls and file operations.
//! The public surface intentionally mirrors the old `synology` module so that
//! the transfer, media and video layers need only minor changes.
use crate::{Account, Result};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use rand::RngCore;
use reqwest::{Client, Url};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::time::Duration;

pub const CLIENT_ID: &str = "YJNMPJUGA9";
pub const SCOPES: &str = concat!(
    "trim.user.all trim.file.read trim.file.write trim.download.all ",
    "trim.appcenter.all trim.photo.all trim.baidu_netdisk.all trim.system.all ",
    "trim.log.all trim.storage.all trim.docker.all"
);

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingAuth {
    pub verifier: String,
    pub device_id: String,
    pub device_name: String,
    pub url: String,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenSet {
    pub access_token: String,
    pub refresh_token: String,
    pub expires_at: u64,
    pub uid: Option<u64>,
    pub username: Option<String>,
}

#[derive(Clone)]
pub struct Session {
    pub client: Client,
    pub base: String,
    pub access_token: String,
    pub refresh_token: String,
    pub secret: Option<String>,
    pub si: Option<String>,
    pub back_id: Option<String>,
    pub uid: Option<u64>,
    pub username: Option<String>,
}

pub fn network(e: reqwest::Error) -> String {
    format!(
        "网络请求失败，请检查地址、端口、证书及 NAS 状态：{}",
        e.without_url()
    )
}

pub fn normalize_address(s: &str) -> Result<String> {
    let s = s.trim().trim_end_matches('/');
    let value = if s.contains("://") {
        s.to_string()
    } else {
        format!("https://{s}")
    };
    let url = Url::parse(&value).map_err(|_| "地址格式不正确")?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("请填写 HTTP/HTTPS 地址，不要在地址内包含密码或查询参数".into());
    }
    Ok(value)
}

fn client(insecure: bool) -> Result<Client> {
    Client::builder()
        .danger_accept_invalid_certs(insecure)
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(Duration::from_secs(60))
        .build()
        .map_err(|e| e.to_string())
}

fn random_token() -> String {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

fn device_name() -> String {
    let host = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| "FileDesk".into());
    format!("{host}-FileDesk")
}

/// Step one of authorization: build a PKCE challenge and the browser URL.
pub fn begin_auth(account: &Account) -> Result<PendingAuth> {
    let base = normalize_address(&account.address)?;
    let verifier = random_token();
    let digest = Sha256::digest(verifier.as_bytes());
    let challenge = URL_SAFE_NO_PAD.encode(digest);
    let device_id = format!("filedesk-{}", uuid::Uuid::new_v4().simple());
    let name = device_name();
    let mut url = Url::parse(&format!("{base}/signin")).map_err(|_| "地址格式不正确")?;
    url.query_pairs_mut()
        .append_pair("client_id", CLIENT_ID)
        .append_pair("scope", SCOPES)
        .append_pair("code_challenge", &challenge)
        .append_pair("code_challenge_method", "S256")
        .append_pair("device_id", &device_id)
        .append_pair("device_name", &name)
        .append_pair("device_model", "CLI");
    Ok(PendingAuth {
        verifier,
        device_id,
        device_name: name,
        url: url.to_string(),
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TokenResponse {
    access_token: Option<String>,
    refresh_token: Option<String>,
    expires_in: Option<u64>,
    #[serde(default)]
    uid: Option<u64>,
    #[serde(default)]
    username: Option<String>,
    #[serde(default)]
    secret: Option<String>,
    #[serde(default)]
    x_access_code: Option<String>,
    #[serde(default)]
    message: Option<String>,
    #[serde(default)]
    msg: Option<String>,
}

fn parse_tokens(v: Value) -> Result<(TokenSet, Option<String>, Option<String>)> {
    let r: TokenResponse = serde_json::from_value(v).map_err(|e| e.to_string())?;
    let access = r.access_token.ok_or_else(|| {
        format!(
            "fnOS 未返回 access token：{}",
            r.message.or(r.msg).unwrap_or_else(|| "未知错误".into())
        )
    })?;
    let refresh = r.refresh_token.unwrap_or_default();
    let expires = r
        .expires_in
        .map(|n| now_secs().saturating_add(n))
        .unwrap_or(0);
    Ok((
        TokenSet {
            access_token: access,
            refresh_token: refresh,
            expires_at: expires,
            uid: r.uid,
            username: r.username,
        },
        r.secret,
        r.x_access_code,
    ))
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

/// Step two: exchange the one-time code for tokens.
pub async fn exchange_code(
    account: &Account,
    pending: &PendingAuth,
    code: &str,
) -> Result<(TokenSet, Option<String>, Option<String>)> {
    let code = code.trim();
    if code.is_empty() {
        return Err("请输入授权页面显示的一次性 code".into());
    }
    let base = normalize_address(&account.address)?;
    let c = client(account.insecure)?;
    let body = json!({
        "client_id": CLIENT_ID,
        "code": code,
        "code_verifier": pending.verifier,
        "device_id": pending.device_id,
        "device_model": "CLI",
        "device_name": pending.device_name,
    });
    let response = c
        .post(format!("{base}/oauthapi/third-part/token"))
        .json(&body)
        .timeout(Duration::from_secs(30))
        .send()
        .await
        .map_err(network)?
        .error_for_status()
        .map_err(network)?;
    let value: Value = response.json().await.map_err(network)?;
    parse_tokens(value)
}

pub async fn refresh_token(
    account: &Account,
    refresh: &str,
) -> Result<(TokenSet, Option<String>, Option<String>)> {
    if refresh.is_empty() {
        return Err("没有可刷新的授权，请重新登录".into());
    }
    let base = normalize_address(&account.address)?;
    let c = client(account.insecure)?;
    let body = json!({
        "client_id": CLIENT_ID,
        "refresh_token": refresh,
    });
    let response = c
        .post(format!("{base}/oauthapi/refresh"))
        .json(&body)
        .timeout(Duration::from_secs(30))
        .send()
        .await
        .map_err(network)?
        .error_for_status()
        .map_err(network)?;
    let value: Value = response.json().await.map_err(network)?;
    parse_tokens(value)
}

pub fn session_from_tokens(
    account: &Account,
    tokens: &TokenSet,
    secret: Option<String>,
    access_code: Option<String>,
) -> Result<Session> {
    let mut session = Session {
        client: client(account.insecure)?,
        base: normalize_address(&account.address)?,
        access_token: tokens.access_token.clone(),
        refresh_token: tokens.refresh_token.clone(),
        secret,
        si: None,
        back_id: None,
        uid: tokens.uid,
        username: tokens.username.clone(),
    };
    if let Some(code) = access_code {
        session.secret = Some(code);
    }
    Ok(session)
}

/// Decode a fnOS envelope. A successful terminal packet carries `succ` or errno 0.
pub fn decode(v: Value) -> Result<Value> {
    let result = v.get("result").and_then(Value::as_str).unwrap_or("");
    let errno = v.get("errno").and_then(Value::as_i64);
    if result == "succ" || errno.unwrap_or(0) == 0 || result.is_empty() {
        return Ok(v);
    }
    let code = errno.unwrap_or(-1);
    let reason = v
        .get("errmsg")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or("fnOS 拒绝了请求");
    let hint = match code {
        401 | 100060031 => "，请重新授权",
        _ => "",
    };
    Err(format!("{reason}（fnOS {code}）{hint}"))
}

/// Attach the optional device access code headers to an HTTP request.
pub fn with_access_code(builder: reqwest::RequestBuilder, s: &Session) -> reqwest::RequestBuilder {
    let builder = builder.header("X-Access-Source", "app");
    if let Some(code) = &s.secret {
        builder.header("X-Access-Code", code)
    } else {
        builder
    }
}

fn reqid() -> String {
    let mut bytes = [0u8; 8];
    rand::thread_rng().fill_bytes(&mut bytes);
    format!("filedesk{:016x}", u64::from_le_bytes(bytes))
}

/// Map raw fnOS file entries to the shape the UI expects.
///
/// Verified against a live fnOS 0.8.x device:
/// - entries carry only `name`, `dir` (dirs only), `size` (files only),
///   `mtim`, `btim`, `uid`, `v`; there is NO `path` field.
/// - in the aggregated root, `v` is the storage volume number.
fn map_entries(base: &str, items: &[Value]) -> Value {
    let mapped: Vec<Value> = items
        .iter()
        .map(|f| {
            let name = f.get("name").and_then(Value::as_str).unwrap_or("");
            // fnOS omits `path`; derive it so the UI can navigate.
            let entry_path = f
                .get("path")
                .and_then(Value::as_str)
                .filter(|p| !p.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| {
                    if base.is_empty() {
                        // Develop may live on vol4 while Photos lives on vol1.
                        let vol = f.get("v").and_then(Value::as_u64).unwrap_or(1);
                        let uid = f.get("uid").and_then(Value::as_u64).unwrap_or(1000);
                        format!("/vol{vol}/{uid}/{name}")
                    } else {
                        format!("{base}/{name}")
                    }
                });
            let isdir = f
                .get("dir")
                .and_then(Value::as_i64)
                .map(|n| n != 0)
                .or_else(|| f.get("isdir").and_then(Value::as_bool))
                .unwrap_or(false);
            let size = f
                .get("size")
                .cloned()
                .or_else(|| f.get("filesize").cloned())
                .unwrap_or(json!(0));
            // fnOS uses `mtim`/`btim`; DSM used `mtime`/`ctime`.
            let mtime = f
                .get("mtime")
                .or_else(|| f.get("mtim"))
                .or_else(|| f.get("modifyTime"))
                .or_else(|| f.get("ctime"))
                .or_else(|| f.get("btim"))
                .cloned()
                .unwrap_or(json!(0));
            json!({
                "name": name,
                "path": entry_path,
                "isdir": isdir,
                "additional": { "size": size, "time": { "mtime": mtime }, "type": f.get("type").cloned() }
            })
        })
        .collect();
    json!(mapped)
}

impl Session {
    /// Send a signed-or-plain CGI request through the fnOS HTTP gateway.
    pub async fn call(&self, req: &str, mut data: Value) -> Result<Value> {
        if !data.is_object() {
            data = json!({});
        }
        let mut body = data;
        body["req"] = json!(req);
        body["reqid"] = json!(reqid());
        // `si` is required for signed endpoints; refresh it once per session.
        if self.si.is_some() {
            body["si"] = json!(self.si);
        }
        if let Some(back) = &self.back_id {
            body["backId"] = json!(back);
        }
        let response = with_access_code(
            self.client
                .post(format!("{}/ogh/ac/w", self.base))
                .bearer_auth(&self.access_token),
            self,
        )
        .json(&body)
            .timeout(Duration::from_secs(60))
            .send()
            .await
            .map_err(network)?
            .error_for_status()
            .map_err(network)?;
        let value: Value = response.json().await.map_err(network)?;
        // fnOS CGI endpoints stream multiple packets as a JSON array.
        if let Some(items) = value.as_array() {
            let mut files = Vec::new();
            let mut rows = Vec::new();
            let mut shares = Vec::new();
            let mut terminal = json!({});
            for item in items {
                if let Some(f) = item.get("files").and_then(Value::as_array) {
                    files.extend(f.iter().cloned());
                }
                if let Some(d) = item.get("data").and_then(Value::as_array) {
                    rows.extend(d.iter().cloned());
                }
                if let Some(s) = item.get("share").and_then(Value::as_array) {
                    shares.extend(s.iter().cloned());
                }
                if item.get("result").and_then(Value::as_str) != Some("doing") {
                    terminal = item.clone();
                }
            }
            if !files.is_empty() {
                terminal["files"] = json!(files);
            }
            if !rows.is_empty() {
                terminal["data"] = json!(rows);
            }
            if !shares.is_empty() {
                terminal["share"] = json!(shares);
            }
            return decode(terminal);
        }
        decode(value)
    }

    /// List one fnOS directory. Empty path means the aggregated root.
    ///
    /// fnOS entries never carry a `path` field (only `name`, `dir`, `uid`,
    /// `mtim`, `btim`), so the full path is reconstructed from the requested
    /// directory. The aggregated root omits `path` too; its entries are the
    /// user's top-level folders, which live under `/vol1/{uid}/`.
    pub async fn list(&self, path: &str) -> Result<Value> {
        let data = if path.is_empty() || path == "/" {
            json!({})
        } else {
            let p = validate_path(path)?;
            json!({ "path": p })
        };
        let value = self.call("file.ls", data).await?;
        let items = value
            .get("files")
            .and_then(Value::as_array)
            .ok_or("无效的目录响应")?;
        let base = if path.is_empty() || path == "/" {
            String::new()
        } else {
            validate_path(path)?.trim_end_matches('/').to_string()
        };
        Ok(map_entries(&base, items))
    }

    pub async fn operate(
        &self,
        action: &str,
        paths: Vec<String>,
        destination: String,
        name: String,
    ) -> Result<Value> {
        let files: Result<Vec<String>> = paths.iter().map(|p| validate_path(p)).collect();
        let files = files?;
        match action {
            "mkdir" => {
                validate_name(&name)?;
                let target = join_path(&destination, &name)?;
                self.call("file.mkdir", json!({ "path": target })).await
            }
            "rename" => {
                validate_name(&name)?;
                if files.len() != 1 {
                    return Err("请选择一个项目".into());
                }
                self.call(
                    "file.rename",
                    json!({ "path": files[0], "newName": name }),
                )
                .await
            }
            "delete" => self.call("file.rm", json!({ "files": files })).await,
            "copy" | "move" => {
                let target = validate_path(&destination)?;
                let req = if action == "copy" { "file.cp" } else { "file.mv" };
                self.call(
                    req,
                    json!({ "files": files, "pathTo": target, "overwrite": 2 }),
                )
                .await
            }
            "share" => {
                // `appcgi.sharesvr.*` is not part of the documented API set and
                // returns 403 unless external sharing is enabled on the NAS.
                // Surface an actionable message instead of a raw gateway error.
                match self.call("appcgi.sharesvr.share.link.create", json!({ "paths": files })).await {
                    Ok(v) => Ok(v),
                    Err(e) if e.contains("403") => Err(
                        "fnOS 拒绝了外链分享请求。请先在 NAS 的文件管理 > 设置 > 外链分享设置中开启该功能并确认当前账号有权限。".into(),
                    ),
                    Err(e) => Err(e),
                }
            }
            _ => Err("不支持的操作".into()),
        }
    }
}

pub fn validate_path(path: &str) -> Result<String> {
    let path = path.trim();
    if !path.starts_with("/vol") {
        return Err("fnOS 路径必须以 /vol 开头，例如 /vol1/1000/照片".into());
    }
    if path.contains("..") || path.contains('\\') || path.contains("//") {
        return Err("路径包含无效片段".into());
    }
    Ok(path.to_string())
}

pub fn join_path(base: &str, name: &str) -> Result<String> {
    let base = validate_path(base)?;
    if name.contains('/') || name == "." || name == ".." {
        return Err("名称不能包含路径分隔符".into());
    }
    Ok(format!("{}/{}", base.trim_end_matches('/'), name))
}

pub fn validate_name(name: &str) -> Result<()> {
    if name.trim().is_empty()
        || name == "."
        || name == ".."
        || name
            .chars()
            .any(|c| c.is_control() || "/\\:*?\"<>|".contains(c))
        || name.ends_with(['.', ' '])
    {
        Err("名称为空或不兼容 Windows 文件名规则".into())
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses_reject_credentials_and_bad_schemes() {
        assert!(normalize_address("https://user:secret@nas").is_err());
        assert!(normalize_address("file:///C:/").is_err());
        assert_eq!(
            normalize_address("nas.local:5666/").unwrap(),
            "https://nas.local:5666"
        );
    }

    #[test]
    fn authorization_url_uses_pkce_and_expected_fields() {
        let account = Account {
            id: "a".into(),
            name: "a".into(),
            address: "https://nas.local:5666".into(),
            username: String::new(),
            mode: "direct".into(),
            fallback: String::new(),
            insecure: false,
            remember: true,
        };
        let pending = begin_auth(&account).unwrap();
        let url = Url::parse(&pending.url).unwrap();
        let pairs: std::collections::HashMap<_, _> = url.query_pairs().into_owned().collect();
        assert_eq!(url.path(), "/signin");
        assert_eq!(pairs["client_id"], CLIENT_ID);
        assert_eq!(pairs["code_challenge_method"], "S256");
        assert_eq!(pairs["device_model"], "CLI");
        assert_eq!(pairs["scope"], SCOPES);
        assert_eq!(pairs["device_id"], pending.device_id);
        assert_eq!(pairs["device_name"], pending.device_name);
        assert!(!pairs["code_challenge"].contains('='));
    }

    #[test]
    fn paths_must_be_canonical_and_names_cannot_escape() {
        assert!(validate_path("/vol1/1000/照片").is_ok());
        assert!(validate_path("/home/user").is_err());
        assert!(validate_path("/vol1/../vol2").is_err());
        assert!(validate_name("剧集 01.mkv").is_ok());
        for name in ["", "..", "a/b", "a\\b", "a:b"] {
            assert!(validate_name(name).is_err());
        }
        assert_eq!(
            join_path("/vol1/1000/电影", "新目录").unwrap(),
            "/vol1/1000/电影/新目录"
        );
    }

    #[test]
    fn maps_live_fn_os_entries_without_path_field() {
        // Captured from a live fnOS 0.8.x device via scripts/probe-fnos.py
        let root = json!([
            {"btim":1793984050,"dir":1,"mtim":1794978862,"name":"Photos","uid":1000,"v":1},
            {"btim":1795171854,"dir":1,"mtim":1796050575,"name":"Develop","uid":1000,"v":4}
        ]);
        let mapped = map_entries("", root.as_array().unwrap());
        let m = mapped.as_array().unwrap();
        assert_eq!(m[0]["path"], "/vol1/1000/Photos");
        assert_eq!(m[1]["path"], "/vol4/1000/Develop");
        assert_eq!(m[0]["isdir"], true);
        assert_eq!(m[0]["additional"]["time"]["mtime"], 1794978862);

        // Files have no `dir` field and do carry `size`.
        let dir = json!([
            {"btim":1795072428,"mtim":1795072428,"name":"README.md","size":6692,"uid":1000},
            {"btim":1795070617,"dir":1,"mtim":1795178695,"name":"data","uid":1000}
        ]);
        let mapped = map_entries("/vol1/1000/Tools/cover-embedder", dir.as_array().unwrap());
        let m = mapped.as_array().unwrap();
        assert_eq!(m[0]["path"], "/vol1/1000/Tools/cover-embedder/README.md");
        assert_eq!(m[0]["isdir"], false);
        assert_eq!(m[0]["additional"]["size"], 6692);
        assert_eq!(m[0]["additional"]["time"]["mtime"], 1795072428);
        assert_eq!(m[1]["path"], "/vol1/1000/Tools/cover-embedder/data");
        assert_eq!(m[1]["isdir"], true);
    }

    #[test]
    fn decode_reports_fn_os_errors_and_accepts_empty_packets() {
        assert!(decode(json!({"result":"succ","errno":0})).is_ok());
        assert!(decode(json!({"files":[]})).is_ok());
        let err = decode(json!({"result":"fail","errno":401,"errmsg":"未授权"}))
            .unwrap_err();
        assert!(err.contains("重新授权"));
    }

    #[tokio::test]
    async fn mock_cgi_sends_bearer_and_merges_streamed_packets() {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let worker = std::thread::spawn(move || {
            // fnOS streams multiple packets as a JSON array in ONE response.
            let body = json!([
                {"files":[{"name":"甲.txt","path":"/vol1/1000/甲.txt","dir":0,"size":5}],"result":"doing"},
                {"result":"succ","errno":0}
            ])
            .to_string();
            let (mut socket, _) = listener.accept().unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut bytes = Vec::new();
            let mut chunk = [0u8; 4096];
            loop {
                let n = socket.read(&mut chunk).unwrap();
                assert!(n > 0);
                bytes.extend_from_slice(&chunk[..n]);
                if let Some(end) = bytes.windows(4).position(|w| w == b"\r\n\r\n") {
                    let headers = String::from_utf8_lossy(&bytes[..end]);
                    let len = headers
                        .lines()
                        .find_map(|line| {
                            line.to_lowercase()
                                .strip_prefix("content-length:")
                                .and_then(|v| v.trim().parse::<usize>().ok())
                        })
                        .unwrap_or(0);
                    if bytes.len() >= end + 4 + len {
                        break;
                    }
                }
            }
            write!(
                socket,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            )
            .unwrap();
            String::from_utf8(bytes).unwrap()
        });
        let session = Session {
            client: Client::new(),
            base,
            access_token: "token-secret".into(),
            refresh_token: String::new(),
            secret: None,
            si: None,
            back_id: None,
            uid: Some(1000),
            username: Some("tester".into()),
        };
        let entries = session.list("/vol1/1000").await.unwrap();
        assert_eq!(entries.as_array().unwrap().len(), 1);
        assert_eq!(entries[0]["name"], "甲.txt");
        assert_eq!(entries[0]["isdir"], false);
        let request = worker.join().unwrap();
        assert!(request.to_ascii_lowercase().contains("authorization: bearer token-secret"));
        assert!(request.contains("\"req\":\"file.ls\""));
        assert!(request.contains("/vol1/1000"));
    }
}
