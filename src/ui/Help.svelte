<script lang="ts">
  import type { Snippet } from 'svelte';

  // A small "?" that sits to the right of a setting. Hover for one second, or click (tap), to read the explanation.
  // The text is drawn in the page body so no scrolling box or dialog edge can cut it off.
  let { children, label = 'What does this do?' }: { children: Snippet; label?: string } = $props();

  const HOVER_MS = 1000;
  const uid = `help-${Math.random().toString(36).slice(2, 9)}`;

  let open = $state(false);
  let pinned = $state(false);   // opened by a click or key: stays until clicked again, Escape, or a click elsewhere
  let btn = $state<HTMLButtonElement>();
  let tip = $state<HTMLElement>();
  let pos = $state({ left: 0, top: 0, width: 300, maxHeight: 300 });
  let showTimer: ReturnType<typeof setTimeout> | undefined;
  let hideTimer: ReturnType<typeof setTimeout> | undefined;

  function place() {
    if (!btn) return;
    const r = btn.getBoundingClientRect();
    const margin = 12;
    const width = Math.min(320, window.innerWidth - margin * 2);
    const left = Math.min(Math.max(margin, r.left + r.width / 2 - width / 2), window.innerWidth - width - margin);
    const below = window.innerHeight - r.bottom - margin;
    const above = r.top - margin;
    // Below the icon unless there is clearly more room above
    if (below >= 160 || below >= above) pos = { left, top: r.bottom + 8, width, maxHeight: Math.max(80, below - 8) };
    else pos = { left, top: Math.max(margin, r.top - 8 - Math.min(above - 8, tip?.offsetHeight ?? 160)), width, maxHeight: Math.max(80, above - 8) };
  }

  function show() { clearTimeout(hideTimer); open = true; place(); requestAnimationFrame(place); }
  function hide() { clearTimeout(showTimer); clearTimeout(hideTimer); open = false; pinned = false; }

  function enter(e: PointerEvent) {
    if (e.pointerType !== 'mouse') return;
    clearTimeout(hideTimer);
    if (open) return;
    clearTimeout(showTimer);
    showTimer = setTimeout(show, HOVER_MS);
  }
  function leave(e: PointerEvent) {
    if (e.pointerType !== 'mouse') return;
    clearTimeout(showTimer);
    if (pinned) return;
    // A moment's grace so the pointer can move onto the text to read or select it
    hideTimer = setTimeout(() => { if (!pinned) { open = false; } }, 180);
  }
  function click(e: MouseEvent) {
    e.preventDefault();
    e.stopPropagation();
    if (open && pinned) { hide(); return; }
    clearTimeout(showTimer);
    pinned = true;
    show();
  }

  $effect(() => {
    if (!open) return;
    const away = (e: Event) => {
      const t = e.target as Node;
      if (btn?.contains(t) || tip?.contains(t)) return;
      hide();
    };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); hide(); btn?.focus(); } };
    const move = () => place();
    document.addEventListener('pointerdown', away, true);
    document.addEventListener('keydown', esc, true);
    window.addEventListener('resize', move);
    window.addEventListener('scroll', move, true);
    return () => {
      document.removeEventListener('pointerdown', away, true);
      document.removeEventListener('keydown', esc, true);
      window.removeEventListener('resize', move);
      window.removeEventListener('scroll', move, true);
    };
  });
  $effect(() => () => { clearTimeout(showTimer); clearTimeout(hideTimer); });

  function portal(node: HTMLElement) {
    document.body.appendChild(node);
    return { destroy() { node.remove(); } };
  }
</script>

<button type="button" class="help-btn" bind:this={btn} aria-label={label} aria-expanded={open} aria-describedby={open ? uid : undefined}
  onpointerenter={enter} onpointerleave={leave} onclick={click}>?</button>
{#if open}
  <div class="help-tip pop" id={uid} role="tooltip" bind:this={tip} use:portal
    style:left="{pos.left}px" style:top="{pos.top}px" style:width="{pos.width}px" style:max-height="{pos.maxHeight}px"
    onpointerenter={() => clearTimeout(hideTimer)}
    onpointerleave={e => { if (e.pointerType === 'mouse' && !pinned) hideTimer = setTimeout(() => { if (!pinned) open = false; }, 180); }}>
    {@render children()}
  </div>
{/if}

<style>
  .help-btn {
    flex: none; display: inline-flex; align-items: center; justify-content: center;
    width: 20px; height: 20px; padding: 0; margin: 0; border-radius: 50%;
    border: 1px solid var(--line-strong, var(--line)); background: transparent;
    color: var(--text-dim); font-size: 12px; font-weight: 600; line-height: 1; font-family: inherit; cursor: help;
    text-transform: none; letter-spacing: 0; user-select: none;
  }
  .help-btn:hover, .help-btn[aria-expanded='true'] { color: var(--text); border-color: var(--accent); }
  .help-btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .help-tip {
    position: fixed; z-index: 100000; box-sizing: border-box; overflow-y: auto; padding: 10px 12px;
    background: var(--bg-1); color: var(--text, #e6e7ea); border: 1px solid var(--line-strong, var(--line));
    box-shadow: var(--shadow-pop); font-size: 13px; line-height: 1.45; font-weight: 400;
    text-transform: none; letter-spacing: 0; text-align: left; white-space: normal; overflow-wrap: anywhere;
  }
  .help-tip :global(strong) { color: var(--text); }
  .help-tip :global(code) { font: 12px var(--mono, monospace); }
  .help-tip :global(p) { margin: 0; }
  .help-tip :global(p + p) { margin-top: 8px; }
  .help-tip :global(.spot) { margin-top: 10px; }
</style>
