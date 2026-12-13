import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const phases = ['window', 'navigation', 'shell', 'project', 'latest_turn', 'editable',
  'text_ready', 'button_ready', 'follow_up_ready', 'empty_workspace'] as const;
type Sample = { origin?: 'shortcut' | 'native'; times: Map<string, number> };

function summary(times: number[]) {
  const n = times.length;
  if (!n) return { samples: 0 };
  times.sort((a, b) => a - b);
  return { samples: n, median_ms: (times[Math.floor((n-1)/2)] + times[Math.floor(n/2)]) / 2,
    p95_ms: times[Math.ceil(n * .95) - 1] };
}

/** Logs can interleave between the native and renderer threads. Only combine
 * events carrying the same launch ID. Missing phases stay absent. */
export async function startupReport(lines: AsyncIterable<string> | Iterable<string>, isolated = false) {
  const launches = new Map<string, Sample>();
  for await (const line of lines) {
    if (!line.includes('"startup_id"')) continue;
    let row: Record<string, unknown>;
    try { row = JSON.parse(line); } catch { continue; }
    if (!row || typeof row.startup_id !== 'string' || row.isolated !== isolated) continue;
    const sample: Sample = launches.get(row.startup_id) ?? { times: new Map<string, number>() };
    const save = (phase: string, ms: unknown, offset = 0) => {
      if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 && !sample.times.has(phase))
        sample.times.set(phase, ms + offset);
    };
    if (row.lifecycle === 'desktop_startup') {
      const offset = typeof row.shortcut_offset_ms === 'number' ? row.shortcut_offset_ms : null;
      sample.origin = offset === null ? 'native' : 'shortcut';
      save('window', row.window_shown_ms, offset ?? 0);
      save('navigation', row.navigation_ms, offset ?? 0);
    } else if (row.lifecycle === 'desktop_interactive' && typeof row.phase === 'string' &&
               phases.slice(2).some(p => p === row.phase)) {
      save(row.phase, row.shortcut_elapsed_ms ?? row.elapsed_ms);
    } else continue;
    launches.set(row.startup_id, sample);
  }
  const group = (origin: Sample['origin']) => {
    const rows = [...launches.values()].filter(sample => sample.origin === origin);
    return { launches: rows.length, ...Object.fromEntries(phases.map(phase => [
      phase, summary(rows.flatMap(row => row.times.has(phase) ? [row.times.get(phase)!] : [])),
    ])) as Record<typeof phases[number], ReturnType<typeof summary>> };
  };
  return { isolated, shortcut: group('shortcut'), native: group('native') };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.argv.includes('--installed') && process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'CrossnodeWorkstation', 'installed', 'stable.control', 'desktop-host.log')
    : path.resolve('.crossnode', 'desktop-host.log');
  const report = await startupReport(createInterface({ input: createReadStream(file), crlfDelay: Infinity }),
    process.argv.includes('--isolated'));
  console.log(JSON.stringify(report, null, 2));
}
