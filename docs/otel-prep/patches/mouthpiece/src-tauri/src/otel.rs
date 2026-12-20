//! Opt-in OpenTelemetry + `tracing` bootstrap and central Tauri v2 IPC wrapper.
//!
//! Compiled only under `#[cfg(feature = "otel")]` and activated at runtime only
//! when `REWIND_OTEL_ENABLED=1`.

use opentelemetry::global;
use opentelemetry::trace::TracerProvider as _;
use opentelemetry::KeyValue;
use opentelemetry_http::HeaderExtractor;
use opentelemetry_otlp::{SpanExporter, WithExportConfig};
use opentelemetry_sdk::propagation::TraceContextPropagator;
use opentelemetry_sdk::trace::TracerProvider;
use opentelemetry_sdk::Resource;
use tauri::ipc::Invoke;
use tracing_opentelemetry::OpenTelemetrySpanExt;
use tracing_subscriber::layer::SubscriberExt;
use tracing_subscriber::util::SubscriberInitExt;
use tracing_subscriber::EnvFilter;

/// Flushes pending spans on drop when OTel is enabled.
pub struct OtelGuard {
    provider: TracerProvider,
}

impl Drop for OtelGuard {
    fn drop(&mut self) {
        let _ = self.provider.shutdown();
    }
}

/// Initializes W3C propagation and OTLP HTTP span export when `REWIND_OTEL_ENABLED=1`.
/// Returns `None` (complete runtime no-op) otherwise.
pub fn init_otel() -> Option<OtelGuard> {
    if std::env::var("REWIND_OTEL_ENABLED").as_deref() != Ok("1") {
        return None;
    }

    let endpoint = std::env::var("OTEL_EXPORTER_OTLP_ENDPOINT")
        .unwrap_or_else(|_| "http://127.0.0.1:4318".to_string());
    let traces_url = format!("{}/v1/traces", endpoint.trim_end_matches('/'));

    let exporter = match SpanExporter::builder()
        .with_http()
        .with_endpoint(traces_url)
        .build()
    {
        Ok(exp) => exp,
        Err(err) => {
            crate::applog!("otel exporter init failed: {err}");
            return None;
        }
    };

    let provider = TracerProvider::builder()
        .with_batch_exporter(exporter, opentelemetry_sdk::runtime::Tokio)
        .with_resource(Resource::new(vec![KeyValue::new(
            "service.name",
            "mouthpiece-rust",
        )]))
        .build();

    global::set_text_map_propagator(TraceContextPropagator::new());
    global::set_tracer_provider(provider.clone());

    let tracer = provider.tracer("mouthpiece-rust");
    let otel_layer = tracing_opentelemetry::layer().with_tracer(tracer);
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));

    let _ = tracing_subscriber::registry()
        .with(filter)
        .with(otel_layer)
        .try_init();

    Some(OtelGuard { provider })
}

/// Wraps `tauri::generate_handler![...]` centrally in `src-tauri/src/lib.rs` to
/// extract W3C `traceparent` from `invoke.message.headers()` and start a
/// `tauri.ipc` span without modifying any of the 137 `#[tauri::command]` handlers.
///
/// Note on async commands: `tauri::generate_handler!` spawns `#[tauri::command(async)]`
/// futures onto `tauri::async_runtime`, so `_entered` covers the synchronous IPC dispatch
/// boundary. Specific async commands that should nest child `applog!` events under
/// `tauri.ipc` can attach `.instrument(span)` in a targeted follow-up.
///
/// ZERO-PII RULE: Records ONLY `command` name, never `invoke.message.payload()`.
pub fn traced_invoke_handler<F>(inner: F) -> impl Fn(Invoke<tauri::Wry>) -> bool + Send + Sync + 'static
where
    F: Fn(Invoke<tauri::Wry>) -> bool + Send + Sync + 'static,
{
    move |invoke: Invoke<tauri::Wry>| {
        if std::env::var("REWIND_OTEL_ENABLED").as_deref() != Ok("1") {
            return inner(invoke);
        }

        let parent_cx = global::get_text_map_propagator(|propagator| {
            propagator.extract(&HeaderExtractor(invoke.message.headers()))
        });
        let command = invoke.message.command().to_string();
        let span = tracing::info_span!("tauri.ipc", command = %command);
        let _ = span.set_parent(parent_cx);
        let _entered = span.enter();

        inner(invoke)
    }
}
