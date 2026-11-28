import { Controller, Get, Header } from '@nestjs/common';
import { registry } from '../../infrastructure/observability/metrics.ts';

/**
 * Métricas no formato Prometheus. Aberto como os health checks: em produção,
 * fica restrito à rede interna (scrape do Prometheus), não exposto no balanceador público.
 */
@Controller('metrics')
export class MetricsController {
  @Get()
  @Header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
  render(): Promise<string> {
    return registry.render();
  }
}
