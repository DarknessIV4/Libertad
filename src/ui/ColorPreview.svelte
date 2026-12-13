<script lang="ts">
  import { customStyle, type CustomColors, type CustomKey } from '../lib/theme.ts';

  // A miniature of the app, drawn with the custom colors as they are now. The part that uses the color in question
  // is outlined in yellow and pulses, so it is clear where that color shows up. Shown by the "?" beside each color.
  let { colors, focus }: { colors: CustomColors; focus: CustomKey } = $props();
</script>

<div class="mock" data-focus={focus} style={customStyle(colors)} aria-hidden="true">
  <div class="title" data-k="bg-1 line">
    <span class="dots"><b data-k="bg-3"></b><b data-k="bg-3"></b><b data-k="bg-3"></b></span>
  </div>
  <div class="row">
    <div class="rail" data-k="rail">
      <span class="tile on" data-k="accent accent-text">A</span>
      <span class="tile" data-k="bg-3">B</span>
      <span class="tile hov" data-k="bg-hover">C<i class="badge" data-k="danger">2</i></span>
      <span class="tile" data-k="bg-3 speaking">D<i class="ring" data-k="speaking"></i></span>
    </div>
    <div class="side" data-k="bg-1">
      <div class="head" data-k="line"><i data-k="text">Server</i></div>
      <div class="ch" data-k="text-dim"><s data-k="text-faint">›</s>general</div>
      <div class="ch sel" data-k="bg-active text">📢 lounge</div>
      <div class="ch hov" data-k="bg-hover text">voice</div>
      <div class="ch sub" data-k="text-dim"><u data-k="speaking"></u>Sam</div>
      <div class="ch sub" data-k="text-dim"><u data-k="warn"></u>Alex<em data-k="danger">🔇</em></div>
      <div class="me" data-k="bg-0"><span class="av" data-k="bg-3 speaking"></span><i data-k="text">You</i></div>
    </div>
    <div class="chat" data-k="bg-2">
      <div class="head" data-k="line"><i data-k="text">lounge</i></div>
      <div class="msg"><span class="av" data-k="bg-3"></span>
        <div><p><i data-k="text">Sam</i> <time data-k="text-faint">12:04</time></p>
          <p data-k="text">Hey! Have you seen this?</p>
          <p><span class="lnk" data-k="link">https://example.org</span></p>
          <p data-k="text-dim">typing…</p>
          <code data-k="bg-0">npm run dev</code></div>
      </div>
      <div class="btns">
        <span class="btn" data-k="bg-3 line text">Cancel</span>
        <span class="btn main" data-k="accent accent-text">Send</span>
        <span class="btn main hv" data-k="accent-hover accent-text">Send</span>
        <span class="btn bad" data-k="danger">Delete</span>
      </div>
      <div class="box" data-k="bg-3 line"><i data-k="text-faint">Message #lounge</i></div>
    </div>
  </div>
</div>

<style>
  .mock { width: 100%; height: 188px; display: flex; flex-direction: column; overflow: hidden; border: 1px solid var(--line); background: var(--bg-2); font: 9px/1.25 var(--font); color: var(--text); pointer-events: none; user-select: none; }
  .row { flex: 1; display: flex; min-height: 0; }
  i, s, u, em, b { font-style: normal; text-decoration: none; }
  p { margin: 0; }

  .title { flex: none; height: 14px; display: flex; align-items: center; padding: 0 5px; background: var(--bg-1); border-bottom: 1px solid var(--line); }
  .dots { margin-left: auto; display: flex; gap: 3px; }
  .dots b { width: 8px; height: 6px; background: var(--bg-3); }

  .rail { width: 30px; flex: none; display: flex; flex-direction: column; align-items: center; gap: 5px; padding-top: 6px; background: var(--rail); }
  .tile { position: relative; width: 20px; height: 20px; display: flex; align-items: center; justify-content: center; background: var(--bg-3); color: var(--text); font-weight: 700; }
  .tile.on { background: var(--accent); color: var(--accent-text); }
  .tile.hov { background: var(--bg-hover); }
  .badge { position: absolute; top: -3px; right: -3px; min-width: 9px; height: 9px; padding: 0 2px; background: var(--danger); color: #fff; font-size: 7px; display: flex; align-items: center; justify-content: center; }
  .ring { position: absolute; inset: -2px; box-shadow: 0 0 0 1.5px var(--speaking); }

  .side { width: 84px; flex: none; display: flex; flex-direction: column; background: var(--bg-1); }
  .head { flex: none; height: 15px; display: flex; align-items: center; padding: 0 6px; border-bottom: 1px solid var(--line); font-weight: 650; }
  .ch { display: flex; align-items: center; gap: 3px; margin: 1px 4px 0; padding: 2px 4px; color: var(--text-dim); }
  .ch s { color: var(--text-faint); width: 6px; }
  .ch.sel { background: var(--bg-active); color: var(--text); }
  .ch.hov { background: var(--bg-hover); color: var(--text); }
  .ch.sub { padding-left: 12px; }
  .ch u { width: 6px; height: 6px; background: var(--speaking); flex: none; }
  .ch u[data-k='warn'] { background: var(--warn); }
  .ch em { margin-left: auto; color: var(--danger); font-size: 8px; }
  .me { margin-top: auto; display: flex; align-items: center; gap: 4px; padding: 4px 5px; background: var(--bg-0); }
  .av { width: 13px; height: 13px; flex: none; background: var(--bg-3); }
  .me .av { box-shadow: 0 0 0 1.5px var(--speaking); }

  .chat { flex: 1; min-width: 0; display: flex; flex-direction: column; background: var(--bg-2); }
  .msg { display: flex; gap: 5px; padding: 5px 6px 0; }
  .msg i { font-weight: 650; }
  time { color: var(--text-faint); font-size: 8px; }
  .lnk { color: var(--link); text-decoration: underline; }
  code { display: inline-block; margin-top: 2px; padding: 0 3px; background: var(--bg-0); font-family: var(--mono, monospace); font-size: 8px; }
  .btns { display: flex; gap: 4px; padding: 5px 6px 0; }
  .btn { padding: 2px 5px; background: var(--bg-3); border: 1px solid var(--line); }
  .btn.main { background: var(--accent); border-color: var(--accent); color: var(--accent-text); }
  .btn.main.hv { background: var(--accent-hover); border-color: var(--accent-hover); }
  .btn.bad { background: transparent; border-color: var(--danger); color: var(--danger); }
  .box { margin: auto 6px 6px; padding: 4px 5px; background: var(--bg-3); border: 1px solid var(--line); }
  .box i { color: var(--text-faint); font-weight: 400; }

  /* The highlight for the color being explained. Outline on top of the colors, so the color itself stays visible */
  .mock[data-focus='rail'] [data-k~='rail'],
  .mock[data-focus='bg-0'] [data-k~='bg-0'],
  .mock[data-focus='bg-1'] [data-k~='bg-1'],
  .mock[data-focus='bg-2'] [data-k~='bg-2'],
  .mock[data-focus='bg-3'] [data-k~='bg-3'],
  .mock[data-focus='bg-hover'] [data-k~='bg-hover'],
  .mock[data-focus='bg-active'] [data-k~='bg-active'],
  .mock[data-focus='line'] [data-k~='line'],
  .mock[data-focus='text'] [data-k~='text'],
  .mock[data-focus='text-dim'] [data-k~='text-dim'],
  .mock[data-focus='text-faint'] [data-k~='text-faint'],
  .mock[data-focus='link'] [data-k~='link'],
  .mock[data-focus='accent'] [data-k~='accent'],
  .mock[data-focus='accent-hover'] [data-k~='accent-hover'],
  .mock[data-focus='accent-text'] [data-k~='accent-text'],
  .mock[data-focus='speaking'] [data-k~='speaking'],
  .mock[data-focus='danger'] [data-k~='danger'],
  .mock[data-focus='warn'] [data-k~='warn'] {
    outline: 2px solid #ffe14d; outline-offset: 1px; box-shadow: 0 0 0 1px #000; position: relative; z-index: 2;
    animation: spot 1.1s ease-in-out infinite;
  }
  /* Surfaces that only hold other things (the chat area, the side panel) are outlined inside, so the outline is not cut off */
  .mock[data-focus='bg-2'] .chat[data-k~='bg-2'],
  .mock[data-focus='bg-1'] .side[data-k~='bg-1'],
  .mock[data-focus='rail'] .rail[data-k~='rail'] { outline-offset: -2px; }
  /* Borders are 1px lines: outline the lines so they show */
  .mock[data-focus='line'] .head[data-k~='line'], .mock[data-focus='line'] .title[data-k~='line'] { outline-offset: 0; }
  @keyframes spot { 50% { outline-color: #ff4fd8; } }
  @media (prefers-reduced-motion: reduce) { .mock * { animation: none !important; } }
</style>
