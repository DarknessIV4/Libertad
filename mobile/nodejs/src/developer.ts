import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';

// Settings > Developer on the phone: what electron/developer.ts tells on the desktop, answered by the Node backend. The shapes are
// the desktop's (src/lib/native.ts: DeveloperLive, DeveloperActivity ...) so one page shows both. What only a desktop has (GPU
// drivers, DevTools, AppImage, windows) is not here; what only a phone has (the WebView, the display) is added by the page.

// ─── The log ─────────────────────────────────────────────────────────────────
// The backend has no log file (its output goes to logcat, which the person cannot read), so everything it prints is kept here, the
// last few thousand lines, for the live view and for "Save logs".

export class LogRing {
  private lines: string[] = [];
  private size = 0;
  private readonly max: number;
  constructor(max = 2000) { this.max = max; }

  push(text: string): void {
    for (const line of text.split('\n')) {
      if (!line) continue;
      this.lines.push(line);
      this.size += line.length + 1;
    }
    if (this.lines.length > this.max) {
      for (const gone of this.lines.splice(0, this.lines.length - this.max)) this.size -= gone.length + 1;
    }
  }
  tail(n: number): string[] { return this.lines.slice(-Math.max(1, Math.min(this.max, Math.floor(n) || 300))); }
  all(): string[] { return [...this.lines]; }
  get bytes(): number { return this.size; }
  get length(): number { return this.lines.length; }
}

// What console.log is given, as one line (an Error by its message, an object as JSON, never throwing)
export function formatArgs(args: unknown[]): string {
  return args.map(x => {
    if (typeof x === 'string') return x;
    if (x instanceof Error) return x.stack?.split('\n').slice(0, 3).join(' | ') || x.message;
    try { return JSON.stringify(x) ?? String(x); } catch { return String(x); }
  }).join(' ');
}

export const CRASH_LINE = /uncaught|unhandled|fatal|crash|out of memory|SIGSEGV|SIGABRT|process-gone/i;

// ─── What the other parts of the backend tell ────────────────────────────────

export interface DhtInfo { running: boolean; bootstrapped: boolean; host: string; port: number; firewalled: boolean; randomized: boolean; online: number; friends: number; nodes?: number }
export interface TorrentDebug { started: boolean; port: number; torrents: { name: string; peers: number; down: number; up: number; ready: boolean }[]; transcodeJobs: number }

export interface DeveloperOptions {
  // The app's data folder (the one that holds friends, identities and torrents)
  dataDir: () => string;
  torrents: () => Promise<TorrentDebug | null>;
  dhtInfo: () => DhtInfo;
  ring?: LogRing;
  // Tests
  now?: () => number;
  uptime?: () => number;
}

const fileSize = async (p: string): Promise<number> => { try { return (await fs.stat(p)).size; } catch { return 0; } };

async function treeSize(p: string, depth = 0): Promise<number> {
  try {
    const st = await fs.lstat(p);
    if (!st.isDirectory()) return st.size;
    if (depth > 8) return 0;
    let n = 0;
    for (const e of await fs.readdir(p)) n += await treeSize(path.join(p, e), depth + 1);
    return n;
  } catch { return 0; }
}

export function createDeveloper(opts: DeveloperOptions) {
  const ring = opts.ring ?? new LogRing();
  const now = opts.now ?? Date.now;
  const uptimeS = opts.uptime ?? (() => process.uptime());
  let verbose = false;
  let uncaught = 0;
  let installed = false;
  let lastCpu = process.cpuUsage();
  let lastAt = now();

  // Everything the backend prints is kept as well as printed. info and debug only while "verbose" is on (it can be a lot).
  function install(target: Pick<Console, 'log' | 'info' | 'warn' | 'error' | 'debug'> = console): void {
    if (installed) return;
    installed = true;
    for (const k of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      const orig = target[k].bind(target) as (...a: unknown[]) => void;
      target[k] = (...a: unknown[]) => {
        orig(...a);
        if ((k === 'info' || k === 'debug') && !verbose) return;
        try { ring.push(`${new Date(now()).toISOString()} [${k}] ${formatArgs(a)}`); } catch { /* the log must never break the app */ }
      };
    }
  }

  // The numbers that move; cheap to ask for again and again
  function live() {
    const mem = process.memoryUsage();
    const t = now();
    const cpu = process.cpuUsage();
    const wallUs = Math.max(1, (t - lastAt) * 1000);
    const percent = Math.round(((cpu.user - lastCpu.user + cpu.system - lastCpu.system) / wallUs) * 1000) / 10;
    lastCpu = cpu; lastAt = t;
    let load: number[] = [];
    try { load = os.loadavg().map(n => Math.round(n * 100) / 100); } catch { load = [0, 0, 0]; }
    return {
      processes: [{ type: 'Node backend', name: '', pid: process.pid, cpu: Math.max(0, percent), memMB: Math.round(mem.rss / 1048576) }],
      main: { rss: mem.rss, heapUsed: mem.heapUsed, heapTotal: mem.heapTotal },
      memTotal: os.totalmem(),
      memFree: os.freemem(),
      uptime: Math.round(os.uptime()),
      appUptime: Math.round(uptimeS()),
      load
    };
  }

  // What the page cannot know about this phone: the backend's runtime and the processor
  function report() {
    let cpus: os.CpuInfo[] = [];
    try { cpus = os.cpus(); } catch { /* some phones refuse to list them */ }
    return {
      node: process.versions.node, v8: process.versions.v8, arch: process.arch, kernel: os.release(), hostname: os.hostname(),
      cpu: cpus[0]?.model?.trim() ?? '', cores: cpus.length, cpuMhz: cpus[0]?.speed ?? 0,
      userData: opts.dataDir(), logBytes: ring.bytes, live: live()
    };
  }

  async function activity() {
    return { torrents: await opts.torrents().catch(() => null), audioRestarts: 0, uncaught, verbose, windows: 0 };
  }

  async function storage() {
    const dir = opts.dataDir();
    const buckets: Record<string, number> = { 'Kept files': 0, 'Profile pictures cache': 0, Identities: 0, Torrents: 0, Logs: 0, Other: 0 };
    let total = 0;
    for (const name of await fs.readdir(dir).catch(() => [] as string[])) {
      const n = await treeSize(path.join(dir, name));
      total += n;
      const key = /^files/.test(name) ? 'Kept files' : /^(user-profiles|friend-profiles)$/.test(name) ? 'Profile pictures cache'
        : /^identit/.test(name) ? 'Identities' : name === 'torrents' ? 'Torrents' : /\.log(\.old)?$/.test(name) ? 'Logs' : 'Other';
      buckets[key] += n;
    }
    let free = 0, disk = 0;
    try { const f = await fs.statfs(dir); free = f.bavail * f.bsize; disk = f.blocks * f.bsize; } catch { /* this Node cannot ask */ }
    return { dir, total, buckets, free, disk };
  }

  function crashes() {
    const list = ring.all().filter(l => CRASH_LINE.test(l)).slice(-30).map(line => ({ line, gpu: false }));
    return { list, gpuRestarts: 0 };
  }

  function setVerbose(on: boolean): boolean {
    verbose = !!on;
    ring.push(`${new Date(now()).toISOString()} [log] developer: verbose logging ${verbose ? 'on' : 'off'}`);
    return verbose;
  }

  return {
    ring, install, live, report, activity, storage, crashes, setVerbose,
    noteUncaught: () => { uncaught++; },
    logTail: (n: unknown) => ring.tail(Number(n)),
    // The whole log as one text, for Save logs
    logText: () => ring.all().join('\n'),
    dhtInfo: opts.dhtInfo,
    fileSize
  };
}

export type MobileDeveloper = ReturnType<typeof createDeveloper>;
