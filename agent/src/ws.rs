use std::time::Duration;
use tokio::time::sleep;
use tokio_tungstenite::{connect_async, tungstenite::protocol::Message, tungstenite::http::Request, tungstenite::client::IntoClientRequest};
use futures_util::{SinkExt, StreamExt};

use crate::config::Config;
use crate::messages::parse_notification;
use crate::notify;

fn backoff_delay(attempt: u32) -> Duration {
    let base = 1u64;
    let delay = base.saturating_mul(2u64.saturating_pow(attempt.min(30)));
    Duration::from_secs(delay.min(30))
}

fn build_ws_request(cfg: &Config) -> Result<Request<()>, String> {
    let ws_url_str = crate::config::ws_url(&cfg.worker_url)?;
    let mut request = ws_url_str.into_client_request().map_err(|e| format!("gagal build request: {e}"))?;
    request.headers_mut().insert("Authorization", format!("Bearer {}", cfg.client_token).parse().unwrap());
    Ok(request)
}

pub async fn run_forever(cfg: &Config) {
    let mut attempt = 0;
    loop {
        match connect_once(cfg).await {
            Ok(()) => {
                eprintln!("[ws] connection ended gracefully");
                return; // normal close
            }
            Err(err) => {
                eprintln!("[ws] error: {err}");
            }
        }
        let delay = backoff_delay(attempt);
        eprintln!("[ws] reconnect dalam {delay:?}");
        sleep(delay).await;
        attempt = attempt.saturating_add(1);
    }
}

async fn connect_once(cfg: &Config) -> Result<(), String> {
    let request = build_ws_request(cfg)?;
    let (ws_stream, response) = connect_async(request)
        .await
        .map_err(|e| format!("gagal connect WebSocket: {e}"))?;

    // 101 Switching Protocols is the success code for WebSocket upgrade
    let status = response.status();
    if status.as_u16() != 101 {
        return Err(format!("handshake ditolak: HTTP {}", status));
    }

    eprintln!("[ws] connected");
    let (mut write, mut read) = ws_stream.split();

    // Sync Dapodik sekali saat connect/reconnect (tanpa polling)
    if !cfg.dapodik_base_url.trim().is_empty() && !cfg.dapodik_token.trim().is_empty() {
        let base = cfg.dapodik_base_url.clone();
        let token = cfg.dapodik_token.clone();
        let sync_result = tokio::task::spawn_blocking(move || crate::dapodik::fetch_snapshot(&base, &token)).await;
        match sync_result {
            Ok(Ok(snapshot)) => {
                let msg = serde_json::json!({ "type": "dapodik_sync", "data": snapshot });
                if let Err(e) = write.send(Message::Text(msg.to_string().into())).await {
                    eprintln!("[dapodik] gagal kirim sync: {e}");
                } else {
                    eprintln!("[dapodik] snapshot terkirim");
                }
            }
            Ok(Err(e)) => eprintln!("[dapodik] {e}"),
            Err(e) => eprintln!("[dapodik] task error: {e}"),
        }
    }

    loop {
        tokio::select! {
            msg = read.next() => {
                match msg {
                    Some(Ok(Message::Text(text))) => {
                        match parse_notification(&text) {
                            Ok(notif) => {
                                let title = notif.title;
                                let message = notif.message;
                                // app_id dari pesan, fallback ke config
                                let app_id = if notif.app_id.is_empty() {
                                    cfg.app_id.clone()
                                } else {
                                    notif.app_id
                                };
                                match tokio::task::spawn_blocking(move || {
                                    notify::show_toast(&title, &message, &app_id)
                                })
                                .await
                                {
                                    Ok(Ok(())) => {}
                                    Ok(Err(e)) => eprintln!("[toast] {e}"),
                                    Err(join_err) => eprintln!("[toast panic] {join_err}"),
                                }
                            }
                            Err(e) => eprintln!("[parse] {e}"),
                        }
                    }
                    Some(Ok(Message::Close(_))) => {
                        eprintln!("[ws] server closed");
                        return Ok(());
                    }
                    Some(Ok(Message::Ping(data))) => {
                        write.send(Message::Pong(data)).await.map_err(|e| format!("pong gagal: {e}"))?;
                    }
                    Some(Ok(_)) => {}
                    Some(Err(e)) => return Err(format!("WebSocket error: {e}")),
                    None => return Err("WebSocket closed by server".to_string()),
                }
            }
            _ = sleep(Duration::from_secs(60)) => {
                // Keep-alive Ping
                write.send(Message::Ping(vec![].into())).await.map_err(|e| format!("ping gagal: {e}"))?;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_naik_linear_pangkat_lalu_dibatasi() {
        assert_eq!(backoff_delay(0).as_secs(), 1);
        assert_eq!(backoff_delay(1).as_secs(), 2);
        assert_eq!(backoff_delay(2).as_secs(), 4);
        assert_eq!(backoff_delay(3).as_secs(), 8);
        assert_eq!(backoff_delay(4).as_secs(), 16);
        assert_eq!(backoff_delay(5).as_secs(), 30);
        assert_eq!(backoff_delay(99).as_secs(), 30);
    }

    #[test]
    fn request_websocket_membawa_bearer_token_dan_path_ws() {
        let sig = "A".repeat(43);
        let cfg = Config {
            worker_url: "https://contoh.workers.dev".to_string(),
            client_id: "pc-001".to_string(),
            client_token: format!("pc-001.{sig}"),
            app_id: String::new(),
            dapodik_base_url: String::new(),
            dapodik_token: String::new(),
        };

        let request = build_ws_request(&cfg).unwrap();
        assert_eq!(request.uri().to_string(), "wss://contoh.workers.dev/ws");
        assert_eq!(
            request.headers().get("authorization").unwrap(),
            &format!("Bearer pc-001.{sig}")
        );
    }

    #[test]
    fn request_websocket_menolak_worker_url_tidak_valid() {
        let sig = "A".repeat(43);
        let cfg = Config {
            worker_url: "ftp://salah".to_string(),
            client_id: "pc-001".to_string(),
            client_token: format!("pc-001.{sig}"),
            app_id: String::new(),
            dapodik_base_url: String::new(),
            dapodik_token: String::new(),
        };
        assert!(build_ws_request(&cfg).is_err());
    }
}
