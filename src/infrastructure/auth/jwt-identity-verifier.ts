import { createRemoteJWKSet, errors, jwtVerify, type JWTPayload } from 'jose';
import { IdentityProviderUnavailableError } from '../../application/errors.ts';
import type { CallerIdentity, CallerIdentityPort } from '../../interfaces/http/auth/identity.ts';

export interface JwtVerifierOptions {
  /** Emissor esperado (`iss`), ex.: http://keycloak:8080/realms/wagering. */
  issuer: string;
  /** Endereço das chaves públicas do realm (JWKS). */
  jwksUrl: string;
  /** Audiência esperada (`aud`): os tokens têm de ter sido emitidos PARA esta API. */
  audience: string;
  /** Papel de realm que identifica a operação (backoffice). */
  operatorRole?: string;
}

const BEARER = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/;
const PROVIDER_ID = /^[A-Za-z0-9._:-]{1,255}$/;

/**
 * Valida o JWT emitido pelo Identity Provider (Keycloak, fluxo client
 * credentials) com a chave pública do realm. Nada de segredo compartilhado nem
 * de tabela de usuários: quem emite e revoga credenciais é o IdP.
 *
 * Confere assinatura (só RS256), emissor, audiência e validade (`exp`/`nbf`,
 * com 5 s de tolerância de relógio). As chaves ficam em cache e são buscadas de
 * novo quando aparece um `kid` desconhecido (rotação de chave).
 *
 * Token inválido → `undefined` (401). IdP inacessível → IdentityProviderUnavailableError (503):
 * o problema não é do cliente, e reenviar depois é seguro.
 */
export class JwtIdentityVerifier implements CallerIdentityPort {
  private readonly jwks: ReturnType<typeof createRemoteJWKSet>;
  private readonly operatorRole: string;

  constructor(private readonly options: JwtVerifierOptions) {
    this.jwks = createRemoteJWKSet(new URL(options.jwksUrl), {
      timeoutDuration: 2_000,
      cooldownDuration: 30_000,
      cacheMaxAge: 10 * 60_000,
    });
    this.operatorRole = options.operatorRole ?? 'operator';
  }

  async resolve(authorizationHeader: string | undefined): Promise<CallerIdentity | undefined> {
    const token = authorizationHeader ? BEARER.exec(authorizationHeader)?.[1] : undefined;
    if (!token) return undefined;

    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(token, this.jwks, {
        issuer: this.options.issuer,
        audience: this.options.audience,
        algorithms: ['RS256'],
        clockTolerance: 5,
      }));
    } catch (err) {
      // Erro do próprio token (assinatura, emissor, expirado...) → 401.
      if (err instanceof errors.JOSEError && !(err instanceof errors.JWKSTimeout)) return undefined;
      // Rede, timeout ou resposta inválida do IdP → 503.
      throw new IdentityProviderUnavailableError(err);
    }

    // Segunda barreira, além da audiência: só access token. O Keycloak marca
    // ID token e refresh token com outro `typ` ("ID", "Refresh").
    if (payload.typ !== undefined && payload.typ !== 'Bearer') return undefined;

    const providerClaim = payload.provider_id;
    const providerId = typeof providerClaim === 'string' && PROVIDER_ID.test(providerClaim) ? providerClaim : undefined;
    const roles = (payload.realm_access as { roles?: unknown } | undefined)?.roles;
    const operator = Array.isArray(roles) && roles.includes(this.operatorRole);
    const subject = typeof payload.azp === 'string' ? payload.azp : (payload.sub ?? 'unknown');
    return { subject, providerId, operator };
  }
}
