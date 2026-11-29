import { SQSClient } from '@aws-sdk/client-sqs';
import { config } from '../../config.ts';

export const SQS_CLIENT = Symbol('SQS_CLIENT');

export function createSqsClient(): SQSClient {
  return new SQSClient({
    region: config.aws.region,
    // Sem isto, o SDK espera para sempre: num SQS que aceita a conexão e não
    // responde, o publisher ficaria pendurado com a transação aberta, e só um
    // restart o destravaria. 30 s cobre o long polling (20 s) do consumer.
    requestHandler: { connectionTimeout: 3_000, requestTimeout: 30_000 },
    ...(config.aws.endpoint ? { endpoint: config.aws.endpoint } : {}),
    credentials: {
      accessKeyId: config.aws.accessKeyId,
      secretAccessKey: config.aws.secretAccessKey,
    },
  });
}
