<script lang="ts">
  // A release's description (GitHub markdown), the same in the Announcements tab and in the Changelog of the update popup
  import { markdownToHtml } from '../lib/markdown.ts';
  import { confirmLinks } from '../lib/confirm-link.ts';
  let { body }: { body: string } = $props();
</script>

<div class="notes" use:confirmLinks>
  {#if body.trim()}{@html markdownToHtml(body)}{:else}<p class="dim">This release has no description.</p>{/if}
</div>

<style>
  .notes { max-height: min(55vh, 460px); overflow-y: auto; margin-top: 8px; font-size: 14px; line-height: 1.5; overflow-wrap: anywhere; }
  .dim { color: var(--text-dim); }
  .notes :global(h1), .notes :global(h2), .notes :global(h3), .notes :global(h4), .notes :global(h5), .notes :global(h6) { margin: 14px 0 4px; font-size: 14px; font-weight: 700; }
  .notes :global(p) { margin: 6px 0; }
  .notes :global(ul), .notes :global(ol) { margin: 6px 0; padding-left: 22px; }
  .notes :global(li) { margin: 2px 0; }
  .notes :global(a) { color: var(--link); }
  .notes :global(code) { font: 12px var(--mono); padding: 1px 4px; background: var(--bg-3); }
  .notes :global(pre) { margin: 8px 0; padding: 8px 10px; overflow-x: auto; background: var(--bg-0); border: 1px solid var(--line); }
  .notes :global(pre code) { padding: 0; background: none; }
  .notes :global(blockquote) { margin: 6px 0; padding-left: 10px; border-left: 3px solid var(--line-strong); color: var(--text-dim); }
  .notes :global(hr) { border: 0; border-top: 1px solid var(--line); margin: 10px 0; }
</style>
