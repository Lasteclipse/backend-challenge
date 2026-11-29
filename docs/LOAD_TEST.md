# Teste de carga

```bash
docker compose up -d --build
docker compose run --rm tools bun run test:load
```

Variáveis: `LOAD_CONCURRENCY` (padrão 50), `LOAD_DURATION_S` (30), `HOT_DURATION_S` (15), `LOAD_WALLETS` (200). Script: [`scripts/load-test.ts`](../scripts/load-test.ts).

## Ambiente

| Item | Valor |
|---|---|
| Máquina | um único notebook com Windows 11 e Docker Desktop (WSL2) |
| Recursos visíveis aos containers | 6 CPUs, 15,6 GiB |
| Aplicação | 3 réplicas atrás do nginx, pool de 10 conexões PostgreSQL por réplica |
| Banco e fila | PostgreSQL 16 e LocalStack 4.0 em containers, sem ajuste de configuração |
| Gerador de carga | container na mesma rede Docker, **na mesma máquina** |

Tudo divide a mesma CPU, inclusive o gerador de carga. Os números servem para comparar versões e achar gargalos, **não** como capacidade de produção: em servidores separados, com banco dedicado, o teto seria outro.

## Metodologia

- **Usuários virtuais em loop fechado:** cada um manda a próxima requisição assim que recebe a resposta. Com o sistema saturado, a latência cresce em vez de o throughput cair.
- **Cenário A, distribuído:** 200 carteiras com saldo alto e uma mistura de operações: 75% BET nova (1.00), 15% WIN nova (1.50) e 10% **reenvio** de uma BET já enviada, com a mesma `Idempotency-Key` e o mesmo corpo, para exercitar o replay sob carga.
- **Cenário B, hot wallet:** todos os usuários fazendo BET na **mesma** carteira, o pior caso para o lock por wallet.
- **Latência:** medida no cliente, do envio até o fim da resposta.
- **Conflitos e espera de lock:** o script consulta o `/metrics` de **cada réplica** diretamente (pelo DNS do Docker; o nginx alternaria entre elas) antes e depois de cada cenário, e soma a diferença. A espera de lock vem do histograma `wallet_lock_wait_seconds`, e o percentil é o limite superior do bucket.
- **Outbox lag:** amostrado a cada 500 ms durante a carga (`outbox_lag_seconds` e `outbox_pending_messages`). Depois da carga, mede quanto tempo a outbox leva para esvaziar.
- **Correção:** no fim, `POST /reconciliation` em **todas** as carteiras usadas. Um teste de carga que não confere o saldo não prova nada.

## Resultados

### Rodada 1: publisher enviando um evento por chamada (versão original)

50 usuários virtuais.

| Métrica | A. distribuído | B. hot wallet |
|---|---|---|
| Throughput | 198,2 req/s | 68,8 req/s |
| Latência p50 / p95 / p99 | 215 / 504 / 660 ms | 721 / 1.445 / 1.908 ms |
| Taxa de erro | 0% | 0% |
| Conflitos de concorrência | 0 | 0 |
| Espera pelo lock p95 | ≤ 100 ms | ≤ 1.000 ms |
| **Outbox: pendentes no pico** | **8.690** | 86 |
| **Outbox lag máximo** | **23,6 s** | 0,55 s |
| **Outbox: tempo para esvaziar** | **29 s** | 0,3 s |
| Carteiras consistentes | 201/201 | |

**Achado:** a outbox não acompanhava. O cenário A gera cerca de 400 eventos/s (cada BET ou WIN gera `Processed` + `BalanceChanged`), e o publisher mandava um `SendMessage` e um `UPDATE` por evento, em sequência. O lag chegou a 23 s e só esvaziou 29 s depois do fim da carga.

**Correção:** `SendMessageBatch` (10 eventos por chamada ao SQS, com tratamento de falha parcial por entrada), lote de 100 linhas por transação e um único `UPDATE` para marcar o lote inteiro como publicado. Dois testes de integração novos cobrem a falha parcial do lote e o envio de 250 eventos em 25 chamadas.

### Rodada 2: publisher em lote

50 usuários virtuais, mesmas condições.

| Métrica | A. distribuído | B. hot wallet |
|---|---|---|
| Requisições | 8.042 em 30,2 s | 1.548 em 16,0 s |
| Throughput | **266,6 req/s** | **96,6 req/s** |
| Latência p50 / p95 / p99 | 182 / 342 / 418 ms | 411 / 1.256 / 1.921 ms |
| Latência máxima | 627 ms | 2.218 ms |
| Taxa de erro (5xx ou rede) | 0% | 0% |
| Replays de idempotência | 838 | — |
| Conflitos de concorrência (lock timeout, deadlock, version) | 0 | 0 |
| Espera pelo lock p95 / p99 | ≤ 50 / ≤ 100 ms | ≤ 1.000 / ≤ 2.500 ms |
| Outbox: pendentes no pico | **218** | 32 |
| Outbox lag p95 / máximo | **0,44 / 0,62 s** | 0,15 / 0,23 s |
| Outbox: tempo para esvaziar | **0 s** | 0 s |
| Carteiras consistentes | 201/201 | |

O lag máximo caiu de 23,6 s para 0,6 s. O throughput também subiu (+35% no A, +40% no B), porque o publisher antigo ocupava conexões do banco e CPU que as transações disputavam.

### Rodada 3: estresse com 200 usuários virtuais

Publisher em lote, 4 vezes mais usuários virtuais.

| Métrica | A. distribuído | B. hot wallet |
|---|---|---|
| Throughput | 261,7 req/s | 112,7 req/s |
| Latência p50 / p95 / p99 | 736 / 1.128 / 1.439 ms | 1.755 / 2.061 / 2.201 ms |
| Taxa de erro | 0% | 0% |
| Conflitos de concorrência | 0 | 0 |
| Espera pelo lock p95 | ≤ 100 ms | ≤ 500 ms |
| Outbox: pendentes no pico | 2.842 | 1.040 |
| Outbox lag máximo | 5,6 s | 4,8 s |
| Outbox: tempo para esvaziar | 1,2 s | 0 s |
| Carteiras consistentes | 201/201 | |

### Rodada 4: depois da segunda revisão (A/B)

Depois da segunda revisão (key por provedor, papel `wager_app`, `FAILED` auditável, `REFERENCE_REVERSED`), o cenário A padrão deu ~200 req/s, abaixo dos 267 da rodada 2. Antes de atribuir a queda ao código, três medições:

| Medição | A. distribuído | B. hot wallet |
|---|---|---|
| Código novo, banco com 33 mil transações de rodadas anteriores | 209 req/s | 90 req/s |
| Código novo, banco zerado | 196 req/s | 83 req/s |
| **A/B em sequência, mesmo banco, mesmo papel: versão anterior (`21d0827`)** | **176 req/s** | 85 req/s |
| **A/B em sequência: versão atual** | **185 req/s** | 89 req/s |

Conclusões:

- **O volume de dados não explica a queda** (banco zerado: 196 req/s).
- **O código novo não regrediu:** no A/B, rodado em sequência e nas mesmas condições, a versão atual ficou igual ou um pouco acima da anterior (185 contra 176 req/s, dentro da variação).
- **A diferença para a rodada 2 é do ambiente:** o mesmo notebook rodou ~25% mais devagar nesta sessão (outros processos, temperatura). Por isso as comparações entre versões são feitas em A/B, na mesma janela de tempo, e não contra números de outra sessão.
- Correção intacta em todas: 0 erros, 0 conflitos, todas as carteiras consistentes.

### Rodada 5: depois da terceira revisão

A terceira revisão adicionou triggers de guarda `BEFORE UPDATE` em `wallets` e `wager_transactions`, que disparam em toda aposta. Configuração padrão, 50 usuários virtuais:

| Métrica | A. distribuído | B. hot wallet |
|---|---|---|
| Requisições | 10.740 em 30,3 s | 1.931 em 15,3 s |
| Throughput | **354,3 req/s** | **125,9 req/s** |
| Latência p50 / p95 / p99 | 131 / 265 / 338 ms | 385 / 692 / 869 ms |
| Taxa de erro | 0% | 0% |
| Conflitos de concorrência | 0 | 0 |
| Espera pelo lock p95 | ≤ 50 ms | ≤ 500 ms |
| Outbox lag máximo | 0,46 s | 0,21 s |
| Carteiras consistentes | 201/201 | |

- **Os triggers não têm custo perceptível.** Eles só comparam colunas da própria linha, sem consulta extra.
- Estes são os melhores números de todas as rodadas, e não porque o código ficou mais rápido: é a mesma variação de ambiente da rodada 4, agora para cima. Por isso a conclusão é só "sem regressão", e não "ganho".
- **Um caso a registrar:** a primeira medição, feita logo depois de recriar as réplicas, deu só 15 req/s na hot wallet, com espera pelo lock de até 5 s, mas 0 erros e 0 conflitos. Repetida um minuto depois, deu 107 e, na rodada completa acima, 126. A queda veio do ambiente recém-reiniciado (réplicas e banco aquecendo, cache frio), e não do código. A primeira tentativa dessa sessão ainda pegou as réplicas subindo: o nginx devolveu o 503 JSON novo, e o gerador de carga parou, como deveria.

### Rodada 6: estresse longo, depois da quarta revisão

200 usuários virtuais, 500 carteiras, 60 s no cenário A e 30 s no B.

| Métrica | A. distribuído | B. hot wallet |
|---|---|---|
| Requisições | 18.721 em 60,5 s | 3.914 em 31,6 s |
| Throughput | 309,2 req/s | 124,0 req/s |
| Latência p50 / p95 / p99 | 585 / 1.018 / 2.550 ms | 1.596 / 1.880 / 2.001 ms |
| Taxa de erro | 0% | 0% |
| Conflitos de concorrência | 0 | 0 |
| Espera pelo lock p95 | ≤ 25 ms | ≤ 500 ms |
| **Outbox: pendentes no pico** | **10.700** | 1.324 |
| **Outbox lag máximo** | **17,3 s** | 5,3 s |
| Outbox: tempo para esvaziar | 4,1 s | 0,3 s |
| Carteiras consistentes | 501/501 | |

**Erro de medição encontrado no caminho.** A primeira execução desta rodada reportou outbox com "0 pendentes e 0 s de lag", o que é impossível a 300 req/s. A quarta revisão tinha bloqueado o `/metrics` no nginx, e o script lia a outbox por lá e ignorava o erro: o 404 virava zero. Uma amostragem direta no banco durante a carga mostrou até 142 pendentes. Agora o script lê cada réplica pela rede interna e **falha** se não conseguir ler, em vez de reportar zero. A mesma execução também mostrou p99 de 10 s na hot wallet; repetida com o script corrigido, deu 2,0 s, igual à rodada 3: foi variação do ambiente.

**Achado: a outbox atrasa em saturação sustentada.** Na rodada 3 (200 usuários por 30 s), o lag máximo foi 5,6 s; dobrando a duração, chegou a 17 s e continuava subindo. Não é o publisher que é lento: ele esvazia 10.700 eventos em 4 s (~2.600/s) assim que a carga para. Durante a carga, ele espera por uma conexão do mesmo pool de 10 que as requisições HTTP disputam. Nenhum evento se perde, e o atraso some quando a carga cai, mas, sob saturação contínua, ele cresce sem limite. Correção: pool próprio para os workers (próximo passo 3).

### Rodada 7: pool de conexões próprio para os workers (A/B)

A correção do achado da rodada 6: os workers ganharam um pool de conexões próprio (4 por réplica), separado do da API (10). A/B com 200 usuários virtuais, 500 carteiras, 60 s + 30 s, **duas rodadas de cada lado**, alternando a versão. A única diferença entre os lados é `messaging-runtime.ts`.

| Métrica | Pool único, A1 | Pool único, A2 | Pool próprio, B1 | Pool próprio, B2 |
|---|---|---|---|---|
| Throughput (distribuído) | 365,8 req/s | 347,7 req/s | 337,8 req/s | 332,9 req/s |
| Outbox: pendentes no pico (distribuído) | 1.000 | **10.298** | 220 | 748 |
| Outbox lag máximo (distribuído) | 1,60 s | **14,64 s** | 0,54 s | 1,36 s |
| Outbox lag máximo (hot wallet) | 4,12 s | 4,01 s | 0,48 s | 0,41 s |
| Taxa de erro / carteiras consistentes | 0% / 501 de 501 | 0% / 501 de 501 | 0% / 501 de 501 | 0% / 501 de 501 |

- **O problema é intermitente com pool único:** a A1 não reproduziu a rodada 6 (1,6 s), e a A2 sim (14,6 s). Por isso duas rodadas de cada lado: uma medição só de cada teria contado uma história errada.
- **Com pool próprio, o lag ficou abaixo de 1,5 s nas duas rodadas**, e o pico de pendentes caiu de até 10 mil para menos de mil. Na hot wallet, o lag máximo caiu de ~4 s para ~0,5 s nas quatro medições.
- **Custo:** o throughput da API ficou uns 5% menor (335 contra 357 req/s em média). Está dentro da variação do notebook, mas faz sentido: os workers deixam de ficar sem conexão e passam a usar banco e CPU de forma contínua, em vez de esperar a API folgar.
- A cauda de latência da hot wallet (p99 entre 6 e 9,6 s com 200 usuários) apareceu dos dois lados e não depende do pool. É a fila no lock de uma carteira só, já analisada abaixo.

## Análise

**Correção sob carga.** Nas três rodadas, cerca de 25 mil operações, todas as 201 carteiras reconciliaram com o ledger, sem nenhum erro 5xx e sem nenhum conflito de concorrência. Os reenvios (2.200 no total) foram todos respondidos como replay, sem débito duplicado.

**O sistema satura sem quebrar.** De 50 para 200 usuários, o throughput do cenário A fica igual (~262 req/s) e só a latência cresce, como prevê a lei de Little: 200 usuários ÷ 262 req/s ≈ 0,76 s, que é o p50 medido. Não há queda de throughput nem erros, só fila.

**O gargalo é o pool de conexões e a CPU, não o lock.** No cenário distribuído, a espera pelo lock fica em p95 ≤ 100 ms mesmo com 200 usuários. Cada transação faz cerca de 12 idas e voltas ao banco (`SET LOCAL` ×3, `FOR UPDATE`, consultas de idempotência e referência, INSERT da transação, UPDATE do saldo, INSERT do lançamento, INSERTs da outbox, busca de pendentes que dependem desta) e ocupa uma das 30 conexões (3 réplicas × 10) durante esse tempo. Com banco e aplicação dividindo a mesma CPU, esse é o teto.

**Hot wallet: o custo previsto do lock por carteira.** Uma carteira só processa uma operação por vez. Com ~10 ms de transação, o teto é ~100 operações/s nessa carteira, o que bate com os 97–113 req/s medidos. É a troca documentada na seção 6 do [ARCHITECTURE.md](../ARCHITECTURE.md): correção simples de provar, em troca de serializar a mesma carteira. Para um jogador real, que manda apostas em sequência, é irrelevante. Para uma carteira compartilhada com centenas de operações por segundo, o caminho seria particionar o saldo.

**Por que a hot wallet não chegou ao timeout de lock (5 s).** O pool de conexões limita quantas requisições disputam o lock ao mesmo tempo (no máximo ~30). As demais esperam por uma conexão, **antes** de abrir a transação, e não seguram lock nenhum. Por isso a espera pelo lock (p95 ≤ 0,5–1 s) fica bem abaixo da latência total (p50 1,7 s com 200 usuários). O pool funciona como um limitador natural da fila no lock.

**Outbox sob saturação.** Com 200 usuários, o lag máximo sobe para ~5 s, porque o publisher divide banco e CPU com as transações, mas a outbox esvazia em 1,2 s depois da carga. Os eventos atrasam alguns segundos sob estresse, mas não se acumulam sem limite.

## Próximos passos, se a carga real exigir

1. **Menos idas e voltas por transação:** juntar os três `SET LOCAL` num só comando e as duas consultas de idempotência numa só (por key **ou** id externo). Ganho direto em latência e throughput.
2. **Pool por réplica dimensionado com o banco:** medir com 20 a 30 conexões por réplica, observando `wallet_lock_wait_seconds` e a CPU do PostgreSQL.
3. **~~Publisher dedicado~~ feito na rodada 7:** os workers ganharam pool próprio, e o lag deixou de crescer com a API saturada. O próximo passo, se a carga crescer mais, seria rodar os workers em réplicas separadas das que atendem HTTP.
4. **Hot wallets:** se aparecerem carteiras compartilhadas de alto volume, particionar o saldo em sub-carteiras.
