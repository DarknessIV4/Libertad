import { native } from './native.ts';
import { load, loadList, save } from './storage.ts';
import { p2p } from './p2p.svelte.ts';
import { Mailbox, syncAsInitiator, syncAsResponder, type SyncContext, type SyncProgress, type SyncResult } from './device-sync.ts';
import { parseSyncLine, emptyDevicesState, cleanSyncOptions, type SyncOptions, type DeviceView, type DeviceInfo, type DevicesState, type SyncLine } from '../core/devices-wire.ts';

// What the Devices tab shows for one device's sync
export interface SyncStatus {
  state: 'running' | 'done' | 'error';
  stage: SyncProgress['stage'];
  done: number;
  total: number;
  // The other device pressed Sync (this one only answered)
  incoming: boolean;
  result?: SyncResult;
  error?: string;
  at: number;
}

interface Run { role: 'initiator' | 'responder'; id: string; mailbox: Mailbox; superseded: boolean }

const message = (e: unknown): string => (e as Error)?.message?.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') || 'Something went wrong.';
const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), b => b.toString(16).padStart(2, '0')).join('');

// Your linked devices (Settings > Devices): the list with who is online, and syncing with them
class Devices {
  state = $state<DevicesState>(emptyDevicesState());
  loaded = $state(false);
  // By the other device's key
  sync = $state<Record<string, SyncStatus>>({});
  error = $state('');
  // Chosen on this device and kept (all on until changed)
  options = $state<SyncOptions>(cleanSyncOptions(load('libertad.deviceSyncOptions', null)));
  private runs = new Map<string, Run>();
  private started = false;

  get self(): DeviceInfo | null { return this.state.self; }
  get list(): DeviceView[] { return this.state.devices; }
  get supported(): boolean { return !!native?.devices; }

  // Called once when the app opens: reads the list and joins the network when there is a device to reach
  init(): void {
    const api = native?.devices;
    if (!api || this.started) return;
    this.started = true;
    api.onState(s => { this.apply(s); this.loaded = true; });
    api.onLine((key, line) => { void this.onLine(key, line); });
    api.state().then(s => { this.apply(s); this.loaded = true; return s.devices.length ? api.start() : s; }).then(s => { this.apply(s); }).catch(e => { this.error = message(e); this.loaded = true; });
  }

  async refresh(): Promise<void> {
    const api = native?.devices;
    if (!api) return;
    try { this.apply(await api.state()); this.error = ''; } catch (e) { this.error = message(e); }
    this.loaded = true;
  }

  // Tries again to join the network (after an error)
  async retry(): Promise<void> {
    try { this.apply(await native!.devices.start()); this.error = ''; } catch (e) { this.error = message(e); }
  }

  async rename(name: string): Promise<void> {
    this.error = '';
    try { await native!.devices.rename(name); await this.refresh(); } catch (e) { this.error = message(e); }
  }

  async unlink(key: string): Promise<void> {
    this.error = '';
    try { await native!.devices.remove(key); delete this.sync[key]; await this.refresh(); } catch (e) { this.error = message(e); }
  }

  // Devices to sync with once when the app opens (chosen here, kept)
  // (loadList, not load: load merges the saved value into an object, which turns a saved list into {0: ...} and loses it)
  autoSync = $state<string[]>(loadList<unknown>('libertad.deviceAutoSync').filter((k): k is string => typeof k === 'string'));
  // The devices that have had their one try in this run of the app
  private autoTried = new Set<string>();

  setAutoSync(key: string, on: boolean): void {
    this.autoSync = on ? [...new Set([...this.autoSync, key])] : this.autoSync.filter(k => k !== key);
    save('libertad.deviceAutoSync', this.autoSync);
  }

  private apply(s: DevicesState): void {
    this.state = s;
    this.maybeAutoSync();
  }

  // "Sync on startup": the first time in this run of the app that such a device is connected, this device starts one sync, and not again until the app is
  // opened again. It waits a moment so that the other device's page is ready for it. A sync the other device started first counts as that one.
  private maybeAutoSync(): void {
    if (!this.options.enabled) return;
    for (const d of this.state.devices) {
      if (!d.online || this.autoTried.has(d.key)) continue;
      if (this.runs.has(d.key)) { this.autoTried.add(d.key); continue; }
      if (!this.autoSync.includes(d.key)) continue;
      this.autoTried.add(d.key);
      setTimeout(() => { if (!this.runs.has(d.key)) void this.syncNow(d.key); }, 2500);
    }
  }

  setOption(key: keyof SyncOptions, on: boolean): void {
    this.options = cleanSyncOptions({ ...this.options, [key]: on });
    save('libertad.deviceSyncOptions', this.options);
  }

  busy = (key: string): boolean => this.sync[key]?.state === 'running';

  // The identity here that the device was linked for
  private async identityFor(dev: DeviceView): Promise<string | null> {
    const list = (await native!.identities.list()).identities;
    return list.find(i => i.fingerprint === dev.fingerprint)?.id ?? null;
  }

  private status(key: string, patch: Partial<SyncStatus>): void {
    const old = this.sync[key];
    const base: SyncStatus = { state: 'running', stage: 'connecting', done: 0, total: 0, incoming: false, at: Date.now() };
    this.sync[key] = { ...base, ...old, ...patch };
  }

  private context(dev: DeviceView, run: Run, identityId: string, incoming: boolean): SyncContext {
    return {
      id: run.id, identityId, mailbox: run.mailbox, name: dev.name, options: { ...this.options },
      send: (line: SyncLine) => native!.devices.send(dev.key, JSON.stringify(line)),
      progress: p => this.status(dev.key, { state: 'running', stage: p.stage, done: p.done, total: p.total, incoming })
    };
  }

  private async finish(dev: DeviceView, run: Run, work: Promise<SyncResult>, incoming: boolean): Promise<void> {
    try {
      const result = await work;
      this.status(dev.key, { state: 'done', stage: 'done', result, incoming, error: undefined, at: Date.now() });
      // What came is shown now: the friend list and their pictures, and the profile
      for (const k of result.here.removedKeys) p2p.forget(k);
      if (result.here.friends || result.here.pictures || result.here.removed || result.here.groups) void p2p.refresh();
    } catch (e) {
      // A sync that gave way to the other device's (both pressed Sync at once) is not an error: the other one carries on
      if (!run.superseded) this.status(dev.key, { state: 'error', error: message(e), incoming, at: Date.now() });
    } finally {
      if (this.runs.get(dev.key) === run) this.runs.delete(dev.key);
    }
  }

  // The Sync button: only offered while the device is connected
  async syncNow(key: string): Promise<void> {
    const dev = this.list.find(d => d.key === key);
    if (!dev || this.runs.has(key)) return;
    if (!this.options.enabled) { this.status(key, { state: 'error', error: 'Syncing is turned off on this device.', at: Date.now() }); return; }
    if (!dev.online) { this.status(key, { state: 'error', error: `${dev.name} is not connected right now. Open Libertad on it and try again.`, at: Date.now() }); return; }
    const identityId = await this.identityFor(dev).catch(() => null);
    if (!identityId) { this.status(key, { state: 'error', error: 'The identity these devices were linked for is not on this device any more.', at: Date.now() }); return; }
    const run: Run = { role: 'initiator', id: newId(), mailbox: new Mailbox(), superseded: false };
    this.runs.set(key, run);
    this.sync[key] = { state: 'running', stage: 'connecting', done: 0, total: 0, incoming: false, at: Date.now() };
    await this.finish(dev, run, syncAsInitiator(this.context(dev, run, identityId, false)), false);
  }

  // A setup line from a linked device's page
  private async onLine(key: string, raw: string): Promise<void> {
    const line = parseSyncLine(raw);
    const dev = this.list.find(d => d.key === key);
    if (!line || !dev) return;
    const run = this.runs.get(key);
    if (line.sync !== 'offer') {
      // An answer (or a refusal) for the sync that is waiting for it
      if (run?.role === 'initiator' && run.id === line.id) run.mailbox.push(line);
      return;
    }
    if (!this.options.enabled) { void native!.devices.send(key, JSON.stringify({ sync: 'no', id: line.id, why: 'syncing is turned off on that device' })); return; }
    const mine = this.state.self?.key ?? '';
    if (run) {
      // Both pressed Sync at once: the device with the smaller key keeps its own, the other one answers it
      if (run.role === 'initiator' && mine > key) { run.superseded = true; run.mailbox.close('Both devices started a sync at once.'); }
      else if (run.role === 'initiator') return;
      else { void native!.devices.send(key, JSON.stringify({ sync: 'busy', id: line.id })); return; }
    }
    const identityId = await this.identityFor(dev).catch(() => null);
    if (!identityId) { void native!.devices.send(key, JSON.stringify({ sync: 'no', id: line.id, why: 'that identity is not on this device' })); return; }
    const next: Run = { role: 'responder', id: line.id, mailbox: new Mailbox(), superseded: false };
    this.runs.set(key, next);
    this.sync[key] = { state: 'running', stage: 'connecting', done: 0, total: 0, incoming: true, at: Date.now() };
    await this.finish(dev, next, syncAsResponder(this.context(dev, next, identityId, true), line.sdp), true);
  }
}

export const devices = new Devices();
