/**
 * Gera docker/keycloak/wagering-realm.json (importado pelo Keycloak na subida).
 * Um client por provedor de jogo (client credentials, claim provider_id fixo),
 * mais o client `backoffice` com o papel de realm `operator`. Todos os tokens
 * levam a audiência `wagering-api`. Segredos só de ambiente local.
 *
 * Uso: bun run scripts/build-realm.ts
 */
const AUDIENCE = 'wagering-api';
const PROVIDERS = ['provider-a', 'provider-b'];

const audienceMapper = {
  name: 'audience-wagering-api',
  protocol: 'openid-connect',
  protocolMapper: 'oidc-audience-mapper',
  config: { 'included.custom.audience': AUDIENCE, 'access.token.claim': 'true', 'id.token.claim': 'false', 'introspection.token.claim': 'true' },
};

const serviceClient = (clientId: string, mappers: unknown[]) => ({
  clientId,
  name: clientId,
  enabled: true,
  protocol: 'openid-connect',
  publicClient: false,
  clientAuthenticatorType: 'client-secret',
  secret: `${clientId}-secret`,
  serviceAccountsEnabled: true,
  standardFlowEnabled: false,
  implicitFlowEnabled: false,
  directAccessGrantsEnabled: false,
  protocolMappers: mappers,
});

const realm = {
  realm: 'wagering',
  enabled: true,
  // 15 min: os scripts de carga renovam o token antes de expirar.
  accessTokenLifespan: 900,
  sslRequired: 'none',
  roles: { realm: [{ name: 'operator', description: 'Operação/backoffice: abre carteiras, reconcilia, vê o balancete' }] },
  clients: [
    ...PROVIDERS.map((p) =>
      serviceClient(p, [
        audienceMapper,
        {
          name: 'provider-id',
          protocol: 'openid-connect',
          protocolMapper: 'oidc-hardcoded-claim-mapper',
          config: { 'claim.name': 'provider_id', 'claim.value': p, 'jsonType.label': 'String', 'access.token.claim': 'true', 'id.token.claim': 'false', 'introspection.token.claim': 'true' },
        },
      ]),
    ),
    serviceClient('backoffice', [audienceMapper]),
  ],
  users: [
    ...PROVIDERS.map((p) => ({ username: `service-account-${p}`, enabled: true, serviceAccountClientId: p, realmRoles: [] })),
    { username: 'service-account-backoffice', enabled: true, serviceAccountClientId: 'backoffice', realmRoles: ['operator'] },
  ],
};

await Bun.write('docker/keycloak/wagering-realm.json', JSON.stringify(realm, null, 2) + '\n');
console.log('docker/keycloak/wagering-realm.json gerado');

export {};
