#!/usr/bin/env bash
# Idempotent provisioning script for mush-bot on Ubuntu (22.04 / 24.04 LTS, x86_64 & arm64).
# Installs: base deps, Docker Engine + Compose plugin, Bun, repo clone/update, Compose stack, systemd unit.
#
# Usage:
#   sudo REPO_URL="https://github.com/ORG/mush-bot.git" bash deploy/provision.sh
#
# Optional environment variables:
#   APP_DIR      Target directory (default: /opt/mush-bot)
#   APP_USER     System user owning APP_DIR and Bun (default: ${SUDO_USER:-root})
#   REPO_URL     Git repository URL to clone if APP_DIR/.git does not exist
#   BRANCH       Git branch to checkout/pull (default: main)
#   COMPOSE_FILE Compose file relative to APP_DIR (auto-detects compose.yml / docker-compose.yml)
#   SKIP_START   Set to "true" to skip starting docker compose / systemd service

set -euo pipefail

APP_DIR="${APP_DIR:-/opt/mush-bot}"
APP_USER="${APP_USER:-${SUDO_USER:-root}}"
REPO_URL="${REPO_URL:-}"
BRANCH="${BRANCH:-main}"
COMPOSE_FILE="${COMPOSE_FILE:-}"
SKIP_START="${SKIP_START:-false}"
SERVICE_NAME="mush-bot"

log() {
  printf '[provision] %s\n' "$*"
}

warn() {
  printf '[provision][WARN] %s\n' "$*" >&2
}

die() {
  printf '[provision][ERROR] %s\n' "$*" >&2
  exit 1
}

require_root() {
  if [[ "${EUID}" -ne 0 ]]; then
    die "Execute este script como root (ex.: sudo bash $0)."
  fi
}

require_ubuntu() {
  if [[ ! -r /etc/os-release ]]; then
    die "/etc/os-release nao encontrado; sistema nao suportado."
  fi
  # shellcheck disable=SC1091
  source /etc/os-release
  if [[ "${ID:-}" != "ubuntu" && "${ID_LIKE:-}" != *"ubuntu"* && "${ID_LIKE:-}" != *"debian"* ]]; then
    die "Distribuicao nao suportada (${ID:-unknown}). Esperado Ubuntu."
  fi
}

resolve_user_home() {
  local user="$1"
  local home_dir
  home_dir="$(getent passwd "${user}" | cut -d: -f6 || true)"
  if [[ -z "${home_dir}" ]]; then
    die "Usuario '${user}' nao existe no sistema."
  fi
  printf '%s' "${home_dir}"
}

install_base_packages() {
  log "Garantindo pacotes base..."
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq --no-install-recommends \
    ca-certificates \
    curl \
    git \
    gnupg \
    lsb-release \
    unzip
}

install_docker() {
  if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
    log "Docker e Docker Compose ja instalados ($(docker --version))."
  else
    log "Instalando Docker Engine e Compose plugin..."
    install -m 0755 -d /etc/apt/keyrings
    if [[ ! -f /etc/apt/keyrings/docker.asc ]]; then
      curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
      chmod a+r /etc/apt/keyrings/docker.asc
    fi

    # shellcheck disable=SC1091
    local codename arch
    codename="$(. /etc/os-release && printf '%s' "${VERSION_CODENAME}")"
    arch="$(dpkg --print-architecture)"

    if [[ ! -f /etc/apt/sources.list.d/docker.list ]]; then
      printf 'deb [arch=%s signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu %s stable\n' \
        "${arch}" "${codename}" > /etc/apt/sources.list.d/docker.list
    fi

    export DEBIAN_FRONTEND=noninteractive
    apt-get update -qq
    apt-get install -y -qq --no-install-recommends \
      docker-ce \
      docker-ce-cli \
      containerd.io \
      docker-buildx-plugin \
      docker-compose-plugin
  fi

  systemctl enable --now docker
  if [[ "${APP_USER}" != "root" ]] && ! id -nG "${APP_USER}" | grep -qw docker; then
    usermod -aG docker "${APP_USER}"
    log "Usuario '${APP_USER}' adicionado ao grupo docker."
  fi
}

install_bun() {
  local user_home bun_install bun_bin
  user_home="$(resolve_user_home "${APP_USER}")"
  bun_install="${user_home}/.bun"
  bun_bin="${bun_install}/bin/bun"

  if [[ -x "${bun_bin}" ]]; then
    log "Bun ja instalado para '${APP_USER}' ($("${bun_bin}" --version))."
  else
    log "Instalando Bun para '${APP_USER}'..."
    if [[ "${APP_USER}" == "root" ]]; then
      BUN_INSTALL="${bun_install}" bash -c 'curl -fsSL https://bun.sh/install | bash'
    else
      su - "${APP_USER}" -c "BUN_INSTALL='${bun_install}' bash -c 'curl -fsSL https://bun.sh/install | bash'"
    fi
  fi

  if [[ -x "${bun_bin}" && ! -e /usr/local/bin/bun ]]; then
    ln -sf "${bun_bin}" /usr/local/bin/bun
  fi
}

sync_repository() {
  if [[ -d "${APP_DIR}/.git" ]]; then
    log "Repositorio encontrado em ${APP_DIR}; verificando atualizacoes (${BRANCH})..."
    git -C "${APP_DIR}" fetch --prune origin
    if [[ -z "$(git -C "${APP_DIR}" status --porcelain)" ]]; then
      git -C "${APP_DIR}" checkout "${BRANCH}"
      git -C "${APP_DIR}" pull --ff-only origin "${BRANCH}" || warn "Fast-forward falhou; mantendo commit atual."
    else
      warn "Working tree em ${APP_DIR} possui alteracoes locais; pulando git pull."
    fi
  elif [[ -n "${REPO_URL}" ]]; then
    log "Clonando ${REPO_URL} (${BRANCH}) em ${APP_DIR}..."
    mkdir -p "$(dirname "${APP_DIR}")"
    git clone --branch "${BRANCH}" "${REPO_URL}" "${APP_DIR}"
  else
    mkdir -p "${APP_DIR}"
    warn "REPO_URL nao definido e ${APP_DIR}/.git nao existe; pulando clone."
  fi

  chown -R "${APP_USER}:${APP_USER}" "${APP_DIR}"

  if [[ -d "${APP_DIR}" && ! -f "${APP_DIR}/.env" ]]; then
    if [[ -f "${APP_DIR}/.env.example" ]]; then
      cp "${APP_DIR}/.env.example" "${APP_DIR}/.env"
      chown "${APP_USER}:${APP_USER}" "${APP_DIR}/.env"
      chmod 0600 "${APP_DIR}/.env"
      log "Criado ${APP_DIR}/.env a partir de .env.example (preencha as credenciais)."
    else
      cat <<'EOF' > "${APP_DIR}/.env"
# Preencha as variaveis de ambiente antes de iniciar a frota
# MONGO_URI=
# REDIS_URL=redis://redis:6379
# MC_HOST=br.mush.com.br
# MC_PORT=25568
EOF
      chown "${APP_USER}:${APP_USER}" "${APP_DIR}/.env"
      chmod 0600 "${APP_DIR}/.env"
      log "Criado template ${APP_DIR}/.env (sem segredos)."
    fi
  fi
}

detect_compose_file() {
  if [[ -n "${COMPOSE_FILE}" ]]; then
    if [[ -f "${APP_DIR}/${COMPOSE_FILE}" ]]; then
      printf '%s' "${APP_DIR}/${COMPOSE_FILE}"
      return 0
    fi
    return 1
  fi

  local candidate
  for candidate in "compose.yml" "compose.yaml" "docker-compose.yml" "docker-compose.yaml"; do
    if [[ -f "${APP_DIR}/${candidate}" ]]; then
      printf '%s' "${APP_DIR}/${candidate}"
      return 0
    fi
  done
  return 1
}

configure_systemd() {
  local compose_path unit_path tmp_unit
  compose_path="$(detect_compose_file || printf '%s/docker-compose.yml' "${APP_DIR}")"
  unit_path="/etc/systemd/system/${SERVICE_NAME}.service"
  tmp_unit="$(mktemp)"

  cat <<EOF > "${tmp_unit}"
[Unit]
Description=mush-bot fleet (Docker Compose)
Requires=docker.service
After=docker.service network-online.target
Wants=network-online.target

[Service]
Type=oneshot
RemainAfterExit=yes
WorkingDirectory=${APP_DIR}
ExecStart=/usr/bin/docker compose -f ${compose_path} up -d --remove-orphans
ExecStop=/usr/bin/docker compose -f ${compose_path} down
TimeoutStartSec=300

[Install]
WantedBy=multi-user.target
EOF

  if [[ ! -f "${unit_path}" ]] || ! cmp -s "${tmp_unit}" "${unit_path}"; then
    mv "${tmp_unit}" "${unit_path}"
    chmod 0644 "${unit_path}"
    systemctl daemon-reload
    log "Unidade systemd atualizada em ${unit_path}."
  else
    rm -f "${tmp_unit}"
    log "Unidade systemd ${unit_path} ja esta atualizada."
  fi

  systemctl enable "${SERVICE_NAME}.service"
}

start_compose_stack() {
  if [[ "${SKIP_START}" == "true" ]]; then
    log "SKIP_START=true; pulando inicializacao do Docker Compose."
    return 0
  fi

  local compose_path
  if ! compose_path="$(detect_compose_file)"; then
    warn "Nenhum arquivo compose.yml/docker-compose.yml encontrado em ${APP_DIR}; pulando 'docker compose up'."
    return 0
  fi

  log "Validando e subindo stack via ${compose_path}..."
  docker compose -f "${compose_path}" config -q
  docker compose -f "${compose_path}" up -d --build --remove-orphans
  systemctl start "${SERVICE_NAME}.service"
}

main() {
  require_root
  require_ubuntu
  install_base_packages
  install_docker
  install_bun
  sync_repository
  configure_systemd
  start_compose_stack
  log "Provisionamento concluido com sucesso."
}

main "$@"
