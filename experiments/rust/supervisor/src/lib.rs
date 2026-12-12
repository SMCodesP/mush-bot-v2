//! HTTP supervisor prototype for mush-bot workers.
//!
//! Scope: manage worker processes over HTTP — registration, health polling
//! with exponential backoff, command forwarding, and (optionally) Docker
//! start/stop/restart. It does **not** run Minecraft bots and has no
//! mineflayer dependency.
//!
//! Worker contract (implemented by `examples/mock_worker.rs`):
//!   GET  /health  -> {"bots": 5, "capacity": 10, "state": "idle"}
//!   POST /command -> arbitrary JSON command, arbitrary JSON response

use std::{
    collections::BTreeMap,
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use axum::{
    extract::{Path, Request, State},
    http::{header::AUTHORIZATION, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::{sync::RwLock, task::JoinSet};

pub mod docker;

const BACKOFF_CAP_MS: u64 = 60_000;

// ---------------------------------------------------------------------------
// Worker model
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WorkerStatus {
    Unknown,
    Healthy,
    Unhealthy,
}

/// Registration payload: `POST /workers`.
#[derive(Debug, Clone, Deserialize)]
pub struct WorkerSpec {
    pub id: String,
    /// Base URL of the worker, e.g. `http://127.0.0.1:9001`.
    pub addr: String,
    #[serde(default = "default_capacity")]
    pub capacity: u32,
    /// Optional Docker container name for out-of-band restarts.
    #[serde(default)]
    pub container: Option<String>,
}

fn default_capacity() -> u32 {
    10
}

impl WorkerSpec {
    fn normalize(mut self) -> Result<Self, String> {
        self.id = self.id.trim().to_string();
        let valid_id = !self.id.is_empty()
            && self.id.len() <= 64
            && self
                .id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'));
        if !valid_id {
            return Err("id must be 1..=64 chars of [A-Za-z0-9._-]".into());
        }

        self.addr = self.addr.trim().trim_end_matches('/').to_string();
        let url = reqwest::Url::parse(&self.addr)
            .map_err(|e| format!("invalid addr {:?}: {e}", self.addr))?;
        if url.scheme() != "http" {
            return Err("addr must use http:// (TLS is out of scope for this prototype)".into());
        }
        if url.host_str().is_none() {
            return Err("addr must include a host".into());
        }
        if url.query().is_some() || url.fragment().is_some() {
            return Err("addr must not include a query or fragment".into());
        }

        if !(1..=1000).contains(&self.capacity) {
            return Err("capacity must be in 1..=1000".into());
        }

        self.container = self
            .container
            .map(|c| c.trim().to_string())
            .filter(|c| !c.is_empty());
        Ok(self)
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct Worker {
    pub id: String,
    pub addr: String,
    pub capacity: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub container: Option<String>,
    pub status: WorkerStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bots: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_seen_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    pub failures: u32,
    pub checks: u64,
    pub next_check_ms: u64,
}

/// Health payload returned by a worker's `GET /health`.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct WorkerHealth {
    #[serde(default)]
    pub bots: Option<u32>,
    #[serde(default)]
    pub capacity: Option<u32>,
    #[serde(default)]
    pub state: Option<String>,
}

/// In-memory worker registry. Single-process by design; swap for Redis when
/// there is more than one supervisor.
#[derive(Default)]
pub struct Registry {
    workers: RwLock<BTreeMap<String, Worker>>,
}

impl Registry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Upsert. Re-registering resets health state and schedules an immediate check.
    pub async fn register(&self, spec: WorkerSpec, now: u64) -> Result<Worker, String> {
        let spec = spec.normalize()?;
        let worker = Worker {
            id: spec.id.clone(),
            addr: spec.addr,
            capacity: spec.capacity,
            container: spec.container,
            status: WorkerStatus::Unknown,
            bots: None,
            state: None,
            last_seen_ms: None,
            last_error: None,
            failures: 0,
            checks: 0,
            next_check_ms: now,
        };
        self.workers
            .write()
            .await
            .insert(worker.id.clone(), worker.clone());
        Ok(worker)
    }

    pub async fn remove(&self, id: &str) -> bool {
        self.workers.write().await.remove(id).is_some()
    }

    pub async fn get(&self, id: &str) -> Option<Worker> {
        self.workers.read().await.get(id).cloned()
    }

    pub async fn list(&self) -> Vec<Worker> {
        self.workers.read().await.values().cloned().collect()
    }

    pub async fn due_ids(&self, now: u64) -> Vec<String> {
        self.workers
            .read()
            .await
            .values()
            .filter(|w| w.next_check_ms <= now)
            .map(|w| w.id.clone())
            .collect()
    }

    pub async fn record_success(
        &self,
        id: &str,
        health: WorkerHealth,
        base_interval_ms: u64,
        now: u64,
    ) -> Option<Worker> {
        let mut map = self.workers.write().await;
        let worker = map.get_mut(id)?;
        worker.checks += 1;
        worker.failures = 0;
        worker.status = WorkerStatus::Healthy;
        worker.last_seen_ms = Some(now);
        worker.last_error = None;
        if let Some(bots) = health.bots {
            worker.bots = Some(bots);
        }
        if let Some(capacity) = health.capacity {
            worker.capacity = capacity;
        }
        worker.state = health.state;
        worker.next_check_ms = now.saturating_add(base_interval_ms.max(250));
        Some(worker.clone())
    }

    pub async fn record_failure(
        &self,
        id: &str,
        error: String,
        base_interval_ms: u64,
        now: u64,
    ) -> Option<Worker> {
        let mut map = self.workers.write().await;
        let worker = map.get_mut(id)?;
        worker.checks += 1;
        worker.failures = worker.failures.saturating_add(1);
        worker.status = WorkerStatus::Unhealthy;
        worker.bots = None;
        worker.state = None;
        worker.last_error = Some(error);
        worker.next_check_ms =
            now.saturating_add(backoff_ms(base_interval_ms, worker.failures, &worker.id));
        Some(worker.clone())
    }
}

/// Exponential backoff with a small deterministic jitter (no `rand` dependency):
/// base, 2x, 4x, ... capped at 60 s.
fn backoff_ms(base_interval_ms: u64, failures: u32, id: &str) -> u64 {
    let factor = 1u64 << failures.min(5);
    let delay = base_interval_ms.max(250).saturating_mul(factor);
    let jitter = u64::from(fnv1a(id) % 500);
    delay.saturating_add(jitter).min(BACKOFF_CAP_MS)
}

fn fnv1a(s: &str) -> u32 {
    s.bytes().fold(2_166_136_261u32, |hash, b| {
        (hash ^ u32::from(b)).wrapping_mul(16_777_619)
    })
}

// ---------------------------------------------------------------------------
// Worker HTTP client
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub struct WorkerClient {
    http: reqwest::Client,
}

impl WorkerClient {
    pub fn new(request_timeout: Duration) -> Result<Self, reqwest::Error> {
        let http = reqwest::Client::builder()
            .timeout(request_timeout)
            .build()?;
        Ok(Self { http })
    }

    pub async fn health(&self, addr: &str) -> Result<WorkerHealth, String> {
        let url = format!("{}/health", addr.trim_end_matches('/'));
        let res = self
            .http
            .get(&url)
            .send()
            .await
            .map_err(|e| format!("GET {url}: {e}"))?;
        if !res.status().is_success() {
            return Err(format!("GET {url}: HTTP {}", res.status()));
        }
        res.json()
            .await
            .map_err(|e| format!("GET {url}: invalid JSON: {e}"))
    }

    pub async fn command(&self, addr: &str, command: &Value) -> Result<Value, String> {
        let url = format!("{}/command", addr.trim_end_matches('/'));
        let res = self
            .http
            .post(&url)
            .json(command)
            .send()
            .await
            .map_err(|e| format!("POST {url}: {e}"))?;
        let status = res.status();
        let text = res
            .text()
            .await
            .map_err(|e| format!("POST {url}: reading body: {e}"))?;
        let body = if text.trim().is_empty() {
            Value::Null
        } else {
            serde_json::from_str(&text).unwrap_or(Value::String(text))
        };
        if !status.is_success() {
            return Err(format!("POST {url}: HTTP {status}: {body}"));
        }
        Ok(body)
    }
}

// ---------------------------------------------------------------------------
// Application state and API
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub struct AppState {
    pub registry: Arc<Registry>,
    pub workers: WorkerClient,
    pub docker: Option<Arc<docker::DockerBackend>>,
    pub base_interval_ms: u64,
    pub token: Option<String>,
}

#[derive(Debug)]
pub struct ApiError {
    status: StatusCode,
    message: String,
}

impl ApiError {
    fn new(status: StatusCode, message: impl Into<String>) -> Self {
        Self {
            status,
            message: message.into(),
        }
    }

    fn not_found(message: impl Into<String>) -> Self {
        Self::new(StatusCode::NOT_FOUND, message)
    }

    fn bad_request(message: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, message)
    }

    fn conflict(message: impl Into<String>) -> Self {
        Self::new(StatusCode::CONFLICT, message)
    }

    fn bad_gateway(message: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_GATEWAY, message)
    }

    fn unavailable(message: impl Into<String>) -> Self {
        Self::new(StatusCode::SERVICE_UNAVAILABLE, message)
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.status, Json(json!({ "error": self.message }))).into_response()
    }
}

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/healthz", get(healthz))
        .route("/workers", get(list_workers).post(register_worker))
        .route("/workers/{id}", delete(delete_worker))
        .route("/workers/{id}/check", post(check_worker))
        .route("/workers/{id}/command", post(send_command))
        .route("/workers/{id}/container/{action}", post(container_action))
        .layer(middleware::from_fn_with_state(state.clone(), auth))
        .with_state(state)
}

async fn healthz(State(state): State<AppState>) -> Json<Value> {
    let workers = state.registry.list().await;
    let healthy = workers
        .iter()
        .filter(|w| w.status == WorkerStatus::Healthy)
        .count();
    Json(json!({
        "status": "ok",
        "workers": workers.len(),
        "healthy": healthy,
    }))
}

async fn list_workers(State(state): State<AppState>) -> Json<Vec<Worker>> {
    Json(state.registry.list().await)
}

async fn register_worker(
    State(state): State<AppState>,
    Json(spec): Json<WorkerSpec>,
) -> Result<(StatusCode, Json<Worker>), ApiError> {
    let worker = state
        .registry
        .register(spec, now_ms())
        .await
        .map_err(ApiError::bad_request)?;
    Ok((StatusCode::CREATED, Json(worker)))
}

async fn delete_worker(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<StatusCode, ApiError> {
    if state.registry.remove(&id).await {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(ApiError::not_found(format!("unknown worker {id}")))
    }
}

async fn check_worker(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Worker>, ApiError> {
    let worker = state
        .registry
        .get(&id)
        .await
        .ok_or_else(|| ApiError::not_found(format!("unknown worker {id}")))?;
    let now = now_ms();
    let updated = match state.workers.health(&worker.addr).await {
        Ok(health) => {
            state
                .registry
                .record_success(&id, health, state.base_interval_ms, now)
                .await
        }
        Err(error) => {
            state
                .registry
                .record_failure(&id, error, state.base_interval_ms, now)
                .await
        }
    };
    updated
        .map(Json)
        .ok_or_else(|| ApiError::not_found(format!("unknown worker {id}")))
}

async fn send_command(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(command): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let worker = state
        .registry
        .get(&id)
        .await
        .ok_or_else(|| ApiError::not_found(format!("unknown worker {id}")))?;
    state
        .workers
        .command(&worker.addr, &command)
        .await
        .map(Json)
        .map_err(ApiError::bad_gateway)
}

async fn container_action(
    State(state): State<AppState>,
    Path((id, action)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    if !matches!(action.as_str(), "start" | "stop" | "restart") {
        return Err(ApiError::bad_request(
            "action must be start, stop or restart",
        ));
    }
    let worker = state
        .registry
        .get(&id)
        .await
        .ok_or_else(|| ApiError::not_found(format!("unknown worker {id}")))?;
    let container = worker
        .container
        .clone()
        .ok_or_else(|| ApiError::conflict(format!("worker {id} has no container configured")))?;
    let docker = state
        .docker
        .clone()
        .ok_or_else(|| ApiError::unavailable("docker backend is not enabled"))?;

    match action.as_str() {
        "start" => docker.start(&container).await,
        "stop" => docker.stop(&container).await,
        _ => docker.restart(&container).await,
    }
    .map_err(|e| ApiError::unavailable(e.to_string()))?;

    Ok(Json(json!({
        "ok": true,
        "worker": id,
        "action": action,
        "container": container,
    })))
}

/// Bearer-token middleware. `/healthz` stays public for load balancers.
async fn auth(State(state): State<AppState>, request: Request, next: Next) -> Response {
    let Some(expected) = state.token.as_deref() else {
        return next.run(request).await;
    };
    if request.uri().path() == "/healthz" {
        return next.run(request).await;
    }
    let provided = request
        .headers()
        .get(AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .unwrap_or_default();
    if constant_time_eq(provided, expected) {
        next.run(request).await
    } else {
        (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "missing or invalid bearer token" })),
        )
            .into_response()
    }
}

fn constant_time_eq(a: &str, b: &str) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.bytes()
        .zip(b.bytes())
        .fold(0u8, |acc, (x, y)| acc | (x ^ y))
        == 0
}

// ---------------------------------------------------------------------------
// Health loop
// ---------------------------------------------------------------------------

/// Poll due workers concurrently. Each tick waits for in-flight checks before
/// the next sweep, so a worker never has two health checks at once.
pub async fn health_loop(state: AppState) {
    let sweep_ms = state.base_interval_ms.clamp(250, 1_000);
    let mut ticker = tokio::time::interval(Duration::from_millis(sweep_ms));
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

    loop {
        ticker.tick().await;
        let due = state.registry.due_ids(now_ms()).await;
        if due.is_empty() {
            continue;
        }

        let mut set = JoinSet::new();
        for id in due {
            let Some(worker) = state.registry.get(&id).await else {
                continue;
            };
            let registry = Arc::clone(&state.registry);
            let client = state.workers.clone();
            let base_interval_ms = state.base_interval_ms;
            set.spawn(async move {
                let started = now_ms();
                match client.health(&worker.addr).await {
                    Ok(health) => {
                        registry
                            .record_success(&worker.id, health, base_interval_ms, started)
                            .await;
                    }
                    Err(error) => {
                        registry
                            .record_failure(&worker.id, error, base_interval_ms, started)
                            .await;
                    }
                }
            });
        }
        while set.join_next().await.is_some() {}
    }
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
