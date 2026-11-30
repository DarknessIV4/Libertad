// Several texts one after the other on one WebRTC data channel: each is sent as {"size": N} and then N bytes in pieces (lib/pair.ts sendText).
// What readText does for one text, this does for a conversation: a text may arrive before the next one is asked for, so they are queued.
// next() waits for the next whole text; it fails when the channel closes or goes quiet for idleMs.
export const MAX_TEXT_BYTES = 128 * 1024 * 1024;

// The part of a data channel this needs (tests give a plain object)
export interface TextChannel {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onmessage: ((ev: any) => void) | null;
  addEventListener(type: 'close', fn: () => void, opts?: { once?: boolean }): void;
}

export function textPipe(dc: TextChannel) {
  const queue: string[] = [];
  let failure: Error | null = null;
  let size = -1, got = 0;
  let parts: Uint8Array[] = [];
  let waiter: { resolve: (t: string) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout>; idleMs: number; progress?: (got: number, size: number) => void } | null = null;
  const fail = (why: string) => {
    failure ??= new Error(why);
    if (waiter) { clearTimeout(waiter.timer); const w = waiter; waiter = null; w.reject(failure); }
  };
  const arm = () => {
    if (!waiter) return;
    clearTimeout(waiter.timer);
    waiter.timer = setTimeout(() => fail('Nothing arrived from the other device.'), waiter.idleMs);
  };
  const deliver = () => {
    if (!waiter || !queue.length) return;
    clearTimeout(waiter.timer);
    const w = waiter;
    waiter = null;
    w.resolve(queue.shift()!);
  };
  dc.addEventListener('close', () => fail('The connection was lost.'), { once: true });
  dc.onmessage = ev => {
    arm();
    if (typeof ev.data === 'string') {
      let n = -1;
      try { n = Number(JSON.parse(ev.data).size); } catch { n = -1; }
      if (size >= 0 || !Number.isInteger(n) || n < 0 || n > MAX_TEXT_BYTES) return fail('What arrived was not right.');
      size = n; got = 0; parts = [];
      waiter?.progress?.(0, size);
      if (size === 0) { queue.push(''); size = -1; deliver(); }
      return;
    }
    if (size < 0) return fail('What arrived was not right.');
    const b = new Uint8Array(ev.data as ArrayBuffer);
    got += b.length;
    if (got > size) return fail('What arrived was not right.');
    parts.push(b);
    waiter?.progress?.(got, size);
    if (got === size) {
      const all = new Uint8Array(size);
      let at = 0;
      for (const p of parts) { all.set(p, at); at += p.length; }
      queue.push(new TextDecoder().decode(all));
      size = -1; got = 0; parts = [];
      deliver();
    }
  };
  return {
    next(idleMs: number, progress?: (got: number, size: number) => void): Promise<string> {
      if (queue.length) return Promise.resolve(queue.shift()!);
      if (failure) return Promise.reject(failure);
      return new Promise((resolve, reject) => {
        waiter = { resolve, reject, idleMs, progress, timer: setTimeout(() => fail('Nothing arrived from the other device.'), idleMs) };
        if (size >= 0) progress?.(got, size);
      });
    }
  };
}

