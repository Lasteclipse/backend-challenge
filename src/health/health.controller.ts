import { Controller, Get, HttpCode, HttpStatus, Inject, Res } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/postgresql';
import { GetQueueUrlCommand, type SQSClient } from '@aws-sdk/client-sqs';
import type { Response } from 'express';
import { config } from '../config.ts';
import { SQS_CLIENT } from '../infrastructure/messaging/sqs.client.ts';

type CheckResult = { status: 'up' | 'down'; error?: string };

const CHECK_TIMEOUT_MS = 2_000;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`timeout after ${ms}ms`)), ms)),
  ]);
}

async function check(fn: () => Promise<unknown>): Promise<CheckResult> {
  try {
    await withTimeout(fn(), CHECK_TIMEOUT_MS);
    return { status: 'up' };
  } catch (err) {
    return { status: 'down', error: err instanceof Error ? err.message : String(err) };
  }
}

@Controller('health')
export class HealthController {
  constructor(
    private readonly orm: MikroORM,
    @Inject(SQS_CLIENT) private readonly sqs: SQSClient,
  ) {}

  /** Processo vivo — não toca dependências externas. */
  @Get('live')
  @HttpCode(HttpStatus.OK)
  live() {
    return { status: 'ok', instance: config.instanceId };
  }

  /** Pronto para receber tráfego — PostgreSQL e SQS alcançáveis. */
  @Get('ready')
  async ready(@Res({ passthrough: true }) res: Response) {
    const [postgres, sqs] = await Promise.all([
      check(() => this.orm.em.getConnection().execute('select 1')),
      check(() =>
        this.sqs.send(new GetQueueUrlCommand({ QueueName: config.queues.wagerTransactions })),
      ),
    ]);
    const ok = postgres.status === 'up' && sqs.status === 'up';
    res.status(ok ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE);
    return { status: ok ? 'ok' : 'unavailable', instance: config.instanceId, checks: { postgres, sqs } };
  }
}
