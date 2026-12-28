// Replies in server chats: what each chat's message box is answering, and finding the message a reply is about
import type { ReplyRef } from '../core/reply.ts';
import type { ChatEntry, Session } from './session.svelte.ts';

export function snippetOf(e: ChatEntry): string {
  const text = new DOMParser().parseFromString(e.html.replace(/<br\s*\/?>/gi, ' '), 'text/html').body.textContent?.replace(/\s+/g, ' ').trim();
  return (text || (e.embeds.some(x => x.kind === 'image') ? 'Picture' : 'Attachment')).slice(0, 140);
}

class ServerReplies {
  // By server and chat
  private boxes = $state<Record<string, ReplyRef | undefined>>({});
  // The message to scroll to and light up
  jump = $state<number | null>(null);
  private key = (s: Session, chat: string) => `${s.server?.id}|${chat}`;
  get(s: Session, chat: string): ReplyRef | undefined { return this.boxes[this.key(s, chat)]; }
  set(s: Session, chat: string, r?: ReplyRef): void { this.boxes[this.key(s, chat)] = r; }

  find(log: ChatEntry[], r: ReplyRef): ChatEntry | undefined {
    return (r.i ? log.find(e => e.msgId === r.i) : undefined) ?? [...log].reverse().find(e => e.account === r.n && snippetOf(e) === r.s);
  }
}
export const replies = new ServerReplies();
