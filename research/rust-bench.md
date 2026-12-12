# Benchmark de Supervisor: Rust (`tokio`) vs Bun (`1.4.4`)

Estudo empírico de viabilidade para o **Hive / supervisor** da frota de ~50 bots descrita em [docs/ARQUITETURA.md](../docs/ARQUITETURA.md) (§3 e §6).

## 1. Ambiente e Metodologia

- **CPU**: AMD Ryzen 7 5700X 8-Core Processor (16 threads)
- **RAM**: 31 GiB
- **OS/Kernel**: Linux 7.3.8-1-MANJARO
- **Toolchains**:
  - `cargo 1.98.1` / `rustc 1.98.1` (compilado com `--release`, `opt-level = 3`, `lto = "thin"`, `tokio 1.54.1`)
  - `bun 1.4.4`
- **Implementações**:
  - Rust: [experiments/rust-bench/src/main.rs](../experiments/rust-bench/src/main.rs) (`Cargo.toml` em [experiments/rust-bench/Cargo.toml](../experiments/rust-bench/Cargo.toml))
  - Bun: [experiments/bun-bench/index.ts](../experiments/bun-bench/index.ts)
- **Execução**: 5 rodadas isoladas por cenário (`--scenario <nome>`), reportando a **mediana** de:
  - **Wall time (ms)**: medido internamente (`Instant::now()` / `performance.now()`).
  - **Peak RSS (`VmHWM`)**: lido de `/proc/self/status` ao final de cada cenário isolado.
  - **CPU User / Sys (ms)**: medido via `resource.getrusage(resource.RUSAGE_CHILDREN)` no harness Python envolvendo cada execução isolada.

### Cenários Testados

1. **`idle`**: inicialização do runtime + `sleep(50 ms)` para medir RSS basal.
2. **`spawn_restart`**: 50 workers concorrentes (`/usr/bin/cat` com pipes `stdin`/`stdout`), handshake `ping-<id>\n`, 4 rodadas de kill+respawn de todos os 50 workers (**250 spawns totais**), e shutdown gracioso. Usar `/usr/bin/cat` isola o custo do supervisor do tempo de boot de um runtime JS.
3. **`command_queue`**: 8 produtores concorrentes enviando 25.000 comandos cada (**200.000 comandos**) por uma fila *bounded* (capacidade 4.096, com *backpressure*) para 1 consumidor central (`tokio::sync::mpsc` vs `BoundedAsyncQueue`).
4. **`pubsub`**: 1 publicador enviando 20.000 mensagens de estado para 50 assinantes/atores concorrentes (**1.000.000 de entregas**, garantia de 0 drops via 50 filas *bounded* de capacidade 1.024).

---

## 2. Resultados (Mediana de 5 execuções)

| Cenário | Runtime | Wall (ms) [min–max] | Throughput | CPU User (ms) | CPU Sys (ms) | Peak RSS (MB) |
|---|---|---:|---:|---:|---:|---:|
| `idle` | **Rust** | 50.00 [50.00–50.00] | — | 0.0 | 3.1 | **3.55** |
| `idle` | **Bun** | 50.00 [50.00–50.00] | — | 3.2 | 3.8 | **18.45** |
| `spawn_restart` (250 spawns) | **Rust** | **37.77** [35.27–51.74] | **6.620 spawns/s** | 90.2 | 113.5 | **4.48** |
| `spawn_restart` (250 spawns) | **Bun** | **51.58** [49.09–60.53] | **4.846 spawns/s** | 96.5 | 71.7 | **28.84** |
| `command_queue` (200k cmds) | **Rust** | **25.88** [25.36–26.27] | **7,73M ops/s** | 81.6 | 26.9 | **4.00** |
| `command_queue` (200k cmds) | **Bun** | **45.47** [43.11–47.32] | **4,40M ops/s** | 60.1 | 23.8 | **42.80** |
| `pubsub` (1M entregas) | **Rust** | **135.66** [135.01–140.29] | **7,37M entregas/s** | 331.1 | 92.6 | **3.95** |
| `pubsub` (1M entregas) | **Bun** | **205.11** [204.80–209.05] | **4,88M entregas/s** | 240.6 | 33.6 | **39.68** |

> **Nota sobre CPU**: No cenário `spawn_restart`, `getrusage(RUSAGE_CHILDREN)` inclui o tempo de CPU dos processos filhos `/usr/bin/cat` já finalizados. Nos cenários `command_queue` e `pubsub`, o `tokio` multi-thread distribui trabalho entre threads (maior CPU user total para menor wall-clock time), enquanto o Bun executa no event loop single-thread.

---

## 3. Análise Comparativa

1. **Memória (Peak RSS)**:
   - Rust manteve RSS entre **3,55 MB e 4,48 MB** em todos os cenários, sem crescimento significativo sob carga de 1M de entregas.
   - Bun iniciou em **18,45 MB** e atingiu **39,68–42,80 MB** sob carga de fila/pub-sub (**5,2x a 10,7x** mais memória que Rust).
2. **Latência e Vazão**:
   - Em `spawn_restart`, Rust foi **1,37x** mais rápido (37,77 ms vs 51,58 ms); a maior parte do custo vem do `fork`/`exec` do kernel Linux.
   - Em `command_queue`, Rust foi **1,76x** mais rápido (7,73M vs 4,40M ops/s).
   - Em `pubsub`, Rust foi **1,51x** mais rápido (7,37M vs 4,88M entregas/s).

---

## 4. Conclusão para o `mush-bot`

Os dados confirmam a recomendação de [docs/ARQUITETURA.md](../docs/ARQUITETURA.md) (§6):

- **Para a frota alvo de 50 bots, NÃO vale reescrever o supervisor/Hive em Rust agora.**
  - O Hive de 50 bots a 20 ticks/s gera na ordem de **10²–10³ eventos/s**. O Bun já entrega **4,4M–4,9M ops/s** em fila e pub/sub — uma folga superior a **4.000x**.
  - A diferença de **~14 ms** para spawnar/reiniciar 50 processos é desprezível frente ao aquecimento recomendado de **1 bot a cada 2–5 s** (§4 da Arquitetura).
  - A economia de **~38 MB de RSS** no processo do supervisor representa **< 0,5%** de uma VPS de 8 GB onde 50 bots `mineflayer` consomem **~4–7,5 GB** (80–150 MB/bot).
  - Manter o Hive em **Bun + TypeScript** preserva tipos compartilhados com os workers e dashboard, reduzindo atrito de desenvolvimento.
- **Quando Rust passa a valer a pena**:
  - Escala acima de **centenas/milhares de workers/processos** ou **proxy/tunneling TCP em alta taxa** dentro do próprio supervisor.
  - Ambientes de control plane extremamente restritos em RAM (ex.: containers/micro-VMs de 64–128 MB) onde 4 MB vs 43 MB e previsibilidade sem GC fazem diferença.
