import { Inject, Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthenticationRequiredError, ForbiddenError } from '../../application/errors.ts';
import { metrics } from '../../infrastructure/observability/metrics.ts';
import {
  ACCESS_METADATA,
  CALLER_IDENTITY_PORT,
  canAccess,
  type Access,
  type AuthenticatedRequest,
  type CallerIdentityPort,
} from './auth/identity.ts';

/**
 * Guard dos endpoints de negócio (health checks e /metrics não o usam).
 *
 * 1. autentica: Authorization: Bearer <JWT do Keycloak> → identidade (401 se inválido);
 * 2. autoriza pelo `@Authorize(...)` da rota (403 se o papel não serve);
 * 3. deixa a identidade na requisição: os controllers conferem, com ela, que o
 *    provedor só age em nome de si mesmo (403 PROVIDER_MISMATCH).
 *
 * Sem `@Authorize`, a rota exige operador ou provedor autenticado.
 */
@Injectable()
export class ProviderAuthGuard implements CanActivate {
  constructor(
    @Inject(CALLER_IDENTITY_PORT) private readonly identities: CallerIdentityPort,
    @Inject(Reflector) private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest & { headers: Record<string, string | undefined> }>();
    const identity = await this.identities.resolve(req.headers.authorization);
    if (!identity) {
      metrics.authFailures.inc({ reason: req.headers.authorization ? 'invalid_token' : 'missing_token' });
      throw new AuthenticationRequiredError();
    }

    const access =
      this.reflector.getAllAndOverride<Access | undefined>(ACCESS_METADATA, [context.getHandler(), context.getClass()]) ??
      'operator-or-provider';
    if (!canAccess(identity, access)) {
      metrics.authFailures.inc({ reason: 'forbidden_role' });
      throw new ForbiddenError('FORBIDDEN', `this route requires the ${access} role`);
    }
    req.identity = identity;
    return true;
  }
}

/** AUTH_MODE=disabled: todo chamador é tratado como irrestrito. Só desenvolvimento e testes. */
export class DisabledAuthentication implements CallerIdentityPort {
  async resolve(): Promise<{ subject: string; operator: boolean; unrestricted: boolean }> {
    return { subject: 'auth-disabled', operator: true, unrestricted: true };
  }
}
