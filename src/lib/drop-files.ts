// A Svelte action: files (or pictures) dragged in from outside the app and dropped on the element are handed to onfiles.
// Anything else that is dragged (text, the chat panel being moved) is left alone. While files are over it, a frame says so.
export function dropFiles(node: HTMLElement, onfiles: (files: File[]) => void) {
  let handler = onfiles;
  let depth = 0;
  let hint: HTMLElement | null = null;
  const hasFiles = (e: DragEvent) => !!e.dataTransfer && [...e.dataTransfer.types].includes('Files');
  const show = (on: boolean) => {
    if (on && !hint) {
      hint = document.createElement('div');
      hint.textContent = 'Drop to send';
      hint.setAttribute('aria-hidden', 'true');
      hint.style.cssText = 'position:absolute;inset:0;z-index:40;pointer-events:none;display:flex;align-items:center;justify-content:center;font-weight:600;font-size:15px;color:var(--text);border:2px dashed var(--accent);background:color-mix(in srgb, var(--accent) 14%, transparent)';
      node.append(hint);
    } else if (!on && hint) { hint.remove(); hint = null; }
  };
  const enter = (e: DragEvent) => { if (!hasFiles(e)) return; e.preventDefault(); depth++; show(true); };
  const over = (e: DragEvent) => { if (!hasFiles(e)) return; e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'; };
  const leave = (e: DragEvent) => { if (!hasFiles(e)) return; depth = Math.max(0, depth - 1); if (!depth) show(false); };
  const drop = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    show(false);
    const list = [...(e.dataTransfer?.files ?? [])];
    if (list.length) handler(list);
  };
  node.addEventListener('dragenter', enter);
  node.addEventListener('dragover', over);
  node.addEventListener('dragleave', leave);
  node.addEventListener('drop', drop);
  return {
    update(next: (files: File[]) => void) { handler = next; },
    destroy() {
      node.removeEventListener('dragenter', enter);
      node.removeEventListener('dragover', over);
      node.removeEventListener('dragleave', leave);
      node.removeEventListener('drop', drop);
      show(false);
    }
  };
}
