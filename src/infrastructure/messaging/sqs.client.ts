import { SQSClient } from '@aws-sdk/client-sqs';
import { config } from '../../config.ts';

export const SQS_CLIENT = Symbol('SQS_CLIENT');

export function createSqsClient(): SQSClient {
  return new SQSClient({
    region: config.aws.region,
    ...(config.aws.endpoint ? { endpoint: config.aws.endpoint } : {}),
    credentials: {
      accessKeyId: config.aws.accessKeyId,
      secretAccessKey: config.aws.secretAccessKey,
    },
  });
}
