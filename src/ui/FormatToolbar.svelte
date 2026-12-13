<script lang="ts">
  import Icon from './Icon.svelte';
  import { colorPicker } from '../lib/colorpicker.svelte.ts';

  // Formatting controls shared by the description editor and the message input.
  // Buttons keep the text selection (mousedown is suppressed) and act through the callbacks.
  let { exec, onlink, onimage, source = false, ontogglesource, align = false }:
    { exec: (cmd: string, arg?: string) => void; onlink: () => void; onimage: () => void; source?: boolean; ontogglesource?: () => void; align?: boolean } = $props();

  let color = $state('#e8b23c');
  const keep = (e: MouseEvent) => e.preventDefault();

  // The picker takes the focus, so the selection is put back before the color is applied to it
  async function chooseColor() {
    const sel = window.getSelection();
    const range = sel && sel.rangeCount ? sel.getRangeAt(0).cloneRange() : null;
    const c = await colorPicker.open(color);
    if (!c) return;
    color = c;
    if (range) { const now = window.getSelection(); now?.removeAllRanges(); now?.addRange(range); }
    exec('foreColor', c);
  }

  const tools = [
    { cmd: 'bold', label: 'Bold (Ctrl+B)', text: 'B', cls: 'b' },
    { cmd: 'italic', label: 'Italic (Ctrl+I)', text: 'I', cls: 'i' },
    { cmd: 'underline', label: 'Underline (Ctrl+U)', text: 'U', cls: 'u' },
    { cmd: 'strikeThrough', label: 'Strikethrough', text: 'S', cls: 's' }
  ];
</script>

<div class="toolbar" role="toolbar" aria-label="Formatting">
  {#each tools as t (t.cmd)}
    <button class="tool {t.cls}" title={t.label} aria-label={t.label} disabled={source} onmousedown={keep} onclick={() => exec(t.cmd)}>{t.text}</button>
  {/each}
  <span class="sep"></span>
  <button class="tool color" title="Text color" aria-label="Text color" disabled={source} onmousedown={keep} onclick={chooseColor}>
    <span class="swatch" style:background={color}></span>
  </button>
  <span class="sep"></span>
  {#if align}
    <button class="tool" title="Align left" aria-label="Align left" disabled={source} onmousedown={keep} onclick={() => exec('justifyLeft')}>&#8676;</button>
    <button class="tool" title="Center" aria-label="Center" disabled={source} onmousedown={keep} onclick={() => exec('justifyCenter')}>&#8596;</button>
    <button class="tool" title="Align right" aria-label="Align right" disabled={source} onmousedown={keep} onclick={() => exec('justifyRight')}>&#8677;</button>
    <span class="sep"></span>
  {/if}
  <button class="tool" title="Bulleted list" aria-label="Bulleted list" disabled={source} onmousedown={keep} onclick={() => exec('insertUnorderedList')}><Icon name="list" size={16} /></button>
  <button class="tool" title="Numbered list" aria-label="Numbered list" disabled={source} onmousedown={keep} onclick={() => exec('insertOrderedList')}><Icon name="list-ordered" size={16} /></button>
  <button class="tool" title="Link" aria-label="Link" disabled={source} onmousedown={keep} onclick={onlink}><Icon name="link" size={16} /></button>
  <button class="tool" title="Insert picture" aria-label="Insert picture" disabled={source} onmousedown={keep} onclick={onimage}><Icon name="image" size={16} /></button>
  <button class="tool" title="Clear formatting" aria-label="Clear formatting" disabled={source} onmousedown={keep} onclick={() => exec('removeFormat')}><Icon name="eraser" size={16} /></button>
  {#if ontogglesource}
    <span class="grow"></span>
    <button class="tool" class:on={source} title="Edit HTML" aria-label="Edit HTML" aria-pressed={source} onclick={ontogglesource}><Icon name="code" size={16} /></button>
  {/if}
</div>

<style>
  .toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 2px; padding: 4px; border-bottom: 1px solid var(--line); background: var(--bg-2); }
  .tool { width: 28px; height: 28px; display: inline-flex; align-items: center; justify-content: center; color: var(--text-dim); font-size: 14px; cursor: pointer; }
  .tool:hover:not(:disabled), .tool.on { background: var(--bg-hover); color: var(--text); }
  .b { font-weight: 800; }
  .i { font-style: italic; font-family: Georgia, serif; }
  .u { text-decoration: underline; }
  .s { text-decoration: line-through; }
  .sep { width: 1px; height: 18px; background: var(--line); margin: 0 4px; }
  .grow { flex: 1; }
  .color { margin: 0; }
  .swatch { width: 14px; height: 14px; border: 1px solid var(--text-faint); }
</style>
