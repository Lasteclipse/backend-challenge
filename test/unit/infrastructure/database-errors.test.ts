import { describe, expect, test } from 'bun:test';
import { DriverException } from '@mikro-orm/core';
import { TransientInfrastructureError } from '../../../src/application/errors.ts';
import { translateDatabaseError } from '../../../src/infrastructure/persistence/pg-unit-of-work.ts';

/** Erro como o driver o entrega: Error com (ou sem) `code`. */
const driverError = (message: string, code?: string) => Object.assign(new Error(message), code ? { code } : {});
const wrapped = (inner: Error) => new DriverException(inner);

describe('tradução de erros do banco', () => {
  test.each([
    ['reinício do servidor (57P01)', driverError('terminating connection due to administrator command', '57P01')],
    ['banco subindo (57P03)', driverError('the database system is starting up', '57P03')],
    ['conexão recusada', driverError('connect ECONNREFUSED 172.18.0.2:5432', 'ECONNREFUSED')],
    ['conexão resetada', driverError('read ECONNRESET', 'ECONNRESET')],
    // Achado do teste de caos: sem SQLSTATE nem código, embrulhado pelo MikroORM.
    ['conexão do pool já caída (sem código)', wrapped(driverError('Client has encountered a connection error and is not queryable'))],
    ['conexão encerrada no meio (sem código)', wrapped(driverError('Connection terminated unexpectedly'))],
  ])('%s → falha transitória (503, reenviar)', (_, err) => {
    const t = translateDatabaseError(err);
    expect(t).toBeInstanceOf(TransientInfrastructureError);
    expect((t as TransientInfrastructureError).reason).toBe('DATABASE_UNAVAILABLE');
  });

  test('erro de SQL comum continua sendo o próprio erro (não vira "reenvie")', () => {
    const err = wrapped(driverError('column "x" does not exist', '42703'));
    expect(translateDatabaseError(err)).toBe(err);
  });
});
