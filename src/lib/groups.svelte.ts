// Saved groups on the page: which one is open, and the messages of each. The groups themselves (P2pState.groups) and the calls belong to
// the main process; p2p.svelte.ts hands this the list (source) and the messages that arrive. Nothing here imports p2p.svelte.ts.
import { p2pApi } from './native.ts';
import type { P2pGroupMessage, P2pSavedGroup } from '../core/p2p-wire.ts';

const KEPT = 500;
// The same order the main process keeps: by the time sent (UTC), then by id
const byTime = (a: P2pGroupMessage, b: P2pGroupMessage): number => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

class GroupsStore {
  // The group whose three panels are shown instead of a server (null: a server or the start screen)
  activeId = $state<string | null>(null);
  logs = $state<Record<string, P2pGroupMessage[]>>({});
  // Set by p2p.svelte.ts. Reactive: the lists are first drawn before boot() hands the real source over, and must update when it arrives
  source = $state.raw<() => P2pSavedGroup[]>(() => []);
  // The chat of the open group is on screen (the window is not hidden and the chat is not behind another tab)
  private visible = false;
  private loaded = new Set<string>();

  get list(): P2pSavedGroup[] { return this.source(); }
  get active(): P2pSavedGroup | null { return this.activeId ? this.list.find(g => g.id === this.activeId) ?? null : null; }
  byId = (id: string): P2pSavedGroup | undefined => this.list.find(g => g.id === id);
  get unreadTotal(): number { return this.list.reduce((a, g) => a + (g.id === this.activeId && this.visible ? 0 : g.unread), 0); }

  open(id: string): void {
    this.activeId = id;
    void this.load(id);
  }
  close(): void { this.activeId = null; this.visible = false; }
  // The group was forgotten here
  forget(id: string): void {
    if (this.activeId === id) this.close();
    this.loaded.delete(id);
    const { [id]: _gone, ...rest } = this.logs;
    this.logs = rest;
    this.typing(id, []);
  }

  async load(id: string): Promise<void> {
    if (!p2pApi || this.loaded.has(id)) return;
    this.loaded.add(id);
    try {
      const list = await p2pApi.sgMessages(id);
      // Messages that arrived while this was loading are kept (by id)
      const have = new Set(list.map(m => m.id));
      this.logs[id] = [...list, ...(this.logs[id] ?? []).filter(m => !have.has(m.id))].sort(byTime).slice(-KEPT);
    } catch { this.loaded.delete(id); }
  }

  receive(id: string, m: P2pGroupMessage): void {
    // A message deleted (by its author, who may be another member): off the page
    if (m.deleted) return this.remove(id, m.id);
    const log = this.logs[id] ?? [];
    const had = log.find(x => x.id === m.id);
    // A message already here is updated when it was edited since, or when its picture has arrived since (an older copy changes nothing)
    if (had) {
      const was = had.edited ?? 0, now = m.edited ?? 0;
      if (now > was || (now === was && m.img?.have && !had.img?.have)) this.logs[id] = log.map(x => (x.id === m.id ? m : x));
      return;
    }
    // A message that was missing (an older one the others had) goes in where its time puts it, among the newer ones
    this.logs[id] = [...log, m].sort(byTime).slice(-KEPT);
    if (this.activeId === id && this.visible && !m.mine) void p2pApi?.sgRead(id).catch(() => {});
  }

  // A message was deleted on this device: it is gone from the page (its deletion tag is kept by the main process)
  remove(id: string, msgId: string): void {
    const log = this.logs[id];
    if (log?.some(m => m.id === msgId)) this.logs[id] = log.filter(m => m.id !== msgId);
  }

  // The message each group's message box is answering (Reply in a message's menu), by group
  replying = $state<Record<string, { id: string; name: string; text: string; picture: boolean } | undefined>>({});
  reply(id: string, m: P2pGroupMessage, name: string): void { this.replying[id] = { id: m.id, name, text: m.text, picture: !!m.img }; }
  cancelReply(id: string): void { this.replying[id] = undefined; }

  // Who is writing in each group now (call keys, in the order they started; never me). Told by the main process, which also takes a name off
  // when its hint runs out, so a lost "stopped" leaves nothing here.
  typers = $state<Record<string, string[]>>({});
  typing(id: string, keys: string[]): void {
    if (keys.length) this.typers[id] = keys; else if (this.typers[id]) { const { [id]: _off, ...rest } = this.typers; this.typers = rest; }
  }

  // The chat of a group was cleared on this device
  clear(id: string): void { this.logs[id] = []; }

  // The chat of the open group comes on screen or goes away: what is on screen is seen
  setVisible(on: boolean): void {
    this.visible = on;
    if (on && this.activeId) void p2pApi?.sgRead(this.activeId).catch(() => {});
  }
}

export const groups = new GroupsStore();
