import { readFileSync } from "node:fs";

interface ProcMetrics {
  rssKb: number;
  hwmKb: number;
  cpuUserMs: number;
  cpuSysMs: number;
}

function readProcMetrics(): ProcMetrics {
  let rssKb = 0;
  let hwmKb = 0;
  try {
    const status = readFileSync("/proc/self/status", "utf8");
    for (const line of status.split("\n")) {
      if (line.startsWith("VmRSS:")) {
        rssKb = Number.parseInt(line.slice(6).trim().split(/\s+/)[0] ?? "0", 10) || 0;
      } else if (line.startsWith("VmHWM:")) {
        hwmKb = Number.parseInt(line.slice(6).trim().split(/\s+/)[0] ?? "0", 10) || 0;
      }
    }
  } catch {
    // Fallback if /proc is unavailable
    rssKb = Math.round(process.memoryUsage().rss / 1024);
    hwmKb = rssKb;
  }

  const cpu = process.cpuUsage();
  return {
    rssKb,
    hwmKb,
    cpuUserMs: cpu.user / 1000,
    cpuSysMs: cpu.system / 1000,
  };
}

interface BotCommand {
  seq: number;
  botId: number;
  kind: number;
  x: number;
  y: number;
  z: number;
}

interface PubSubMsg {
  tick: number;
  squadId: number;
  targetId: number;
  x: number;
  y: number;
  z: number;
  action: number;
}

class BoundedAsyncQueue<T> {
  private readonly buf: Array<T | undefined>;
  private head = 0;
  private tail = 0;
  private count = 0;
  private closed = false;
  private readonly waitersPush: Array<() => void> = [];
  private readonly waitersPop: Array<() => void> = [];

  constructor(private readonly capacity: number) {
    this.buf = new Array<T | undefined>(capacity);
  }

  async push(item: T): Promise<void> {
    while (this.count === this.capacity) {
      if (this.closed) {
        throw new Error("Queue closed");
      }
      await new Promise<void>((resolve) => {
        this.waitersPush.push(resolve);
      });
    }
    this.buf[this.tail] = item;
    this.tail = (this.tail + 1) % this.capacity;
    this.count += 1;
    const popWaiter = this.waitersPop.shift();
    if (popWaiter) {
      popWaiter();
    }
  }

  async pop(): Promise<T | undefined> {
    while (this.count === 0) {
      if (this.closed) {
        return undefined;
      }
      await new Promise<void>((resolve) => {
        this.waitersPop.push(resolve);
      });
    }
    const item = this.buf[this.head];
    this.buf[this.head] = undefined;
    this.head = (this.head + 1) % this.capacity;
    this.count -= 1;
    const pushWaiter = this.waitersPush.shift();
    if (pushWaiter) {
      pushWaiter();
    }
    return item;
  }

  close(): void {
    this.closed = true;
    while (this.waitersPop.length > 0) {
      this.waitersPop.shift()?.();
    }
    while (this.waitersPush.length > 0) {
      this.waitersPush.shift()?.();
    }
  }
}

interface SupervisedChild {
  proc: Bun.Subprocess<"pipe", "pipe", "ignore">;
  reader: ReturnType<Bun.Subprocess<"pipe", "pipe", "ignore">["stdout"]["getReader"]>;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function spawnAndPing(id: number): Promise<SupervisedChild> {
  const proc = Bun.spawn(["/usr/bin/cat"], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });

  const msg = `ping-${id}\n`;
  proc.stdin.write(encoder.encode(msg));
  await proc.stdin.flush();

  const reader = proc.stdout.getReader();
  let received = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) {
      break;
    }
    received += decoder.decode(value, { stream: true });
    if (received.includes("\n")) {
      break;
    }
  }
  if (received !== msg) {
    throw new Error(`Expected ${JSON.stringify(msg)}, got ${JSON.stringify(received)}`);
  }

  return { proc, reader };
}

async function benchSpawnRestart(): Promise<void> {
  const WORKERS = 50;
  const ROUNDS = 4;

  const m0 = readProcMetrics();
  const t0 = performance.now();

  let children = await Promise.all(
    Array.from({ length: WORKERS }, (_, id) => spawnAndPing(id)),
  );

  for (let round = 0; round < ROUNDS; round += 1) {
    await Promise.all(
      children.map(async ({ proc, reader }) => {
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
        proc.kill();
        await proc.exited;
      }),
    );

    children = await Promise.all(
      Array.from({ length: WORKERS }, (_, id) =>
        spawnAndPing((round + 1) * WORKERS + id),
      ),
    );
  }

  await Promise.all(
    children.map(async ({ proc, reader }) => {
      try {
        await reader.cancel();
      } catch {
        // ignore
      }
      proc.stdin.end();
      await proc.exited;
    }),
  );

  const elapsedMs = performance.now() - t0;
  const m1 = readProcMetrics();
  const totalSpawns = WORKERS * (1 + ROUNDS);
  const spawnsPerSec = totalSpawns / (elapsedMs / 1000);

  console.log(
    `SCENARIO=spawn_restart workers=${WORKERS} rounds=${ROUNDS} total_spawns=${totalSpawns} wall_ms=${elapsedMs.toFixed(2)} spawns_per_sec=${spawnsPerSec.toFixed(2)} cpu_user_ms=${(m1.cpuUserMs - m0.cpuUserMs).toFixed(1)} cpu_sys_ms=${(m1.cpuSysMs - m0.cpuSysMs).toFixed(1)} rss_mb=${(m1.rssKb / 1024).toFixed(2)} hwm_mb=${(m1.hwmKb / 1024).toFixed(2)}`,
  );
}

async function benchCommandQueue(): Promise<void> {
  const PRODUCERS = 8;
  const PER_PRODUCER = 25_000;
  const TOTAL = PRODUCERS * PER_PRODUCER;
  const CAP = 4096;

  const m0 = readProcMetrics();
  const t0 = performance.now();

  const queue = new BoundedAsyncQueue<BotCommand>(CAP);

  const consumerPromise = (async () => {
    let count = 0;
    let checksum = 0n;
    while (true) {
      const cmd = await queue.pop();
      if (cmd === undefined) {
        break;
      }
      checksum += BigInt(cmd.seq + cmd.botId + cmd.kind);
      count += 1;
    }
    return { count, checksum };
  })();

  const producerPromises = Array.from({ length: PRODUCERS }, (_, p) =>
    (async () => {
      const base = p * PER_PRODUCER;
      for (let i = 0; i < PER_PRODUCER; i += 1) {
        await queue.push({
          seq: base + i,
          botId: i % 50,
          kind: i % 4,
          x: i * 0.5,
          y: 64.0,
          z: p * 2.0,
        });
      }
    })(),
  );

  await Promise.all(producerPromises);
  queue.close();

  const { count, checksum } = await consumerPromise;
  if (count !== TOTAL) {
    throw new Error(`Expected ${TOTAL}, got ${count}`);
  }

  const elapsedMs = performance.now() - t0;
  const m1 = readProcMetrics();
  const opsPerSec = TOTAL / (elapsedMs / 1000);

  console.log(
    `SCENARIO=command_queue producers=${PRODUCERS} total=${TOTAL} wall_ms=${elapsedMs.toFixed(2)} ops_per_sec=${opsPerSec.toFixed(0)} checksum=${checksum.toString()} cpu_user_ms=${(m1.cpuUserMs - m0.cpuUserMs).toFixed(1)} cpu_sys_ms=${(m1.cpuSysMs - m0.cpuSysMs).toFixed(1)} rss_mb=${(m1.rssKb / 1024).toFixed(2)} hwm_mb=${(m1.hwmKb / 1024).toFixed(2)}`,
  );
}

async function benchPubsub(): Promise<void> {
  const SUBSCRIBERS = 50;
  const MESSAGES = 20_000;
  const TOTAL_DELIVERIES = SUBSCRIBERS * MESSAGES;
  const CAP = 1024;

  const m0 = readProcMetrics();
  const t0 = performance.now();

  const queues = Array.from(
    { length: SUBSCRIBERS },
    () => new BoundedAsyncQueue<PubSubMsg>(CAP),
  );

  const subPromises = queues.map((q, subId) =>
    (async () => {
      let count = 0;
      let checksum = 0n;
      while (true) {
        const msg = await q.pop();
        if (msg === undefined) {
          break;
        }
        checksum += BigInt(msg.tick + msg.targetId + subId);
        count += 1;
      }
      return { count, checksum };
    })(),
  );

  for (let i = 0; i < MESSAGES; i += 1) {
    const msg: PubSubMsg = {
      tick: i,
      squadId: i % 5,
      targetId: i % 1000,
      x: i * 0.25,
      y: 64.0,
      z: -i * 0.25,
      action: i % 6,
    };
    for (let s = 0; s < SUBSCRIBERS; s += 1) {
      const q = queues[s];
      if (q) {
        await q.push(msg);
      }
    }
  }

  for (const q of queues) {
    q.close();
  }

  const results = await Promise.all(subPromises);
  let totalCount = 0;
  let totalChecksum = 0n;
  for (const r of results) {
    totalCount += r.count;
    totalChecksum += r.checksum;
  }
  if (totalCount !== TOTAL_DELIVERIES) {
    throw new Error(`Expected ${TOTAL_DELIVERIES}, got ${totalCount}`);
  }

  const elapsedMs = performance.now() - t0;
  const m1 = readProcMetrics();
  const deliveriesPerSec = TOTAL_DELIVERIES / (elapsedMs / 1000);

  console.log(
    `SCENARIO=pubsub subscribers=${SUBSCRIBERS} messages=${MESSAGES} deliveries=${TOTAL_DELIVERIES} wall_ms=${elapsedMs.toFixed(2)} deliveries_per_sec=${deliveriesPerSec.toFixed(0)} checksum=${totalChecksum.toString()} cpu_user_ms=${(m1.cpuUserMs - m0.cpuUserMs).toFixed(1)} cpu_sys_ms=${(m1.cpuSysMs - m0.cpuSysMs).toFixed(1)} rss_mb=${(m1.rssKb / 1024).toFixed(2)} hwm_mb=${(m1.hwmKb / 1024).toFixed(2)}`,
  );
}

async function benchIdle(): Promise<void> {
  await Bun.sleep(50);
  const m = readProcMetrics();
  console.log(
    `SCENARIO=idle wall_ms=50.00 cpu_user_ms=${m.cpuUserMs.toFixed(1)} cpu_sys_ms=${m.cpuSysMs.toFixed(1)} rss_mb=${(m.rssKb / 1024).toFixed(2)} hwm_mb=${(m.hwmKb / 1024).toFixed(2)}`,
  );
}

async function main(): Promise<void> {
  const args = Bun.argv.slice(2);
  const idx = args.indexOf("--scenario");
  const scenario = idx >= 0 ? (args[idx + 1] ?? "all") : "all";

  switch (scenario) {
    case "idle":
      await benchIdle();
      break;
    case "spawn_restart":
      await benchSpawnRestart();
      break;
    case "command_queue":
      await benchCommandQueue();
      break;
    case "pubsub":
      await benchPubsub();
      break;
    case "all":
      await benchIdle();
      await benchSpawnRestart();
      await benchCommandQueue();
      await benchPubsub();
      break;
    default:
      console.error(`Unknown scenario: ${scenario}`);
      process.exit(1);
  }
}

await main();
