use std::{net::SocketAddr, sync::Arc, time::Duration};

use mush_supervisor::{
    docker::DockerBackend, health_loop, router, AppState, Registry, WorkerClient,
};

const USAGE: &str = "\
mush-supervisor — HTTP supervisor prototype for mush-bot workers

USAGE:
    mush-supervisor [OPTIONS]

OPTIONS:
    --bind <ADDR>            Listen address (default: 127.0.0.1:8787)
    --interval-secs <N>      Base health interval in seconds (default: 5)
    --timeout-secs <N>       Per-request timeout in seconds (default: 2)
    --token <TOKEN>          Require 'Authorization: Bearer <TOKEN>'
                             (fallback: $SUPERVISOR_TOKEN; optional)
    --docker                 Enable the Docker backend (requires --features docker,
                             or $SUPERVISOR_DOCKER=1)
    -h, --help               Print this help

ENDPOINTS:
    GET    /healthz
    GET    /workers
    POST   /workers                     {id, addr, capacity?, container?}
    DELETE /workers/{id}
    POST   /workers/{id}/check
    POST   /workers/{id}/command        arbitrary JSON forwarded to worker
    POST   /workers/{id}/container/{start|stop|restart}
";

struct Config {
    bind: SocketAddr,
    interval: Duration,
    timeout: Duration,
    token: Option<String>,
    docker: bool,
}

impl Config {
    fn from_args(args: &[String]) -> Result<Self, String> {
        let mut bind = "127.0.0.1:8787".to_string();
        let mut interval_secs = 5u64;
        let mut timeout_secs = 2u64;
        let mut token = std::env::var("SUPERVISOR_TOKEN")
            .ok()
            .filter(|t| !t.is_empty());
        let mut docker = matches!(
            std::env::var("SUPERVISOR_DOCKER").as_deref(),
            Ok("1" | "true" | "yes")
        );

        let mut i = 1;
        while i < args.len() {
            match args[i].as_str() {
                "--bind" => {
                    i += 1;
                    bind = args.get(i).ok_or("--bind needs a value")?.clone();
                }
                "--interval-secs" => {
                    i += 1;
                    interval_secs = args
                        .get(i)
                        .ok_or("--interval-secs needs a value")?
                        .parse()
                        .map_err(|_| "--interval-secs must be a number")?;
                }
                "--timeout-secs" => {
                    i += 1;
                    timeout_secs = args
                        .get(i)
                        .ok_or("--timeout-secs needs a value")?
                        .parse()
                        .map_err(|_| "--timeout-secs must be a number")?;
                }
                "--token" => {
                    i += 1;
                    let value = args.get(i).ok_or("--token needs a value")?;
                    if value.is_empty() {
                        return Err("--token must not be empty".into());
                    }
                    token = Some(value.clone());
                }
                "--docker" => docker = true,
                other => return Err(format!("unknown argument: {other}")),
            }
            i += 1;
        }

        if interval_secs == 0 {
            return Err("--interval-secs must be > 0".into());
        }
        if timeout_secs == 0 {
            return Err("--timeout-secs must be > 0".into());
        }

        Ok(Self {
            bind: bind
                .parse()
                .map_err(|e| format!("invalid --bind {bind:?}: {e}"))?,
            interval: Duration::from_secs(interval_secs),
            timeout: Duration::from_secs(timeout_secs),
            token,
            docker,
        })
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "-h" || a == "--help") {
        print!("{USAGE}");
        return Ok(());
    }
    let cfg = match Config::from_args(&args) {
        Ok(cfg) => cfg,
        Err(err) => {
            eprintln!("[supervisor] {err}\n");
            print!("{USAGE}");
            std::process::exit(2);
        }
    };

    let docker = if cfg.docker {
        match DockerBackend::connect() {
            Ok(backend) => {
                println!("[supervisor] docker backend enabled");
                Some(Arc::new(backend))
            }
            Err(err) => {
                eprintln!("[supervisor] docker disabled: {err}");
                None
            }
        }
    } else {
        None
    };

    let workers = WorkerClient::new(cfg.timeout)?;
    let state = AppState {
        registry: Arc::new(Registry::new()),
        workers,
        docker,
        base_interval_ms: cfg.interval.as_millis() as u64,
        token: cfg.token.clone(),
    };

    let health_state = state.clone();
    tokio::spawn(async move { health_loop(health_state).await });

    let listener = tokio::net::TcpListener::bind(cfg.bind).await?;
    let local = listener.local_addr()?;
    println!(
        "[supervisor] listening on http://{local} (auth={}, docker={})",
        if cfg.token.is_some() { "bearer" } else { "off" },
        state.docker.is_some()
    );

    axum::serve(listener, router(state))
        .with_graceful_shutdown(shutdown_signal())
        .await?;
    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut signal) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            signal.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
    println!("[supervisor] shutting down");
}
