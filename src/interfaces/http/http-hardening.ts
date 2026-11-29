import type { NextFunction, Request, Response } from 'express';
import type { NestExpressApplication } from '@nestjs/platform-express';

/**
 * Ajustes de segurança HTTP, aplicados na aplicação (e não só no nginx) para
 * valerem também quando uma réplica é acessada direto:
 * - sem `X-Powered-By: Express`: não anuncia a tecnologia;
 * - `X-Content-Type-Options: nosniff`: o corpo é sempre JSON, nunca interpretado como outra coisa;
 * - `Cache-Control: no-store`: saldo e extrato não ficam em cache de proxy ou cliente.
 */
export function applyHttpHardening(app: NestExpressApplication): void {
  app.disable('x-powered-by');
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
}
