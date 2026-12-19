mod config;
mod dapodik;
mod messages;
mod notify;
mod ws;

use config::Config;

fn arg_value(names: &[&str]) -> Option<String> {
    let args: Vec<String> = std::env::args().collect();
    for i in 0..args.len() {
        for name in names {
            if args[i] == *name {
                return args.get(i + 1).map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
            }
            let prefix = format!("{}=", name);
            if let Some(v) = args[i].strip_prefix(&prefix) {
                let v = v.trim();
                if !v.is_empty() { return Some(v.to_string()); }
            }
        }
    }
    None
}

fn arg_license() -> Option<String> {
    // --license / --enroll menerima token atau kode enroll
    if let Some(v) = arg_value(&["--license", "--enroll", "--lisensi"]) {
        return Some(v);
    }
    if let Some(v) = std::env::var("NOTIF_LICENSE").ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
        return Some(v);
    }
    if let Some(v) = std::env::var("NOTIF_ENROLL_CODE").ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
        return Some(v);
    }
    // Convenience: baca enroll_code.txt di sebelah exe atau di %TEMP%\notif-do\enroll_code.txt
    let mut candidates: Vec<std::path::PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() { candidates.push(dir.join("enroll_code.txt")); }
    }
    if let Some(dir) = config::temp_config_dir() { candidates.push(dir.join("enroll_code.txt")); }
    for p in candidates {
        if p.is_file() {
            if let Ok(s) = std::fs::read_to_string(&p) {
                let v = s.trim().to_string();
                if !v.is_empty() { return Some(v); }
            }
        }
    }
    None
}

fn arg_worker_url() -> Option<String> {
    std::env::var("NOTIF_WORKER_URL").ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

fn prompt_line(prompt: &str) -> Result<String, String> {
    use std::io::{self, Write};
    eprint!("{}", prompt);
    io::stderr().flush().ok();
    let mut input = String::new();
    io::stdin().read_line(&mut input).map_err(|e| format!("gagal membaca input: {e}"))?;
    let v = input.trim().to_string();
    if v.is_empty() {
        return Err("input kosong".to_string());
    }
    Ok(v)
}

fn load_or_enroll() -> Result<Config, String> {
    let license = arg_license();

    // Jika --license/--enroll diberikan: pakai config yang sudah ada kalau ada,
    // kalau belum ada baru aktivasi/enroll.
    if let Some(input) = license {
        if let Ok(cfg) = Config::load() {
            return Ok(cfg);
        }
        let worker_url = arg_worker_url().unwrap_or_else(|| config::DEFAULT_WORKER_URL.to_string());
        let cfg = if config::looks_like_token(&input) {
            let mut cfg = config::config_from_token(&input)?;
            cfg.worker_url = worker_url;
            cfg
        } else {
            let client_id = config::generate_client_id();
            eprintln!("[enroll] mendaftar client_id={} ...", client_id);
            config::enroll(&worker_url, &input, &client_id)?
        };
        let _path = config::save_config(&cfg)?;
        return Ok(cfg);
    }

    // Normal: load dari file/env
    match Config::load() {
        Ok(cfg) => Ok(cfg),
        Err(_err) => {
            // Tidak ada config: minta lisensi/token secara interaktif (untuk UX double-click).
            eprintln!("=== Notif Agent - Aktivasi ===");
            eprintln!("Masukkan License, lalu Enter.");
            let input = prompt_line("License: ")?;
            let worker_url = arg_worker_url().unwrap_or_else(|| config::DEFAULT_WORKER_URL.to_string());
            let cfg = if config::looks_like_token(&input) {
                let mut cfg = config::config_from_token(&input)?;
                cfg.worker_url = worker_url;
                cfg
            } else {
                // anggap sebagai enroll code
                let client_id = config::generate_client_id();
                eprintln!("[enroll] mendaftar client_id={} ...", client_id);
                config::enroll(&worker_url, &input, &client_id)?
            };
            let _path = config::save_config(&cfg)?;
            Ok(cfg)
        }
    }
}

#[tokio::main]
async fn main() {
    let cfg = match load_or_enroll() {
        Ok(cfg) => cfg,
        Err(err) => {
            eprintln!("[config] {err}");
            eprintln!("Tekan Enter untuk keluar...");
            let mut s = String::new();
            let _ = std::io::stdin().read_line(&mut s);
            std::process::exit(2);
        }
    };



    tokio::select! {
        _ = ws::run_forever(&cfg) => {}
        _ = tokio::signal::ctrl_c() => {
            eprintln!("[agent] berhenti (Ctrl+C)");
        }
    }
}
