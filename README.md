# Wagering Processor

Serviço que processa transações de apostas (`BET`, `WIN`, `LOSS`, `REFUND`, `ROLLBACK`) enviadas por provedores de jogos, por HTTP ou por fila SQS. Ele mantém o saldo de cada carteira correto mesmo quando as mensagens chegam **duplicadas**, **fora de ordem** ou **ao mesmo tempo em várias instâncias**.

- Enunciado do desafio: [`docs/CHALLENGE.md`](docs/CHALLENGE.md)
- Decisões, trade-offs e provas de cada garantia: [`ARCHITECTURE.md`](ARCHITECTURE.md)
- Teste de carga: [`docs/LOAD_TEST.md`](docs/LOAD_TEST.md)

![Visão geral](docs/diagrams/01-visao-geral.svg)

## Stack

Bun 1.4 · TypeScript estrito · NestJS 12 · MikroORM 7 · PostgreSQL 16 · SQS via LocalStack 4.0 · Docker Compose

## Pré-requisitos

- Docker com Docker Compose v2.
- Portas livres: `3000` (API), `5432` (PostgreSQL), `4566` (LocalStack). Elas são publicadas só em `127.0.0.1`: sem autenticação, nada fica aberto para a rede local.

Não é preciso instalar Bun nem Node: build, testes e typecheck rodam em containers.

## Subir o ambiente

```bash
docker compose up -d --build
```

Isso sobe, na ordem:

| Serviço | Papel |
|---|---|
| `postgres`, `localstack` | banco e SQS |
| `migrate` | aplica as migrations e termina |
| `sqs-init` | cria `wager-transactions.fifo`, a DLQ e `wager-events.fifo`, e termina |
| `app` ×3 | réplicas com API, consumer da fila, publisher da outbox e worker de pendências |
| `nginx` | porta 3000, distribui o HTTP entre as réplicas |

Conferir:

```bash
curl -s localhost:3000/health/ready
```

```json
{ "status": "ok", "checks": { "postgres": { "status": "up" }, "sqs": { "status": "up" } } }
```

Outros comandos:

```bash
docker compose logs -f app                 # logs JSON das réplicas
docker compose up -d --scale app=5         # mais réplicas
docker compose down                        # para tudo
docker compose down -v                     # para e apaga o banco
```

## Usar a API

Criar uma carteira:

```bash
curl -s -X POST localhost:3000/wallets \
  -H 'content-type: application/json' \
  -d '{"playerId":"player-1","initialBalance":{"amount":"100.00","currency":"BRL"}}'
```

```json
{ "id": "0192f291-27dd-7d3f-8071-5f8685deef37", "playerId": "player-1", "balance": { "amount": "100.00", "currency": "BRL" }, "version": 1 }
```

Fazer uma aposta (troque `WALLET_ID`):

```bash
curl -s -X POST localhost:3000/wagering/transactions \
  -H 'content-type: application/json' \
  -H 'Idempotency-Key: provider-a:bet-1' \
  -d '{
    "providerId": "provider-a",
    "externalTransactionId": "bet-1",
    "playerId": "player-1",
    "walletId": "WALLET_ID",
    "roundId": "round-1",
    "gameId": "fortune-chimp",
    "kind": "BET",
    "money": { "amount": "25.00", "currency": "BRL" }
  }'
```

```json
{ "transactionId": "…", "status": "PROCESSED", "balance": { "amount": "75.00", "currency": "BRL" }, "idempotentReplay": false }
```

Repetir a mesma chamada devolve a mesma resposta com `"idempotentReplay": true`, sem debitar de novo.

| Endpoint | Para quê |
|---|---|
| `POST /wallets` | criar carteira |
| `GET /wallets/:walletId` | saldo e versão |
| `GET /wallets/:walletId/ledger?limit=50&cursor=…` | extrato paginado (cursor opaco) |
| `POST /wallets/:walletId/reconciliation` | comparar saldo com o ledger |
| `POST /wagering/transactions` | submeter operação (header `Idempotency-Key` obrigatório) |
| `GET /wagering/transactions/:transactionId` | consultar transação |
| `GET /providers/:providerId/wagering/transactions/:externalTransactionId` | consultar pelo id do provedor |
| `GET /health/live`, `GET /health/ready` | liveness e readiness |
| `GET /metrics` | métricas Prometheus; só na rede interna (`app:3000/metrics`), o nginx não expõe |

Códigos de resposta:

| Código | Situação | Reenviar? |
|---|---|---|
| 200 | processada | não precisa |
| 202 | aguardando a transação referenciada | não; o sistema resolve sozinho |
| 400 | payload inválido | só depois de corrigir |
| 404 | carteira ou transação inexistente | não |
| 409 | mesma `Idempotency-Key` com payload diferente | não com essa key |
| 422 | rejeitada por regra de negócio (`failureCode` no corpo) | não; a decisão é final |
| 503 | falha temporária (`Retry-After`) | sim, com a mesma key |

Taxonomia de `failureCode` e o raciocínio de cada código: [`ARCHITECTURE.md`, seção 11](ARCHITECTURE.md#11-api-http-erros-e-códigos).

## Enviar pela fila

```bash
docker compose exec localstack awslocal sqs send-message \
  --queue-url http://localstack:4566/000000000000/wager-transactions.fifo \
  --message-group-id WALLET_ID \
  --message-deduplication-id msg-1 \
  --message-body '{
    "messageId": "msg-1",
    "type": "WagerTransactionRequested",
    "occurredAt": "2026-07-29T15:00:00.000Z",
    "data": {
      "providerId": "provider-a", "externalTransactionId": "bet-2", "idempotencyKey": "provider-a:bet-2",
      "playerId": "player-1", "walletId": "WALLET_ID", "roundId": "round-1", "gameId": "fortune-chimp",
      "kind": "BET", "money": { "amount": "10.00", "currency": "BRL" }
    }
  }'
```

Uma das réplicas processa a mensagem e registra `message processed` no log. Os eventos de integração resultantes são publicados em `wager-events.fifo`:

```bash
docker compose exec localstack awslocal sqs receive-message \
  --queue-url http://localstack:4566/000000000000/wager-events.fifo --max-number-of-messages 10
```

Mensagens inválidas vão para `wager-transactions-dlq.fifo`, com o motivo nos atributos `failureCode` e `failureReason`. Um `messageId` já consumido com outra operação também vai para a DLQ (`INBOX_PAYLOAD_CONFLICT`), em vez de ser descartado como duplicata.

## Testes

Os testes de integração usam **PostgreSQL e LocalStack reais** (os do compose). Cada arquivo cria um banco descartável e filas próprias, então não interfere no ambiente em execução.

```bash
docker compose up -d postgres localstack

docker compose run --rm tools bun run test:unit          # domínio, sem banco (~1 s)
docker compose run --rm tools bun run test:integration   # PostgreSQL + LocalStack
docker compose run --rm tools bun run test               # tudo
docker compose run --rm tools bun run typecheck
```

O serviço `tools` usa a imagem oficial do Bun, com o código montado; não sobe com o `docker compose up`. Use `bun run test`, e não `bun test` puro: o script define o timeout que os testes com banco e processos precisam.

O que os testes provam, em resumo (detalhes em [`ARCHITECTURE.md`](ARCHITECTURE.md)):

| Exigência | Onde |
|---|---|
| `Money`, invariantes da `Wallet`, regras de cada operação, conflito de moeda, key com payload divergente | `test/unit` (inclui teste de propriedade com sequências aleatórias) |
| Migrations reversíveis, cada constraint do schema, transações decididas e identidade da wallet imutáveis, e o privilégio mínimo do papel da aplicação | `test/integration/persistence` |
| Mesma aposta 50× em paralelo → 1 débito; duas apostas de 80 com saldo 100; hot wallet; wallets em paralelo | `test/integration/application/concurrency.test.ts` |
| 3 processos independentes na mesma carteira | `test/integration/application/multi-process.test.ts` |
| Processo morto (`SIGKILL`) no meio da transação; reinício | `test/integration/application/failures.test.ts` |
| Inbox, redelivery, `messageId` reaproveitado com outro conteúdo, worker morto entre commit e ack, retry, DLQ, `FAILED` auditável, atomicidade, shutdown | `test/integration/messaging/consumer.test.ts` |
| Outbox: publishers concorrentes, crash antes de marcar publicado, backoff | `test/integration/messaging/outbox.test.ts` |
| `REFUND`/`ROLLBACK` antes da referência | `use-cases.test.ts`, `concurrency.test.ts`, `pending-reference-worker.test.ts` |
| API de ponta a ponta, logs sem dados financeiros, métricas | `test/integration/http/api.test.ts` |

Todo teste termina conferindo a invariante final: **saldo da carteira == saldo reconstruído pelo ledger**.

### Teste de caos

Com a stack no ar:

```bash
bash scripts/chaos.sh
```

Roda carga por HTTP e pela fila ao mesmo tempo e, no meio, mata uma réplica com `SIGKILL`, reinicia o PostgreSQL e sobe a réplica de novo. No fim, confere operação por operação: toda resposta definitiva bate com o banco, nenhuma mensagem sumiu, todo evento foi publicado e cada carteira tem saldo = 1000 − apostas = ledger. Sai com código 1 se algo falhar, inclusive uma única resposta 500. Resultado em [`ARCHITECTURE.md`, seção 16](ARCHITECTURE.md#16-revisão-de-brechas).

### Teste de carga

Com a stack no ar:

```bash
docker compose run --rm tools bun run test:load
```

Mede throughput, latência p50/p95/p99, taxa de erro, conflitos de concorrência, espera de lock e outbox lag, em dois cenários (muitas carteiras e uma carteira disputada), e no fim reconcilia todas as carteiras usadas. Ambiente, metodologia, resultados das rodadas e análise: [`docs/LOAD_TEST.md`](docs/LOAD_TEST.md).

## Estrutura

```text
src/
  domain/            regras de negócio puras (Money, Wallet, ledger, transação, eventos)
  application/       casos de uso e portas (repositórios, unit of work)
  infrastructure/
    persistence/     MikroORM, migrations, repositórios, unit of work
    messaging/       consumer SQS, publisher da outbox, worker de pendências
    observability/   logger JSON e métricas
  interfaces/http/   controllers, leitura do corpo, filtro de erros, guard de autenticação
scripts/             migrate.ts e init-sqs.ts (containers one-shot); load-test.ts
test/
  unit/              sem banco
  integration/       PostgreSQL e LocalStack reais
docs/                enunciado, diagramas e resultados do teste de carga
```

## Configuração

Variáveis em [`.env.docker`](.env.docker) (só valores locais, nada secreto):

| Variável | Padrão | Uso |
|---|---|---|
| `DATABASE_URL` | `postgres://wager:wager@postgres:5432/wager` (dono: migrations e testes); as réplicas sobrescrevem com `wager_app` no `docker-compose.yml` | banco; a aplicação usa o papel `wager_app`, com privilégio mínimo (sem DELETE, sem TRUNCATE, ledger só INSERT) |
| `AWS_ENDPOINT_URL` | `http://localstack:4566` | aponta o SDK da AWS para o LocalStack; sem ela, vai para a AWS real |
| `SQS_WAGER_QUEUE_NAME`, `SQS_WAGER_DLQ_NAME`, `SQS_EVENTS_QUEUE_NAME` | `wager-transactions.fifo`, `…-dlq.fifo`, `wager-events.fifo` | filas |
| `SQS_MAX_RECEIVE_COUNT` | `5` | entregas antes da DLQ |
| `WORKERS_ENABLED` | `true` | liga consumer, publisher e worker na instância |
| `SQS_CONSUMER_POLLERS` | `2` | loops de long polling por instância |

## Problemas comuns

- **Porta em uso** (`5432`, `4566` ou `3000`): pare o serviço local que a ocupa ou mude o mapeamento em `docker-compose.yml`.
- **LocalStack pedindo token de conta:** a imagem está fixada em `localstack/localstack:4.0` por isso. Para usar o MiniStack, troque só a imagem; as filas são criadas pelo SDK da AWS (`scripts/init-sqs.ts`), sem recurso específico do LocalStack.
- **`/health/ready` responde 503:** PostgreSQL ou LocalStack ainda subindo, ou fora do ar. O corpo da resposta diz qual.
