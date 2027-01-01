<script lang="ts">
  import Icon from './Icon.svelte';

  // The menu of the paperclip in a message box (saved groups and servers): Files, Camera, Poll, from top to bottom. Opens above the clip; a click outside or Esc closes it.
  let { anchor, files, camera, poll, onfiles, oncamera, onpoll, onclose }: {
    anchor: HTMLElement; files: boolean; camera: boolean; poll?: boolean;
    onfiles: () => void; oncamera: () => void; onpoll?: () => void; onclose: () => void;
  } = $props();

  let menu: HTMLDivElement;
  // Drawn outside the message box (a backdrop blur inside another one shows nothing behind it), so it is placed from the clip's own place on the screen
  const at = anchor.getBoundingClientRect();
  const left = Math.max(8, at.left);
  const bottom = window.innerHeight - at.top + 12;
  $effect(() => { menu?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus(); });

  const items = $derived([
    { id: 'files', label: 'Files', icon: 'file', on: files, run: onfiles, tint: '#8b7cf6' },
    { id: 'camera', label: 'Camera', icon: 'camera-photo', on: camera, run: oncamera, tint: '#ee5a8f' },
    { id: 'poll', label: 'Poll', icon: 'poll', on: !!poll, run: onpoll, tint: '#f5b73b' }
  ].filter(i => i.run));

  function key(e: KeyboardEvent) {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onclose(); return; }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const all = [...menu.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
    const at = all.indexOf(document.activeElement as HTMLButtonElement);
    all[(at + (e.key === 'ArrowDown' ? 1 : -1) + all.length) % all.length]?.focus();
  }
</script>

<!-- A press anywhere outside the menu and its clip closes it -->
<svelte:window onresize={onclose} onmousedown={e => { if (!(e.target as Element | null)?.closest?.('.attach, .clip')) onclose(); }} />

<div class="attach" role="menu" aria-label="Attach" bind:this={menu} onkeydown={key} tabindex="-1" style:left="{left}px" style:bottom="{bottom}px">
  {#each items as it (it.id)}
    <button type="button" role="menuitem" disabled={!it.on} onclick={() => { onclose(); it.run?.(); }}>
      <span class="ico" style:color={it.tint}><Icon name={it.icon} size={20} /></span>
      <span>{it.label}</span>
    </button>
  {/each}
</div>

<style>
  .attach { position: fixed; z-index: 40; min-width: 180px; padding: 6px; display: flex; flex-direction: column;
    background-color: color-mix(in srgb, var(--bg-2) var(--panel-solid, 100%), transparent);
    background-image: linear-gradient(rgb(0 0 0 / var(--panel-shade, 0)), rgb(0 0 0 / var(--panel-shade, 0)));
    backdrop-filter: blur(var(--panel-blur, 0px));
    border: 1px solid var(--line-strong);
    box-shadow: var(--shadow-pop, 0 8px 28px rgb(0 0 0 / 0.45)); outline: none; }
  button { display: flex; align-items: center; gap: 14px; padding: 10px 14px; border: 0; border-radius: 10px; background: transparent; color: var(--text); font-size: 14px; text-align: left; cursor: pointer; }
  button:hover:not(:disabled), button:focus-visible { background: var(--bg-hover); outline: none; }
  button:disabled { opacity: 0.4; cursor: default; }
  .ico { flex: none; width: 22px; display: inline-flex; align-items: center; justify-content: center; }
:global(:root[data-rounded]) .attach { border-radius: var(--r-menu) !important; }
</style>
