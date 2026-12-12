#!/usr/bin/env bash
# Canário progressivo local (Paper em Docker/Podman, sem Mush): 5 -> 10 -> 25 -> 50 bots.
#
# Uso:
#   ./scripts/canary.sh
#   DURATION_SECONDS=45 CANARY_STAGES="5 10 25 50" ./scripts/canary.sh
set -euo pipefail

STAGES="${CANARY_STAGES:-5 10 25 50}"
DURATION_SECONDS="${DURATION_SECONDS:-30}"

for bots in $STAGES; do
  echo "=== [canary] stage ${bots} bots (${DURATION_SECONDS}s) ===" >&2
  BOTS_PER_JOB="$bots" DURATION_SECONDS="$DURATION_SECONDS" bun scripts/e2e-local.ts
done

echo "=== [canary] ALL STAGES PASSED (${STAGES}) ===" >&2
