use std::env;
use std::fs;
use std::time::Duration;

const DEFAULT_WORKER_URL: &str = "https://notif-webhook.arvib-fazriansyah.workers.dev";
const TITLE_MAX_CHARS: usize = 120;
const MESSAGE_MAX_CHARS: usize = 1000;

/// Ekstrak client_id dari token `<client_id>.<signature>` (tanpa verifikasi kriptografi).
fn client_id_from_token(token: &str) -> Result<String, String> {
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
    if let Some(content) = file_content {
        let parsed: serde_json::Value =
            serde_json::from_str(content).map_err(|e| format!("client.json tidak valid: {e}"))?;
        file_worker_url = parsed.get("worker_url").and_then(|v| v.as_str()).map(|s| s.trim().to_string());
        file_client_token = parsed.get("client_token").and_then(|v| v.as_str()).map(|s| s.trim().to_string());
        file_app_id = parsed.get("app_id").and_then(|v| v.as_str()).map(|s| s.trim().to_string());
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

    Ok(Config {
        worker_url,
        client_id,
        client_token,
        app_id,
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
    // Project root saat dev: CARGO_MANIFEST_DIR/..
    if let Ok(manifest_dir) = env::var("CARGO_MANIFEST_DIR") {
        candidates.push(std::path::PathBuf::from(manifest_dir).join("..").join("client.json"));
    }
    candidates.into_iter().find(|p| p.is_file())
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
