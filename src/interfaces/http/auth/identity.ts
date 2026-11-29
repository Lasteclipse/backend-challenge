import { SetMetadata, createParamDecorator, type ExecutionContext } from '@nestjs/common';
import { ForbiddenError } from '../../../application/errors.ts';
import { metrics } from '../../../infrastructure/observability/metrics.ts';

/**
 * Quem está chamando, já autenticado pelo guard.
 *
 * - provedor de jogo: token com o claim `provider_id` (um client por provedor no Keycloak);
 * - operação/backoffice: token com o papel de realm `operator`;
 * - `unrestricted`: autenticação desligada (AUTH_MODE=disabled, só para
 *   desenvolvimento e testes), em que nenhuma checagem de provedor se aplica.
 */
export interface CallerIdentity {
  subject: string;
  providerId?: string | undefined;
  operator: boolean;
  unrestricted?: boolean;
}

/** Porta de autenticação: header Authorization → identidade. `undefined` = credencial inválida. */
export interface CallerIdentityPort {
  /** Lança IdentityProviderUnavailableError se o IdP não puder ser consultado. */
  resolve(authorizationHeader: string | undefined): Promise<CallerIdentity | undefined>;
}
export const CALLER_IDENTITY_PORT = Symbol('CALLER_IDENTITY_PORT');

/** Quem pode chamar a rota. */
export type Access = 'operator' | 'provider' | 'operator-or-provider';
export const ACCESS_METADATA = 'auth:access';
export const Authorize = (access: Access) => SetMetadata(ACCESS_METADATA, access);

export function canAccess(identity: CallerIdentity, access: Access): boolean {
  if (identity.unrestricted) return true;
  const isProvider = identity.providerId !== undefined;
  switch (access) {
    case 'operator':
      return identity.operator;
    case 'provider':
      return isProvider;
    case 'operator-or-provider':
      return identity.operator || isProvider;
  }
}

/** O provedor autenticado só age em nome de si mesmo. O operador lê de qualquer um. */
export function assertActsFor(identity: CallerIdentity, providerId: string, options: { operatorAllowed: boolean }): void {
  if (identity.unrestricted) return;
  if (options.operatorAllowed && identity.operator) return;
  if (identity.providerId !== providerId) {
    metrics.authFailures.inc({ reason: 'provider_mismatch' });
    throw new ForbiddenError('PROVIDER_MISMATCH', `authenticated as provider "${identity.providerId ?? '-'}", not "${providerId}"`);
  }
}

/** O provedor enxerga a transação? (Operador e modo sem autenticação enxergam todas.) */
export function canSeeProviderData(identity: CallerIdentity, providerId: string): boolean {
  return identity.unrestricted === true || identity.operator || identity.providerId === providerId;
}

export interface AuthenticatedRequest {
  identity?: CallerIdentity;
}

/** Injeta a identidade autenticada num parâmetro do controller. */
export const Caller = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): CallerIdentity => {
    const identity = ctx.switchToHttp().getRequest<AuthenticatedRequest>().identity;
    if (!identity) throw new Error('Caller used on a route without the auth guard');
    return identity;
  },
);
