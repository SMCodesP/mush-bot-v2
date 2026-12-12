#!/bin/sh
# Entrypoint único da imagem. O papel vem de MODE (hive|worker|farm).
#
#   MODE=hive    control plane HTTP/WS, sem bots (src/control/hive.ts;
#                fallback: src/control/server.ts)
#   MODE=worker  supervisor da frota com BOTS_PER_WORKER bots por processo
#                (src/worker/manager.ts, shim para index.ts; fallback: index.ts)
#   MODE=farm    força index.ts (supervisor/frota)
#
# HEALTHCHECK: entrypoint.sh healthcheck
set -eu

MODE="${MODE:-worker}"
BOTS_PER_WORKER="${BOTS_PER_WORKER:-10}"
CONTROL_PORT="${CONTROL_PORT:-8787}"

log() { printf '[entrypoint] %s\n' "$*" >&2; }

die() {
  log "ERRO: $*"
  exit 1
}

first_existing() {
  for candidate in "$@"; do
    if [ -f "$candidate" ]; then
      printf '%s' "$candidate"
      return 0
    fi
  done
  return 1
}

healthcheck() {
  if [ "$MODE" = "hive" ]; then
    # o control plane expõe GET /health sem autenticação (src/control/api.ts)
    exec bun -e "const port = process.env.CONTROL_PORT || '8787'; fetch('http://127.0.0.1:' + port + '/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1));"
  fi

  # worker/farm: PID 1 é o tini; o processo real é o filho dele.
  # Se o filho sumir/zumbizar, o container deve falhar o healthcheck (sem fallback para PID 1).
  exec bun -e "const fs = require('node:fs'); const read = (p) => fs.readFileSync(p, 'utf8'); const stateOf = (pid) => { const s = read('/proc/' + pid + '/stat'); return s.slice(s.lastIndexOf(')') + 2).split(' ')[0]; }; try { const kids = read('/proc/1/task/1/children').trim(); const pid = kids.split(/\s+/)[0]; if (!pid) process.exit(1); const state = stateOf(pid); process.exit(state === 'Z' || state === 'X' ? 1 : 0); } catch { process.exit(1); }"
}

run() {
  # volume de logs é compartilhado entre containers; separa por container.
  LOG_DIR="${LOG_DIR:-/app/logs}/${HOSTNAME:-$$}"
  export LOG_DIR
  mkdir -p "$LOG_DIR"

  log "MODE=$MODE BOTS_PER_WORKER=$BOTS_PER_WORKER LOG_DIR=$LOG_DIR"

  case "$MODE" in
    hive)
      entry="${HIVE_ENTRY:-}"
      if [ -z "$entry" ]; then
        entry="$(first_existing src/control/hive.ts src/control/server.ts)" \
          || die "control plane não encontrado (src/control/hive.ts). Use MODE=farm para subir só a frota."
      fi
      [ -f "$entry" ] || die "HIVE_ENTRY não existe: $entry"
      log "iniciando hive: bun $entry"
      exec bun "$entry"
      ;;
    worker)
      entry="${WORKER_ENTRY:-}"
      if [ -z "$entry" ]; then
        entry="$(first_existing src/worker/manager.ts src/supervisor/worker-manager.ts)" || true
      fi
      if [ -n "$entry" ]; then
        [ -f "$entry" ] || die "WORKER_ENTRY não existe: $entry"
        log "iniciando worker: bun $entry"
        exec bun "$entry"
      fi
      log "AVISO: worker manager ausente; usando index.ts (divide a frota em BOTS_PER_WORKER por processo)"
      exec bun index.ts
      ;;
    farm | legacy)
      log "iniciando supervisor da frota: bun index.ts"
      exec bun index.ts
      ;;
    *)
      die "MODE inválido: $MODE (use hive|worker|farm)"
      ;;
  esac
}

cmd="${1:-run}"
if [ "$#" -gt 0 ]; then
  shift
fi

case "$cmd" in
  run) run ;;
  healthcheck) healthcheck ;;
  # permite sobrescrever no compose: command: ["bun", "index.ts", "--dry-run"]
  *) exec "$cmd" "$@" ;;
esac
