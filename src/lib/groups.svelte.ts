// Saved groups on the page: which one is open, and the messages of each. The groups themselves (P2pState.groups) and the calls belong to
// the main process; p2p.svelte.ts hands this the list (source) and the messages that arrive. Nothing here imports p2p.svelte.ts.
import { groupFiles } from './group-files.svelte.ts';
import { p2pApi } from './native.ts';
import { sounds } from './audio/sounds.svelte.ts';
import { mentionsMe } from './group-mentions.ts';
import { notifications } from './notifications.svelte.ts';
import { viewFallback, viewChatUnder } from '../core/group-roles.ts';
import type { P2pGroupMessage, P2pSavedGroup } from '../core/p2p-wire.ts';

const KEPT = 500;
// The same order the main process keeps: by the time sent (UTC), then by id
const byTime = (a: P2pGroupMessage, b: P2pGroupMessage): number => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

class GroupsStore {
  constructor() { groupFiles.channelOf = id => this.textChannel(id); }
  // The group whose three panels are shown instead of a server (null: a server or the start screen)
  activeId = $state<string | null>(null);
  logs = $state<Record<string, P2pGroupMessage[]>>({});
  // Set by p2p.svelte.ts. Reactive: the lists are first drawn before boot() hands the real source over, and must update when it arrives
  source = $state.raw<() => P2pSavedGroup[]>(() => []);
  // The chat of the open group is on screen (the window is not hidden and the chat is not behind another tab)
  private visible = false;
  private loaded = new Set<string>();
  // The chat channel each group is showing ('' or none: the group's own Chat). Not kept: a group opens in its own Chat.
  private chosen = $state<Record<string, string>>({});
  // The channel of the group's chat that is on screen: the one picked, while it still exists; else the group's own Chat, and when that was
  // removed, the first chat channel that is left
  textChannel(id: string): string {
    const ch = this.chosen[id] ?? '';
    const v = this.byId(id)?.roles;
    return ch && v?.channels.some(c => c.id === ch && c.kind === 'text') ? ch : viewFallback(v, 'text');
  }
  // While I am in a call of a voice channel that has a chat under it, that chat is the one in the middle; when the call ends (or I go to another
  // voice channel) the chat I was in comes back. Whatever chat I pick in between stays picked until then.
  private before: Record<string, string | undefined> = {};
  // voice: the voice channel the call is in ('' is the group's own Call); null when there is no call
  followCall(id: string, voice: string | null): void {
    const to = voice === null ? '' : (viewChatUnder(this.byId(id)?.roles, voice)?.id ?? '');
    if (to) {
      if (this.before[id] === undefined) this.before[id] = this.chosen[id] ?? '';
      this.selectText(id, to);
    } else if (this.before[id] !== undefined) {
      const back = this.before[id]!;
      delete this.before[id];
      this.selectText(id, back);
    }
  }
  selectText(id: string, ch: string): void {
    this.chosen[id] = ch;
    void p2pApi?.sgChannel?.(id, 'text', ch)?.catch(() => {});
  }

  get list(): P2pSavedGroup[] { return this.source(); }
  get active(): P2pSavedGroup | null { return this.activeId ? this.list.find(g => g.id === this.activeId) ?? null : null; }
  byId = (id: string): P2pSavedGroup | undefined => this.list.find(g => g.id === id);
  get unreadTotal(): number { return this.list.reduce((a, g) => a + (g.id === this.activeId && this.visible ? 0 : g.unread), 0); }

  open(id: string): void {
    this.activeId = id;
    void this.load(id);
  }
  close(): void { this.activeId = null; this.visible = false; }
  // A mention picked in the bell: the chat of that group goes to that message and lights it up (GroupLog does the going)
  jumpTo = $state<{ group: string; msg: string } | null>(null);
  private jumpTimer: ReturnType<typeof setTimeout> | undefined;
  goTo(group: string, msg: string): void {
    this.open(group);
    // In the channel the message was written in
    this.chosen[group] = this.logs[group]?.find(m => m.id === msg)?.ch ?? '';
    this.jumpTo = { group, msg };
    clearTimeout(this.jumpTimer);
    // A message that is no longer in the chat (deleted, or older than what is kept) leaves nothing waiting
    this.jumpTimer = setTimeout(() => (this.jumpTo = null), 6000);
  }
  // The group was forgotten here
  forget(id: string): void {
    if (this.activeId === id) this.close();
    this.loaded.delete(id);
    delete this.chosen[id];
    delete this.before[id];
    notifications.forgetGroup(id);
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

  // Messages that played the mention sound just now, so they do not play the message sound too
  private calledMe = new Set<string>();

  receive(id: string, m: P2pGroupMessage): void {
    // A message deleted (by its author, who may be another member): off the page
    if (m.deleted) return this.remove(id, m.id);
    const log = this.logs[id] ?? [];
    const had = log.find(x => x.id === m.id);
    // A message already here is updated when it was edited since, or when its picture has arrived since (an older copy changes nothing)
    if (had) {
      const was = had.edited ?? 0, now = m.edited ?? 0;
      if (now > was || (now === was && ((m.img?.have && !had.img?.have) || (m.file?.have && !had.file?.have)))) this.logs[id] = log.map(x => (x.id === m.id ? m : x));
      return;
    }
    // A message that was missing (an older one the others had) goes in where its time puts it, among the newer ones
    this.logs[id] = [...log, m].sort(byTime).slice(-KEPT);
    // A vote is counted in its poll; it is not a message to hear, to be called by, to fetch or to read
    if (m.vote) return;
    this.ping(id, m);
    this.sound(m);
    groupFiles.offered(id, m);
    if (this.activeId === id && this.visible && !m.mine) void p2pApi?.sgRead(id).catch(() => {});
  }

  // A new message from someone else: the message sound, as in a server (a message that calls me has the mention sound instead, see ping).
  // Not one of mine, and not an old one that came in while histories were compared.
  private sound(m: P2pGroupMessage): void {
    if (m.mine || Date.now() - m.at > 120000) return;
    if (this.calledMe.delete(m.id)) return;
    sounds.play('groupMessage');
  }

  // A message that calls me (my name, a role I have, or everyone) and is new (not an old one that came in while histories were compared): the same
  // sound as a mention on a server. Whether the writer was allowed to call that role is decided by the group's rules (see group-mentions.ts).
  private ping(id: string, m: P2pGroupMessage): void {
    if (m.mine || !m.text || !m.text.includes('@') || Date.now() - m.at > 120000) return;
    const g = this.byId(id);
    const me = g?.members.find(x => x.self)?.key;
    if (!g || !me) return;
    const ctx = { people: g.members.map(x => ({ key: x.key, names: [x.name] })), roles: g.roles };
    if (mentionsMe(m.text, m.author, ctx, me)) {
      this.calledMe.add(m.id);
      // Its own sound, and a line in the bell's Mentions (already read when that chat is on screen)
      sounds.play('groupMention');
      const author = g.members.find(x => x.key === m.author);
      notifications.addMention({ groupId: id, group: g.name, msgId: m.id, from: (author ? author.name : '') || m.name, text: m.text, at: m.at }, this.activeId === id && this.visible);
    }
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
    if (on && this.activeId) { notifications.readGroup(this.activeId); void p2pApi?.sgRead(this.activeId).catch(() => {}); }
  }
}

export const groups = new GroupsStore();
