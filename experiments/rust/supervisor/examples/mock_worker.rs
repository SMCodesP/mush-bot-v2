//! Stub worker used to exercise the supervisor over HTTP without Minecraft.
//!
//! It never connects to Mush (or any game server). It only exposes the worker
//! contract:
//!   GET  /health  -> {"bots": N, "capacity": C, "state": "mock"}
//!   POST /command -> {"ok": true, ...}
//!
//! Run:
//!   cargo run --example mock_worker -- --port 9001 --bots 3

use std::{
    sync::{
        atomic::{AtomicU32, Ordering},
        Arc,
    },
    time::Duration,
};

use axum::{
    extract::State,
    routing::{get, post},
    Json, Router,
};
use serde_json::{json, Value};

struct MockState {
    bots: AtomicU32,
    capacity: u32,
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut port = 9001u16;
    let mut bots = 0u32;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--port" => {
                i += 1;
                port = args
                    .get(i)
                    .ok_or("--port needs a value")?
                    .parse()
                    .map_err(|_| "--port must be a number")?;
            }
            "--bots" => {
                i += 1;
                bots = args
                    .get(i)
                    .ok_or("--bots needs a value")?
                    .parse()
                    .map_err(|_| "--bots must be a number")?;
            }
            "-h" | "--help" => {
                println!("mock_worker [--port 9001] [--bots 0]");
                return Ok(());
            }
            other => return Err(format!("unknown argument: {other}").into()),
        }
        i += 1;
    }

    let state = Arc::new(MockState {
        bots: AtomicU32::new(bots),
        capacity: 10,
    });

    let app = Router::new()
        .route("/health", get(health))
        .route("/command", post(command))
        .with_state(state);

    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await?;
    println!(
        "[mock-worker] listening on http://{}/health (bots={bots})",
        listener.local_addr()?
    );
    axum::serve(listener, app).await?;
    Ok(())
}

async fn health(State(state): State<Arc<MockState>>) -> Json<Value> {
    Json(json!({
        "bots": state.bots.load(Ordering::Relaxed),
        "capacity": state.capacity,
        "state": "mock",
    }))
}

async fn command(State(state): State<Arc<MockState>>, Json(command): Json<Value>) -> Json<Value> {
    let action = command
        .get("action")
        .and_then(Value::as_str)
        .unwrap_or("unknown");
    if action == "set-bots" {
        if let Some(n) = command.get("bots").and_then(Value::as_u64) {
            state.bots.store(n as u32, Ordering::Relaxed);
        }
    }
    if action == "sleep" {
        if let Some(ms) = command.get("ms").and_then(Value::as_u64) {
            tokio::time::sleep(Duration::from_millis(ms)).await;
        }
    }
    Json(json!({
        "ok": true,
        "action": action,
        "bots": state.bots.load(Ordering::Relaxed),
    }))
}
