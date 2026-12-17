const TITLE_MAX_CHARS: usize = 120;
const MESSAGE_MAX_CHARS: usize = 1000;
const DEFAULT_TITLE: &str = "Notifikasi";

#[derive(Debug, Clone, PartialEq)]
pub struct Notification {
    pub title: String,
    pub message: String,
    pub app_id: String,
}

pub fn parse_notification(text: &str) -> Result<Notification, String> {
    let raw: serde_json::Value =
        serde_json::from_str(text).map_err(|e| format!("JSON tidak valid: {e}"))?;

    if !raw.is_object() {
        return Err("body harus objek JSON".to_string());
    }

    // title opsional
    let title = raw
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();

    // message wajib
    let message = raw
        .get("message")
        .and_then(|v| v.as_str())
        .ok_or("message wajib diisi".to_string())?
        .trim()
        .to_string();

    // app_id opsional
    let app_id = raw
        .get("app_id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();

    if message.is_empty() {
        return Err("message wajib diisi".to_string());
    }

    if title.chars().count() > TITLE_MAX_CHARS {
        return Err(format!("title maksimal {TITLE_MAX_CHARS} karakter"));
    }
    if message.chars().count() > MESSAGE_MAX_CHARS {
        return Err(format!("message maksimal {MESSAGE_MAX_CHARS} karakter"));
    }

    Ok(Notification {
        title: if title.is_empty() { DEFAULT_TITLE.to_string() } else { title },
        message,
        app_id,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pesan_valid_mengembalikan_judul_dan_isi() {
        let p = parse_notification(r#"{"title":"Judul","message":"Isi"}"#).unwrap();
        assert_eq!(p.title, "Judul");
        assert_eq!(p.message, "Isi");
    }

    #[test]
    fn judul_kosong_atau_tidak_ada_memakai_default() {
        for text in [
            r#"{"message":"Halo"}"#,
            r#"{"title":"   ","message":"Halo"}"#,
            r#"{"title":null,"message":"Halo"}"#,
        ] {
            let p = parse_notification(text).unwrap();
            assert_eq!(p.title, "Notifikasi");
            assert_eq!(p.message, "Halo");
        }
    }

    #[test]
    fn trim_judul_dan_isi() {
        let p = parse_notification(r#"{"title":"  Judul  ","message":"  Isi  "}"#).unwrap();
        assert_eq!(p.title, "Judul");
        assert_eq!(p.message, "Isi");
    }

    #[test]
    fn menolak_isi_kosong_atau_hilang() {
        for text in [
            r#"{"title":"Judul"}"#,
            r#"{"message":"   "}"#,
            r#"{"title":"Judul","message":null}"#,
            r#"{"title":"Judul","message":123}"#,
        ] {
            assert!(parse_notification(text).is_err(), "harus menolak {text}");
        }
    }

    #[test]
    fn menolak_json_rusak_atau_bukan_objek() {
        for text in ["bukan json", "[]", "null", "42", r#""teks""#] {
            assert!(parse_notification(text).is_err(), "harus menolak {text}");
        }
    }

    #[test]
    fn membatasi_panjang_berdasarkan_jumlah_char() {
        let judul_ok = "😀".repeat(TITLE_MAX_CHARS);
        let pesan_ok = "😀".repeat(MESSAGE_MAX_CHARS);
        let body = serde_json::json!({"title": judul_ok, "message": pesan_ok}).to_string();
        assert!(parse_notification(&body).is_ok());

        let body = serde_json::json!({"title": "a".repeat(TITLE_MAX_CHARS + 1), "message": "ok"}).to_string();
        assert!(parse_notification(&body).is_err());

        let body = serde_json::json!({"message": "a".repeat(MESSAGE_MAX_CHARS + 1)}).to_string();
        assert!(parse_notification(&body).is_err());
    }
}
