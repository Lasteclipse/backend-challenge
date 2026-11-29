/**
 * Teste de caos: carga por HTTP e pela fila AO MESMO TEMPO, enquanto
 * `scripts/chaos.sh` mata uma réplica (SIGKILL) e reinicia o PostgreSQL.
 * No fim, confere operação por operação que nada foi perdido nem duplicado.
 *
 * O cliente HTTP se comporta como um provedor correto: em 503, 502 ou erro de
 * rede, reenvia a MESMA requisição com a MESMA Idempotency-Key até ter uma
 * resposta definitiva. 500 é contado à parte (seria uma brecha) e também reenviado.
 *
 * Uso: bash scripts/chaos.sh   (ou este arquivo sozinho, sem o caos)
 * Variáveis: CHAOS_DURATION_S (45), CHAOS_HTTP_VUS (40), CHAOS_SQS_RATE (30/s), CHAOS_WALLETS (60)
 */
import { SQL } from 'bun';
import {
  DeleteMessageCommand,
  GetQueueAttributesCommand,
  GetQueueUrlCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
} from '@aws-sdk/client-sqs';
import { createSqsClient } from '../src/infrastructure/messaging/sqs.client.ts';
import { authHeader } from './support/auth.ts';

const BASE_URL = process.env.BASE_URL ?? 'http://nginx';
const OWNER_DB_URL = process.env.CHAOS_DB_URL ?? 'postgres://wager:wager@postgres:5432/wager';
const DURATION_S = Number(process.env.CHAOS_DURATION_S ?? 45);
const HTTP_VUS = Number(process.env.CHAOS_HTTP_VUS ?? 40);
const SQS_RATE = Number(process.env.CHAOS_SQS_RATE ?? 30);
const WALLETS = Number(process.env.CHAOS_WALLETS ?? 60);
const RETRY_BUDGET_MS = 180_000;
const RUN = `chaos-${Date.now()}`;
/** Provedor do realm do Keycloak; os ids externos levam o RUN para isolar esta rodada das anteriores. */
const PROVIDER = 'provider-b';
const OPERATOR = 'backoffice';

const log = (msg: string, extra: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ t: new Date().toISOString().slice(11, 23), msg, ...extra }));

const counters = {
  httpSent: 0,
  httpRetries: 0,
  http503: 0,
  http502: 0,
  http500: 0,
  httpNetworkErrors: 0,
  httpOther: 0,
  replaysChecked: 0,
  replayMismatches: 0,
  sqsSent: 0,
  sqsDuplicatesSent: 0,
  sqsSendRetries: 0,
};

async function post(path: string, body: unknown, headers: Record<string, string> = {}, as = PROVIDER) {
  const res = await fetch(`${BASE_URL}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(await authHeader(as)), ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => undefined)) as Record<string, unknown> | undefined };
}

/** Reenvia com a mesma key até ter resposta definitiva (como um provedor correto). */
async function postUntilDefinitive(path: string, body: unknown, headers: Record<string, string> = {}, as = PROVIDER) {
  const deadline = Date.now() + RETRY_BUDGET_MS;
  for (let attempt = 0; ; attempt++) {
    if (attempt > 0) counters.httpRetries++;
    try {
      const r = await post(path, body, headers, as);
      if (r.status === 503) counters.http503++;
      else if (r.status === 502) counters.http502++;
      else if (r.status === 500) counters.http500++;
      else return r;
    } catch {
      counters.httpNetworkErrors++;
    }
    if (Date.now() > deadline) throw new Error(`sem resposta definitiva em ${RETRY_BUDGET_MS} ms: ${path}`);
    await Bun.sleep(Math.min(2000, 200 * 2 ** Math.min(attempt, 4)));
  }
}

interface Wallet {
  id: string;
  playerId: string;
}

function betBody(w: Wallet, externalTransactionId: string) {
  return {
    providerId: PROVIDER,
    externalTransactionId,
    playerId: w.playerId,
    walletId: w.id,
    roundId: `r-${externalTransactionId}`,
    gameId: 'chaos',
    kind: 'BET',
    money: { amount: '1.00', currency: 'BRL' },
  };
}

async function main() {
  const sqs = createSqsClient();
  const queueUrl = (await sqs.send(new GetQueueUrlCommand({ QueueName: 'wager-transactions.fifo' }))).QueueUrl!;
  const dlqUrl = (await sqs.send(new GetQueueUrlCommand({ QueueName: 'wager-transactions-dlq.fifo' }))).QueueUrl!;

  log('criando carteiras', { wallets: WALLETS });
  const wallets: Wallet[] = [];
  for (let i = 0; i < WALLETS; i++) {
    const r = await postUntilDefinitive('/wallets', {
      playerId: `${RUN}-player-${i}`,
      initialBalance: { amount: '1000.00', currency: 'BRL' },
    }, {}, OPERATOR);
    if (r.status !== 201) throw new Error(`carteira: ${r.status}`);
    wallets.push(r.body as unknown as Wallet);
  }
  const pick = () => wallets[Math.floor(Math.random() * wallets.length)]!;

  // ------------------------------------------------ carga HTTP
  const httpDone = new Map<string, { transactionId: string; status: string }>(); // ext → resultado definitivo
  const httpOrder: Array<{ ext: string; wallet: Wallet }> = [];
  let seq = 0;
  const deadline = Date.now() + DURATION_S * 1000;
  log('START', { durationS: DURATION_S, httpVus: HTTP_VUS, sqsRate: SQS_RATE });

  const httpWorkers = Array.from({ length: HTTP_VUS }, async () => {
    while (Date.now() < deadline) {
      // 10%: reenvia uma operação já concluída; precisa ser replay com o MESMO transactionId.
      if (httpOrder.length > 0 && Math.random() < 0.1) {
        const prev = httpOrder[Math.floor(Math.random() * httpOrder.length)]!;
        const done = httpDone.get(prev.ext);
        if (done) {
          const r = await postUntilDefinitive('/wagering/transactions', betBody(prev.wallet, prev.ext), {
            'Idempotency-Key': `${PROVIDER}:${prev.ext}`,
          });
          counters.replaysChecked++;
          if (r.body?.transactionId !== done.transactionId || r.body?.idempotentReplay !== true) counters.replayMismatches++;
          continue;
        }
      }
      const wallet = pick();
      const ext = `${RUN}-http-${seq++}`;
      counters.httpSent++;
      const r = await postUntilDefinitive('/wagering/transactions', betBody(wallet, ext), {
        'Idempotency-Key': `${PROVIDER}:${ext}`,
      });
      if (r.status === 200 || r.status === 422) {
        httpDone.set(ext, { transactionId: String(r.body?.transactionId), status: String(r.body?.status) });
        httpOrder.push({ ext, wallet });
      } else {
        counters.httpOther++;
        log('resposta inesperada', { status: r.status, body: r.body });
      }
    }
  });

  // ------------------------------------------------ carga pela fila
  const sqsOps = new Map<string, { messageId: string; walletId: string }>(); // ext → mensagem
  const sqsBodies: Array<{ body: string; walletId: string }> = [];
  const sqsProducer = (async () => {
    let i = 0;
    while (Date.now() < deadline) {
      const tickStart = Date.now();
      for (let k = 0; k < SQS_RATE / 10; k++) {
        let body: string;
        let walletId: string;
        if (sqsBodies.length > 0 && Math.random() < 0.15) {
          // Reenvio da mesma mensagem (mesmo messageId e corpo), com outro dedupe id: o SQS entrega de novo.
          const prev = sqsBodies[Math.floor(Math.random() * sqsBodies.length)]!;
          body = prev.body;
          walletId = prev.walletId;
          counters.sqsDuplicatesSent++;
        } else {
          const wallet = pick();
          const ext = `${RUN}-sqs-${i++}`;
          const messageId = `${RUN}-msg-${ext}`;
          body = JSON.stringify({
            messageId,
            type: 'WagerTransactionRequested',
            occurredAt: new Date().toISOString(),
            data: { ...betBody(wallet, ext), idempotencyKey: `${PROVIDER}:${ext}` },
          });
          walletId = wallet.id;
          sqsOps.set(ext, { messageId, walletId });
          sqsBodies.push({ body, walletId });
          counters.sqsSent++;
        }
        // Produtor correto: com o SQS fora (o caos pausa o LocalStack), reenvia a
        // MESMA mensagem até entrar. O dedupe id fixo por tentativa-lógica evita
        // que um envio que entrou mas cuja resposta se perdeu vire duplicata no FIFO;
        // se virar, a inbox da aplicação resolve.
        const dedupeId = crypto.randomUUID();
        for (let attempt = 0; ; attempt++) {
          try {
            await sqs.send(
              new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: body, MessageGroupId: walletId, MessageDeduplicationId: dedupeId }),
              { abortSignal: AbortSignal.timeout(3_000) },
            );
            break;
          } catch {
            counters.sqsSendRetries++;
            if (attempt > 60) throw new Error('SQS não voltou em ~2 min');
            await Bun.sleep(1000);
          }
        }
      }
      await Bun.sleep(Math.max(0, 100 - (Date.now() - tickStart)));
    }
  })();

  await Promise.all([...httpWorkers, sqsProducer]);
  log('END: carga terminou; esperando a fila e a outbox esvaziarem', { ...counters });

  // ------------------------------------------------ espera estabilizar
  const db = new SQL(OWNER_DB_URL);
  const settleDeadline = Date.now() + 240_000;
  for (;;) {
    const attrs = await sqs.send(
      new GetQueueAttributesCommand({
        QueueUrl: queueUrl,
        AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'],
      }),
    );
    const inQueue =
      Number(attrs.Attributes?.ApproximateNumberOfMessages ?? 0) +
      Number(attrs.Attributes?.ApproximateNumberOfMessagesNotVisible ?? 0);
    const [{ pending }] = await db`select count(*)::int as pending from outbox_messages where published_at is null`;
    if (inQueue === 0 && pending === 0) break;
    if (Date.now() > settleDeadline) throw new Error(`não estabilizou: fila=${inQueue} outbox=${pending}`);
    await Bun.sleep(1000);
  }
  log('estável: fila e outbox vazias');

  // ------------------------------------------------ DLQ: o que foi para lá nesta rodada
  const dlqExternal = new Map<string, string>(); // ext → failureCode
  for (let empty = 0; empty < 3; ) {
    const r = await sqs.send(
      new ReceiveMessageCommand({ QueueUrl: dlqUrl, MaxNumberOfMessages: 10, WaitTimeSeconds: 1, MessageAttributeNames: ['All'] }),
    );
    if (!r.Messages?.length) {
      empty++;
      continue;
    }
    for (const m of r.Messages) {
      try {
        const parsed = JSON.parse(m.Body!) as { data?: { providerId?: string; externalTransactionId?: string } };
        if (parsed.data?.providerId === PROVIDER && parsed.data.externalTransactionId?.startsWith(`${RUN}-`)) {
          dlqExternal.set(parsed.data.externalTransactionId!, m.MessageAttributes?.failureCode?.StringValue ?? '?');
          await sqs.send(new DeleteMessageCommand({ QueueUrl: dlqUrl, ReceiptHandle: m.ReceiptHandle! }));
        }
      } catch {
        /* mensagem de outra rodada: fica */
      }
    }
  }

  // ------------------------------------------------ verificação
  const rows: Array<{ external_transaction_id: string; id: string; status: string; failure_code: string | null }> =
    await db`select external_transaction_id, id, status, failure_code from wager_transactions
             where provider_id = ${PROVIDER} and external_transaction_id like ${RUN + '-%'}`;
  const byExt = new Map(rows.map((r) => [r.external_transaction_id, r]));
  const statusCount: Record<string, number> = {};
  for (const r of rows) statusCount[r.status] = (statusCount[r.status] ?? 0) + 1;

  const problems: string[] = [];

  // 1. HTTP: toda resposta definitiva corresponde ao que ficou no banco.
  for (const [ext, done] of httpDone) {
    const row = byExt.get(ext);
    if (!row) problems.push(`HTTP ${ext}: respondido ${done.status}, mas não existe no banco`);
    else if (row.id !== done.transactionId || row.status !== done.status) {
      problems.push(`HTTP ${ext}: respondido ${done.status}/${done.transactionId}, banco ${row.status}/${row.id}`);
    }
  }
  // 2. Fila: toda mensagem distinta foi decidida (PROCESSED/REJECTED/FAILED) ou está na DLQ. Nenhuma sumiu.
  let sqsLost = 0;
  for (const [ext] of sqsOps) {
    const row = byExt.get(ext);
    if (!row && !dlqExternal.has(ext)) {
      sqsLost++;
      if (sqsLost <= 5) problems.push(`fila ${ext}: não está no banco nem na DLQ (perdida)`);
    }
  }
  // 3. Nada pendurado.
  const stuck = rows.filter((r) => r.status === 'PENDING' || r.status === 'PENDING_REFERENCE').length;
  if (stuck > 0) problems.push(`${stuck} transações pendentes depois de estabilizar`);

  // 4. Por carteira: saldo = 1000 − apostas PROCESSED; e saldo = ledger. Nenhum débito duplicado ou perdido.
  const walletIds = wallets.map((w) => w.id);
  const perWallet: Array<{ id: string; balance: string; processed: number; entries: number; ledger_after: string | null }> =
    await db`
      select w.id, w.balance::text as balance,
             (select count(*)::int from wager_transactions t
               where t.wallet_id = w.id and t.kind = 'BET' and t.status = 'PROCESSED') as processed,
             (select count(*)::int from wallet_ledger_entries e where e.wallet_id = w.id) as entries,
             (select e.balance_after::text from wallet_ledger_entries e
               where e.wallet_id = w.id order by e.wallet_version desc limit 1) as ledger_after
        from wallets w where w.id in ${db(walletIds)}`;
  let walletsOk = 0;
  for (const w of perWallet) {
    const expected = (1000 - w.processed).toFixed(2);
    const ok = w.balance === expected && w.ledger_after === w.balance && w.entries === w.processed + 1;
    if (ok) walletsOk++;
    else problems.push(`wallet ${w.id}: saldo ${w.balance}, esperado ${expected}, ledger ${w.ledger_after}, lançamentos ${w.entries}/${w.processed + 1}`);
  }

  // 5. Eventos: toda transação decidida tem o evento publicado (nenhum perdido).
  const [{ missing_events }] = await db`
    select count(*)::int as missing_events from wager_transactions t
     where t.provider_id = ${PROVIDER} and t.external_transaction_id like ${RUN + '-%'}
       and t.status in ('PROCESSED', 'REJECTED')
       and not exists (select 1 from outbox_messages o
                        where o.payload->'data'->>'transactionId' = t.id::text
                          and o.event_type in ('WagerTransactionProcessed', 'WagerTransactionRejected')
                          and o.published_at is not null)`;
  if (missing_events > 0) problems.push(`${missing_events} transações decididas sem evento publicado`);

  const summary = {
    run: RUN,
    counters,
    http: { definitive: httpDone.size },
    sqs: { distinctMessages: sqsOps.size, inDlq: dlqExternal.size, dlqCodes: [...new Set(dlqExternal.values())], lost: sqsLost },
    transactionsByStatus: statusCount,
    wallets: { consistent: walletsOk, total: perWallet.length },
    missingEvents: missing_events,
    problems: problems.slice(0, 20),
    verdict: problems.length === 0 && counters.http500 === 0 && counters.replayMismatches === 0 ? 'OK' : 'FALHOU',
  };
  console.log(JSON.stringify(summary, null, 2));
  await db.close();
  if (summary.verdict !== 'OK') process.exit(1);
}

await main();
