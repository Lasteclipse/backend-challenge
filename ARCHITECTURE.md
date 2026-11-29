# Arquitetura

Este documento registra as decisões técnicas do processador de apostas, os trade-offs de cada uma, as provas (testes) de cada garantia e as limitações conhecidas.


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
11. [API HTTP, erros e códigos](#11-api-http-erros-e-códigos)
12. [Garantias no schema](#12-garantias-no-schema)
13. [Execução local (Docker)](#13-execução-local-docker)
14. [Observabilidade](#14-observabilidade)
15. [Autenticação](#15-autenticação)
16. [Revisão de brechas](#16-revisão-de-brechas)
17. [Limitações conhecidas](#17-limitações-conhecidas)

---

## 1. Visão geral

**Status:** implementado.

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

**Mapeamento no MikroORM** (implementado): `EntitySchema` em `src/infrastructure/persistence/schemas.ts`, com registros planos e sem decorators, então o domínio não conhece o ORM. Os repositórios (`pg-repositories.ts`) convertem registro ⇄ domínio em `mappers.ts`, sempre lendo com `rehydrate`. A aplicação depende só das interfaces em `src/application/ports/repositories.ts`.

**Estratégia transacional:** cada caso de uso roda em `em.transactional()`; a wallet é lida com `LockMode.PESSIMISTIC_WRITE` (`SELECT … FOR UPDATE`). As escritas são comandos explícitos (`em.insert`, `em.nativeUpdate`) em vez do change tracking do Unit of Work, por três motivos:

- cada escrita financeira fica visível e condicionada: o saldo só grava `WHERE version = <lida>` e o status só muda `WHERE status IN ('PENDING', 'PENDING_REFERENCE')`, uma segunda barreira além do lock;
- a ordem dos INSERTs segue a ordem das chamadas, que respeita as FKs (wallet → transação → lançamento);
- linhas append-only (transações, ledger) não precisam de tracking de mudança.

**Mapeamento do `Money`:** valor em `numeric(20,2)` e moeda em `char(3)`, em colunas separadas. O driver do PostgreSQL devolve `numeric` como string (`"975.00"`), que vai direto para `Money.from`; o domínio nunca vê `number`. O limite de 18 dígitos inteiros do `Money` acompanha essa coluna.

## 4. Camadas

**Status:** implementado.

| Camada | Responsabilidade | Exemplos |
|---|---|---|
| Entradas | validar formato e traduzir resultado em resposta | controller HTTP, consumer SQS, health |
| Aplicação | abrir transação, travar, chamar o domínio, persistir, enfileirar eventos | `ProcessWagerTransaction`, `CreateWallet`, `ReconcileWallet` |
| **Domínio** | regras de negócio, TypeScript puro | `Money`, `Wallet`, `WagerTransaction`, `WalletLedgerEntry` |
| Infraestrutura | implementar as portas: banco, fila, logs | repositórios MikroORM, cliente SQS, outbox publisher |

O domínio não importa NestJS, MikroORM nem AWS. A aplicação depende de portas (interfaces) que a infraestrutura implementa. HTTP e fila chamam **o mesmo** caso de uso.

| Pasta | Conteúdo |
|---|---|
| `src/domain` | regras de negócio puras |
| `src/application/ports` | interfaces: repositórios, `UnitOfWork`, `Clock` |
| `src/application/use-cases` | `CreateWallet`, `ProcessWagerTransaction`, `ResolvePendingTransaction` |
| `src/application/errors.ts` | erros com `code` estável: `WALLET_NOT_FOUND`, `WALLET_ALREADY_EXISTS`, `IDEMPOTENCY_CONFLICT`, `TRANSIENT_FAILURE` |
| `src/infrastructure/persistence` | MikroORM: schemas, mappers, repositórios, `PgUnitOfWork`, migrations |
| `src/interfaces/http` | controllers Nest, leitura do corpo, filtro de erros, guard de autenticação |

**`UnitOfWork`** (`PgUnitOfWork`): roda o trabalho em `em.transactional()` com um EntityManager novo, aplica três limites com `SET LOCAL` e traduz erros do driver para a aplicação:

| Limite | Padrão | Protege contra |
|---|---|---|
| `lock_timeout` | 5 s | esperar para sempre pelo lock de uma wallet |
| `statement_timeout` | 10 s | uma instrução segurar a wallet indefinidamente |
| `idle_in_transaction_session_timeout` | 30 s | processo travado (vivo, mas parado) com a transação aberta e a wallet presa |

Se o processo **morrer**, o PostgreSQL desfaz a transação quando a conexão cai e solta o lock (testado com `SIGKILL`, seção 6.1). Timeout de lock (`55P03`), deadlock (`40P01`), falha de serialização (`40001`) e banco indisponível viram `TransientInfrastructureError`: nada foi gravado e reenviar é seguro.

## 5. Modelo de domínio

**Status:** implementado e testado. `InboxMessage`, `OutboxMessage` e os eventos de integração ficam em `src/domain/messaging` (seções 8 e 9).

| Arquivo | Conteúdo |
|---|---|
| `src/domain/shared/money.ts` | `Money` |
| `src/domain/shared/domain-error.ts` | erros de domínio com `code` estável |
| `src/domain/shared/id.ts` | gerador de UUIDv7 |
| `src/domain/wallet/wallet.ts` | `Wallet` (aggregate root) |
| `src/domain/wallet/wallet-ledger-entry.ts` | `WalletLedgerEntry`, `LedgerDirection` |
| `src/domain/wagering/wager-transaction.ts` | `WagerTransaction`, tipos e status |
| `src/domain/wagering/wager-processor.ts` | regras de BET, WIN, LOSS, REFUND e ROLLBACK |
| `src/domain/wagering/failure-code.ts` | taxonomia de `FailureCode` |
| `src/domain/wagering/payload-hash.ts` | JSON canônico e `payloadHash` |
| `src/domain/wagering/idempotency.ts` | decisão nova / replay / conflito |

### 5.1 Money

Implementado em `src/domain/shared/money.ts`, testes em `test/unit/domain/shared/money.test.ts`.

**Representação interna: centavos em `bigint`.** Com a escala fixa de 2 casas, toda a aritmética do sistema é soma e subtração de inteiros. `bigint` é exato, não passa por `number` em nenhum momento e dispensa biblioteca decimal. Uma biblioteca como `decimal.js` só valeria a pena se houvesse divisão, multiplicação por taxa ou mudança de escala, e nada disso está no escopo.

**Contrato de entrada estrito.** `Money.from` aceita apenas strings no formato `^(0|[1-9]\d{0,17})\.\d{2}$`:

| Entrada | Resultado | Motivo |
|---|---|---|
| `"25.00"`, `"0.50"` | aceita | formato do contrato |
| `"25"`, `"25.5"` | rejeita | escala fixa de 2 casas: o provedor precisa mandar exatamente 2 |
| `"10.123"`, `"10.125"` | rejeita | nada é arredondado; arredondar dinheiro silenciosamente esconde erro do provedor |
| `"-25.00"`, `"+25.00"` | rejeita | valores de entrada não podem ser negativos |
| `"1e5"`, `"NaN"`, `"Infinity"`, `""` | rejeita | exigência do desafio |
| `"025.00"`, `"25,00"`, `"1,000.00"`, `" 25.00 "` | rejeita | uma única forma canônica por valor |
| `25` (number) | rejeita | dinheiro nunca chega como `number` |
| mais de 18 dígitos inteiros | rejeita | não cabe em `numeric(20,2)` |

**Moeda:** três letras maiúsculas (ISO-4217). `add`, `subtract` e `isLessThan` entre moedas diferentes lançam `CurrencyMismatchError` (código `CURRENCY_MISMATCH`). `equals` entre moedas diferentes devolve `false` em vez de lançar: dois valores em moedas diferentes simplesmente não são iguais.

**Valores negativos internos.** `subtract` e `negate` podem produzir negativos (necessários para calcular a direção de um `ROLLBACK`, por exemplo). Eles serializam com sinal (`"-60.00"`). A regra de saldo não negativo fica na `Wallet` e no `CHECK` do banco, não no `Money`.

**Erros de domínio:** todos estendem `DomainError` e carregam um `code` estável (`INVALID_MONEY`, `INVALID_CURRENCY`, `CURRENCY_MISMATCH`), que as camadas de fora traduzem em HTTP ou ação na fila.

### 5.2 Demais classes

Todas as classes têm construtor privado e factories estáticas:

- `create` / `open` / `from`: algo novo nascendo; valida todas as regras.
- `rehydrate`: reconstrução a partir do banco; **não revalida** transições, só remonta o estado já persistido. A validação acontece nas mudanças (`debit`, `credit`, `markProcessed`), não no carregamento.

| Classe | Papel |
|---|---|
| `Wallet` | saldo privado, só muda por `debit` e `credit`, que devolvem o lançamento do ledger; saldo nunca negativo; `version` começa em 1 e sobe a cada mudança |
| `WagerTransaction` | operação do provedor com status; terminais não mudam; REFUND e ROLLBACK exigem referência |
| `WalletLedgerEntry` | lançamento sem nenhum método de mudança; a factory confere `antes ± valor = depois`; guarda a `walletVersion` que produziu (seção 12) |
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

A referência é resolvida por `(providerId, referenceExternalTransactionId)` e precisa ter o mesmo provider, player, wallet, moeda e rodada; para `REFUND` e `ROLLBACK`, também o mesmo valor.

### 5.3 Onde ficam as regras: `applyWagerTransaction`

As regras de negócio por tipo de operação ficam numa função de domínio pura, `applyWagerTransaction`, usada tanto pela API quanto pela fila. Ela recebe a transação, a wallet já travada, a referência (se encontrada) e se a referência já foi revertida. Ela muda o status da transação e, quando é o caso, o saldo da wallet. A busca da referência e a checagem "já revertida" ficam no caso de uso, porque dependem do banco.

Ordem fixa das verificações, cada uma com seu código:

| # | Verificação | Se falhar |
|---|---|---|
| 1 | transação ainda não terminal; wallet é a da transação | erro de programação (nunca reaplica uma transação processada) |
| 2 | `playerId` é o dono da wallet | `WALLET_MISMATCH` |
| 3 | moeda da operação = moeda da wallet | `CURRENCY_MISMATCH` |
| 4 | referência existe e já terminou | se ausente ou ainda `PENDING`: `PENDING_REFERENCE` (aguarda) |
| 5 | referência foi `PROCESSED` | `REFERENCE_NOT_PROCESSED` |
| 6 | tipo de referência permitido | `REFERENCE_KIND_NOT_ALLOWED` |
| 7 | mesmo provider, jogador, wallet, rodada e moeda | `REFERENCE_MISMATCH` |
| 8 | REFUND/ROLLBACK: mesmo valor | `AMOUNT_MISMATCH` |
| 9 | REFUND/ROLLBACK: referência ainda não revertida | `ALREADY_REVERSED` |
| 10 | débito cabe no saldo | BET: `INSUFFICIENT_FUNDS`; reversão: `REVERSAL_WOULD_OVERDRAW` |

Rejeição nunca toca o saldo nem gera lançamento.

### 5.4 Interpretações adotadas

O enunciado pede que interpretações adicionais sejam documentadas:

- **Uma BET é revertida no máximo uma vez, por qualquer tipo.** A regra 4 do enunciado fala em "pelo mesmo tipo de operação", o que permitiria um `REFUND` e um `ROLLBACK` sobre a mesma BET e creditaria o valor duas vezes. Como isso viola a invariante de não duplicar créditos, adotamos a leitura mais estrita: um `REFUND` ou um `ROLLBACK` já esgota a reversão daquela referência. Um `ROLLBACK` de um `REFUND` continua permitido, porque reverte outra transação.
- **`WIN` pode ter valor diferente da `BET`** que referencia: é o prêmio. A igualdade de valor vale só para `REFUND` e `ROLLBACK`.
- **`LOSS` aceita valor zero** e também o valor da aposta. Ele nunca move saldo, então o valor é informativo. As demais operações exigem valor positivo.
- **`WIN` e `LOSS` aceitam referência opcional** à `BET` da rodada. Se informada e ainda ausente, também entram em `PENDING_REFERENCE`. `BET` não aceita referência.
- **Referência que existe mas ainda está `PENDING` ou `PENDING_REFERENCE`** faz a transação aguardar, em vez de rejeitar: a referência ainda pode ser processada.
- **`OPENING`** é criado só pela factory `WagerTransaction.opening`, com provider `internal`; `create` recusa esse tipo, então ele não entra pela API nem pela fila.
- **`WIN` ou `LOSS` de uma aposta já estornada** (REFUND ou ROLLBACK processado) é rejeitado com `REFERENCE_REVERSED`: a rodada foi cancelada, e creditar um prêmio sobre ela seria dinheiro indevido. O caminho inverso (estornar uma aposta que já teve WIN) continua permitido, porque é o fluxo normal de cancelamento de rodada: o provedor faz ROLLBACK do WIN e da BET.
- **Wallet sem saldo inicial** não gera transação `OPENING` nem lançamento.

## 6. Concorrência

**Status:** implementado e testado com paralelismo real (seção 6.1).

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
- nenhuma chamada externa com o lock aberto; a publicação de eventos vai para a outbox;
- gravação do saldo condicionada à version lida (`WHERE version = ?`): uma segunda barreira, independente do lock.

### 6.1 Provas

`test/integration/application/concurrency.test.ts` e `multi-process.test.ts`, contra PostgreSQL real, com as chamadas disparadas ao mesmo tempo (`Promise.all`, cada uma na sua conexão e transação):

| Cenário | Resultado verificado |
|---|---|
| Mesma aposta enviada 50 vezes em paralelo | 1 decisão + 49 replays com o mesmo `transactionId`; 1 débito |
| Saldo 100.00, duas apostas de 80.00 simultâneas (repetido 10 vezes) | sempre 1 `PROCESSED` + 1 `REJECTED` (`INSUFFICIENT_FUNDS`); saldo 20.00; 1 débito |
| Hot wallet: 100 apostas de 1.00 em paralelo, saldo 50.00 | exatamente 50 processadas, 50 rejeitadas, saldo 0.00 |
| 15 wallets com 12 operações cada, tudo misturado e simultâneo | todas corretas; wallets diferentes não se bloqueiam |
| 20 pares REFUND + BET chegando juntos em ordem aleatória | todos resolvidos; saldo volta ao inicial |
| **3 processos Bun independentes** (pools e ORMs separados) na mesma wallet: 100 apostas distintas de 1.00, saldo 50.00, 10 delas enviadas pelos 3 processos | 50 processadas, 50 rejeitadas, 20 replays, saldo 0.00, version 51 |

| Processo morto com `SIGKILL` no meio da transação (já tinha debitado e gravado, sem COMMIT) | nada do processo morto fica no banco; o lock é solto e a operação que esperava segue |
| Reinício: nova instância do ORM sobre o mesmo banco | replay continua funcionando (idempotência persistente) e todas as wallets batem com o ledger |
| Mesma key enviada ao mesmo tempo para 2 wallets diferentes | uma decide; as da outra wallet recebem `IDEMPOTENCY_CONFLICT`; um único débito no total |

Todo teste termina conferindo a invariante final: **saldo da wallet == saldo reconstruído pelo ledger**, e version == número de lançamentos.

**Estabilidade:** as suítes de concorrência rodaram 5 vezes seguidas sem nenhuma falha.

**Teste de propriedade** (`test/unit/domain/wagering/wager-processor.test.ts`): 25 sementes × 200 operações aleatórias (apostas, prêmios, estornos com valor certo ou errado, referências inexistentes, reversões repetidas), conferindo depois de **cada** passo que o saldo nunca é negativo, bate com o ledger, a version acompanha os lançamentos, rejeições não mexem no saldo e nenhuma referência é revertida duas vezes. O gerador é determinístico: uma falha é reproduzida pela semente.

**Contraprova.** Com o `FOR UPDATE` desligado de propósito, 4 dos 5 testes de concorrência falham. Mesmo assim, nenhum saldo foi corrompido: a escrita condicionada à version recusou as gravações concorrentes, que viraram `TRANSIENT_FAILURE` (`CONCURRENT_UPDATE`). O lock garante que as operações passem; a version garante que, se algo escapar do lock, o dinheiro não fica errado.

## 7. Idempotência

**Status:** implementado e testado.

Fluxo em `ProcessWagerTransactionUseCase`, numa transação SQL:

1. valida o formato e calcula o `payloadHash` **antes** de abrir transação: payload inválido nunca toca o banco;
2. trava a wallet (`FOR UPDATE`);
3. **só depois do lock** procura a transação pela `Idempotency-Key` (e por provider + id externo). Como requisições da mesma wallet passam uma por vez, a repetida sempre enxerga a original já gravada;
4. mesma key e mesmo hash → replay com o resultado original; hash diferente, ou mesmo id externo com outra key → `IDEMPOTENCY_CONFLICT`;
5. se a mesma key chegar ao mesmo tempo para wallets **diferentes** (o lock por wallet não serializa esse caso), a `UNIQUE` do banco recusa a segunda, e o caso de uso relê e devolve replay ou conflito.

**Replay devolve o saldo daquele momento.** A coluna `observed_balance` (segunda migration) guarda o saldo da wallet quando a transação foi decidida, inclusive para rejeições e LOSS, que não geram lançamento. Uma aposta rejeitada por falta de saldo continua rejeitada no replay, mesmo que o jogador tenha recebido saldo depois.

A garantia é a constraint `UNIQUE (provider_id, idempotency_key)` no banco, não cache em memória.

**A key é única por provedor**, não globalmente (quarta migration). Com a unicidade global, um provedor que usasse a mesma key de outro recebia 409 com o id da transação do outro no corpo (vazamento entre provedores) e podia "ocupar" keys alheias. Cada provedor tem seu próprio espaço de keys; o payloadHash inclui o `providerId`, então nem um replay cruzado é possível.

**Replay de uma transação que estava pendente** devolve o estado **atual** dela. Se o REFUND chegou antes da BET (202 `PENDING_REFERENCE`) e depois foi resolvido, reenviar o mesmo REFUND devolve `PROCESSED` com o saldo observado na resolução. É a mesma operação; a resposta mais útil para o provedor é a decisão final, e não repetir o 202 de quando ela ainda esperava.

![Idempotência com constraint UNIQUE](docs/diagrams/04-idempotencia.svg)

- A mesma requisição enviada 50 vezes em paralelo: só uma entra; as outras leem a transação vencedora e devolvem a mesma resposta com `idempotentReplay: true`, incluindo o saldo observado naquele momento.
- Mesma key com conteúdo diferente: `409`, não replay.

**`payloadHash`**: SHA-256, em hexadecimal, de um JSON canônico (chaves em ordem alfabética, sem espaços) com os campos de negócio: `providerId`, `externalTransactionId`, `playerId`, `walletId`, `roundId`, `gameId`, `kind`, `money` e, quando existir, `referenceExternalTransactionId`. O header `Idempotency-Key` e metadados de transporte ficam de fora.

## 8. Mensageria: inbox, ack e DLQ

**Status:** implementado e testado contra LocalStack real (`test/integration/messaging/consumer.test.ts`).

Peças: `ConsumeWagerMessageUseCase` (aplicação: decide ack, DLQ ou retry) e `SqsWagerConsumer` (infraestrutura: long polling, ack, visibilidade, DLQ). O consumer reusa **o mesmo** `ProcessWagerTransactionUseCase` da API, com o método `executeWithin`, que roda dentro da transação aberta pelo consumer para a inbox entrar nela.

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

Detalhes da classificação:

- **Permanente** (JSON inválido, tipo desconhecido, `OPENING` vindo de fora, payload inválido, wallet inexistente): a mensagem é copiada para a DLQ **na hora**, com os atributos `failureCode` e `failureReason`, e apagada da fila principal. Esperar 5 entregas para algo que nunca vai dar certo só atrasaria a investigação.
- **Transitório:** sem ack. A visibilidade é estendida com backoff (`2 s × 2^(entregas−1)`, teto de 5 min). Depois de `maxReceiveCount` (5) entregas, a **redrive policy** da própria fila move para a DLQ.
- **Erro desconhecido:** tratado como transitório; o limite de entregas garante que não fica em loop.
- **Última entrega ainda falhando por infraestrutura → `FAILED`.** Na entrega de número `maxReceiveCount`, antes de desistir, o consumer grava a operação como `FAILED` (`PERMANENT_INFRASTRUCTURE_ERROR`), registra a mensagem na inbox, copia para a DLQ com o motivo e dá ack. É o status "erro permanente de infraestrutura (terminal, auditável)" do enunciado: a falha fica registrada no banco, e não só na DLQ, e um reenvio do provedor recebe a decisão final (422 `FAILED`), sem nova tentativa. Saldo, ledger e outbox não são tocados. Se nem esse registro for possível (banco ainda fora), a mensagem segue para a DLQ pela redrive policy.
- **Conflito de idempotência:** ack. O resultado é final, e reenviar daria o mesmo conflito.

Inbox: `INSERT … ON CONFLICT DO NOTHING` em `(consumer_name, message_id)`, como **primeiro** passo da transação. Se duas réplicas recebem a mesma mensagem ao mesmo tempo, o INSERT da segunda espera o COMMIT da primeira e então não insere nada: a segunda dá ack como duplicata.

**`messageId` reaproveitado com outro conteúdo não é duplicata.** A inbox guarda o hash do conteúdo de negócio da mensagem (tipo + `idempotencyKey` + `payloadHash` da operação). Uma reentrega do SQS traz o mesmo corpo; um reenvio do produtor com outro `occurredAt` ou outra formatação de JSON tem o mesmo hash e continua sendo duplicata. Mas o mesmo `messageId` com **outra operação** é erro do produtor: em vez de ser descartada em silêncio como duplicata (a operação nova nunca aconteceria, e ninguém saberia), a mensagem vai para a DLQ com `INBOX_PAYLOAD_CONFLICT`, sem gravar nada.

**Shutdown:** no `SIGTERM`, `MessagingRuntime.beforeApplicationShutdown` roda antes de fechar o banco. O consumer interrompe o long polling, devolve imediatamente (visibilidade 0) as mensagens recebidas e ainda não iniciadas, termina a que está em andamento (até 25 s) e só então a aplicação fecha. O Compose dá 30 s (`stop_grace_period`).

Provas (LocalStack + PostgreSQL reais):

| Cenário | Resultado |
|---|---|
| Mensagem processada | transação, inbox e 2 eventos na outbox gravados juntos; ack depois |
| Mesma mensagem entregue 3 vezes | 1 processada, 2 duplicatas, 1 débito |
| Worker morto depois do commit e antes do ack | reentrega detectada pela inbox; 1 débito |
| Falha transitória 2 vezes | processada na 3ª entrega, sem DLQ |
| Falha transitória que nunca passa (`maxReceiveCount` 2) | o SQS move para a DLQ; nada gravado |
| JSON inválido, `OPENING`, wallet inexistente, `idempotencyKey` que não é string | DLQ direto, com `failureCode`; nada gravado |
| Mesmo `messageId` com outra operação | DLQ com `INBOX_PAYLOAD_CONFLICT`; a operação nova não é aplicada |
| Mesmo `messageId`, mesmo conteúdo, outro `occurredAt` e outra formatação | duplicata; 1 débito |
| Aposta sem saldo | `REJECTED` e ack; DLQ vazia |
| Falha no último passo (gravação da outbox) | transação, saldo, ledger e inbox desfeitos juntos; a reentrega grava tudo |
| `stop()` com mensagem em andamento e outras no lote | a em andamento termina; as outras voltam e outra instância processa |

Na stack real (3 réplicas): a mesma mensagem enviada 4 vezes → 1 `processed` + 3 `duplicate`, saldo correto, eventos publicados. Um `docker stop` numa réplica registra `draining background workers` → `sqs consumer stopped (drained: true)` → `application shutdown complete`.

## 9. Transactional outbox

**Status:** implementado e testado contra LocalStack real (`test/integration/messaging/outbox.test.ts`).

Os eventos são classes (`src/domain/messaging/wagering-events.ts`) que estendem o envelope abstrato `IntegrationEvent`, com `eventType` e `version` declarados no tipo. `data` carrega só JSON estável (`MoneyProps`, ids). Os eventos são gravados em `recordStatusEvents`, chamado na mesma transação que muda status, saldo e ledger. A abertura de wallet também gera eventos, porque é uma mudança de saldo.

Destino: fila `wager-events.fifo`, criada pelo `sqs-init`, com `MessageGroupId = aggregateId` e `MessageDeduplicationId = eventId`.

**Envio em lote:** cada rodada do publisher reserva até 100 linhas e envia com `SendMessageBatch` (10 por chamada), tratando a falha parcial entrada por entrada: só as recusadas são reagendadas. As publicadas são marcadas com um único `UPDATE`. A primeira versão enviava um evento por chamada, e o teste de carga mostrou o lag chegando a 23 s; com o lote, ficou abaixo de 1 s ([docs/LOAD_TEST.md](docs/LOAD_TEST.md)).

**Ordem:** dentro de um publisher, os lotes saem na ordem de `occurred_at`. Entre réplicas, eventos do mesmo agregado podem sair fora de ordem, porque cada publisher pega linhas diferentes. Quem consome ordena `WalletBalanceChanged` pela `walletVersion`, que é estritamente crescente por carteira.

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

Provas:

| Cenário | Resultado |
|---|---|
| BET | `WagerTransactionProcessed` + `WalletBalanceChanged` (com saldo antes/depois e `walletVersion`); publicados e marcados |
| LOSS / rejeição | só `Processed` / só `Rejected`: sem `WalletBalanceChanged`, porque o saldo não mudou |
| Dois publishers ao mesmo tempo sobre 60 eventos | cada evento enviado exatamente uma vez (contado por `SendMessage`, já que o FIFO esconderia duplicatas); os dois trabalharam |
| Commit confirmado, publisher "morre" depois do envio e antes de marcar | a linha continua pendente; outra instância republica com os **mesmos** eventIds |
| Falha no SQS | `attempts` = 1, `last_error` gravado, próxima tentativa agendada; antes do backoff vencer ninguém pega; depois publica |
| Outbox lag | `pendingStats`: pendentes e idade da mais antiga (base da métrica) |

## 10. Status da transação e referências fora de ordem

**Status:** implementado e testado.

**Resolução imediata.** Quando uma transação é decidida, o caso de uso procura, na mesma transação SQL, as operações da mesma wallet em `PENDING_REFERENCE` que esperavam por ela e as resolve na hora. Na prática, um ROLLBACK que chegou antes da BET é aplicado assim que a BET chega, sem esperar o worker.

**Worker** (`PendingReferenceWorker` + `ResolvePendingTransactionUseCase`): a cada rodada, reserva as pendências vencidas com `FOR UPDATE SKIP LOCKED`, empurrando o próximo horário para um *lease* de 30 s. Assim, duas réplicas não pegam a mesma pendência, e se o worker morrer, ela volta a vencer e outra assume. Para cada uma: trava a wallet, relê a transação depois do lock e tenta de novo.

**Limite (decisão):** backoff exponencial de 2 s, 4 s, 8 s ... (teto de 5 min) e **8 tentativas, cerca de 8,5 minutos** (`src/application/reference-retry-policy.ts`). Provedores mandam REFUND/ROLLBACK fora de ordem por segundos ou poucos minutos; passado disso, a referência provavelmente não existe, e o provedor precisa saber. Esgotado o limite: `REJECTED` com `REFERENCE_NOT_FOUND` (ou `REFERENCE_NOT_PROCESSED`, se a referência existe mas também ficou presa) e o evento `WagerTransactionRejected` publicado. Colunas `reference_attempts` e `next_reference_attempt_at` (terceira migration), com índice parcial nas pendentes.

Provas (`test/integration/messaging/pending-reference-worker.test.ts`): referência que nunca chega é rejeitada no limite com o evento correspondente; referência que chega antes é aplicada; dois workers concorrentes reservam conjuntos disjuntos.

![Status da transação](docs/diagrams/05-status-transacao.svg)

Transições válidas:

| De | Para |
|---|---|
| `PENDING` | `PENDING_REFERENCE`, `PROCESSED`, `REJECTED`, `FAILED` |
| `PENDING_REFERENCE` | `PROCESSED`, `REJECTED`, `FAILED` |
| `PROCESSED`, `REJECTED`, `FAILED` | nenhuma (terminais) |

Tentar sair de um estado terminal é erro de programação (`InvalidTransactionStateError`), não caminho de negócio. Uma nova tentativa sobre uma transação que já está em `PENDING_REFERENCE` e continua sem referência não muda o status.

Um `REFUND` ou `ROLLBACK` cuja referência ainda não existe fica em `PENDING_REFERENCE`. Um worker agendado tenta de novo com backoff exponencial. Esgotado o limite, vira `REJECTED` com `REFERENCE_NOT_FOUND` e o evento correspondente é publicado.


## 11. API HTTP, erros e códigos

**Status:** API implementada e testada de ponta a ponta (`test/integration/http/api.test.ts`: aplicação Nest real numa porta, PostgreSQL real).

| Endpoint | Sucesso | Observações |
|---|---|---|
| `POST /wallets` | 201 | wallet duplicada → 409 |
| `GET /wallets/:walletId` | 200 | id que não é UUID → 400; inexistente → 404 |
| `GET /wallets/:walletId/ledger?cursor=&limit=` | 200 | `limit` de 1 a 200 (padrão 50); cursor opaco (base64url da `walletVersion`, com prefixo de versão do formato); `nextCursor: null` na última página |
| `POST /wagering/transactions` | 200 / 202 / 422 | header `Idempotency-Key` obrigatório (400 sem ele); ver tabela abaixo |
| `GET /wagering/transactions/:transactionId` | 200 | 404 se não existir |
| `GET /providers/:providerId/wagering/transactions/:externalTransactionId` | 200 | 404 se não existir |
| `POST /wallets/:walletId/reconciliation` | 200 | divergência: `consistent: false`, log `warn` e nenhuma correção |
| `GET /health/live`, `GET /health/ready` | 200 / 503 | abertos, sem autenticação |

Todo erro sai no mesmo formato: `{ "error": { "code": "...", "message": "..." } }`, montado num único filtro (`src/interfaces/http/http-error.filter.ts`). Erro inesperado devolve `INTERNAL_ERROR` genérico e não vaza a mensagem interna, que pode conter dado financeiro.

**Respostas do próprio nginx seguem o mesmo contrato.** Quando a requisição não chega a nenhuma réplica, quem responde é o nginx, e por padrão ele devolve uma página HTML. Isso quebrava o contrato justamente na situação em que o provedor mais precisa decidir se reenvia. Em `docker/nginx.conf`:

- corpo acima de 1 MB → `413` com `{ "error": { "code": "PAYLOAD_TOO_LARGE" } }`, igual ao que a aplicação devolve acima do limite dela;
- nenhuma réplica respondeu (todas fora, reiniciando, ou timeout), ou seja, 502/504 → **`503` + `Retry-After`** com `TRANSIENT_FAILURE`/`UPSTREAM_UNAVAILABLE`. É falha transitória, e reenviar com a mesma key é seguro: se a operação chegou a ser gravada antes do timeout, o reenvio vira replay.

Verificado na stack: com as réplicas paradas, `/health/live` pelo nginx responde 503 JSON com `Retry-After: 1`. O nginx não repete `POST` em outra réplica (`proxy_next_upstream` só repete requisições idempotentes).

O corpo é lido em `request-parsing.ts`, que confere só a forma (tipos e presença). As regras de valor ficam no domínio e nos casos de uso, que valem igual para a fila. `amount` como número (`"amount": 25`) é recusado já na leitura.

**Reconciliação provada com divergência real:** o teste corrompe o saldo de uma wallet direto no banco, desligando os triggers da sessão (só um superusuário consegue). O endpoint responde `consistent: false` com a diferença exata, registra o aviso e o saldo continua divergente: nada é corrigido em silêncio.

| Situação | HTTP | Na fila | O provedor pode reenviar? |
|---|---|---|---|
| Processada ou replay idêntico | `200` | ack | não precisa |
| Aguardando referência | `202` | ack | não; o sistema tenta sozinho |
| Payload inválido | `400` | DLQ | só depois de corrigir |
| Conflito de idempotência | `409` | ack | não com essa key |
| Regra de negócio | `422` | ack | não; o resultado é final |
| Falha transitória | `503` + `Retry-After` | sem ack | sim, com a mesma key |
| Wallet ou transação inexistente | `404` | ack (sem wallet não há onde gravar) | não |

O replay devolve o **mesmo status HTTP** da resposta original: uma aposta rejeitada continua 422 no replay.

Taxonomia de `failureCode` (implementada em `src/domain/wagering/failure-code.ts`):

| Código | Quando | O provedor deve |
|---|---|---|
| `INSUFFICIENT_FUNDS` | BET maior que o saldo | informar o jogador |
| `REVERSAL_WOULD_OVERDRAW` | ROLLBACK de um crédito deixaria saldo negativo | tratar manualmente; situação operacional diferente de aposta sem saldo |
| `REFERENCE_NOT_FOUND` | a referência não apareceu dentro do limite de tentativas | conferir se enviou a operação original |
| `REFERENCE_NOT_PROCESSED` | a referência terminou `REJECTED` ou `FAILED` | desistir: não há o que reverter |
| `REFERENCE_MISMATCH` | referência de outro jogador, wallet, rodada ou moeda | corrigir o payload |
| `REFERENCE_KIND_NOT_ALLOWED` | ex.: REFUND de um WIN | corrigir o payload |
| `AMOUNT_MISMATCH` | valor da reversão diferente do original | corrigir o payload |
| `ALREADY_REVERSED` | a referência já foi revertida | desistir: já foi feito |
| `REFERENCE_REVERSED` | WIN/LOSS de uma aposta já estornada (rodada cancelada) | desistir: não há o que liquidar |
| `CURRENCY_MISMATCH` | moeda diferente da wallet | corrigir o payload |
| `WALLET_MISMATCH` | `playerId` não é dono da wallet | corrigir o payload |
| `BALANCE_LIMIT_EXCEEDED` | crédito levaria o saldo além de 999999999999999999.99 (limite de `numeric(20,2)`) | tratar manualmente |
| `PERMANENT_INFRASTRUCTURE_ERROR` | erro permanente (status `FAILED`) | investigar |

## 12. Garantias no schema

**Status:** implementado e testado (`src/infrastructure/persistence/migrations/Migration20261128000000_InitialSchema.ts`).

| Garantia | Como o banco aplica |
|---|---|
| Saldo nunca negativo | `CHECK (balance >= 0)` em `wallets` e nos saldos do ledger |
| Uma wallet por jogador e moeda | `UNIQUE (player_id, currency)` |
| Operação não entra duas vezes | `UNIQUE (provider_id, external_transaction_id)` e `UNIQUE (provider_id, idempotency_key)` |
| A aplicação não consegue contornar as garantias | papel `wager_app` sem `DELETE`, sem `TRUNCATE`, só `SELECT`/`INSERT` no ledger, sem DDL e sem poder desligar triggers (ver abaixo) |
| No máximo um lançamento por transação e wallet | `UNIQUE (transaction_id, wallet_id)` |
| Aritmética do lançamento | `CHECK (balance_after = balance_before ± amount)` |
| Lançamento na moeda da wallet | FK composta `(wallet_id, currency)` → `wallets (id, currency)` |
| Ledger imutável | triggers que recusam `UPDATE`, `DELETE` e `TRUNCATE` |
| Transação decidida não muda | trigger: linha `PROCESSED`/`REJECTED`/`FAILED` recusa qualquer `UPDATE`; campos de negócio (o que o provedor enviou e o hash) nunca mudam, nem pendentes; `DELETE` recusado |
| Wallet não troca de dono nem de moeda | trigger: `id`, `player_id`, `currency` e `created_at` fixos; `DELETE` recusado |
| **Toda mudança de saldo tem exatamente um lançamento, e vice-versa** | ver abaixo |
| Estorno uma vez só | `UNIQUE` parcial em `reference_transaction_id` para `REFUND` e `ROLLBACK` processados (seção 5.4) |
| Estado coerente da transação | `CHECK`: `failure_code` existe só em `REJECTED`/`FAILED`; `processed_at` só em `PROCESSED`; REFUND/ROLLBACK exigem referência; BET não aceita; valor positivo exceto LOSS |
| Mensagem processada uma vez | chave primária `(consumer_name, message_id)` na inbox |
| Dinheiro exato | `numeric(20,2)`, nunca float |

**Saldo e ledger ligados pela versão da wallet.** Cada lançamento grava a `wallet_version` que ele produziu (abertura = 1, depois 2, 3...), com `UNIQUE (wallet_id, wallet_version)`. Um *constraint trigger* `DEFERRABLE INITIALLY DEFERRED` na tabela `wallets` roda no `COMMIT` e recusa a transação inteira se:

- a wallet nasce com saldo positivo sem o lançamento de abertura (versão 1, de 0 até o saldo);
- o saldo muda sem a `version` subir exatamente 1;
- o saldo muda sem existir o lançamento daquela versão, com `balance_before` = saldo antigo e `balance_after` = saldo novo;
- a `version` muda sem o saldo mudar.

O trigger é deferred porque, dentro da transação, a wallet é atualizada antes do lançamento ser inserido: a verificação precisa esperar as duas escritas.

**Ledger de partidas dobradas** (opcional do enunciado, seção 6.4; migration `DoubleEntryJournal`). `wallet_ledger_entries` continua sendo o extrato de cada carteira. Cada lançamento ganha **duas postagens** em `journal_postings`: a perna da carteira (`wallet:<id>`, mesmo valor e sinal do lançamento) e a perna da casa, com sinal oposto. A casa usa `house:funding` na abertura de saldo e `house:wagering` nas apostas (recebe a BET; paga WIN, REFUND e ROLLBACK).

| Garantia | Como o banco aplica |
|---|---|
| Duas pernas, soma zero, perna da carteira = lançamento | *constraint trigger* deferred no `COMMIT`, disparado pelo lançamento e por cada postagem: ninguém pendura uma terceira perna depois |
| Uma perna por conta e lançamento | `UNIQUE (ledger_entry_id, account)` |
| Imutável | triggers recusam `UPDATE`, `DELETE` e `TRUNCATE`; o papel `wager_app` só tem `SELECT`/`INSERT` |
| Conta válida, valor nunca zero | `CHECK` no formato da conta e `amount <> 0` |

O domínio monta as pernas (`JournalEntry.forWalletMovement`, que confere a soma na factory), e o repositório grava lançamento e pernas juntos. A assinatura `ledger.insert(entry, counterAccount)` exige a contraparte, então o compilador aponta qualquer lugar que a esqueça.

**Duas provas globais** aparecem no `GET /ledger/trial-balance` (balancete) e no helper que todo teste de integração chama no fim: (1) a soma de todas as postagens de uma moeda é zero; (2) a conta das carteiras é igual à soma dos saldos guardados. As duas somas saem de **um único comando SQL**, num só snapshot, para um commit concorrente não gerar divergência falsa. A reconciliação por carteira ganhou o campo `doubleEntry`. A migration fez o backfill dos 122.037 lançamentos que já existiam na stack: 244.074 postagens, soma 0,00.

Achado ao testar: a conta da casa soma muitas carteiras, e esse total pode passar do limite de `numeric(20,2)` de uma conta individual (um teste cria carteiras perto do saldo máximo). Por isso o balancete soma em `numeric` sem limite, e o `Money` ganhou a factory `fromAggregate` para totais: exata, com sinal e sem o limite de dígitos da entrada de contrato.

**Paginação do ledger** usa a `wallet_version` como cursor: ela é única, nunca muda e segue a ordem exata dos lançamentos, então a página é estável mesmo com lançamentos novos chegando. A primeira versão usava o id (UUIDv7) e falhou no teste: dois lançamentos no mesmo milissegundo saíam fora de ordem.

Migrations versionadas e reversíveis (`up` e `down`) pelo MikroORM, aplicadas pelo container `migrate` antes das réplicas subirem:

| Migration | Conteúdo |
|---|---|
| `Migration20261128000000_InitialSchema` | tabelas, constraints, triggers do ledger e da wallet, inbox e outbox |
| `Migration20261128120000_ObservedBalance` | `observed_balance`: saldo devolvido no replay (seção 7) |
| `Migration20261129000000_ReferenceRetry` | `reference_attempts` e `next_reference_attempt_at` para o worker de pendências (seção 10) |
| `Migration20261129120000_ProviderScopedIdempotency` | key única por provedor (seção 7) |
| `Migration20261129130000_AppRole` | papel `wager_app` com privilégio mínimo |
| `Migration20261129140000_ImmutableRecords` | transação decidida e identidade da wallet imutáveis (triggers de guarda) |
| `Migration20261129150000_AppColumnPrivileges` | `UPDATE` do papel `wager_app` só nas colunas operacionais (sem reescrever eventos da outbox nem a inbox) |
| `Migration20261129160000_DoubleEntryJournal` | livro de partidas dobradas, com triggers e backfill dos lançamentos existentes |
| `Migration20261129170000_OutboxTraceContext` | `trace_parent` na outbox, para ligar a publicação ao trace de origem (seção 14) |

O schema evoluiu com migrations novas, nunca editando uma já commitada.

**Privilégio mínimo.** As migrations rodam com o dono das tabelas; as réplicas conectam como `wager_app`. Sem isso, a própria aplicação (ou quem a comprometesse) poderia contornar o schema: o dono ou superusuário pode desligar triggers com `session_replication_role`, dar `TRUNCATE`, `ALTER` ou `DROP`. O papel `wager_app` tem só `SELECT`/`INSERT`/`UPDATE` nas tabelas operacionais, **só `SELECT`/`INSERT` no ledger** (append-only também por permissão, não só por trigger) e **nenhum `DELETE`**. `test/integration/persistence/privileges.test.ts` conecta com esse papel e confirma que o fluxo normal funciona e que UPDATE/DELETE/TRUNCATE no ledger, DELETE de wallet, desligar triggers e alterar constraints são recusados pelo PostgreSQL.

**Testes de integração** (PostgreSQL real, banco descartável por arquivo de teste):

| Arquivo | O que prova |
|---|---|
| `test/integration/persistence/migrations.test.ts` | `up` cria tudo; `up` de novo não faz nada; `down` remove tudo; `up` de novo recria |
| `test/integration/persistence/constraints.test.ts` | cada garantia acima, tentando quebrá-la direto no SQL e conferindo que a constraint certa recusa |
| `test/integration/persistence/repositories.test.ts` | ida e volta registro ⇄ domínio, escrita condicionada, paginação, saldo reconstruído e o lock: a segunda transação espera a primeira e lê o saldo já atualizado; wallets diferentes não se bloqueiam |
| `test/integration/application/use-cases.test.ts` | criação de wallet (inclusive 10 simultâneas para o mesmo jogador), replay, conflito, validação, timeout de lock, referências fora de ordem, reversões |
| `test/integration/application/concurrency.test.ts` e `multi-process.test.ts` | cenários da seção 6.1 |
| `test/integration/application/failures.test.ts` | processo morto, reinício, brechas da seção 16, casos de borda de referência, corrida de key entre wallets |

## 13. Execução local (Docker)

**Status:** implementado e testado.

| Ordem | Serviço | Função |
|---|---|---|
| 1 | `postgres` | banco; espera ficar saudável |
| 1 | `localstack` | simula o SQS |
| 2 | `migrate` | aplica migrations e termina; evita réplicas migrando juntas |
| 2 | `sqs-init` | cria a fila FIFO, a DLQ (redrive após 5 entregas) e a fila de eventos `wager-events.fifo`, e termina |
| 3 | `app` ×3 | réplicas com API, consumer, publisher da outbox e worker de pendências (`WORKERS_ENABLED=true`) |
| 4 | `nginx` | porta 3000; distribui o HTTP entre as réplicas |

**Dois pools de conexão por réplica.** A API usa até 10 conexões; os workers (consumer, publisher da outbox e worker de pendências) usam um pool **próprio**, de até 4 (`WORKER_DB_POOL_SIZE`). Com um pool só, o teste de carga mostrou o publisher esperando conexão atrás das requisições HTTP: com 200 usuários, a outbox chegou a 10.298 eventos pendentes e 14,6 s de lag. Separados, o lag ficou abaixo de 1,5 s nas mesmas condições ([docs/LOAD_TEST.md](docs/LOAD_TEST.md), rodada 7). Cada pool aparece com seu `application_name` (`wagering-api`, `wagering-workers`) em `pg_stat_activity`, e o `e2e-check` confere isso na stack. Total por réplica: 14 conexões; com 3 réplicas, 42, bem abaixo das 100 do PostgreSQL padrão. No shutdown, o pool dos workers só fecha depois que os três param.

**Por que 3 réplicas:** o desafio exige correção com três ou mais instâncias. Com uma só, locks e caches em memória parecem funcionar; com três, quebram, o que força as garantias para o banco. Com três também dá para derrubar uma e ainda ter duas disputando. O número muda com `docker compose up -d --scale app=N`.

**Ferramentas sem instalar Bun:** o serviço `tools` (perfil `tools`, não sobe com o `up`) usa a imagem oficial do Bun com o código montado e `node_modules` num volume próprio:

```powershell
docker compose run --rm tools bun run test:unit
docker compose up -d postgres localstack
docker compose run --rm tools bun run test:integration
docker compose run --rm tools bun run typecheck
```

Os testes de integração criam um banco próprio por arquivo (`wager_test_*`) no PostgreSQL do compose, aplicam as migrations reais e apagam o banco no fim.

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

## 14. Observabilidade

**Status:** implementado e testado (`test/unit/infrastructure/observability.test.ts` e a seção "Observabilidade" de `test/integration/http/api.test.ts`).

### Logs

Uma linha JSON por evento (`src/infrastructure/observability/logger.ts`), com `level`, `time`, `instance` e `msg`. Os logs internos do Nest também saem nesse formato (`NestJsonLogger`).

| Evento | Campos de correlação |
|---|---|
| `wager request handled` (HTTP) | `correlationId`, `transactionId`, `walletId`, `providerId`, `kind`, `status`, `failureCode`, `idempotentReplay`, `durationMs` |
| `message processed` / `acknowledged` / `sent to dead-letter queue` (fila) | `messageId`, `correlationId`, `sqsMessageId`, `receiveCount`, `walletId`, `providerId`, `transactionId`, `status` |
| `pending reference retried` (worker) | `transactionId`, `attempt`, `status`, `failureCode` |
| `outbox publish failed` | `eventId`, `eventType`, `attempts` |

**Dados sensíveis:** valores, saldos, `playerId` e payloads nunca são logados. Os ids bastam para chegar a tudo pelo banco, com controle de acesso. Além da disciplina nos pontos de log, o logger **redige** os campos `amount`, `money`, `balance`, `playerId`, `payload` e `body` caso sejam passados por engano. O teste HTTP faz uma aposta de 37.45 e confere que nem o valor, nem o saldo resultante, nem o jogador aparecem em nenhuma linha. Erro inesperado devolve `INTERNAL_ERROR` genérico com o `correlationId`, para rastrear sem vazar detalhes.

**Correlação:** o `correlationId` vem do header `X-Correlation-Id` ou `X-Request-Id` (gerado pelo nginx), se tiver um formato seguro; senão é gerado. Ele volta no header de resposta e é gravado em todos os eventos da outbox daquela operação. Na fila, o `messageId` da mensagem faz esse papel.

### Métricas

`GET /metrics`, formato texto do Prometheus, num registro próprio e pequeno (`metrics-registry.ts`: contador, gauge e histograma), sem dependência externa.

| Pedido pelo desafio | Métrica |
|---|---|
| Transações por status | `wager_transactions_total{status, channel}` (channel = http, sqs, worker; replays não contam) |
| Duplicatas detectadas | `wager_idempotent_replays_total{channel}`, `sqs_inbox_duplicates_total`, `wager_idempotency_conflicts_total{channel}` |
| Retries | `sqs_transient_retries_total`, `outbox_publish_failures_total`, `reference_retries_total{result}` |
| Mensagens em DLQ | `sqs_dead_lettered_total{code}` (enviadas por esta instância) e `sqs_dead_letter_queue_messages` (profundidade atual da DLQ, lida do SQS na coleta) |
| Conflitos de lock | `wallet_lock_conflicts_total{reason}` (lock timeout, deadlock, version) e `wallet_lock_wait_seconds` (histograma da espera pelo `FOR UPDATE`) |
| Outbox lag | `outbox_lag_seconds` (idade do evento pendente mais antigo) e `outbox_pending_messages`, lidos do banco na coleta; `outbox_published_total` |
| Latência de processamento | `wager_processing_duration_seconds{channel}` |
| Extras | `reconciliation_divergences_total`, `http_requests_total{method, route, status}`, `http_request_duration_seconds` |

As rotas entram nas métricas pelo **padrão** (`/wallets/:walletId`), não pela URL, para ids não multiplicarem as séries. O status vem do evento `finish` da resposta, que já tem o status final mesmo quando o filtro de erro responde.

**Coleta que não trava e não mente.** Os gauges de fonte externa (outbox pendente e lag, lidos do banco; profundidade da DLQ, lida do SQS) são lidos na hora do scrape, com **1 s de limite cada** (a chamada ao SQS é cancelada junto). Se a fonte falha ou demora, **a série some** daquela coleta, em vez de repetir o último valor como se fosse atual, e a falha conta em `metrics_collector_failures_total{collector}`. O resto do `/metrics` sai normalmente. Antes, com o SQS parado, o `/metrics` inteiro ficava pendurado: o Prometheus perdia todas as métricas justamente durante a queda, e o alerta que disparava era o falso "réplica fora".

**Por instância:** contadores e histogramas ficam na memória de cada réplica. O Prometheus faz o scrape de cada instância e agrega com `sum()`. Gauges de fonte compartilhada (outbox, DLQ) mostram o mesmo valor em todas. O `/metrics` fica aberto como os health checks; em produção, restrito à rede interna.

### Health checks

`/health/live` só confirma que o processo responde; `/health/ready` confere PostgreSQL e SQS (503 quando um deles cai). Ver seção 13.

### Traces (OpenTelemetry + Jaeger)

Opcional do enunciado. A instrumentação é **manual**, com o SDK do OpenTelemetry (`src/infrastructure/observability/tracing.ts`), nos pontos que explicam para onde vai o tempo; a auto-instrumentação de módulos funciona mal no Bun. Os traces vão por OTLP/HTTP para o Jaeger ([localhost:16686](http://localhost:16686)).

| Span | Onde | Por quê |
|---|---|---|
| `POST /wagering/transactions` (SERVER) | middleware HTTP, envolvendo inclusive a validação do JWT | continua o `traceparent` do cliente e devolve `X-Trace-Id` |
| `db.transaction` (CLIENT) | `PgUnitOfWork.run` | inclui a espera por conexão do pool: o gargalo do teste de carga aparece aqui |
| `wallet.lock` | `SELECT … FOR UPDATE` da wallet | hot wallet vira uma barra comprida, com o `wallet.id` |
| `sqs.consume wager-transactions` (CONSUMER) | consumer | continua o trace do produtor, se a mensagem trouxer `traceparent` |
| `outbox.publish` (PRODUCER) | publisher | um por envio ao SQS, com **link** para cada requisição que gerou os eventos |
| `reference.retry` | worker de pendências | um span por retentativa |

**O contexto atravessa a outbox.** Ao gravar um evento, o repositório guarda o `traceparent` de quem o gerou (coluna `trace_parent`, migration `OutboxTraceContext`). O publisher liga o span de publicação a essa origem e propaga o `traceparent` como atributo da mensagem SQS. Assim, a requisição HTTP e a publicação do evento, segundos depois e talvez em outra réplica, aparecem relacionadas, e quem consome os eventos continua o mesmo trace. O domínio não sabe de tracing: o valor fica num `WeakMap` da infraestrutura.

**O cliente não decide o que é registrado:** o sampler padrão do OpenTelemetry respeita a flag `sampled` do `traceparent` recebido, e um cliente que mandasse `...-00` faria o serviço não registrar a própria requisição. O sampler é `AlwaysOn`: o serviço registra sempre, e um teste manda a flag 00 e confere que o trace existe.

**Sem ruído:** publisher e worker consultam o banco várias vezes por segundo em cada réplica. Esses polls rodam com o tracing suprimido, e um span só nasce quando há trabalho. Um teste prova que 5 polls vazios não geram nenhum span.

**Sem dados sensíveis:** como nos logs, nenhum valor, saldo ou `playerId` nos spans (o teste faz uma aposta de 37.45 e procura o valor e o saldo em todos os atributos). Cada linha de log ganhou o `traceId`, ligando log e trace.

**Desligado por padrão:** sem `OTEL_EXPORTER_OTLP_ENDPOINT`, a API do OpenTelemetry é no-op. No shutdown, os spans do buffer são enviados (*flush*), sem desligar o provider global. Esse detalhe saiu de um teste: desligar o provider ao fechar uma app derrubava o tracing do processo inteiro.

### Dashboard e alertas (Prometheus + Grafana)

- **Prometheus** ([localhost:9090](http://localhost:9090)) coleta o `/metrics` de **cada** réplica, descobertas pelo DNS do Docker (`dns_sd`); `--scale app=N` aparece sozinho.
- **Grafana** ([localhost:3001](http://localhost:3001)) sobe com os datasources (Prometheus e Jaeger) e o painel "Wagering Processor" provisionados (`docker/grafana`, gerado por `scripts/build-dashboard.ts`). São 12 painéis, na ordem das perguntas da operação: o dinheiro fecha? algo travou (DLQ, outbox lag, réplicas no ar)? está processando, e com que latência? há disputa por carteira? Depois, duplicatas, retentativas e status HTTP.
- **6 alertas** (`docker/prometheus/alerts.yml`), cada um com runbook: divergência de reconciliação (crítico, na hora), mensagens na DLQ por 1 min, outbox lag acima de 30 s por 2 min, conflitos de lock, mais de 1% de 5xx por 5 min e réplica fora.
- **Os alertas têm testes de unidade** (`alerts.test.yml`, rodados pelo `promtool`): séries fictícias, e o que deve disparar e quando. Por exemplo, a DLQ com mensagens não alerta aos 30 s, só depois de 1 min. Contraprova: subir o limite do outbox lag para 60 s faz o teste falhar.

## 15. Autenticação

**Status:** implementada e testada, com Keycloak como Identity Provider (opcional do enunciado, seção 2). Não há tabela de usuários nem senha na aplicação: quem emite e revoga credenciais é o IdP.

**Desenho:**

- **Keycloak** no compose, com o realm `wagering` importado na subida (`docker/keycloak/wagering-realm.json`, gerado por `scripts/build-realm.ts`). Um *client* por provedor de jogo (`provider-a`, `provider-b`) e o client `backoffice`, todos no fluxo **client credentials** (máquina para máquina).
- **Claims:** cada client de provedor tem um mapper fixo que põe `provider_id` no token; o `backoffice` tem o papel de realm `operator`. Todos os tokens levam a audiência `wagering-api`.
- **Validação** (`src/infrastructure/auth/jwt-identity-verifier.ts`, biblioteca `jose`): assinatura **só RS256** pela chave pública do realm (JWKS em cache, buscado de novo quando aparece um `kid` desconhecido, o que cobre rotação de chave), emissor, audiência e validade, com 5 s de tolerância de relógio.
- **Emissor fixo** (`KC_HOSTNAME`): o token tem o mesmo `iss` pedido de dentro da rede Docker ou do host.

**Regras de acesso** (`@Authorize` em cada rota, conferido pelo `ProviderAuthGuard`):

| Rota | Quem |
|---|---|
| `POST /wallets`, `POST /wallets/:id/reconciliation`, `GET /ledger/trial-balance` | operador |
| `GET /wallets/:id` | operador ou provedor |
| `GET /wallets/:id/ledger` | operador: o extrato lista as transações de **todos** os provedores da carteira, com valores, e um provedor não pode ver o que outro fez |
| `POST /wagering/transactions` | provedor, e só com o **próprio** `providerId` no corpo (senão 403 `PROVIDER_MISMATCH`, e nada é gravado) |
| `GET /wagering/transactions/:id` | operador, ou o provedor dono; transação de outro provedor responde **404**, para não revelar que o id existe |
| `GET /providers/:providerId/...` | operador, ou o próprio provedor (senão 403) |
| `/health/*`, `/metrics` | abertos (o `/metrics` não passa pelo nginx) |

**Erros:** sem token válido → 401 com `WWW-Authenticate: Bearer`; papel errado → 403; **IdP inacessível → 503 com `Retry-After`**, e não 401. O problema não é do cliente, e reenviar depois é seguro. Cada recusa conta em `auth_failures_total{reason}` (`missing_token`, `invalid_token`, `forbidden_role`, `provider_mismatch`), o que deixa visível uma enxurrada de tokens inválidos.

**Só access token:** além da audiência (que já barra ID token e refresh token do Keycloak), o claim `typ` tem de ser `Bearer`.

**`kid` desconhecido não vira ataque ao IdP:** o JWKS só é buscado de novo, no máximo, uma vez a cada 30 s. Tokens com `kid` aleatório não fazem a aplicação martelar o Keycloak.

**Limitação de modelo:** um provedor autenticado pode apostar na carteira de qualquer jogador cujo `walletId` e `playerId` ele conheça, porque o modelo do enunciado não liga jogador a provedor. Num sistema real, a operação emitiria um token de sessão de jogo amarrando jogador e provedor, e a aposta teria de apresentá-lo.

**Fila:** continua canal interno confiável, como o enunciado define, sem token. O `providerId` das mensagens passa pelas mesmas validações de domínio.

**Seguro por padrão:** sem `AUTH_MODE`, vale `oidc`, e a aplicação não sobe sem `OIDC_ISSUER` e `OIDC_JWKS_URL`. `AUTH_MODE=disabled` existe só para desenvolvimento e para os testes que cobrem as regras da API, e avisa no log.

**Provas:**

| Onde | O quê |
|---|---|
| `api.test.ts`, seção "Autenticação OIDC" | IdP de teste: chave RSA gerada no teste, JWKS numa porta local e tokens assinados de verdade, com os mesmos claims do Keycloak. 12 casos: sem token; 6 tokens inválidos (outra chave, expirado, outro emissor, outra audiência, `alg: none`, lixo); papéis; provedor agindo por outro, sem débito; 404 entre provedores; token sem papel; IdP fora → 503 |
| `scripts/e2e-check.ts` | o realm real: tokens dos 3 clients, segredo errado recusado e as mesmas regras pelo nginx |
| Contraprovas | sem a checagem de provedor, 1 teste falha; sem a checagem de papel, 2 falham |

## 16. Revisão de brechas

Depois dos casos de uso, o código foi revisado procurando falhas. Cada brecha encontrada ganhou correção e teste, e a correção principal foi conferida com contraprova (bug reintroduzido → teste falha):

| Brecha | Efeito | Correção |
|---|---|---|
| Replay de operação em outra moeda montava o saldo da wallet com a moeda da transação | resposta dizia "100.00 USD" para uma wallet BRL | `observedBalance` lê a moeda da wallet (join) |
| Crédito perto do limite de `numeric(20,2)` estourava no banco | erro 500 não tratado; o provedor reenviaria para sempre | `Money.exceedsStorageLimit`, `Wallet.canCredit` e `BALANCE_LIMIT_EXCEEDED` |
| Worker com `giveUp` não encerrava transação cuja referência também estava presa (dois ROLLBACK apontando um para o outro) | pendência eterna | rejeita com `REFERENCE_NOT_PROCESSED` |
| Identificadores sem limite de tamanho | uma key de 10 MB seria aceita, indexada e repetida | máximo de 255 caracteres, validado antes de tocar o banco |
| Processo travado com a transação aberta segurava o lock da wallet | wallet bloqueada até a conexão cair | `statement_timeout` e `idle_in_transaction_session_timeout` |
| `walletId` que não é UUID chegava ao PostgreSQL | erro de sintaxe do banco virava 500 | `requireUuid` antes de qualquer consulta |

### Segunda revisão: o enunciado relido contra o código

Depois do projeto completo, o enunciado foi relido item por item. Cada achado ganhou correção e teste, e cada correção foi conferida com contraprova (correção desfeita → teste falha):

| Achado | Efeito | Correção |
|---|---|---|
| O status `FAILED` ("erro permanente de infraestrutura, terminal, auditável") existia no domínio, mas nenhum fluxo o produzia | mensagem que esgotava as entregas ia para a DLQ sem deixar registro no banco | na última entrega, o consumer grava `FAILED` antes da DLQ (seção 8) |
| Idempotency key única globalmente | o 409 vazava o id da transação de outro provedor, e um provedor podia ocupar keys alheias | unicidade por `(provider_id, idempotency_key)` (seção 7) |
| A aplicação conectava como superusuário | podia desligar triggers e alterar o ledger, contornando as garantias "no schema" | papel `wager_app` com privilégio mínimo (seção 12) |
| WIN de uma aposta já estornada era creditado | prêmio pago sobre rodada cancelada | `REFERENCE_REVERSED` (seção 5.4) |
| Replay de pendência já resolvida devolvia o estado atual sem isso estar documentado | ambiguidade com "resultado original" | decisão documentada (seção 7) |

Bateria depois das correções: suíte completa (385 testes) rodada 3 vezes seguidas sem falha; as três contraprovas falharam como esperado; teste de carga A/B sem regressão ([docs/LOAD_TEST.md](docs/LOAD_TEST.md)).

### Terceira revisão: canais de entrada e registros de auditoria

A terceira passada olhou o que ficava **fora** das regras de negócio: o que o banco aceita de quem tem permissão de escrita, o que a inbox faz com mensagens estranhas e o que o provedor recebe quando a requisição nem chega à aplicação. A API também foi sondada ao vivo com mais de 30 entradas malformadas: JSON inválido, corpo de 2 MB, `amount` numérico, `1e2`, `OPENING`, ids que não são UUID, cursor adulterado, `limit` fora da faixa, rota e método inexistentes. Todas devolveram o código e o formato esperados, menos o corpo de 2 MB, que saía em HTML do nginx (quarta linha abaixo).

| Achado | Efeito | Correção |
|---|---|---|
| Uma transação `PROCESSED` podia ser reescrita por `UPDATE` (valor, tipo, status) por qualquer conexão com escrita, inclusive a da aplicação | trilha de auditoria alterável sem rastro; "terminal" só valia no código | trigger de guarda em `wager_transactions` (seção 12) |
| Uma wallet podia trocar de `player_id` (e de moeda, se aberta com saldo zero) | carteira passada para outro jogador | trigger de guarda em `wallets` (seção 12) |
| Mesmo `messageId` com outra operação era descartado como duplicata | operação do provedor sumia em silêncio | hash de conteúdo na inbox; conflito vai para a DLQ com `INBOX_PAYLOAD_CONFLICT` (seção 8) |
| Respostas do nginx (corpo grande, réplicas fora) saíam em HTML, e 502/504 não diziam "reenvie" | provedor sem como decidir se reenvia | 413 e 503 + `Retry-After` em JSON (seção 11) |
| `idempotencyKey` numérica na fila era convertida em string | a mensagem era aceita com uma key que o provedor não mandou | recusada como payload inválido |

Bateria depois das correções: suíte completa (397 testes) rodada 3 vezes seguidas sem falha; contraprovas: sem a checagem da inbox, 1 teste falha; sem os triggers de guarda, 8 falham. A stack recebeu a migration nova, e o teste de carga completo deu 0 erros e 201/201 carteiras consistentes ([docs/LOAD_TEST.md](docs/LOAD_TEST.md), rodada 5).

### Quinta revisão: código novo e indisponibilidade do SQS e do Keycloak

O enunciado diz que "PostgreSQL e SQS podem ficar temporariamente indisponíveis", mas o caos só derrubava o PostgreSQL. Agora ele também pausa o SQS e o Keycloak no meio da carga. A pausa deixa o processo congelado (aceita a conexão e não responde), que é o pior caso para timeouts.

| Achado | Efeito | Correção |
|---|---|---|
| O extrato da carteira listava transações de todos os provedores para qualquer provedor | um provedor via valores do outro | extrato só para a operação (seção 15) |
| O sampler respeitava a flag "não amostrado" do `traceparent` do cliente | o cliente escondia as próprias requisições dos traces | sampler `AlwaysOn` (seção 14) |
| `typ` do token não conferido | só a audiência barrava ID token e refresh token | só `typ: Bearer` |
| Falhas de autenticação sem métrica | enxurrada de tokens inválidos invisível | `auth_failures_total{reason}` |
| Com o SQS parado, o `/metrics` não respondia | métricas e alertas perdidos durante a queda | 1 s de limite por coletor, série ausente em vez de travar |
| O gauge com fonte fora repetia o último valor | número velho apresentado como atual | a série some, e a falha é contada |
| Cliente SQS sem timeout, e o publisher envia com a transação aberta | um SQS pendurado podia travar o publisher (e a conexão) para sempre | timeout no cliente (3 s para conectar, 30 s por requisição) e 5 s por envio da outbox; estourou → falha comum, com backoff |
| Um pool de conexões só para API e workers | outbox lag de até 14,6 s em saturação | pool próprio dos workers (seção 13) |

Com o **Keycloak pausado**, nada muda para quem já tem token: as chaves públicas ficam em cache (até 10 min), e a validação não depende do IdP a cada requisição. Só a emissão de tokens novos para. Com o **SQS pausado**, a API continua respondendo 200 (a outbox acumula e esvazia quando ele volta), o consumer retoma sozinho e o `/metrics` responde em cerca de 1 s, sem a profundidade da DLQ.

Provas: um teste de unidade com um coletor que nunca responde; um teste de integração com um cliente SQS que aceita o envio e nunca responde (a publicação estoura o tempo, reagenda e sai depois); e o caos, que pausa o SQS e falha se o `/metrics` não responder. Rodado contra a versão anterior, o caos acusou "/metrics sem resposta em 5 s"; com a correção, "200 em 1018 ms". Também foi ligado `noUnusedLocals`/`noUnusedParameters` no TypeScript (havia um import morto).

### Quarta revisão: segurança e caos

| Achado | Correção |
|---|---|
| Portas do PostgreSQL (com o dono), do LocalStack e da API abertas em todas as interfaces | publicadas só em `127.0.0.1` |
| `/metrics` público pelo nginx; `Server: nginx/1.27.5`, `X-Powered-By: Express`, `X-Upstream` com IP interno | `/metrics` bloqueado no nginx (inclusive `/METRICS`); cabeçalhos removidos; `nosniff` e `Cache-Control: no-store` |
| NUL, caracteres de controle ou Unicode malformado em identificadores viravam 500 (e falso transitório na fila) | `requireNonEmpty` recusa; todos os ids validados antes de qualquer consulta |
| `wager_app` com UPDATE na tabela inteira: podia forjar o `payload` de um evento da outbox | UPDATE só nas colunas operacionais (`Migration20261129150000_AppColumnPrivileges`) |
| Teste de caos: conexão perdida no restart do PostgreSQL, sem SQLSTATE, virava 500 | reconhecida como transitória (503 + `Retry-After`) |
| Teste de carga lia a outbox pelo nginx e engolia o erro (reportava 0) | lê direto das réplicas e falha alto |

**Teste de caos** (`bash scripts/chaos.sh`): carga HTTP (40 usuários) e pela fila (30 msg/s, 15% reenvios) por 45 s, com SIGKILL numa réplica e restart do PostgreSQL no meio. Resultado: 9.085 transações, 0 respostas 500, 104 respostas 503 reenviadas com sucesso, 845 replays com o mesmo `transactionId`, nenhuma mensagem perdida, nenhum evento faltando e 60/60 carteiras com saldo = 1000 − apostas = ledger.

**Achado de capacidade (não corrigido):** com 200 usuários por 60 s, a outbox chega a 10.700 pendentes (lag de 17 s), porque o publisher divide o pool de conexões com o HTTP. Ela esvazia em 4 s depois da carga. Nenhum evento se perde. Correção: pool próprio para os workers.

**Decisão revisitada e mantida: estornar uma BET que já teve WIN.** `REFUND`/`ROLLBACK` de uma BET com `WIN` processado continua permitido (seção 5.4). Rejeitar quebraria o fluxo normal de cancelamento de rodada quando os dois ROLLBACK (do WIN e da BET) chegam fora de ordem: o da BET seria rejeitado de forma terminal, e o jogador perderia a aposta. O custo conhecido é que um provedor que estorne a BET **sem** desfazer o WIN paga as duas coisas; isso é erro do provedor e fica auditável no ledger, com as duas operações e a referência de cada uma.

**Comportamento conhecido, não tratado como brecha:** um provedor pode enviar vários `WIN` para a mesma `BET` com ids externos diferentes (rodadas com prêmios múltiplos, como free spins). Cada um credita. A idempotência protege contra a **mesma** operação repetida, não contra operações distintas legítimas.

## 17. Limitações conhecidas

- **Keycloak em modo de desenvolvimento** (`start-dev`, banco em memória, admin/admin, segredos `<client>-secret`): reiniciar o container recria o realm a partir do arquivo. Em produção: Keycloak com banco próprio, segredos num cofre, TLS e rotação de segredos.
- **Sem limite de taxa por provedor** (*rate limiting*): com a identidade autenticada, o próximo passo natural é um limite por `provider_id`, no nginx ou na aplicação.
- **Jaeger all-in-one** guarda os traces em memória, e não há amostragem (todo trace é registrado). Em produção: armazenamento próprio e amostragem por taxa.
- **Lock pessimista por wallet** serializa as operações de uma mesma carteira. Para o padrão de uso (um jogador fazendo apostas em sequência), a espera é curta e medida em `wallet_lock_wait_seconds`. Uma carteira com centenas de operações por segundo, como uma conta de house ou jackpot compartilhada, viraria gargalo; nesse caso, o caminho seria particionar o saldo (sub-wallets) ou mudar para update condicionado.
- **Métricas por instância**, em memória: um reinício zera os contadores daquela réplica. É o comportamento esperado pelo Prometheus, que trata o reset no `rate()`.
- **Eventos publicados em fila SQS** (`wager-events.fifo`) e não num tópico SNS com várias assinaturas. Para vários consumidores independentes, o próximo passo seria SNS com uma fila por consumidor.
- **Entrega dos eventos é pelo menos uma vez**: em caso de queda entre o envio e a marcação, o mesmo evento sai de novo. O consumidor final deduplica pelo `eventId` (o FIFO ajuda por 5 minutos com o `MessageDeduplicationId`, mas não é a garantia).
- **Uma moeda por carteira**: o modelo é multi-moeda e os conflitos de moeda são testados, mas conversão entre moedas está fora de escopo.
- **Reversão parcial** está fora de escopo, como define o enunciado: `REFUND` e `ROLLBACK` exigem o valor exato da referência.
- **nginx** resolve as réplicas pelo DNS do Docker; é um balanceador para o ambiente local, não para produção.
- **LocalStack fixado em 4.0** (seção 3).
- **Capacidade medida num único notebook** (aplicação, banco, fila e gerador de carga dividindo a mesma CPU): de ~180 a ~350 req/s distribuídas e de ~85 a ~125 req/s numa mesma carteira, conforme a sessão (o mesmo notebook varia bastante), sempre sem erros nem divergência. Gargalos e próximos passos em [docs/LOAD_TEST.md](docs/LOAD_TEST.md).
