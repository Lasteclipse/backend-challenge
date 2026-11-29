#!/usr/bin/env bash
# Teste de caos: roda scripts/chaos-test.ts (carga HTTP + fila) e, no meio:
#   1. mata uma réplica com SIGKILL;
#   2. reinicia o PostgreSQL;
#   3. sobe a réplica morta;
#   4. pausa o SQS (LocalStack) e confere que o /metrics continua respondendo;
#   5. pausa o Keycloak (tokens já emitidos continuam valendo: chaves em cache).
# No fim, o cliente confere operação por operação (nada perdido nem duplicado).
# Requer a stack no ar: docker compose up -d --build --wait
set -euo pipefail
cd "$(dirname "$0")/.."

docker compose run --rm -e CHAOS_DURATION_S="${CHAOS_DURATION_S:-75}" tools bun run scripts/chaos-test.ts &
client=$!

ts() { date -u +%H:%M:%S; }
# Se algo falhar no meio, não deixa nada pausado.
trap 'docker compose unpause localstack keycloak >/dev/null 2>&1 || true' EXIT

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

sleep 8
echo "[$(ts)] caos: pausando o SQS (LocalStack)"
docker compose pause localstack >/dev/null
sleep 3
# Com o SQS parado, o /metrics tem de responder (sem a profundidade da DLQ), e rápido.
metrics=$(docker compose exec -T app bun -e "
  const t = Date.now();
  const r = await fetch('http://localhost:3000/metrics', { signal: AbortSignal.timeout(5000) }).catch(() => undefined);
  console.log(r ? r.status + ' em ' + (Date.now() - t) + 'ms' : 'sem resposta em 5 s');" 2>/dev/null || echo 'falhou')
echo "[$(ts)] caos: /metrics com o SQS parado → ${metrics}"
sleep 7
docker compose unpause localstack >/dev/null
echo "[$(ts)] caos: SQS de volta"

sleep 4
echo "[$(ts)] caos: pausando o Keycloak"
docker compose pause keycloak >/dev/null
sleep 8
docker compose unpause keycloak >/dev/null
echo "[$(ts)] caos: Keycloak de volta"

wait "$client"
case "$metrics" in
  200*) ;;
  *) echo "FALHOU: /metrics não respondeu com o SQS parado (${metrics})"; exit 1 ;;
esac
