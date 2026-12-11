<script lang="ts">
  import { customStyle } from '../lib/theme.ts';
  import type { ThemePreset, PresetMedia } from '../lib/theme-presets.svelte.ts';
  import type { Slot } from '../lib/custom-bg.svelte.ts';

  // A miniature of the app as a theme preset has it: its colors, and its backgrounds laid out like in the app (the
  // whole background is one picture over the panels, cut between them; a panel's own picture covers it there).
  // view 'login' is the start screen before a server is entered. big: the larger preview, with the members panel too
  // and moving GIFs and videos; the small one shows a video as its first frame.
  let { p, media, big = false, view = 'app' }: { p: ThemePreset; media: PresetMedia; big?: boolean; view?: 'app' | 'login' } = $props();

  const has = (s: Slot) => !!(p.bgs[s] && media[s]);
  const colors = $derived(p.custom?.colors);
  // How far a panel shows what is behind it: the see-through setting of panels
  const alpha = $derived(Math.max(0.2, 1 - p.glass.panelTransparency / 100));
  const scale = $derived(big ? 0.45 : 0.15);

  function cropView(c: { x: number; y: number; w: number; h: number } | null): string | undefined {
    if (!c) return undefined;
    const pct = (v: number) => (Math.max(0, v) * 100).toFixed(3) + '%';
    return `inset(${pct(c.y)} ${pct(1 - c.x - c.w)} ${pct(1 - c.y - c.h)} ${pct(c.x)})`;
  }
  // A panel's own picture or color, else the whole background behind it, else the scheme's color
  const covered = (panel: 'left' | 'middle' | 'right') => has(panel) || has('whole') || !!p.custom?.panelColors[panel];
  function panelBg(panel: 'left' | 'middle' | 'right'): string {
    const own = p.custom?.panelColors[panel];
    const base = own ?? (panel === 'middle' ? 'var(--bg-2)' : 'var(--bg-1)');
    // With a picture behind it the panel is see-through (a color of its own stays as it is)
    return has(panel) || has('whole') ? `color-mix(in srgb, ${base} ${Math.round(alpha * 100)}%, transparent)` : base;
  }
  const homeColor = $derived(p.homeColor ?? 'var(--bg-2)');
  // The start screen's bars and panels: see-through over a picture, as they are in the app
  const loginTint = (base: string): string =>
    has('home') ? `color-mix(in srgb, ${base} ${Math.round(Math.max(alpha, 0.4) * 100)}%, transparent)` : base;
</script>

{#snippet layer(slot: Slot)}
  {@const m = media[slot]}
  {@const b = p.bgs[slot]}
  {#if m && b}
    <div class="layer" aria-hidden="true">
      {#if m.kind === 'image'}
        <img src={m.url} alt="" draggable="false" style:filter={b.blur ? `blur(${(b.blur * scale).toFixed(1)}px)` : undefined} style:object-view-box={cropView(b.crop)} />
      {:else}
        <video src={big ? m.url : `${m.url}#t=0.001`} muted loop playsinline disablepictureinpicture preload="metadata" autoplay={big}
          style:filter={b.blur ? `blur(${(b.blur * scale).toFixed(1)}px)` : undefined} style:object-view-box={cropView(b.crop)}></video>
      {/if}
      {#if b.darkness > 0}<div class="shade" style:opacity={b.darkness / 100}></div>{/if}
    </div>
  {/if}
{/snippet}

<div class="mock" class:big class:lv={view === 'login'} data-theme-preview={p.custom ? undefined : p.theme} style={colors ? customStyle(colors) : undefined}
  style:background={view === 'login' ? homeColor : undefined} aria-hidden="true">
  {#if view === 'login'}
    <!-- The start screen: the picture runs behind the whole window; the server bar, the Servers panel, the Friends panel and the bottom bar are see-through over it -->
    {@render layer('home')}
    <div class="rail lrail" style:background={loginTint('var(--rail, var(--bg-0))')}>
      <span class="sq"></span><span class="sq"></span><span class="sq"></span>
      <b class="grow"></b>
      <span class="sq sm"></span><span class="sq sm"></span>
    </div>
    <div class="lcol">
      <div class="lmain">
        <div class="lpanel servers" style:background={loginTint('var(--bg-1)')}>
          <i class="title"></i><i class="sub"></i>
          <div class="btns"><b class="go"></b><b></b><b></b></div>
          <div class="srow" style:background={loginTint('var(--bg-0)')}>
            <span class="sq"></span>
            <span class="lines"><i></i><i class="short"></i></span>
            <b class="go small"></b>
          </div>
        </div>
        <div class="lpanel friends" style:background={loginTint('var(--bg-1)')}>
          <i class="title"></i>
          <div class="btns"><b></b><b></b></div>
          <div class="frow"><span class="sq sm"></span><span class="lines"><i></i><i class="short"></i></span></div>
          <div class="frow"><span class="sq sm"></span><span class="lines"><i></i><i class="short"></i></span></div>
          <div class="frow"><span class="sq sm"></span><span class="lines"><i></i><i class="short"></i></span></div>
        </div>
      </div>
      <div class="lbar" style:background={loginTint('var(--bg-1)')}>
        <span class="sq sm"></span>
        <span class="lines"><i></i><i class="short"></i></span>
        <span class="dots"><u></u><u></u><u></u><u></u></span>
      </div>
    </div>
  {:else}
    <div class="rail"><span></span><span></span></div>
    <div class="area">
      {@render layer('whole')}
      <div class="panel left" style:background={panelBg('left')}>
        {@render layer('left')}
        <div class="content side"><i></i><i class="sel"></i><i></i></div>
      </div>
      <div class="panel middle" style:background={panelBg('middle')}>
        {@render layer('middle')}
        <div class="content chat"><b class="head"></b><i class="a"></i><i></i><i class="short"></i><b class="box"></b></div>
      </div>
      {#if big}
        <div class="panel right" style:background={panelBg('right')}>
          {@render layer('right')}
          <div class="content side"><i></i><i></i><i></i></div>
        </div>
      {/if}
    </div>
  {/if}
</div>

<style>
  .mock { display: flex; height: 84px; overflow: hidden; border: 1px solid var(--line); background: var(--bg-0); font-family: var(--font); }
  .mock.big { height: auto; aspect-ratio: 16 / 9; width: 100%; }
  .rail { width: 16%; flex: none; background: var(--rail, var(--bg-0)); display: flex; flex-direction: column; align-items: center; gap: 4px; padding-top: 5px; position: relative; z-index: 1; }
  .big .rail { width: 7%; gap: 6px; padding-top: 8px; }
  .rail span { width: 60%; aspect-ratio: 1; background: var(--accent); }
  .rail span + span { background: var(--bg-3); }
  .area { flex: 1; min-width: 0; display: flex; position: relative; overflow: hidden; }
  .panel { position: relative; overflow: hidden; display: flex; flex-direction: column; min-width: 0; }
  .panel.left { width: 30%; flex: none; }
  .big .panel.left, .big .panel.right { width: 24%; }
  .panel.middle { flex: 1; }
  .layer { position: absolute; inset: 0; overflow: hidden; }
  .area > .layer { z-index: 0; }
  .shade { position: absolute; inset: 0; background: #000; }
  img, video { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; object-position: center; }
  .content { position: relative; display: flex; flex-direction: column; flex: 1; }
  .side { gap: 5px; padding: 8px 5px; }
  .big .side { gap: 8px; padding: 12px 8px; }
  .side i { display: block; height: 5px; background: var(--text-faint); width: 70%; }
  .big .side i { height: 7px; }
  .side i.sel { background: var(--accent); width: 85%; }
  .chat { gap: 5px; padding: 0 6px 6px; }
  .big .chat { gap: 8px; padding: 0 10px 10px; }
  .head { display: block; height: 10px; margin: 0 -6px 2px; background: var(--bg-1); border-bottom: 1px solid var(--line); }
  .big .head { height: 16px; margin: 0 -10px 2px; }
  [data-theme-preview^="win95"] .head { background: var(--w-title); }
  .chat i { display: block; height: 4px; background: var(--text-dim); width: 80%; }
  .big .chat i { height: 6px; }
  .chat i.a { background: var(--accent); width: 35%; }
  .chat i.short { width: 55%; }
  .box { display: block; margin-top: auto; height: 10px; background: var(--bg-3); border: 1px solid var(--line); }
  .big .box { height: 16px; }
  /* The start screen */
  .mock.lv { position: relative; }
  .mock.lv > .layer { z-index: 0; }
  .lrail { position: relative; z-index: 1; gap: 4px; padding: 6px 0; }
  .big .lrail { width: 8%; gap: 7px; padding: 10px 0; }
  .lrail .sq { width: 60%; aspect-ratio: 1; background: var(--bg-3); }
  .lrail .sq.sm { width: 40%; background: var(--text-faint); opacity: 0.6; }
  .grow { flex: 1; }
  .lcol { position: relative; z-index: 1; flex: 1; min-width: 0; display: flex; flex-direction: column; }
  .lmain { flex: 1; min-height: 0; display: flex; gap: 4%; padding: 5%; }
  .lpanel { display: flex; flex-direction: column; gap: 5px; padding: 6px; min-width: 0; border: 1px solid var(--line); }
  .big .lpanel { gap: 8px; padding: 10px; }
  .lpanel.servers { flex: 1; }
  .lpanel.friends { width: 30%; flex: none; }
  .lpanel .title { display: block; height: 6px; width: 40%; background: var(--text); }
  .big .lpanel .title { height: 9px; }
  .lpanel .sub { display: block; height: 3px; width: 30%; background: var(--text-faint); }
  .btns { display: flex; gap: 4px; }
  .btns b { display: block; height: 7px; flex: 1; background: var(--bg-3); border: 1px solid var(--line); }
  .big .btns b { height: 12px; }
  .btns b.go, .srow b.go { background: var(--accent); border-color: var(--accent); }
  .srow { display: flex; align-items: center; gap: 6px; padding: 5px; border: 1px solid var(--line); }
  .big .srow { padding: 8px; gap: 8px; }
  .srow .sq { width: 14px; height: 14px; flex: none; background: var(--bg-3); }
  .big .srow .sq { width: 24px; height: 24px; }
  .srow b.go.small { display: block; width: 18%; height: 8px; flex: none; }
  .big .srow b.go.small { height: 14px; }
  .lines { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
  .lines i { display: block; height: 4px; width: 75%; background: var(--text-dim); }
  .lines i.short { width: 45%; background: var(--text-faint); }
  .big .lines i { height: 6px; }
  .frow { display: flex; align-items: center; gap: 5px; }
  .frow .sq { flex: none; width: 10px; height: 10px; background: var(--bg-3); }
  .big .frow .sq { width: 20px; height: 20px; }
  .lbar { display: flex; align-items: center; gap: 6px; padding: 3px 8px; border-top: 1px solid var(--line); }
  .big .lbar { padding: 6px 12px; gap: 10px; }
  .lbar .sq { width: 10px; height: 10px; flex: none; background: var(--bg-3); }
  .big .lbar .sq { width: 20px; height: 20px; }
  .lbar .lines { flex: none; width: 22%; }
  .dots { display: flex; gap: 5px; margin-left: 6%; }
  .dots u { display: block; width: 5px; height: 5px; background: var(--text-faint); }
  .big .dots u { width: 8px; height: 8px; }
  /* The small preview keeps only the main shapes: the rest does not fit */
  .mock:not(.big) .lrail .sm, .mock:not(.big) .grow, .mock:not(.big) .lrail .sq:nth-child(3),
  .mock:not(.big) .lpanel .sub, .mock:not(.big) .btns, .mock:not(.big) .lbar,
  .mock:not(.big) .frow:nth-of-type(n + 3), .mock:not(.big) .srow b.go.small { display: none; }
  .mock:not(.big) .lmain { padding: 8% 6%; gap: 5%; }
  .mock:not(.big) .lpanel { gap: 7px; padding: 7px; }
  .mock:not(.big) .lpanel .title { height: 5px; }
  .mock:not(.big) .srow .sq { width: 18px; height: 18px; }
  .mock:not(.big) .frow .sq { width: 12px; height: 12px; }
</style>
