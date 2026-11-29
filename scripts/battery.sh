#!/usr/bin/env bash
# Uma bateria completa: typecheck, suíte (unidade + integração), testes dos
# alertas, verificação ponta a ponta dos opcionais, carga e caos.
# Requer a stack no ar: docker compose up -d --build --wait
set -euo pipefail
cd "$(dirname "$0")/.."
step() { echo; echo "=== $1"; }

step "typecheck"
docker compose run --rm tools bun run typecheck

step "suíte completa (unidade + integração)"
docker compose run --rm tools bun run test 2>&1 | grep -E '\(fail\)|^ *[0-9]+ (pass|fail)|^Ran' | sort -u

step "testes dos alertas (promtool)"
# pwd -W: caminho Windows no Git Bash (no Linux/macOS, cai no pwd normal).
MSYS_NO_PATHCONV=1 docker run --rm -v "$(pwd -W 2>/dev/null || pwd)/docker/prometheus:/etc/prometheus:ro" -w /etc/prometheus \
  --entrypoint promtool prom/prometheus:v3.0.1 test rules alerts.test.yml

step "ponta a ponta (Keycloak, partidas dobradas, Jaeger, Prometheus, Grafana)"
docker compose run --rm tools bun run test:e2e

step "carga"
docker compose run --rm tools bun run test:load | grep -E '^\| (Throughput|Taxa de erro|Conflitos|Outbox lag)|Correção'

step "caos (réplica morta, restart do PostgreSQL, SQS e Keycloak pausados)"
bash scripts/chaos.sh | grep -E 'caos:|FALHOU|"http500"|"lost"|"consistent"|missingEvents|"verdict"'

step "balancete depois de tudo"
docker compose run --rm tools bun -e "
  const { bearer } = await import('./scripts/support/auth.ts');
  const r = await fetch('http://nginx/ledger/trial-balance?currency=BRL', { headers: { authorization: 'Bearer ' + await bearer('backoffice') } });
  const b = await r.json(); console.log(JSON.stringify({ total: b.total, consistent: b.consistent }));
  if (!b.consistent) process.exit(1);"
