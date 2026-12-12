use std::env;
use std::fs;
use std::process::Stdio;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::mpsc;
use tokio::task::JoinSet;

#[derive(Clone, Copy, Debug)]
struct ProcMetrics {
    rss_kb: u64,
    hwm_kb: u64,
    cpu_user_ms: f64,
    cpu_sys_ms: f64,
}

fn read_proc_metrics() -> ProcMetrics {
    let mut rss_kb = 0;
    let mut hwm_kb = 0;
    if let Ok(status) = fs::read_to_string("/proc/self/status") {
        for line in status.lines() {
            if let Some(rest) = line.strip_prefix("VmRSS:") {
                rss_kb = rest
                    .split_whitespace()
                    .next()
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(0);
            } else if let Some(rest) = line.strip_prefix("VmHWM:") {
                hwm_kb = rest
                    .split_whitespace()
                    .next()
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(0);
            }
        }
    }

    let mut cpu_user_ms = 0.0;
    let mut cpu_sys_ms = 0.0;
    if let Ok(stat) = fs::read_to_string("/proc/self/stat") {
        // comm can contain spaces/parens; find last ')'
        if let Some(rparen) = stat.rfind(')') {
            let fields: Vec<&str> = stat[rparen + 2..].split_whitespace().collect();
            // After ')': field[0]=state (3), ..., utime is field 14 -> index 11, stime is field 15 -> index 12
            if fields.len() > 12 {
                let uticks: u64 = fields[11].parse().unwrap_or(0);
                let sticks: u64 = fields[12].parse().unwrap_or(0);
                // Standard Linux USER_HZ = 100 (10ms per tick)
                cpu_user_ms = (uticks as f64) * 10.0;
                cpu_sys_ms = (sticks as f64) * 10.0;
            }
        }
    }

    ProcMetrics {
        rss_kb,
        hwm_kb,
        cpu_user_ms,
        cpu_sys_ms,
    }
}

#[derive(Clone, Copy)]
#[allow(dead_code)]
struct BotCommand {
    seq: u64,
    bot_id: u16,
    kind: u8,
    x: f32,
    y: f32,
    z: f32,
}

#[derive(Clone, Copy)]
#[allow(dead_code)]
struct PubSubMsg {
    tick: u64,
    squad_id: u16,
    target_id: u32,
    x: f32,
    y: f32,
    z: f32,
    action: u8,
}

async fn spawn_and_ping(id: usize) -> Child {
    let mut child = Command::new("/usr/bin/cat")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("failed to spawn /usr/bin/cat");

    let mut stdin = child.stdin.take().expect("stdin piped");
    let stdout = child.stdout.take().expect("stdout piped");
    let mut reader = BufReader::new(stdout);

    let msg = format!("ping-{id}\n");
    stdin.write_all(msg.as_bytes()).await.expect("write ping");
    stdin.flush().await.expect("flush ping");

    let mut line = String::new();
    reader.read_line(&mut line).await.expect("read pong");
    assert_eq!(line, msg);

    // Put stdin back or drop it? Keep stdin open while alive so cat stays running.
    child.stdin = Some(stdin);
    child
}

async fn bench_spawn_restart() {
    const WORKERS: usize = 50;
    const ROUNDS: usize = 4; // 50 initial + 200 restarts = 250 spawns

    let m0 = read_proc_metrics();
    let t0 = Instant::now();

    let mut set = JoinSet::new();
    for id in 0..WORKERS {
        set.spawn(async move { spawn_and_ping(id).await });
    }
    let mut children = Vec::with_capacity(WORKERS);
    while let Some(res) = set.join_next().await {
        children.push(res.expect("spawn task"));
    }

    for round in 0..ROUNDS {
        // Kill & wait all workers concurrently
        let mut kill_set = JoinSet::new();
        for mut child in children.drain(..) {
            kill_set.spawn(async move {
                let _ = child.kill().await;
                let _ = child.wait().await;
            });
        }
        while kill_set.join_next().await.is_some() {}

        // Respawn all workers concurrently
        let mut respawn_set = JoinSet::new();
        for id in 0..WORKERS {
            let worker_id = (round + 1) * WORKERS + id;
            respawn_set.spawn(async move { spawn_and_ping(worker_id).await });
        }
        while let Some(res) = respawn_set.join_next().await {
            children.push(res.expect("respawn task"));
        }
    }

    // Graceful shutdown
    let mut stop_set = JoinSet::new();
    for mut child in children.drain(..) {
        stop_set.spawn(async move {
            drop(child.stdin.take());
            let _ = child.wait().await;
        });
    }
    while stop_set.join_next().await.is_some() {}

    let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
    let m1 = read_proc_metrics();
    let total_spawns = WORKERS * (1 + ROUNDS);
    let spawns_per_sec = (total_spawns as f64) / (elapsed_ms / 1000.0);

    println!(
        "SCENARIO=spawn_restart workers={} rounds={} total_spawns={} wall_ms={:.2} spawns_per_sec={:.2} cpu_user_ms={:.1} cpu_sys_ms={:.1} rss_mb={:.2} hwm_mb={:.2}",
        WORKERS,
        ROUNDS,
        total_spawns,
        elapsed_ms,
        spawns_per_sec,
        m1.cpu_user_ms - m0.cpu_user_ms,
        m1.cpu_sys_ms - m0.cpu_sys_ms,
        m1.rss_kb as f64 / 1024.0,
        m1.hwm_kb as f64 / 1024.0
    );
}

async fn bench_command_queue() {
    const PRODUCERS: usize = 8;
    const PER_PRODUCER: usize = 25_000;
    const TOTAL: usize = PRODUCERS * PER_PRODUCER;
    const CAP: usize = 4096;

    let m0 = read_proc_metrics();
    let t0 = Instant::now();

    let (tx, mut rx) = mpsc::channel::<BotCommand>(CAP);

    let consumer = tokio::spawn(async move {
        let mut count: usize = 0;
        let mut checksum: u64 = 0;
        while let Some(cmd) = rx.recv().await {
            checksum = checksum
                .wrapping_add(cmd.seq)
                .wrapping_add(cmd.bot_id as u64)
                .wrapping_add(cmd.kind as u64);
            count += 1;
        }
        (count, checksum)
    });

    let mut producers = JoinSet::new();
    for p in 0..PRODUCERS {
        let tx = tx.clone();
        producers.spawn(async move {
            let base = (p * PER_PRODUCER) as u64;
            for i in 0..PER_PRODUCER {
                let cmd = BotCommand {
                    seq: base + i as u64,
                    bot_id: (i % 50) as u16,
                    kind: (i % 4) as u8,
                    x: (i as f32) * 0.5,
                    y: 64.0,
                    z: (p as f32) * 2.0,
                };
                tx.send(cmd).await.expect("send cmd");
            }
        });
    }
    drop(tx);

    while producers.join_next().await.is_some() {}
    let (count, checksum) = consumer.await.expect("consumer");
    assert_eq!(count, TOTAL);

    let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
    let m1 = read_proc_metrics();
    let ops_per_sec = (TOTAL as f64) / (elapsed_ms / 1000.0);

    println!(
        "SCENARIO=command_queue producers={} total={} wall_ms={:.2} ops_per_sec={:.0} checksum={} cpu_user_ms={:.1} cpu_sys_ms={:.1} rss_mb={:.2} hwm_mb={:.2}",
        PRODUCERS,
        TOTAL,
        elapsed_ms,
        ops_per_sec,
        checksum,
        m1.cpu_user_ms - m0.cpu_user_ms,
        m1.cpu_sys_ms - m0.cpu_sys_ms,
        m1.rss_kb as f64 / 1024.0,
        m1.hwm_kb as f64 / 1024.0
    );
}

async fn bench_pubsub() {
    const SUBSCRIBERS: usize = 50;
    const MESSAGES: usize = 20_000;
    const TOTAL_DELIVERIES: usize = SUBSCRIBERS * MESSAGES;
    const CAP: usize = 1024;

    let m0 = read_proc_metrics();
    let t0 = Instant::now();

    let mut senders = Vec::with_capacity(SUBSCRIBERS);
    let mut subs = JoinSet::new();

    for sub_id in 0..SUBSCRIBERS {
        let (tx, mut rx) = mpsc::channel::<PubSubMsg>(CAP);
        senders.push(tx);
        subs.spawn(async move {
            let mut count: usize = 0;
            let mut checksum: u64 = 0;
            while let Some(msg) = rx.recv().await {
                checksum = checksum
                    .wrapping_add(msg.tick)
                    .wrapping_add(msg.target_id as u64)
                    .wrapping_add(sub_id as u64);
                count += 1;
            }
            (count, checksum)
        });
    }

    for i in 0..MESSAGES {
        let msg = PubSubMsg {
            tick: i as u64,
            squad_id: (i % 5) as u16,
            target_id: (i % 1000) as u32,
            x: (i as f32) * 0.25,
            y: 64.0,
            z: -(i as f32) * 0.25,
            action: (i % 6) as u8,
        };
        for tx in &senders {
            tx.send(msg).await.expect("pubsub send");
        }
    }
    senders.clear();

    let mut total_count = 0usize;
    let mut total_checksum = 0u64;
    while let Some(res) = subs.join_next().await {
        let (c, cs) = res.expect("sub task");
        total_count += c;
        total_checksum = total_checksum.wrapping_add(cs);
    }
    assert_eq!(total_count, TOTAL_DELIVERIES);

    let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
    let m1 = read_proc_metrics();
    let deliveries_per_sec = (TOTAL_DELIVERIES as f64) / (elapsed_ms / 1000.0);

    println!(
        "SCENARIO=pubsub subscribers={} messages={} deliveries={} wall_ms={:.2} deliveries_per_sec={:.0} checksum={} cpu_user_ms={:.1} cpu_sys_ms={:.1} rss_mb={:.2} hwm_mb={:.2}",
        SUBSCRIBERS,
        MESSAGES,
        TOTAL_DELIVERIES,
        elapsed_ms,
        deliveries_per_sec,
        total_checksum,
        m1.cpu_user_ms - m0.cpu_user_ms,
        m1.cpu_sys_ms - m0.cpu_sys_ms,
        m1.rss_kb as f64 / 1024.0,
        m1.hwm_kb as f64 / 1024.0
    );
}

async fn bench_idle() {
    tokio::time::sleep(Duration::from_millis(50)).await;
    let m = read_proc_metrics();
    println!(
        "SCENARIO=idle wall_ms=50.00 cpu_user_ms={:.1} cpu_sys_ms={:.1} rss_mb={:.2} hwm_mb={:.2}",
        m.cpu_user_ms,
        m.cpu_sys_ms,
        m.rss_kb as f64 / 1024.0,
        m.hwm_kb as f64 / 1024.0
    );
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = env::args().collect();
    let scenario = args
        .windows(2)
        .find(|w| w[0] == "--scenario")
        .map(|w| w[1].as_str())
        .unwrap_or("all");

    match scenario {
        "idle" => bench_idle().await,
        "spawn_restart" => bench_spawn_restart().await,
        "command_queue" => bench_command_queue().await,
        "pubsub" => bench_pubsub().await,
        "all" => {
            bench_idle().await;
            bench_spawn_restart().await;
            bench_command_queue().await;
            bench_pubsub().await;
        }
        other => {
            eprintln!("Unknown scenario: {other}");
            std::process::exit(1);
        }
    }
}
