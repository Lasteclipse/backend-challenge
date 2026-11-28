# Arquitetura

Este documento registra as decisões técnicas do processador de apostas, os trade-offs de cada uma e o que ainda falta. Ele é atualizado conforme a implementação avança.

Cada seção indica o status:

- **Implementado**: existe no código e foi testado.
- **Planejado**: decisão tomada, implementação ainda não feita.
- **Em aberto**: decisão ainda não tomada.

## Sumário

1. [Visão geral](#1-visão-geral)
2. [Quem usa o serviço](#2-quem-usa-o-serviço)
3. [Stack](#3-stack)
4. [Camadas](#4-camadas)
5. [Modelo de domínio](#5-modelo-de-domínio)
6. [Concorrência](#6-concorrência)
7. [Idempotência](#7-idempotência)
8. [Mensageria: inbox, ack e DLQ](#8-mensageria-inbox-ack-e-dlq)
9. [Transactional outbox](#9-transactional-outbox)
10. [Status da transação e referências fora de ordem](#10-status-da-transação-e-referências-fora-de-ordem)
11. [Tipos de erro e códigos HTTP](#11-tipos-de-erro-e-códigos-http)
12. [Garantias no schema](#12-garantias-no-schema)
13. [Execução local (Docker)](#13-execução-local-docker)
14. [Autenticação](#14-autenticação)
15. [Limitações conhecidas](#15-limitações-conhecidas)

---

## 1. Visão geral

**Status:** infraestrutura implementada; processamento planejado.

O serviço recebe operações de apostas (`BET`, `WIN`, `LOSS`, `REFUND`, `ROLLBACK`) de provedores de jogos e mantém o saldo de cada carteira correto mesmo com mensagens duplicadas, fora de ordem ou processadas ao mesmo tempo em várias instâncias.

![Visão geral](docs/diagrams/01-visao-geral.svg)

Há duas entradas, HTTP e fila SQS, que terminam no mesmo caso de uso. Todas as réplicas fazem tudo (API, consumer, workers) e não conversam entre si: **quem coordena as disputas é o PostgreSQL**. Essa é a decisão central do desenho. Nenhuma garantia depende de memória do processo, de ordem de entrega do broker ou de haver uma única instância.

Os dois caminhos de entrada são independentes:

| | HTTP | SQS |
|---|---|---|
| Quem inicia | o provedor (empurra) | a aplicação (puxa, com long polling) |
| Quem distribui entre réplicas | nginx | o próprio SQS |
| O provedor espera a resposta | sim | não |
| Se a aplicação estiver fora do ar | a chamada falha (502/503) | a mensagem espera na fila |

## 2. Quem usa o serviço

**Status:** referência de contexto.

O jogador nunca chama o serviço diretamente. Os clientes são sistemas: o **provedor de jogo** envia as operações de cada rodada, e a **plataforma do cassino** cria carteiras, consulta saldo e extrato e roda a reconciliação. O padrão é conhecido no iGaming como *seamless wallet*: o jogo não guarda dinheiro, ele consulta a carteira do operador a cada jogada.

![Uma rodada de aposta](docs/diagrams/02-rodada-de-aposta.svg)

Quando a resposta não chega (timeout, `503`), o provedor reenvia a mesma requisição com a mesma `Idempotency-Key`. A idempotência garante que um débito já feito não se repita (seção 7).

## 3. Stack

**Status:** implementado.

| Item | Escolha | Por quê |
|---|---|---|
| Runtime, pacotes, testes | Bun 1.4 | exigência do desafio; roda TypeScript direto |
| Framework | NestJS 12 | exigência; módulos e injeção de dependência |
| ORM | MikroORM 7 | preferencial no desafio; `em.transactional()`, `LockMode` e Unit of Work explícitos |
| Banco | PostgreSQL 16 | transações, `SELECT … FOR UPDATE`, `SKIP LOCKED`, constraints e triggers |
| Fila | SQS via LocalStack 4.0 | mesmo SDK da AWS; só o endpoint muda |
| Orquestração | Docker Compose | sobe tudo com um comando |

**LocalStack fixado em 4.0.** Versões mais novas da imagem podem exigir token de conta. Se isso virar problema, a troca para o MiniStack é só mudar a imagem: as filas são criadas por um script TypeScript com o SDK da AWS (`scripts/init-sqs.ts`), e não por recurso específico do LocalStack.

**Mapeamento do `Money`** (planejado): valor em `numeric(20,2)` e moeda em `char(3)`, em colunas separadas. Na leitura, a string do driver vira `Money` pela factory; o domínio nunca vê `number`.

## 4. Camadas

**Status:** planejado.

| Camada | Responsabilidade | Exemplos |
|---|---|---|
| Entradas | validar formato e traduzir resultado em resposta | controller HTTP, consumer SQS, health |
| Aplicação | abrir transação, travar, chamar o domínio, persistir, enfileirar eventos | `ProcessWagerTransaction`, `CreateWallet`, `ReconcileWallet` |
| **Domínio** | regras de negócio, TypeScript puro | `Money`, `Wallet`, `WagerTransaction`, `WalletLedgerEntry` |
| Infraestrutura | implementar as portas: banco, fila, logs | repositórios MikroORM, cliente SQS, outbox publisher |

O domínio não importa NestJS, MikroORM nem AWS. A aplicação depende de portas (interfaces) que a infraestrutura implementa. HTTP e fila chamam **o mesmo** caso de uso.

## 5. Modelo de domínio

**Status:** planejado (próximo passo).

Todas as classes têm construtor privado e factories estáticas:

- `create` / `open` / `from`: algo novo nascendo; valida todas as regras.
- `rehydrate`: reconstrução a partir do banco; **não revalida** transições, só remonta o estado já persistido. A validação acontece nas mudanças (`debit`, `credit`, `markProcessed`), não no carregamento.

| Classe | Papel |
|---|---|
| `Money` | decimal exato com 2 casas e moeda; imutável; rejeita `NaN`, `Infinity`, notação científica, string vazia, mais de 2 casas e negativos na entrada; operar moedas diferentes é erro |
| `Wallet` | saldo privado, só muda por `debit` e `credit`, que devolvem o lançamento do ledger; saldo nunca negativo; `version` começa em 1 e sobe a cada mudança |
| `WagerTransaction` | operação do provedor com status; terminais não mudam; REFUND e ROLLBACK exigem referência |
| `WalletLedgerEntry` | lançamento sem nenhum método de mudança; a factory confere `antes ± valor = depois` |
| `InboxMessage`, `OutboxMessage` | registro de mensagem recebida e de evento a publicar |

Regras das operações:

| Operação | Saldo | Ledger | Regra |
|---|---|---|---|
| `BET` | débito | 1 `DEBIT` | rejeitada sem saldo suficiente |
| `WIN` | crédito | 1 `CREDIT` | pode referenciar a `BET` da rodada |
| `LOSS` | nenhum | nenhum | só registra o resultado |
| `REFUND` | crédito | 1 `CREDIT` | só de `BET` processada, uma vez |
| `ROLLBACK` | inverso da referência | 1 invertido | de `BET`, `WIN` ou `REFUND` processada, uma vez |
| `OPENING` | crédito | 1 `CREDIT` | interno; saldo inicial na criação da wallet |

A referência é resolvida por `(providerId, referenceExternalTransactionId)` e precisa ter o mesmo provider, player, wallet, moeda, rodada e valor.

## 6. Concorrência

**Status:** decidido; implementação planejada.

**Decisão: lock pessimista por wallet** com `SELECT … FOR UPDATE` dentro da transação que grava transação, saldo, ledger, inbox e outbox.

![Concorrência com lock por wallet](docs/diagrams/03-concorrencia-lock.svg)

No cenário obrigatório (saldo 100.00, duas apostas de 80.00 simultâneas), a segunda instância espera o lock, lê o saldo já atualizado (20.00) e rejeita por saldo insuficiente. Resultado: uma `PROCESSED`, uma `REJECTED`, saldo 20.00, um único débito.

Alternativas consideradas:

| Estratégia | Por que não foi a principal |
|---|---|
| Otimista (`version` + retry) | em wallet muito disputada, os retries se acumulam e cada um refaz a transação inteira |
| Update condicionado (`WHERE balance >= x`) | atômico, mas complica gerar o ledger com saldo antes e depois na mesma operação |

Por que o pessimista:

- trava **uma wallet**, não o sistema: wallets diferentes processam em paralelo;
- cada transação trava uma wallet só, então não existe deadlock entre wallets;
- funciona com qualquer número de instâncias, porque a fila de espera fica no banco;
- é simples de explicar e de provar em teste.

Proteções adicionais:

- `CHECK (balance >= 0)` no schema: o banco recusa saldo negativo mesmo se o código errar;
- `lock_timeout` na transação: espera longa vira erro transitório (`503` ou nova tentativa) e entra na métrica de conflitos de lock;
- nenhuma chamada externa com o lock aberto; a publicação de eventos vai para a outbox.

## 7. Idempotência

**Status:** decidido; implementação planejada.

A garantia é a constraint `UNIQUE (idempotency_key)` no banco, não cache em memória.

![Idempotência com constraint UNIQUE](docs/diagrams/04-idempotencia.svg)

- A mesma requisição enviada 50 vezes em paralelo: só uma entra; as outras leem a transação vencedora e devolvem a mesma resposta com `idempotentReplay: true`, incluindo o saldo observado naquele momento.
- Mesma key com conteúdo diferente: `409`, não replay.

**`payloadHash`**: SHA-256, em hexadecimal, de um JSON canônico (chaves em ordem alfabética, sem espaços) com os campos de negócio: `providerId`, `externalTransactionId`, `playerId`, `walletId`, `roundId`, `gameId`, `kind`, `money` e, quando existir, `referenceExternalTransactionId`. O header `Idempotency-Key` e metadados de transporte ficam de fora.

## 8. Mensageria: inbox, ack e DLQ

**Status:** filas implementadas; consumer planejado.

O SQS entrega **pelo menos uma vez**. O consumer:

1. recebe a mensagem (long polling, até 10 por vez);
2. abre a transação, confere a inbox por `(consumer_name, message_id)` e, se já processada, só confirma;
3. chama o mesmo caso de uso da API e grava a mensagem na inbox **na mesma transação**;
4. faz o `COMMIT`;
5. só então faz o ack (apaga a mensagem da fila).

Se o processo morrer entre o commit e o ack, a mensagem reaparece depois do visibility timeout (30 s), outra réplica a recebe, encontra o registro na inbox e só confirma. Um único débito.

| Tipo de erro | Exemplo | Ação |
|---|---|---|
| Negócio | saldo insuficiente | grava `REJECTED`, ack |
| Transitório | banco fora do ar, lock timeout | sem ack; a mensagem volta |
| Permanente | JSON inválido | sem ack; após 5 entregas o SQS move para a DLQ |

A fila `wager-transactions.fifo` usa `MessageGroupId = walletId` para ordenar por wallet. Isso é otimização: a correção não depende da ordem do broker.

**Shutdown:** no `SIGTERM`, o consumer para de pedir mensagens, termina as que estão em andamento e encerra. O Compose dá 30 s (`stop_grace_period`). O desligamento gracioso da aplicação já foi verificado (`exit=0` com log `application shutdown complete`).

## 9. Transactional outbox

**Status:** planejado.

Eventos de integração são gravados na tabela `outbox_messages` na **mesma transação** da mudança financeira. Um worker publica depois do commit:

- busca pendentes com `FOR UPDATE SKIP LOCKED`, para vários publishers trabalharem em linhas diferentes sem esperar um pelo outro;
- publica no SQS e marca `published_at`;
- em falha, incrementa `attempts` e agenda `next_attempt_at` com backoff exponencial.

Se o processo publicar e morrer antes de marcar `published_at`, o evento sai de novo. Cada evento leva um `eventId` fixo para o consumidor descartar repetidos.

| Evento | Quando |
|---|---|
| `WagerTransactionProcessed` | transação aplicada, inclusive `LOSS` |
| `WagerTransactionRejected` | rejeitada por regra de negócio |
| `WalletBalanceChanged` | somente quando o saldo muda |
| `WagerTransactionPendingReference` | referência ausente |

## 10. Status da transação e referências fora de ordem

**Status:** planejado.

![Status da transação](docs/diagrams/05-status-transacao.svg)

`PROCESSED`, `REJECTED` e `FAILED` são terminais. Tentar mudar um estado terminal é erro de programação (`InvalidTransactionStateError`), não caminho de negócio.

Um `REFUND` ou `ROLLBACK` cuja referência ainda não existe fica em `PENDING_REFERENCE`. Um worker agendado tenta de novo com backoff exponencial. Esgotado o limite, vira `REJECTED` com `REFERENCE_NOT_FOUND` e o evento correspondente é publicado.

**Em aberto:** o limite exato de tentativas e o TTL.

## 11. Tipos de erro e códigos HTTP

**Status:** proposta; fecha na implementação da API.

| Situação | HTTP | Na fila | O provedor pode reenviar? |
|---|---|---|---|
| Processada ou replay idêntico | `200` | ack | não precisa |
| Aguardando referência | `202` | ack | não; o sistema tenta sozinho |
| Payload inválido | `400` | DLQ | só depois de corrigir |
| Conflito de idempotência | `409` | ack | não com essa key |
| Regra de negócio | `422` | ack | não; o resultado é final |
| Falha transitória | `503` | sem ack | sim, com a mesma key |

`failureCode` iniciais (taxonomia completa vem com o domínio): `INSUFFICIENT_FUNDS`, `REVERSAL_WOULD_OVERDRAW` (estorno que deixaria saldo negativo, caso distinto de aposta sem saldo), `REFERENCE_NOT_FOUND`, `REFERENCE_MISMATCH`, `ALREADY_REVERSED`, `AMOUNT_MISMATCH`, `CURRENCY_MISMATCH`.

## 12. Garantias no schema

**Status:** planejado (migrations).

| Garantia | Como o banco aplica |
|---|---|
| Saldo nunca negativo | `CHECK (balance >= 0)` |
| Uma wallet por jogador e moeda | `UNIQUE (player_id, currency)` |
| Operação não entra duas vezes | `UNIQUE (provider_id, external_transaction_id)` e `UNIQUE (idempotency_key)` |
| No máximo um lançamento por transação e wallet | `UNIQUE (transaction_id, wallet_id)` |
| Aritmética do lançamento | `CHECK` de `balance_after = balance_before ± amount` |
| Ledger imutável | trigger que recusa `UPDATE` e `DELETE` |
| Estorno uma vez só | `UNIQUE` parcial em (referência, tipo) para `REFUND` e `ROLLBACK` |
| Mensagem processada uma vez | chave primária `(consumer_name, message_id)` na inbox |
| Dinheiro exato | `numeric(20,2)`, nunca float |

Migrations versionadas e reversíveis (`up` e `down`) pelo MikroORM, aplicadas pelo container `migrate` antes das réplicas subirem.

## 13. Execução local (Docker)

**Status:** implementado e testado.

| Ordem | Serviço | Função |
|---|---|---|
| 1 | `postgres` | banco; espera ficar saudável |
| 1 | `localstack` | simula o SQS |
| 2 | `migrate` | aplica migrations e termina; evita réplicas migrando juntas |
| 2 | `sqs-init` | cria a fila FIFO e a DLQ (redrive após 5 entregas) e termina |
| 3 | `app` ×3 | réplicas com API, consumer e workers |
| 4 | `nginx` | porta 3000; distribui o HTTP entre as réplicas |

**Por que 3 réplicas:** o desafio exige correção com três ou mais instâncias. Com uma só, locks e caches em memória parecem funcionar; com três, quebram, o que força as garantias para o banco. Com três também dá para derrubar uma e ainda ter duas disputando. O número muda com `docker compose up -d --scale app=N`.

**Health checks:** `/health/live` só confirma que o processo responde; `/health/ready` confere PostgreSQL e SQS e responde `503` quando um deles cai.

Verificado até aqui:

| Cenário | Resultado |
|---|---|
| Subida completa | 3 réplicas saudáveis |
| Balanceamento | requisições alternam entre as réplicas |
| PostgreSQL parado | `/health/ready` = 503; `/health/live` = 200 |
| PostgreSQL de volta | readiness volta a 200 sozinho |
| `SIGTERM` | `exit=0`, hooks de shutdown executados |
| `--scale app=5` | 5 réplicas saudáveis, tráfego dividido igualmente |

## 14. Autenticação

**Status:** em aberto. Proposta: não implementar e deixar o ponto de extensão.

Autenticação não pontua no desafio. A proposta é um `AuthGuard` no-op e uma porta `ProviderIdentityPort`, com este desenho para uma implementação real:

- Keycloak como Identity Provider, um *client* por provedor de jogo, fluxo *client credentials*;
- o provedor envia `Authorization: Bearer <token>`;
- o guard valida o token e confere que o `providerId` do corpo é o mesmo do token, para um provedor não enviar operações em nome de outro;
- health checks ficam abertos; mensagens da fila são canal interno confiável, mas o `providerId` delas passa pelas mesmas validações de domínio.

## 15. Limitações conhecidas

- O nginx resolve as réplicas pelo DNS do Docker; é um balanceador para ambiente local, não para produção.
- A imagem do LocalStack está fixada em 4.0 (ver seção 3).
- O ambiente local não tem autenticação: qualquer cliente que alcance `localhost:3000` consegue chamar a API.
