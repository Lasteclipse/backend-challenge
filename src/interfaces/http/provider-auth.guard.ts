import { Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';

/**
 * Identidade do provedor que fez a chamada. Ponto de extensão da autenticação
 * (ARCHITECTURE.md, seção 14): numa implementação real, vem do token OIDC
 * (Keycloak, fluxo client credentials) validado pelo guard.
 */
export interface ProviderIdentity {
  providerId: string;
}

export interface ProviderIdentityPort {
  /** Resolve a identidade a partir do header Authorization; `undefined` = não autenticado. */
  resolve(authorizationHeader: string | undefined): Promise<ProviderIdentity | undefined>;
}

/**
 * Guard dos endpoints de negócio. Hoje é **no-op de propósito**: a
 * autenticação não pontua no desafio e foi documentada como decisão.
 *
 * Para ativar: injetar um ProviderIdentityPort real, recusar com 401 quando
 * `resolve` devolver `undefined` e, nas rotas de transação, recusar com 403
 * quando o `providerId` do corpo for diferente do provedor autenticado.
 * Health checks não usam este guard.
 */
@Injectable()
export class ProviderAuthGuard implements CanActivate {
  canActivate(_context: ExecutionContext): boolean {
    return true;
  }
}
