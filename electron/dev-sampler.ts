// Settings > Developer > Screen sharing and video: what the computer is doing while a test runs, asked once a second by the page.
//  - system CPU: all cores together, from the counters of the operating system (so it includes every program, not only this app)
//  - each Chromium process of this app (browser, page, GPU, utility) with its CPU, in percent of the whole processor (same scale as the system figure)
//  - the graphics chips: NVIDIA through nvidia-smi (any system), AMD through the kernel's files (Linux). The video engines are only
//    reported by nvidia-smi; AMD's kernel files give the graphics engine and memory but not the video encoder (VCN).
// Nothing here changes how the app runs. The nvidia-smi helper is started by the first call and stopped when calls stop.
import { app } from 'electron';
import os from 'node:os';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { DmonParser, nvidiaNow, parseNames, type GpuNow } from '../src/core/gpu-sample.ts';

export interface BenchSample {
  sysCpu: number;                 // 0 to 100, all cores; 0 on the first call (it needs two looks)
  cores: number;
  procs: { type: string; name: string; pid: number; cpu: number; memMB: number }[];
  gpus: GpuNow[];
  note: string;
}

const read = (file: string): string => { try { return readFileSync(file, 'utf8').trim(); } catch { return ''; } };

// ─── CPU ───
let prevCpu: { idle: number; total: number } | null = null;
function systemCpu(): number {
  let idle = 0, total = 0;
  for (const c of os.cpus()) { const t = c.times; idle += t.idle; total += t.user + t.nice + t.sys + t.idle + t.irq; }
  const p = prevCpu;
  prevCpu = { idle, total };
  if (!p || total <= p.total) return 0;
  return Math.round((1 - (idle - p.idle) / (total - p.total)) * 1000) / 10;
}

// ─── NVIDIA ───
let dmon: ChildProcess | null = null;
let parser = new DmonParser();
let names = new Map<number, { name: string; totalMB: number }>();
let nvidiaMissing = false;
let stopTimer: ReturnType<typeof setTimeout> | null = null;

function startNvidia(): void {
  if (dmon || nvidiaMissing) return;
  parser = new DmonParser();
  execFile('nvidia-smi', ['--query-gpu=index,name,memory.total', '--format=csv,noheader,nounits'], { timeout: 4000 }, (err, out) => {
    if (!err) names = parseNames(out);
  });
  const child = spawn('nvidia-smi', ['dmon', '-s', 'pum', '-d', '1'], { stdio: ['ignore', 'pipe', 'ignore'] });
  let buf = '';
  child.stdout.on('data', (d: Buffer) => {
    buf += d.toString('utf8');
    const i = buf.lastIndexOf('\n');
    if (i < 0) return;
    parser.push(buf.slice(0, i));
    buf = buf.slice(i + 1);
  });
  // No nvidia-smi on this computer (or no NVIDIA driver): not tried again until the app restarts
  child.on('error', () => { nvidiaMissing = true; dmon = null; });
  child.on('exit', (code) => { if (dmon === child) dmon = null; if (code && !parser.rows.size) nvidiaMissing = true; });
  dmon = child;
}

function stopNvidia(): void {
  stopTimer = null;
  try { dmon?.kill(); } catch { /* gone already */ }
  dmon = null;
  parser = new DmonParser();
}

// ─── AMD (Linux) ───
function amdNow(): GpuNow[] {
  if (process.platform !== 'linux') return [];
  let cards: string[] = [];
  try { cards = readdirSync('/sys/class/drm').filter(n => /^card\d+$/.test(n)); } catch { return []; }
  const out: GpuNow[] = [];
  for (const n of cards) {
    const dev = `/sys/class/drm/${n}/device`;
    if (read(`${dev}/vendor`) !== '0x1002' || !existsSync(`${dev}/gpu_busy_percent`)) continue;
    let slot = n;
    try { slot = path.basename(realpathSync(dev)); } catch { /* keep the card name */ }
    const total = Number(read(`${dev}/mem_info_vram_total`)) || 0;
    let hw = '';
    try { hw = readdirSync(`${dev}/hwmon`).find(d => d.startsWith('hwmon')) ?? ''; } catch { /* no sensors */ }
    const watts = Number(read(`${dev}/hwmon/${hw}/power1_average`) || read(`${dev}/hwmon/${hw}/power1_input`));
    const milliC = Number(read(`${dev}/hwmon/${hw}/temp1_input`));
    out.push({
      name: `AMD ${total > 2 * 1024 ** 3 ? 'discrete' : 'integrated'} graphics (${slot})`, vendor: 'amd',
      util: Number(read(`${dev}/gpu_busy_percent`)), enc: null, dec: null,
      vramUsedMB: Math.round((Number(read(`${dev}/mem_info_vram_used`)) || 0) / 1048576), vramTotalMB: Math.round(total / 1048576) || null,
      powerW: hw && watts ? Math.round(watts / 1e5) / 10 : null, tempC: hw && milliC ? Math.round(milliC / 100) / 10 : null
    });
  }
  return out;
}

export function benchSample(): BenchSample {
  startNvidia();
  if (stopTimer) clearTimeout(stopTimer);
  stopTimer = setTimeout(stopNvidia, 15_000);
  const gpus = [...nvidiaNow(parser.rows, names), ...amdNow()];
  const note = gpus.length ? ''
    : nvidiaMissing || !dmon ? 'No graphics numbers: nvidia-smi was not found, and there are no AMD files to read (Linux only). The video engines of Intel and Windows AMD chips cannot be read from here.'
    : 'Waiting for the first graphics reading.';
  return {
    sysCpu: systemCpu(), cores: os.cpus().length, gpus, note,
    procs: app.getAppMetrics().map(m => ({ type: m.type, name: m.name ?? '', pid: m.pid, cpu: Math.round(m.cpu.percentCPUUsage * 10) / 10, memMB: Math.round(m.memory.workingSetSize / 1024) }))
  };
}
