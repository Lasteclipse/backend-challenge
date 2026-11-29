/**
 * Registro mínimo de métricas no formato texto do Prometheus (exposition 0.0.4):
 * contadores e gauges com labels, e histogramas com buckets fixos.
 */

type Labels = Record<string, string>;

function labelKey(labels: Labels): string {
  return Object.keys(labels)
    .sort()
    .map((k) => `${k}="${String(labels[k]).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`)
    .join(',');
}

function line(name: string, key: string, value: number): string {
  return `${name}${key ? `{${key}}` : ''} ${Number.isFinite(value) ? value : 0}`;
}

interface Metric {
  render(): Promise<string[]> | string[];
}

export class Counter implements Metric {
  private readonly values = new Map<string, number>();
  constructor(
    readonly name: string,
    readonly help: string,
  ) {}

  inc(labels: Labels = {}, by = 1): void {
    const key = labelKey(labels);
    this.values.set(key, (this.values.get(key) ?? 0) + by);
  }

  get(labels: Labels = {}): number {
    return this.values.get(labelKey(labels)) ?? 0;
  }

  render(): string[] {
    const out = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`];
    for (const [key, value] of this.values) out.push(line(this.name, key, value));
    return out;
  }
}

/** Gauge que pode ser definido direto ou calculado na hora da leitura (`collect`). */
export class Gauge implements Metric {
  private readonly values = new Map<string, number>();
  constructor(
    readonly name: string,
    readonly help: string,
    private readonly collect?: () => Promise<Array<{ labels?: Labels; value: number }>>,
  ) {}

  set(value: number, labels: Labels = {}): void {
    this.values.set(labelKey(labels), value);
  }

  /** Calculado na hora da coleta (fonte externa)? */
  get collected(): boolean {
    return this.collect !== undefined;
  }

  async render(): Promise<string[]> {
    const out = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} gauge`];
    if (this.collect) {
      // Cada leitura substitui a anterior. Fonte indisponível → a série SOME
      // (o Prometheus marca como ausente), em vez de repetir um valor velho
      // como se fosse atual: "7 pendentes" de 10 minutos atrás engana mais
      // do que nenhum número.
      this.values.clear();
      try {
        for (const s of await this.collect()) this.values.set(labelKey(s.labels ?? {}), s.value);
      } catch {
        /* série ausente nesta coleta */
      }
    }
    for (const [key, value] of this.values) out.push(line(this.name, key, value));
    return out;
  }
}

export class Histogram implements Metric {
  private readonly series = new Map<string, { buckets: number[]; sum: number; count: number }>();
  constructor(
    readonly name: string,
    readonly help: string,
    private readonly bounds: readonly number[] = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  ) {}

  observe(value: number, labels: Labels = {}): void {
    const key = labelKey(labels);
    let s = this.series.get(key);
    if (!s) {
      s = { buckets: this.bounds.map(() => 0), sum: 0, count: 0 };
      this.series.set(key, s);
    }
    this.bounds.forEach((b, i) => {
      if (value <= b) s.buckets[i]! += 1;
    });
    s.sum += value;
    s.count += 1;
  }

  count(labels: Labels = {}): number {
    return this.series.get(labelKey(labels))?.count ?? 0;
  }

  render(): string[] {
    const out = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} histogram`];
    for (const [key, s] of this.series) {
      const prefix = key ? `${key},` : '';
      this.bounds.forEach((b, i) => out.push(`${this.name}_bucket{${prefix}le="${b}"} ${s.buckets[i]}`));
      out.push(`${this.name}_bucket{${prefix}le="+Inf"} ${s.count}`);
      out.push(line(`${this.name}_sum`, key, s.sum));
      out.push(line(`${this.name}_count`, key, s.count));
    }
    return out;
  }
}

export class MetricsRegistry {
  private readonly metrics: Metric[] = [];

  counter(name: string, help: string): Counter {
    return this.add(new Counter(name, help));
  }
  gauge(name: string, help: string, collect?: () => Promise<Array<{ labels?: Labels; value: number }>>): Gauge {
    return this.add(new Gauge(name, help, collect));
  }
  histogram(name: string, help: string, bounds?: readonly number[]): Histogram {
    return this.add(new Histogram(name, help, bounds));
  }

  async render(): Promise<string> {
    // Primeiro os gauges calculados na hora (podem incrementar contadores, como
    // o de falhas de coleta); depois o resto, já com esses contadores em dia.
    const collected = this.metrics.filter((m) => m instanceof Gauge && m.collected);
    const first = new Map(await Promise.all(collected.map(async (m) => [m, await m.render()] as const)));
    const parts = await Promise.all(this.metrics.map((m) => first.get(m) ?? m.render()));
    return `${parts.flat().join('\n')}\n`;
  }

  private add<T extends Metric>(metric: T): T {
    this.metrics.push(metric);
    return metric;
  }
}
