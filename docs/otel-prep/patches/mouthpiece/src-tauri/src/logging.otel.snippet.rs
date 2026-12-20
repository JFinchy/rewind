//! Merge into `/Users/jacobfinch/orca/projects/dev-whisper/src-tauri/src/logging.rs`.
//!
//! Additive bridge inside `emit()` / `applog!` under `#[cfg(feature = "otel")]`.
//! Strictly respects `LOG_TRANSCRIPTS` (already enforced by `said()`): keep
//! "Include transcript text in logs" OFF during Rewind capture so zero spoken PII
//! reaches `tracing` / Loki / Tempo.

/// Insert inside `logging::emit(message: String)` in `src-tauri/src/logging.rs`
/// immediately before `push(message);` (keep `push(message);` intact!):
pub fn forward_to_otel(message: &str) {
    #[cfg(feature = "otel")]
    if std::env::var("REWIND_OTEL_ENABLED").as_deref() == Ok("1") {
        // `message` has already passed through callers using `logging::said()`, which
        // emits `<N chars>` when `LOG_TRANSCRIPTS` is false (the default).
        tracing::info!(target: "mouthpiece::applog", applog_message = %message);
    }

    #[cfg(not(feature = "otel"))]
    let _ = message;
}
