# mush-supervisor (protótipo)

Supervisor HTTP em Rust para workers do `mush-bot`. **Não executa bots** e não
conecta ao servidor Mush; valida apenas o desenho de controle.

## O que faz

- Registro de workers em memória (`POST /workers`).
- Health check periódico de `GET {addr}/health`, concorrente e com timeout.
- Backoff exponencial + jitter em falha (2x, 4x… até 60 s), sem depender de `rand`.
- Forwarding de comandos arbitrários (`POST /workers/{id}/command`).
- Backend Docker opcional (`--features docker`) para `start/stop/restart` do
  container do worker quando o HTTP dele está morto.
- Bearer token opcional (`--token` ou `$SUPERVISOR_TOKEN`); `/healthz` fica público.
- Shutdown gracioso em Ctrl-C/SIGTERM.

Contrato do worker (implementado por `examples/mock_worker.rs`):

```text
GET  /health  -> {"bots": 5, "capacity": 10, "state": "idle"}
POST /command -> JSON livre
```

## Rodar

```sh
cd experiments/rust/supervisor
cargo build
cargo test

# supervisor (terminal 1)
cargo run -- --bind 127.0.0.1:8787 --token dev

# worker falso (terminal 2) — nenhum Minecraft
cargo run --example mock_worker -- --port 9001 --bots 3

# registrar e checar (terminal 3)
curl -s -X POST localhost:8787/workers \
  -H 'authorization: Bearer dev' -H 'content-type: application/json' \
  -d '{"id":"w1","addr":"http://127.0.0.1:9001","capacity":10}'

curl -s -X POST localhost:8787/workers/w1/check \
  -H 'authorization: Bearer dev'

curl -s -X POST localhost:8787/workers/w1/command \
  -H 'authorization: Bearer dev' -H 'content-type: application/json' \
  -d '{"action":"set-bots","bots":5}'

curl -s localhost:8787/workers -H 'authorization: Bearer dev'
```

Docker opcional (usa o socket local; o worker precisa ter `container` no registro):

```sh
cargo build --features docker
cargo run --features docker -- --docker --token dev
curl -s -X POST localhost:8787/workers/w1/container/restart \
  -H 'authorization: Bearer dev'
```

## Limites conhecidos

- Estado local ao processo (reiniciar o supervisor perde o registro); Redis/DB
  só quando houver mais de um supervisor.
- Sem TLS nos health checks: usar rede privada ou reverse proxy. O token protege
  a API do supervisor, não o tráfego até os workers.
- Sem histórico/auditoria de comandos.
- Docker foi validado só até o daemon local: conexão OK e erro 404 de container
  inexistente propagado como 503; não iniciamos/paramos um worker real. Sem a
  feature, os endpoints retornam 503.
- Propositalmente não conhece mineflayer/ghast: o worker continua sendo um
  processo Bun/TS hoje, e poderia ser Rust amanhã sem mudar a API.
