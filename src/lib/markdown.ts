import { escapeHtml } from './html.ts';

// A small Markdown to HTML for release notes (what GitHub shows on a release page): headings, lists, bold, italic, code, links, rules, quotes.
// Everything is escaped first and only the tags made here are added, so a release text can never bring in HTML of its own.
const SAFE_URL = /^https?:\/\/[^\s"'<>]+$/i;

function inline(raw: string): string {
  const keep: string[] = [];
  const hold = (html: string) => `\u0000${keep.push(html) - 1}\u0000`;
  let t = raw.replace(/`([^`\n]+)`/g, (_m, c: string) => hold(`<code>${escapeHtml(c)}</code>`));
  t = t.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (m, label: string, url: string) => SAFE_URL.test(url) ? hold(`<a href="${escapeHtml(url)}">${escapeHtml(label)}</a>`) : m);
  t = t.replace(/https?:\/\/[^\s<>"')\]]+[^\s<>"')\].,:;!?]/g, url => hold(`<a href="${escapeHtml(url)}">${escapeHtml(url)}</a>`));
  t = escapeHtml(t)
    .replace(/\*\*([^*\n]+)\*\*|__([^_\n]+)__/g, (_m, a: string, b: string) => `<strong>${a ?? b}</strong>`)
    .replace(/(?<![\w*])\*([^*\n]+)\*(?![\w*])/g, '<em>$1</em>')
    .replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
  return t.replace(/\u0000(\d+)\u0000/g, (_m, i: string) => keep[Number(i)] ?? '');
}

export function markdownToHtml(src: string): string {
  const lines = src.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  let para: string[] = [];
  let list: 'ul' | 'ol' | null = null;
  let code: string[] | null = null;
  const flushPara = () => { if (para.length) { out.push(`<p>${para.map(inline).join('<br>')}</p>`); para = []; } };
  const closeList = () => { if (list) { out.push(`</${list}>`); list = null; } };
  for (const line of lines) {
    if (code) {
      if (/^\s*```/.test(line)) { out.push(`<pre><code>${escapeHtml(code.join('\n'))}</code></pre>`); code = null; } else code.push(line);
      continue;
    }
    if (/^\s*```/.test(line)) { flushPara(); closeList(); code = []; continue; }
    if (!line.trim()) { flushPara(); closeList(); continue; }
    const h = /^(#{1,6})\s+(.*?)\s*#*$/.exec(line);
    if (h) { flushPara(); closeList(); const n = Math.min(6, h[1].length + 2); out.push(`<h${n}>${inline(h[2])}</h${n}>`); continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { flushPara(); closeList(); out.push('<hr>'); continue; }
    const li = /^\s*(?:([-*+])|(\d+)[.)])\s+(.*)$/.exec(line);
    if (li) {
      flushPara();
      const kind = li[1] ? 'ul' : 'ol';
      if (list !== kind) { closeList(); out.push(`<${kind}>`); list = kind; }
      out.push(`<li>${inline(li[3])}</li>`);
      continue;
    }
    const q = /^\s*>\s?(.*)$/.exec(line);
    if (q) { flushPara(); closeList(); out.push(`<blockquote>${inline(q[1])}</blockquote>`); continue; }
    closeList();
    para.push(line.trim());
  }
  if (code) out.push(`<pre><code>${escapeHtml(code.join('\n'))}</code></pre>`);
  flushPara(); closeList();
  return out.join('');
}
