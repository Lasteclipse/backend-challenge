import { InvalidArgumentError } from '../shared/domain-error.ts';
import { requireNonEmpty } from '../shared/guards.ts';

export interface ReceiveInboxProps {
  messageId: string;
  consumerName: string;
  payloadHash: string;
  receivedAt: Date;
}

export interface InboxMessageState extends ReceiveInboxProps {
  processedAt: Date | undefined;
}

/**
 * Registro de mensagem recebida da fila, chave (consumerName, messageId).
 * Gravado na mesma transação do processamento: se a mensagem voltar (o SQS
 * entrega pelo menos uma vez), o registro existente prova que já foi feita.
 */
export class InboxMessage {
  private constructor(
    public readonly messageId: string,
    public readonly consumerName: string,
    public readonly payloadHash: string,
    public readonly receivedAt: Date,
    private _processedAt?: Date,
  ) {}

  static receive(props: ReceiveInboxProps): InboxMessage {
    return new InboxMessage(
      requireNonEmpty(props.messageId, 'messageId'),
      requireNonEmpty(props.consumerName, 'consumerName'),
      requireNonEmpty(props.payloadHash, 'payloadHash', 64),
      props.receivedAt,
    );
  }

  static rehydrate(state: InboxMessageState): InboxMessage {
    return new InboxMessage(state.messageId, state.consumerName, state.payloadHash, state.receivedAt, state.processedAt);
  }

  get processedAt(): Date | undefined {
    return this._processedAt;
  }

  isProcessed(): boolean {
    return this._processedAt !== undefined;
  }

  markProcessed(at: Date): void {
    if (this.isProcessed()) throw new InvalidArgumentError(`inbox message ${this.messageId} already processed`);
    this._processedAt = at;
  }
}
