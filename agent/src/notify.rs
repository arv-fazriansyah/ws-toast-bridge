use tauri_winrt_notification::{Duration, Toast};

/// AUMID default (Office 2016/2019/2021/365).
/// Jika app_id kosong, pakai Excel sebagai fallback.
pub const DEFAULT_APP_ID: &str = "Microsoft.Office.EXCEL.EXE.15";

/// Tampilkan Windows toast dengan app_id kustom.
/// `app_id` kosong = pakai default.
pub fn show_toast(title: &str, message: &str, app_id: &str) -> Result<(), String> {
    let id = if app_id.is_empty() { DEFAULT_APP_ID } else { app_id };
    Toast::new(id)
        .title(title)
        .text1(message)
        .duration(Duration::Short)
        .show()
        .map_err(|e| e.to_string())
}
