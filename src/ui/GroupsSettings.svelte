<script lang="ts">
  import Help from './Help.svelte';
  import { store } from '../lib/settings.svelte.ts';
  const s = store.settings;
</script>

<h3 class="first">Message history</h3>
<div class="hrow">
  <label class="check">
    <input type="checkbox" bind:checked={s.groupHistory} onchange={() => store.saveSettings()} /> Keep message history
  </label>
  <Help>
    <p>Keep the messages of your saved groups on this device.</p>
    {#if !s.groupHistory}<p>Messages are shown while the app is open and are not saved. Closing the app removes them, and what the others sent before you opened it is not fetched again. Turning this off removes the messages already saved on this device.</p>{/if}
  </Help>
</div>
{#if s.groupHistory}
  <label for="s-ghist">Message limit for each group</label>
  <div class="hfield">
    <input id="s-ghist" type="number" min="0" max="10000000" step="100" bind:value={s.groupHistoryLimit} onchange={() => store.saveSettings()} />
    <Help>The newest messages are kept up to this number for each group, and older ones are removed. 0 means no limit.</Help>
  </div>
{/if}

<div class="hrow">
  <label class="check">
    <input type="checkbox" bind:checked={s.groupShowLimit} onchange={() => store.saveSettings()} /> Max messages to show in chat
  </label>
  <Help>
    <p>Show only the newest messages in a group's chat, and load older ones as you scroll up.</p>
    {#if !s.groupShowLimit}<p>Every saved message of a group is drawn in its chat.</p>{/if}
  </Help>
</div>
{#if s.groupShowLimit}
  <label for="s-gshow">Messages to show</label>
  <div class="hfield">
    <input id="s-gshow" type="number" min="1" max="10000" step="1" bind:value={s.groupShowCount} onchange={() => { s.groupShowCount = Math.min(10000, Math.max(1, Math.round(Number(s.groupShowCount)) || 30)); store.saveSettings(); }} />
    <Help>A group's chat opens with this many of the newest messages. Scrolling up near the top loads this many older ones above, without moving your place, and so on. The rest stay saved on this device; this only changes what is drawn.</Help>
  </div>
{/if}

<h3>Writing</h3>
<div class="hrow">
  <label class="check">
    <input type="checkbox" bind:checked={s.groupTyping} onchange={() => store.saveSettings()} /> Show others when I am writing
  </label>
  <Help>
    <p>While you write a message in a saved group, the members who are online see that you are writing, above their message box.</p>
    <p>It goes over the same links as the messages, to the members you are connected to, and is kept nowhere. {s.groupTyping ? '' : 'Off: nobody is told when you write. You still see when others are writing.'}</p>
  </Help>
</div>

<h3>Share history with others</h3>
<div class="hrow">
  <label class="check">
    <input type="checkbox" bind:checked={s.groupShare} onchange={() => store.saveSettings()} /> Share history with others
  </label>
  <Help>
    <p>When someone else of a group comes online, you compare what you each hold and send each other what the other lacks.</p>
    <p>{s.groupShare ? 'When you and another member of a saved group are online together, your devices first compare a short summary of what each holds, and only when it differs, which messages. What one has and the other lacks is sent across, and an older message takes its place among the newer ones by the time it was sent. Everything is checked against the signature of whoever wrote it. Pictures sent to the group a moment ago still arrive when this is off; this is about the history from before. Turn a kind off and it is not compared, sent or taken.' : 'Off: this device does not compare, send or take history. You still get the messages the others send while you are both online, and what you hold is not given to anyone else.'}</p>
  </Help>
</div>
{#if s.groupShare}
  <label class="check sub"><input type="checkbox" bind:checked={s.groupShareMessages} onchange={() => store.saveSettings()} /> Share messages</label>
  <label class="check sub"><input type="checkbox" bind:checked={s.groupShareImages} onchange={() => store.saveSettings()} /> Share images</label>
{/if}

<style>
  h3 { margin: 22px 0 0; font-size: 15px; font-weight: 650; }
  h3.first { margin-top: 8px; }
  .check.sub { margin-left: 24px; margin-top: 8px; }
  .check { display: flex; align-items: center; gap: 8px; text-transform: none; font-weight: 400; letter-spacing: 0; font-size: 14px; color: var(--text); margin-top: 14px; }
</style>
