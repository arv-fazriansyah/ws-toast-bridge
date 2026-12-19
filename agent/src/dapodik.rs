use serde_json::Value;
use std::collections::BTreeMap;

const ENDPOINTS: &[&str] = &[
    "getSekolah",
    "getPesertaDidik",
    "getRombonganBelajar",
    "getPTK",
    "getPengguna",
];

pub fn fetch_snapshot(base_url: &str, token: &str) -> Result<Value, String> {
    let base = base_url.trim().trim_end_matches('/');
    if base.is_empty() {
        return Err("dapodik_base_url kosong".to_string());
    }
    if token.trim().is_empty() {
        return Err("dapodik_token kosong".to_string());
    }

    let mut data = BTreeMap::new();
    let mut errors: Vec<String> = Vec::new();

    for ep in ENDPOINTS {
        let url = format!("{}/{}", base, ep);
        match fetch_one(&url, token) {
            Ok(v) => { data.insert((*ep).to_string(), v); }
            Err(e) => { errors.push(format!("{ep}: {e}")); }
        }
    }

    if data.is_empty() {
        return Err(format!("gagal ambil semua endpoint: {}", errors.join("; ")));
    }

    let mut obj = serde_json::json!({
        "ok": errors.is_empty(),
        "data": data,
    });
    if !errors.is_empty() {
        obj["errors"] = serde_json::json!(errors);
    }
    Ok(obj)
}

fn fetch_one(url: &str, token: &str) -> Result<Value, String> {
    let resp = ureq::get(url)
        .set("Authorization", &format!("Bearer {}", token.trim()))
        .set("Accept", "application/json")
        .timeout(std::time::Duration::from_secs(30))
        .call()
        .map_err(|e| format!("{e}"))?;
    let body = resp.into_string().map_err(|e| format!("baca body: {e}"))?;
    serde_json::from_str::<Value>(&body).map_err(|e| format!("json tidak valid: {e}"))
}
