/**
 * Gera um UUIDv7 (RFC 9562): 48 bits de timestamp em ms + bits aleatórios.
 *
 * Por que v7 e não v4: os ids crescem com o tempo, o que mantém os índices
 * B-tree do PostgreSQL compactos e dá uma ordem estável para a paginação por
 * cursor do ledger.
 */
export function newId(now: number = Date.now()): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);

  let timestamp = BigInt(now);
  for (let i = 5; i >= 0; i--) {
    bytes[i] = Number(timestamp & 0xffn);
    timestamp >>= 8n;
  }
  bytes[6] = 0x70 | (bytes[6]! & 0x0f); // versão 7
  bytes[8] = 0x80 | (bytes[8]! & 0x3f); // variante RFC

  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export const UUID_V7_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
