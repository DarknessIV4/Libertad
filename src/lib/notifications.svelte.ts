import { load, loadList, save } from './storage.ts';
import { desktop } from './native.ts';
import { isAndroid } from './platform.ts';
import { androidReleaseNotes } from './android-update.ts';

// The bell on the left: the times people called you in a saved group (Mentions), and what an update brought (Announcements).
// Both are kept on this device, so they are still there after a restart.
export interface MentionItem {
  id: string;
  groupId: string;
  group: string;
  msgId: string;
  from: string;
  text: string;
  at: number;
  read: boolean;
  // A reply in a server's chat: where, and the message of mine it answers
  server?: { id: string; key: string; ref: { n: string; s: string; i?: string }; from?: string };
}
export interface Announcement {
  id: string;
  version: string;
  title: string;
  body: string;
  url: string;
  at: number;
  read: boolean;
}

const MENTIONS = 'libertad.notifications.mentions';
const ANNOUNCEMENTS = 'libertad.notifications.announcements';
const SEEN_VERSION = 'libertad.notifications.version';
const MAX_MENTIONS = 100;
const MAX_ANNOUNCEMENTS = 20;

class Notifications {
  open = $state(false);
  tab = $state<'mentions' | 'announcements'>('mentions');
  mentions = $state<MentionItem[]>(loadList<MentionItem>(MENTIONS));
  announcements = $state<Announcement[]>(loadList<Announcement>(ANNOUNCEMENTS));

  get unreadMentions(): number { return this.mentions.reduce((n, m) => n + (m.read ? 0 : 1), 0); }
  get unreadAnnouncements(): number { return this.announcements.reduce((n, a) => n + (a.read ? 0 : 1), 0); }

  show(tab?: 'mentions' | 'announcements'): void {
    if (tab) this.tab = tab;
    else if (!this.unreadMentions && this.unreadAnnouncements) this.tab = 'announcements';
    this.open = true;
  }

  private saveMentions(): void { save(MENTIONS, this.mentions); }
  private saveAnnouncements(): void { save(ANNOUNCEMENTS, this.announcements); }

  // Someone called me in a group. read: I am looking at that chat right now.
  addMention(m: Omit<MentionItem, 'id' | 'read'>, read: boolean): void {
    if (this.mentions.some(x => x.groupId === m.groupId && x.msgId === m.msgId)) return;
    const item: MentionItem = { ...m, id: `${m.groupId}:${m.msgId}`, read };
    this.mentions = [item, ...this.mentions].slice(0, MAX_MENTIONS);
    this.saveMentions();
  }
  readMention(id: string): void {
    const m = this.mentions.find(x => x.id === id);
    if (m && !m.read) { m.read = true; this.saveMentions(); }
  }
  // The chat of a group is on screen: what called me there is seen
  readGroup(groupId: string): void {
    let changed = false;
    for (const m of this.mentions) if (m.groupId === groupId && !m.read) { m.read = true; changed = true; }
    if (changed) this.saveMentions();
  }
  readChat(serverId: string, key: string): void {
    let changed = false;
    for (const m of this.mentions) if (m.server?.id === serverId && m.server.key === key && !m.read) { m.read = true; changed = true; }
    if (changed) this.saveMentions();
  }
  readAllMentions(): void {
    if (!this.unreadMentions) return;
    for (const m of this.mentions) m.read = true;
    this.saveMentions();
  }
  clearMentions(): void { this.mentions = []; this.saveMentions(); }
  forgetGroup(groupId: string): void {
    if (!this.mentions.some(m => m.groupId === groupId)) return;
    this.mentions = this.mentions.filter(m => m.groupId !== groupId);
    this.saveMentions();
  }

  readAnnouncements(): void {
    if (!this.unreadAnnouncements) return;
    for (const a of this.announcements) a.read = true;
    this.saveAnnouncements();
  }
  clearAnnouncements(): void { this.announcements = []; this.saveAnnouncements(); }

  // At start-up: the first run of a new version brings what that release says. If it cannot be fetched now (offline, no release for this
  // build) the version is not marked as seen, so the next start tries again.
  async checkUpdated(): Promise<void> {
    try {
      const notes = desktop ? await desktop.update.notes() : isAndroid() ? await androidReleaseNotes() : null;
      if (!notes) return;
      const seen = load<{ v: string }>(SEEN_VERSION, { v: '' }).v;
      if (seen === notes.version) return;
      const id = `v${notes.version}`;
      if (!this.announcements.some(a => a.id === id)) {
        const a: Announcement = { id, version: notes.version, title: notes.name, body: notes.body, url: notes.page, at: Date.now(), read: false };
        this.announcements = [a, ...this.announcements].slice(0, MAX_ANNOUNCEMENTS);
        this.saveAnnouncements();
      }
      save(SEEN_VERSION, { v: notes.version });
    } catch { /* tried again at the next start */ }
  }
}

export const notifications = new Notifications();
