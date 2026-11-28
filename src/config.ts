function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function optional(name: string, fallback: string): string {
  const value = process.env[name];
  return value === undefined || value === '' ? fallback : value;
}

export const config = {
  port: Number.parseInt(optional('PORT', '3000'), 10),
  instanceId: optional('INSTANCE_ID', optional('HOSTNAME', 'local')),
  database: {
    url: required('DATABASE_URL'),
  },
  aws: {
    region: optional('AWS_REGION', 'us-east-1'),
    endpoint: process.env.AWS_ENDPOINT_URL,
    accessKeyId: optional('AWS_ACCESS_KEY_ID', 'test'),
    secretAccessKey: optional('AWS_SECRET_ACCESS_KEY', 'test'),
  },
  queues: {
    wagerTransactions: optional('SQS_WAGER_QUEUE_NAME', 'wager-transactions.fifo'),
    wagerTransactionsDlq: optional('SQS_WAGER_DLQ_NAME', 'wager-transactions-dlq.fifo'),
  },
} as const;
