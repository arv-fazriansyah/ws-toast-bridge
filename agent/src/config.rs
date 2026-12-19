use std::env;
use std::fs;

pub const DEFAULT_WORKER_URL: &str = "https://notif-do.arvib-fazriansyah.workers.dev";

/// Ekstrak client_id dari token `<client_id>.<signature>` (tanpa verifikasi kriptografi).
pub fn client_id_from_token(token: &str) -> Result<String, String> {
    let token = token.trim();
    if token.is_empty() {
        return Err("token kosong".to_string());
    }
    let dot = token.find('.').ok_or("token tidak punya tanda titik")?;
    let last_dot = token.rfind('.').ok_or("format token salah")?;
    if dot == 0 || dot != last_dot {
        return Err("format token salah: harus client_id.signature".to_string());
    }
    let client_id = &token[..dot];
    let client_id = client_id.trim().to_lowercase();

    if client_id.is_empty() {
        return Err("client_id di token kosong".to_string());
    }
    if client_id.len() > 32 {
        return Err("client_id di token maksimal 32 karakter".to_string());
    }
    let mut chars = client_id.chars();
    let first = chars.next().unwrap();
    let first_ok = first.is_ascii_lowercase() || first.is_ascii_digit();
    let rest_ok = chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_');
    if !first_ok || !rest_ok {
        return Err("client_id di token hanya boleh huruf kecil/angka/-/_".to_string());
    }
    Ok(client_id)
}

/// Ubah URL Worker (http/https/wss) ke URL WebSocket (ws/wss) dengan path /ws.
pub fn ws_url(worker_url: &str) -> Result<String, String> {
    let mut url = url::Url::parse(worker_url.trim()).map_err(|e| format!("URL worker tidak valid: {e}"))?;
    match url.scheme() {
        "http" => {
            url.set_scheme("ws").unwrap();
        }
        "https" => {
            url.set_scheme("wss").unwrap();
        }
        "ws" | "wss" => {
            // sudah benar
        }
        _ => return Err("skema URL harus http/https/ws/wss".to_string()),
    }
    url.set_path("/ws");
    Ok(url.to_string())
}

#[derive(Debug, Clone)]
pub struct Config {
    pub worker_url: String,
    pub client_id: String,
    pub client_token: String,
    /// AUMID default untuk toast (opsional, kosong = pakai default Excel 2016)
    pub app_id: String,
    /// Base URL Web Service Dapodik lokal, mis. http://localhost:5774/WebService/
    pub dapodik_base_url: String,
    /// Token Web Service Dapodik lokal
    pub dapodik_token: String,
}

/// Parsing config dari file client.json + override env.
/// Urutan prioritas (tertinggi ke terendah): env var -> file -> default.
fn build_config(
    file_content: Option<&str>,
    env_worker_url: Option<String>,
    env_client_token: Option<String>,
) -> Result<Config, String> {
    // Baca dari file jika ada
    let mut file_worker_url = None;
    let mut file_client_token = None;
    let mut file_app_id = None;
    let mut file_dapodik_base_url = None;
    let mut file_dapodik_token = None;
    if let Some(content) = file_content {
        let parsed: serde_json::Value =
            serde_json::from_str(content).map_err(|e| format!("client.json tidak valid: {e}"))?;
        file_worker_url = parsed.get("worker_url").and_then(|v| v.as_str()).map(|s| s.trim().to_string());
        file_client_token = parsed.get("client_token").and_then(|v| v.as_str()).map(|s| s.trim().to_string());
        file_app_id = parsed.get("app_id").and_then(|v| v.as_str()).map(|s| s.trim().to_string());
        file_dapodik_base_url = parsed.get("dapodik_base_url").and_then(|v| v.as_str()).map(|s| s.trim().to_string());
        file_dapodik_token = parsed.get("dapodik_token").and_then(|v| v.as_str()).map(|s| s.trim().to_string());
    }

    // Env override
    let worker_url = env_worker_url
        .filter(|s| !s.trim().is_empty())
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .or(file_worker_url.map(|s| s.trim().trim_end_matches('/').to_string()))
        .unwrap_or_else(|| DEFAULT_WORKER_URL.to_string());

    let client_token = env_client_token
        .filter(|s| !s.trim().is_empty())
        .map(|s| s.trim().to_string())
        .or(file_client_token)
        .ok_or("client_token tidak ditemukan (file client.json atau env NOTIF_CLIENT_TOKEN)")?;

    let client_id = client_id_from_token(&client_token)?;

    let app_id = env::var("NOTIF_APP_ID").ok().filter(|s| !s.trim().is_empty())
        .map(|s| s.trim().to_string())
        .or(file_app_id)
        .unwrap_or_default();

    let dapodik_base_url = env::var("DAPODIK_BASE_URL").ok().filter(|s| !s.trim().is_empty())
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .or(file_dapodik_base_url.map(|s| s.trim().trim_end_matches('/').to_string()))
        .unwrap_or_default();

    let dapodik_token = env::var("DAPODIK_TOKEN").ok().filter(|s| !s.trim().is_empty())
        .map(|s| s.trim().to_string())
        .or(file_dapodik_token)
        .unwrap_or_default();

    Ok(Config {
        worker_url,
        client_id,
        client_token,
        app_id,
        dapodik_base_url,
        dapodik_token,
    })
}

impl Config {
    pub fn load() -> Result<Config, String> {
        // Cari file client.json di folder exe -> parent -> project
        let file_content = find_client_json()
        .map(fs::read_to_string)
        .transpose()
        .map_err(|e| format!("gagal baca client.json: {e}"))?;
        let worker_url = env::var("NOTIF_WORKER_URL").ok().filter(|s| !s.trim().is_empty());
        let client_token = env::var("NOTIF_CLIENT_TOKEN").ok().filter(|s| !s.trim().is_empty());
        build_config(file_content.as_deref(), worker_url, client_token)
    }
}

pub fn temp_config_dir() -> Option<std::path::PathBuf> {
    env::var_os("TEMP")
        .or_else(|| env::var_os("TMP"))
        .map(|p| std::path::PathBuf::from(p).join("notif-do"))
}

pub fn temp_config_path() -> Option<std::path::PathBuf> {
    temp_config_dir().map(|d| d.join("client.json"))
}

fn find_client_json() -> Option<std::path::PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(exe) = env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("client.json"));
            if let Some(parent) = dir.parent() {
                candidates.push(parent.join("client.json"));
            }
        }
    }
    // Temp folder (plug-n-play): %TEMP%\notif-do\client.json
    if let Some(p) = temp_config_path() {
        candidates.push(p);
    }
    // Project root saat dev: CARGO_MANIFEST_DIR/..
    if let Ok(manifest_dir) = env::var("CARGO_MANIFEST_DIR") {
        candidates.push(std::path::PathBuf::from(manifest_dir).join("..").join("client.json"));
    }
    candidates.into_iter().find(|p| p.is_file())
}

pub fn generate_client_id() -> String {
    // ID acak sederhana tanpa dependency: pc-<16 hex dari waktu+pid>
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let pid = std::process::id() as u128;
    let mixed = nanos ^ (pid << 32) ^ (nanos >> 17);
    format!("pc-{:016x}", mixed as u64)
}

pub fn save_config(cfg: &Config) -> Result<std::path::PathBuf, String> {
    let path = temp_config_path().ok_or("tidak bisa menentukan folder TEMP")?;
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| format!("gagal buat folder config: {e}"))?;
    }
    // pertahankan field dapodik lama bila cfg tidak mengisinya
    let mut existing_dapodik_base_url = None;
    let mut existing_dapodik_token = None;
    if let Ok(content) = fs::read_to_string(&path) {
        if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&content) {
            existing_dapodik_base_url = parsed.get("dapodik_base_url").and_then(|v| v.as_str()).map(|s| s.to_string());
            existing_dapodik_token = parsed.get("dapodik_token").and_then(|v| v.as_str()).map(|s| s.to_string());
        }
    }
    let dapodik_base_url = if !cfg.dapodik_base_url.trim().is_empty() { Some(cfg.dapodik_base_url.clone()) } else { existing_dapodik_base_url };
    let dapodik_token = if !cfg.dapodik_token.trim().is_empty() { Some(cfg.dapodik_token.clone()) } else { existing_dapodik_token };

    let mut json = serde_json::json!({
        "worker_url": cfg.worker_url,
        "client_id": cfg.client_id,
        "client_token": cfg.client_token,
        "app_id": cfg.app_id,
    });
    if let Some(v) = dapodik_base_url { if !v.trim().is_empty() { json["dapodik_base_url"] = serde_json::Value::String(v); } }
    if let Some(v) = dapodik_token { if !v.trim().is_empty() { json["dapodik_token"] = serde_json::Value::String(v); } }
    let body = serde_json::to_string_pretty(&json).map_err(|e| format!("gagal serialize config: {e}"))?;
    fs::write(&path, body).map_err(|e| format!("gagal simpan config: {e}"))?;
    Ok(path)
}

pub fn looks_like_token(s: &str) -> bool {
    // token format: <client_id>.<base64url-signature>
    let s = s.trim();
    let Some(dot) = s.find('.') else { return false; };
    if dot == 0 || dot != s.rfind('.').unwrap_or(dot) { return false; }
    let sig = &s[dot + 1..];
    !sig.is_empty() && sig.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        && client_id_from_token(s).is_ok()
}

pub fn config_from_token(token: &str) -> Result<Config, String> {
    let token = token.trim().to_string();
    let client_id = client_id_from_token(&token)?;
    Ok(Config {
        worker_url: DEFAULT_WORKER_URL.to_string(),
        client_id,
        client_token: token,
        app_id: String::new(),
        dapodik_base_url: String::new(),
        dapodik_token: String::new(),
    })
}

pub fn enroll(worker_url: &str, enroll_code: &str, client_id: &str) -> Result<Config, String> {
    let worker_url = worker_url.trim().trim_end_matches('/');
    let url = format!("{}/enroll", worker_url);
    let resp = ureq::post(&url)
        .set("content-type", "application/json")
        .send_json(serde_json::json!({
            "client_id": client_id,
            "enroll_code": enroll_code,
        }));
    let resp = match resp {
        Ok(r) => r,
        Err(ureq::Error::Status(code, r)) => {
            let body = r.into_string().unwrap_or_default();
            return Err(format!("enroll gagal HTTP {}: {}", code, body));
        }
        Err(e) => return Err(format!("enroll gagal: {e}")),
    };
    let v: serde_json::Value = resp.into_json().map_err(|e| format!("respons enroll tidak valid: {e}"))?;
    let ok = v.get("ok").and_then(|x| x.as_bool()).unwrap_or(false);
    if !ok {
        return Err(format!("enroll ditolak: {}", v));
    }
    let token = v.get("token").and_then(|x| x.as_str()).ok_or("respons enroll tanpa token")?.to_string();
    let cid = v.get("client_id").and_then(|x| x.as_str()).unwrap_or(client_id).to_string();
    let cfg = Config {
        worker_url: worker_url.to_string(),
        client_id: cid.clone(),
        client_token: token,
        app_id: String::new(),
        dapodik_base_url: String::new(),
        dapodik_token: String::new(),
    };
    // validasi token bisa diparse
    let _ = client_id_from_token(&cfg.client_token)?;
    Ok(cfg)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn token_valid_mengembalikan_client_id() {
        let sig = "A".repeat(43);
        assert_eq!(client_id_from_token(&format!("pc-001.{sig}")).unwrap(), "pc-001");
        // Trim + lowercase diterapkan, jadi huruf besar & spasi dinormalkan
        assert_eq!(client_id_from_token(&format!("  PC-KANTOR_2.{sig}  ")).unwrap(), "pc-kantor_2");
    }

    #[test]
    fn token_tidak_valid_ditolak() {
        let sig = "A".repeat(43);
        for bad in [
            "".to_string(),
            "pc-001".to_string(),
            format!("{sig}."),
            format!("bad id.{sig}"),
            format!("pc-001.{sig}.extra"),
            ":00".to_string(),
        ] {
            assert!(client_id_from_token(&bad).is_err(), "harus menolak {bad:?}");
        }
        // Signature length tidak divalidasi di sini (hanya client_id), jadi ini valid:
        assert_eq!(client_id_from_token(&format!("pc-001.{}", "A".repeat(42))).unwrap(), "pc-001");
    }

    #[test]
    fn ws_url_mengubah_skema_http_dan_https() {
        let sig = "A".repeat(43);
        let _ = sig;
        assert_eq!(ws_url("https://contoh.workers.dev/").unwrap(), "wss://contoh.workers.dev/ws");
        assert_eq!(ws_url("http://127.0.0.1:8787").unwrap(), "ws://127.0.0.1:8787/ws");
        assert_eq!(ws_url("wss://contoh.workers.dev").unwrap(), "wss://contoh.workers.dev/ws");
        assert!(ws_url("ftp://contoh").is_err());
        assert!(ws_url("").is_err());
    }

    #[test]
    fn build_config_dari_file_dan_env_override() {
        let sig = "A".repeat(43);
        let token = format!("pc-001.{sig}");
        let file = format!(
            r#"{{"worker_url":"https://dari-file.workers.dev","client_token":"{token}"}}"#
        );

        let cfg = build_config(Some(&file), None, None).unwrap();
        assert_eq!(cfg.worker_url, "https://dari-file.workers.dev");
        assert_eq!(cfg.client_id, "pc-001");
        assert_eq!(cfg.client_token, token);

        let cfg = build_config(
            Some(&file),
            Some("https://dari-env.workers.dev".to_string()),
            Some(format!("pc-002.{sig}")),
        )
        .unwrap();
        assert_eq!(cfg.worker_url, "https://dari-env.workers.dev");
        assert_eq!(cfg.client_id, "pc-002");
        assert_eq!(cfg.client_token, format!("pc-002.{sig}"));
    }

    #[test]
    fn build_config_env_saja_tanpa_file() {
        let sig = "A".repeat(43);
        let token = format!("pc-009.{sig}");
        let cfg = build_config(None, None, Some(token.clone())).unwrap();
        assert_eq!(cfg.worker_url, DEFAULT_WORKER_URL);
        assert_eq!(cfg.client_id, "pc-009");
        assert_eq!(cfg.client_token, token);
    }

    #[test]
    fn build_config_menolak_tanpa_token_atau_json_rusak() {
        assert!(build_config(None, None, None).is_err());
        assert!(build_config(Some("bukan json"), None, None).is_err());
        assert!(build_config(Some(r#"{"worker_url":"https://x"}"#), None, None).is_err());
        // Env override whitespace diabaikan (pakai file), jadi valid:
        let sig = "A".repeat(43);
        assert!(build_config(
            Some(&format!(r#"{{"client_token":"pc-001.{sig}"}}"#)),
            None,
            Some("   ".to_string())
        ).is_ok());
    }

    #[test]
    fn worker_url_default_dan_trim() {
        let sig = "A".repeat(43);
        let token = format!("pc-001.{sig}");
        let cfg = build_config(
            Some(&format!(r#"{{"worker_url":"  https://contoh.workers.dev/  ","client_token":"{token}"}}"#)),
            Some("  ".to_string()),
            Some(format!("  {token}  ")),
        )
        .unwrap();
        assert_eq!(cfg.worker_url, "https://contoh.workers.dev");
        assert_eq!(cfg.client_token, token);
    }
}
