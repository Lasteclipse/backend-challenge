/**
 * Tokens do Keycloak para os scripts (carga, caos, e2e): fluxo client
 * credentials, com cache e renovação 60 s antes de expirar. Reenvia em caso de
 * falha de rede (o Keycloak pode estar subindo).
 *
 * Clients do realm local: provider-a, provider-b (provedores) e backoffice
 * (papel operator). Segredo = `<clientId>-secret` (só ambiente local).
 */
const TOKEN_URL =
  process.env.KEYCLOAK_TOKEN_URL ?? 'http://keycloak:8080/realms/wagering/protocol/openid-connect/token';

const cache = new Map<string, { token: string; renewAt: number }>();

export async function bearer(clientId: string, secret = `${clientId}-secret`): Promise<string> {
  const hit = cache.get(clientId);
  if (hit && Date.now() < hit.renewAt) return hit.token;
  let lastError: unknown;
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      const res = await fetch(TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: secret }),
      });
      if (res.ok) {
        const body = (await res.json()) as { access_token: string; expires_in: number };
        cache.set(clientId, { token: body.access_token, renewAt: Date.now() + (body.expires_in - 60) * 1000 });
        return body.access_token;
      }
      if (res.status === 400 || res.status === 401) throw new Error(`Keycloak recusou ${clientId}: ${res.status}`);
      lastError = new Error(`Keycloak respondeu ${res.status}`);
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Keycloak recusou')) throw err;
      lastError = err;
    }
    await Bun.sleep(1000);
  }
  throw new Error(`sem token para ${clientId}: ${String(lastError)}`);
}

/** Header Authorization pronto. */
export async function authHeader(clientId: string): Promise<Record<string, string>> {
  return { authorization: `Bearer ${await bearer(clientId)}` };
}
