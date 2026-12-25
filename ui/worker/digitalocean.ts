// DigitalOcean's monitoring API: what its Insights graphs show, for every droplet with its metrics agent.
// GET /v2/monitoring/metrics/droplet/<metric>?host_id=&start=&end= answers a Prometheus matrix. Limits: 250 requests a
// minute and 5,000 an hour for the whole token, so every answer is cached (index.ts).
import type { HostNow, HostStats, Range, Series } from "../src/live/types";
import { RANGES } from "../src/live/types";
import type { Env, Outside } from "./env";
import { mean, round, toSeries, windowFor } from "./series";
import { ask, SourceError } from "./source";

type Point = readonly [at: number, value: number];
interface Line {
  labels: Record<string, string>;
  points: Point[];
}
const NAME = "DigitalOcean";

/** CPU time is a counter per mode: the share of each interval not spent idle. A counter that went back (a reboot) is skipped. */
export function cpuPercent(lines: Line[]): Point[] {
  const at = new Map<number, { idle: number; all: number }>();
  for (const l of lines) {
    for (const [t, v] of l.points) {
      const p = at.get(t) ?? { idle: 0, all: 0 };
      p.all += v;
      if (l.labels.mode === "idle") p.idle += v;
      at.set(t, p);
    }
  }
  const times = [...at.keys()].sort((a, b) => a - b);
  return times.slice(1).flatMap((t, i): Point[] => {
    const a = at.get(times[i]!)!, b = at.get(t)!;
    const all = b.all - a.all, idle = b.idle - a.idle;
    return all > 0 && idle >= 0 && idle <= all ? [[t, 100 * (1 - idle / all)]] : [];
  });
}

/** Percent used, from the free (or available) and total amounts at the same moments. */
export function usedPercent(free: Point[], total: Point[]): Point[] {
  const totals = new Map(total);
  // The total barely moves, so a moment without one uses the last known.
  let last = total[0]?.[1];
  return free.flatMap(([t, v]): Point[] => {
    last = totals.get(t) ?? last;
    return last ? [[t, 100 * (1 - v / last)]] : [];
  });
}

/** The root filesystem, else the largest one. */
function rootDisk(lines: Line[]): Line | undefined {
  return lines.find((l) => l.labels.mountpoint === "/") ?? [...lines].sort((a, b) => (b.points[0]?.[1] ?? 0) - (a.points[0]?.[1] ?? 0))[0];
}

export class DigitalOcean {
  constructor(
    private readonly env: Env,
    private readonly out: Outside,
  ) {}
  get on(): boolean {
    return !!this.env.DIGITALOCEAN_TOKEN;
  }

  private async metric(metric: string, id: number, start: number, end: number, extra: Record<string, string> = {}): Promise<Line[]> {
    const query = new URLSearchParams({ host_id: String(id), start: String(Math.floor(start / 1000)), end: String(Math.floor(end / 1000)), ...extra });
    const answer = await ask(NAME, this.out, `https://api.digitalocean.com/v2/monitoring/metrics/droplet/${metric}?${query}`, {
      headers: { authorization: `Bearer ${this.env.DIGITALOCEAN_TOKEN}` },
    });
    const result = (answer as { data?: { result?: unknown } } | null)?.data?.result;
    if (!Array.isArray(result)) throw new SourceError(`${NAME} sent an answer this site can't read.`);
    return result.map((r: { metric?: Record<string, string>; values?: Array<[number, string]> }) => ({
      labels: r.metric ?? {},
      points: (r.values ?? []).map(([t, v]) => [t * 1000, Number(v)] as const),
    }));
  }

  async host(id: number, range: Range): Promise<HostStats> {
    const { ms } = RANGES[range];
    // Its points are minutes apart at best, so buckets no finer than five minutes leave no holes.
    const w = windowFor({ ms, step: Math.max(RANGES[range].step, 300_000) }, this.out.now(), 0);
    const get = (m: string, extra?: Record<string, string>) => this.metric(m, id, w.start - w.step, w.end, extra);
    const [cpu, available, memory, free, size, netIn, netOut] = await Promise.all([
      get("cpu"),
      get("memory_available"),
      get("memory_total"),
      get("filesystem_free"),
      get("filesystem_size"),
      get("bandwidth", { interface: "public", direction: "inbound" }),
      get("bandwidth", { interface: "public", direction: "outbound" }),
    ]);
    const series = (points: Point[] | undefined): Series | null => {
      const s = toSeries(points ?? [], w, mean);
      return s.values.some((v) => v !== null) ? s : null;
    };
    const disk = rootDisk(size);
    const freeOf = disk && free.find((l) => l.labels.mountpoint === disk.labels.mountpoint && l.labels.device === disk.labels.device);
    return {
      cpu: series(cpuPercent(cpu)),
      memory: series(usedPercent(available[0]?.points ?? [], memory[0]?.points ?? [])),
      disk: series(usedPercent(freeOf?.points ?? [], disk?.points ?? [])),
      netIn: series(netIn[0]?.points),
      netOut: series(netOut[0]?.points),
    };
  }

  /** The last half hour's average, for the list of droplets nothing monitors. */
  async now(id: number): Promise<HostNow> {
    const end = this.out.now(), start = end - 1_800_000;
    const [cpu, available, memory] = await Promise.all([
      this.metric("cpu", id, start, end),
      this.metric("memory_available", id, start, end),
      this.metric("memory_total", id, start, end),
    ]);
    const average = (points: Point[]) => (points.length ? round(mean(points.map((p) => p[1]))) : null);
    return { cpu: average(cpuPercent(cpu)), memory: average(usedPercent(available[0]?.points ?? [], memory[0]?.points ?? [])) };
  }
}
