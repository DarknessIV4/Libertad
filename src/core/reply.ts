// A reply in a server chat travels inside the message: a hidden mark Libertad reads, and a plain quote that other Mumble clients show
export interface ReplyRef {
  i?: string; // the answered message's id, when it has one
  n: string;  // its author's account name
  s: string;  // a few words of it
}
const BLOCK = /<!--libertad:re=([^>]{1,2000}?)-->[\s\S]*?<!--\/libertad:re-->/;
const esc = (t: string) => t.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));

export function wrapReply(r: ReplyRef, html: string): string {
  // "-" is encoded too, so the mark can not end its own comment
  const mark = encodeURIComponent(JSON.stringify(r)).replace(/-/g, '%2D');
  return `<!--libertad:re=${mark}--><blockquote>${esc(r.n)}: ${esc(r.s)}</blockquote><!--/libertad:re-->${html}`;
}

export function splitReply(html: string): { re?: ReplyRef; rest: string } {
  const m = BLOCK.exec(html);
  if (!m) return { rest: html };
  const rest = html.replace(BLOCK, '');
  try {
    const o = JSON.parse(decodeURIComponent(m[1])) as ReplyRef;
    if (typeof o.n !== 'string' || typeof o.s !== 'string') return { rest };
    return { re: { n: o.n.slice(0, 128), s: o.s.slice(0, 140), ...(typeof o.i === 'string' && { i: o.i.slice(0, 40) }) }, rest };
  } catch { return { rest }; }
}
