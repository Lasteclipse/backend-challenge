import { Money } from '../shared/money.ts';
import { InvalidArgumentError, InvalidTransactionStateError } from '../shared/domain-error.ts';
import { requireNonEmpty } from '../shared/guards.ts';
import { newId } from '../shared/id.ts';
import { LedgerDirection, invertDirection } from '../wallet/wallet-ledger-entry.ts';
import { FailureCode } from './failure-code.ts';
import { canonicalJson, sha256Hex } from './payload-hash.ts';

export enum WagerTransactionKind {
  /** Interno: crédito de abertura da wallet. Não pode ser submetido pela API nem pela fila. */
  Opening = 'OPENING',
  Bet = 'BET',
  Win = 'WIN',
  Loss = 'LOSS',
  Refund = 'REFUND',
  Rollback = 'ROLLBACK',
}

export enum WagerTransactionStatus {
  Pending = 'PENDING',
  PendingReference = 'PENDING_REFERENCE',
  Processed = 'PROCESSED',
  Rejected = 'REJECTED',
  Failed = 'FAILED',
}

/** Tipos que podem chegar de fora (API ou fila). */
export const EXTERNAL_KINDS: readonly WagerTransactionKind[] = [
  WagerTransactionKind.Bet,
  WagerTransactionKind.Win,
  WagerTransactionKind.Loss,
  WagerTransactionKind.Refund,
  WagerTransactionKind.Rollback,
];

const TERMINAL: ReadonlySet<WagerTransactionStatus> = new Set([
  WagerTransactionStatus.Processed,
  WagerTransactionStatus.Rejected,
  WagerTransactionStatus.Failed,
]);

/**
 * Transições válidas. Estados terminais não têm saída.
 *
 *   PENDING            -> PENDING_REFERENCE | PROCESSED | REJECTED | FAILED
 *   PENDING_REFERENCE  -> PROCESSED | REJECTED | FAILED
 */
const TRANSITIONS: Readonly<Record<WagerTransactionStatus, readonly WagerTransactionStatus[]>> = {
  [WagerTransactionStatus.Pending]: [
    WagerTransactionStatus.PendingReference,
    WagerTransactionStatus.Processed,
    WagerTransactionStatus.Rejected,
    WagerTransactionStatus.Failed,
  ],
  [WagerTransactionStatus.PendingReference]: [
    WagerTransactionStatus.Processed,
    WagerTransactionStatus.Rejected,
    WagerTransactionStatus.Failed,
  ],
  [WagerTransactionStatus.Processed]: [],
  [WagerTransactionStatus.Rejected]: [],
  [WagerTransactionStatus.Failed]: [],
};

export interface CreateWagerTransactionProps {
  id?: string;
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  payloadHash: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: Money;
  referenceExternalTransactionId?: string | undefined;
  at: Date;
}

export interface OpeningTransactionProps {
  id?: string;
  walletId: string;
  playerId: string;
  money: Money;
  at: Date;
}

export interface WagerTransactionState {
  id: string;
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  payloadHash: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: Money;
  referenceExternalTransactionId: string | undefined;
  createdAt: Date;
  status: WagerTransactionStatus;
  referenceTransactionId: string | undefined;
  failureCode: FailureCode | undefined;
  processedAt: Date | undefined;
}

export const INTERNAL_PROVIDER_ID = 'internal';

export class WagerTransaction {
  private constructor(
    public readonly id: string,
    public readonly providerId: string,
    public readonly externalTransactionId: string,
    public readonly idempotencyKey: string,
    public readonly payloadHash: string,
    public readonly walletId: string,
    public readonly playerId: string,
    public readonly roundId: string,
    public readonly gameId: string,
    public readonly kind: WagerTransactionKind,
    public readonly money: Money,
    /** id no provedor, não o id interno */
    public readonly referenceExternalTransactionId: string | undefined,
    public readonly createdAt: Date,
    private _status: WagerTransactionStatus,
    private _referenceTransactionId?: string,
    private _failureCode?: FailureCode,
    private _processedAt?: Date,
  ) {}

  /**
   * Operação vinda de um provedor. Nasce em PENDING.
   *
   * - OPENING é recusado (é interno; use `opening()`);
   * - REFUND e ROLLBACK exigem referência; BET não aceita referência;
   *   WIN e LOSS aceitam referência opcional (a BET da rodada);
   * - valor positivo, exceto LOSS, que aceita zero (não move saldo).
   */
  static create(props: CreateWagerTransactionProps): WagerTransaction {
    for (const field of [
      'providerId',
      'externalTransactionId',
      'idempotencyKey',
      'payloadHash',
      'walletId',
      'playerId',
      'roundId',
      'gameId',
    ] as const) {
      requireNonEmpty(props[field], field);
    }
    if (!EXTERNAL_KINDS.includes(props.kind)) {
      throw new InvalidArgumentError(`kind "${String(props.kind)}" cannot be submitted by a provider`);
    }

    const reference = props.referenceExternalTransactionId;
    if (reference !== undefined) requireNonEmpty(reference, 'referenceExternalTransactionId');
    if (requiresReference(props.kind) && reference === undefined) {
      throw new InvalidArgumentError(`${props.kind} requires referenceExternalTransactionId`);
    }
    if (props.kind === WagerTransactionKind.Bet && reference !== undefined) {
      throw new InvalidArgumentError('BET cannot reference another transaction');
    }
    if (reference !== undefined && reference === props.externalTransactionId) {
      throw new InvalidArgumentError('a transaction cannot reference itself');
    }

    const amountOk =
      props.kind === WagerTransactionKind.Loss ? !props.money.isNegative() : props.money.isPositive();
    if (!amountOk) {
      throw new InvalidArgumentError(`${props.kind} amount must be ${props.kind === WagerTransactionKind.Loss ? 'zero or positive' : 'positive'}`);
    }

    return new WagerTransaction(
      props.id ?? newId(props.at.getTime()),
      props.providerId,
      props.externalTransactionId,
      props.idempotencyKey,
      props.payloadHash,
      props.walletId,
      props.playerId,
      props.roundId,
      props.gameId,
      props.kind,
      props.money,
      reference,
      props.at,
      WagerTransactionStatus.Pending,
    );
  }

  /** Transação interna de abertura da wallet. Usada só pelo caso de uso de criar wallet. */
  static opening(props: OpeningTransactionProps): WagerTransaction {
    requireNonEmpty(props.walletId, 'walletId');
    requireNonEmpty(props.playerId, 'playerId');
    if (!props.money.isPositive()) {
      throw new InvalidArgumentError('OPENING amount must be positive');
    }
    const externalId = `opening:${props.walletId}`;
    const payloadHash = sha256Hex(
      canonicalJson({ kind: WagerTransactionKind.Opening, walletId: props.walletId, money: props.money.toJSON() }),
    );
    return new WagerTransaction(
      props.id ?? newId(props.at.getTime()),
      INTERNAL_PROVIDER_ID,
      externalId,
      `${INTERNAL_PROVIDER_ID}:${externalId}`,
      payloadHash,
      props.walletId,
      props.playerId,
      'opening',
      'internal',
      WagerTransactionKind.Opening,
      props.money,
      undefined,
      props.at,
      WagerTransactionStatus.Pending,
    );
  }

  static rehydrate(state: WagerTransactionState): WagerTransaction {
    return new WagerTransaction(
      state.id,
      state.providerId,
      state.externalTransactionId,
      state.idempotencyKey,
      state.payloadHash,
      state.walletId,
      state.playerId,
      state.roundId,
      state.gameId,
      state.kind,
      state.money,
      state.referenceExternalTransactionId,
      state.createdAt,
      state.status,
      state.referenceTransactionId,
      state.failureCode,
      state.processedAt,
    );
  }

  get status(): WagerTransactionStatus {
    return this._status;
  }
  get referenceTransactionId(): string | undefined {
    return this._referenceTransactionId;
  }
  get failureCode(): FailureCode | undefined {
    return this._failureCode;
  }
  get processedAt(): Date | undefined {
    return this._processedAt;
  }

  // ---- transições

  markProcessed(referenceTransactionId: string | undefined, at: Date): void {
    this.transitionTo(WagerTransactionStatus.Processed);
    this._referenceTransactionId = referenceTransactionId;
    this._processedAt = at;
  }

  markPendingReference(): void {
    this.transitionTo(WagerTransactionStatus.PendingReference);
  }

  reject(code: FailureCode): void {
    this.transitionTo(WagerTransactionStatus.Rejected);
    this._failureCode = code;
  }

  fail(code: FailureCode): void {
    this.transitionTo(WagerTransactionStatus.Failed);
    this._failureCode = code;
  }

  // ---- consultas

  isTerminal(): boolean {
    return TERMINAL.has(this._status);
  }

  affectsBalance(): boolean {
    return this.kind !== WagerTransactionKind.Loss;
  }

  requiresReference(): boolean {
    return requiresReference(this.kind);
  }

  matchesPayload(payloadHash: string): boolean {
    return this.payloadHash === payloadHash;
  }

  /**
   * Direção do lançamento que esta transação gera.
   * ROLLBACK é o inverso da direção da referência, por isso a exige.
   * LOSS não gera lançamento.
   */
  ledgerDirectionFor(reference?: WagerTransaction): LedgerDirection {
    switch (this.kind) {
      case WagerTransactionKind.Bet:
        return LedgerDirection.Debit;
      case WagerTransactionKind.Opening:
      case WagerTransactionKind.Win:
      case WagerTransactionKind.Refund:
        return LedgerDirection.Credit;
      case WagerTransactionKind.Rollback:
        if (!reference) throw new InvalidArgumentError('ROLLBACK direction requires the reference transaction');
        if (reference.kind === WagerTransactionKind.Rollback || reference.kind === WagerTransactionKind.Loss) {
          throw new InvalidArgumentError(`ROLLBACK cannot invert a ${reference.kind}`);
        }
        return invertDirection(reference.ledgerDirectionFor());
      case WagerTransactionKind.Loss:
        throw new InvalidArgumentError('LOSS does not produce a ledger entry');
    }
  }

  private transitionTo(next: WagerTransactionStatus): void {
    if (!TRANSITIONS[this._status].includes(next)) {
      throw new InvalidTransactionStateError(this._status, next);
    }
    this._status = next;
  }
}

function requiresReference(kind: WagerTransactionKind): boolean {
  return kind === WagerTransactionKind.Refund || kind === WagerTransactionKind.Rollback;
}
