import { ui } from './ui.svelte.ts';

// A link in someone's profile description opens only after you agree: the person who wrote it chose where it goes, and the
// words on it can say something else. Use as `use:confirmLinks` on the element that holds the description.
// The question names the real address, then Open sends it to the default browser (as every link of the app does).
function ask(href: string): void {
  let shown = href;
  try { shown = new URL(href).href; } catch { /* shown as written */ }
  ui.prompt = {
    title: 'Open this link?', label: '', input: 'none', confirm: 'Open', cancel: 'Cancel',
    text: `This link opens in your default browser:\n${shown}\nOnly open it if you trust the person who wrote it.`,
    onsubmit: () => { window.open(href, '_blank', 'noopener,noreferrer'); }
  };
}

export function confirmLinks(node: HTMLElement): { destroy(): void } {
  // Capture phase and middle click too: nothing in the description may open a link without the question
  const handler = (e: MouseEvent) => {
    if (e.type === 'click' ? e.button !== 0 && e.button !== undefined : e.button !== 1) return;
    const a = (e.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
    if (!a || !node.contains(a)) return;
    const href = a.getAttribute('href') ?? '';
    e.preventDefault();
    if (e.type === 'auxclick' && e.button !== 1) return;
    if (/^(https?:|mailto:)/i.test(href)) ask(href);
  };
  node.addEventListener('click', handler, true);
  node.addEventListener('auxclick', handler, true);
  return { destroy() { node.removeEventListener('click', handler, true); node.removeEventListener('auxclick', handler, true); } };
}
