use std::{sync::Arc, time::Duration};

use axum::{
    body::Body,
    http::{Request, StatusCode},
    routing::{get, post},
    Json, Router,
};
use mush_supervisor::{
    docker, router, AppState, Registry, WorkerClient, WorkerHealth, WorkerSpec, WorkerStatus,
};
use serde_json::{json, Value};
use tower::ServiceExt;

fn spec(id: &str, addr: &str) -> WorkerSpec {
    WorkerSpec {
        id: id.into(),
        addr: addr.into(),
        capacity: 10,
        container: None,
    }
}

#[tokio::test]
async fn registry_tracks_health_and_backoff() {
    let registry = Registry::new();
    let now = 1_000_000;

    let worker = registry
        .register(spec("w1", "http://127.0.0.1:9001"), now)
        .await
        .unwrap();
    assert_eq!(worker.status, WorkerStatus::Unknown);
    assert_eq!(registry.due_ids(now).await, vec!["w1".to_string()]);

    let worker = registry
        .record_failure("w1", "connection refused".into(), 5_000, now)
        .await
        .unwrap();
    assert_eq!(worker.status, WorkerStatus::Unhealthy);
    assert_eq!(worker.failures, 1);
    assert_eq!(worker.checks, 1);
    assert!(worker.next_check_ms > now + 5_000);
    assert!(registry.due_ids(now + 1_000).await.is_empty());

    let later = now + 60_000;
    let worker = registry
        .record_success(
            "w1",
            WorkerHealth {
                bots: Some(4),
                capacity: Some(12),
                state: Some("idle".into()),
            },
            5_000,
            later,
        )
        .await
        .unwrap();
    assert_eq!(worker.status, WorkerStatus::Healthy);
    assert_eq!(worker.failures, 0);
    assert_eq!(worker.bots, Some(4));
    assert_eq!(worker.capacity, 12);
    assert_eq!(worker.last_seen_ms, Some(later));
    assert_eq!(worker.last_error, None);

    assert!(registry.remove("w1").await);
    assert!(!registry.remove("w1").await);
    assert!(registry.list().await.is_empty());
}

#[tokio::test]
async fn register_rejects_bad_specs() {
    let registry = Registry::new();
    let now = 1_000_000;

    assert!(registry
        .register(spec("", "http://127.0.0.1:9001"), now)
        .await
        .is_err());
    assert!(registry
        .register(spec("bad id", "http://127.0.0.1:9001"), now)
        .await
        .is_err());
    assert!(registry
        .register(spec("w1", "ftp://127.0.0.1:9001"), now)
        .await
        .is_err());
    assert!(registry
        .register(spec("w1", "https://127.0.0.1:9001"), now)
        .await
        .is_err());
    assert!(registry
        .register(spec("w1", "not a url"), now)
        .await
        .is_err());

    let mut zero_capacity = spec("w1", "http://127.0.0.1:9001");
    zero_capacity.capacity = 0;
    assert!(registry.register(zero_capacity, now).await.is_err());
}

fn state(token: Option<&str>) -> AppState {
    AppState {
        registry: Arc::new(Registry::new()),
        workers: WorkerClient::new(Duration::from_secs(2)).unwrap(),
        docker: Option::<Arc<docker::DockerBackend>>::None,
        base_interval_ms: 5_000,
        token: token.map(str::to_string),
    }
}

#[tokio::test]
async fn api_enforces_bearer_token() {
    let app = router(state(Some("secret")));

    let unauthorized = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/workers")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(unauthorized.status(), StatusCode::UNAUTHORIZED);

    let healthz = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/healthz")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(healthz.status(), StatusCode::OK);

    let authorized = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/workers")
                .header("authorization", "Bearer secret")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(authorized.status(), StatusCode::OK);

    let register = app
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/workers")
                .header("authorization", "Bearer secret")
                .header("content-type", "application/json")
                .body(Body::from(
                    json!({"id":"w1","addr":"http://127.0.0.1:9001","capacity":5}).to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(register.status(), StatusCode::CREATED);
}

#[tokio::test]
async fn worker_client_talks_http() {
    async fn health() -> Json<Value> {
        Json(json!({"bots": 3, "capacity": 10, "state": "mock"}))
    }
    async fn command(Json(command): Json<Value>) -> Json<Value> {
        Json(json!({"ok": true, "echo": command}))
    }

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app = Router::new()
        .route("/health", get(health))
        .route("/command", post(command));
    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    let base = format!("http://{addr}");
    let client = WorkerClient::new(Duration::from_secs(2)).unwrap();

    let health = client.health(&base).await.unwrap();
    assert_eq!(health.bots, Some(3));
    assert_eq!(health.capacity, Some(10));

    let response = client
        .command(&base, &json!({"action": "ping"}))
        .await
        .unwrap();
    assert_eq!(response["echo"]["action"], "ping");

    let dead = client.health("http://127.0.0.1:1").await;
    assert!(dead.is_err());

    server.abort();
}
