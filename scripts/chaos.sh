#!/usr/bin/env bash
# Teste de caos: roda scripts/chaos-test.ts (carga HTTP + fila) e, no meio,
# mata uma réplica com SIGKILL, reinicia o PostgreSQL e sobe a réplica de novo.
# Requer a stack no ar: docker compose up -d --build
set -euo pipefail
cd "$(dirname "$0")/.."

docker compose run --rm tools bun run scripts/chaos-test.ts &
client=$!

ts() { date -u +%H:%M:%S; }
sleep 20   # carteiras criadas e a carga já rodando

victim=$(docker compose ps -q app | head -n 1)
echo "[$(ts)] caos: SIGKILL na réplica ${victim:0:12}"
docker kill -s KILL "$victim" >/dev/null

sleep 8
echo "[$(ts)] caos: reiniciando o PostgreSQL"
docker compose restart postgres >/dev/null
echo "[$(ts)] caos: PostgreSQL de volta"

sleep 6
echo "[$(ts)] caos: subindo a réplica morta"
docker start "$victim" >/dev/null

wait "$client"
