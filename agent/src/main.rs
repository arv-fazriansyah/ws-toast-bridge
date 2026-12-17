mod config;
mod messages;
mod notify;
mod ws;

use config::Config;

#[tokio::main]
async fn main() {
    let cfg = match Config::load() {
        Ok(cfg) => cfg,
        Err(err) => {
            eprintln!("[config] {err}");
            std::process::exit(2);
        }
    };

    eprintln!(
        "[agent] mulai: client_id={} worker={}",
        cfg.client_id, cfg.worker_url
    );

    tokio::select! {
        _ = ws::run_forever(&cfg) => {}
        _ = tokio::signal::ctrl_c() => {
            eprintln!("[agent] berhenti (Ctrl+C)");
        }
    }
}
