<script lang="ts">
  import { onMount, onDestroy } from 'svelte';
  import Modal from './Modal.svelte';
  import Icon from './Icon.svelte';

  // Takes a picture with a camera of this computer and hands it over as a file (the chat sends it like any picture). Nothing is kept here: the camera is
  // closed when the window is, and a picture that is not sent is dropped.
  let { onsend, onclose }: { onsend: (file: File) => void; onclose: () => void } = $props();

  let video = $state<HTMLVideoElement>();
  // Reactive: the picture is shown when the camera has opened (the effect below waits for both the video element and the stream)
  let stream = $state.raw<MediaStream | null>(null);
  let cameras = $state<{ id: string; label: string }[]>([]);
  let camera = $state('');
  let error = $state('');
  let ready = $state(false);
  let shot = $state<{ blob: Blob; url: string } | null>(null);

  function stop() { stream?.getTracks().forEach(t => t.stop()); stream = null; ready = false; }

  async function open(deviceId = '') {
    stop();
    error = '';
    if (!navigator.mediaDevices?.getUserMedia) { error = 'This computer gives the app no access to a camera.'; return; }
    try {
      const video: MediaTrackConstraints = { width: { ideal: 1280 }, height: { ideal: 720 }, ...(deviceId ? { deviceId: { exact: deviceId } } : { facingMode: 'user' }) };
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video });
      camera = stream.getVideoTracks()[0]?.getSettings().deviceId ?? deviceId;
      const all = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput');
      cameras = all.map((d, i) => ({ id: d.deviceId, label: d.label || `Camera ${i + 1}` }));
    } catch (e) {
      const name = (e as DOMException | undefined)?.name;
      error = name === 'NotAllowedError' || name === 'SecurityError' ? 'The camera is blocked. Allow it for this app in the settings of your system, then try again.'
        : name === 'NotFoundError' || name === 'OverconstrainedError' ? 'No camera was found.'
        : 'The camera could not be opened. Another program may be using it.';
    }
  }
  // The stream is shown once the video element exists (it is not there while the picture taken is on screen)
  $effect(() => {
    if (video && stream && !shot) {
      video.srcObject = stream;
      void video.play().then(() => { ready = true; }).catch(() => {});
    }
  });

  function take() {
    if (!video || !ready || !video.videoWidth) return;
    const c = document.createElement('canvas');
    c.width = video.videoWidth; c.height = video.videoHeight;
    c.getContext('2d')?.drawImage(video, 0, 0);
    c.toBlob(b => { if (b) shot = { blob: b, url: URL.createObjectURL(b) }; }, 'image/jpeg', 0.9);
  }
  function again() { if (shot) URL.revokeObjectURL(shot.url); shot = null; }
  function use() {
    if (!shot) return;
    const d = new Date(), p = (n: number) => String(n).padStart(2, '0');
    const name = `photo-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.jpg`;
    onsend(new File([shot.blob], name, { type: 'image/jpeg' }));
    onclose();
  }

  onMount(() => { void open(); });
  onDestroy(() => { stop(); if (shot) URL.revokeObjectURL(shot.url); });
</script>

<Modal title="Camera" {onclose} width={560}>
  <div class="stage">
    {#if error}
      <p class="error" role="alert">{error}</p>
    {:else if shot}
      <img src={shot.url} alt="Preview" />
    {:else}
      <!-- svelte-ignore a11y_media_has_caption -->
      <video bind:this={video} muted playsinline></video>
      {#if !ready}<p class="wait">Opening the camera…</p>{/if}
    {/if}
  </div>
  {#if cameras.length > 1 && !shot && !error}
    <select class="cams" aria-label="Camera" value={camera} onchange={e => void open(e.currentTarget.value)}>
      {#each cameras as c (c.id)}<option value={c.id}>{c.label}</option>{/each}
    </select>
  {/if}
  {#snippet footer()}
    {#if error}
      <button class="btn" onclick={() => void open(camera)}>Try again</button>
    {:else if shot}
      <button class="btn" onclick={again}>Retake</button>
      <button class="btn primary" onclick={use}><Icon name="send" size={16} /> Send</button>
    {:else}
      <button class="btn primary" disabled={!ready} onclick={take}><Icon name="camera-photo" size={16} /> Take photo</button>
    {/if}
  {/snippet}
</Modal>

<style>
  .stage { position: relative; display: flex; align-items: center; justify-content: center; min-height: 220px; background: #000; overflow: hidden; }
  video, img { display: block; width: 100%; max-height: 60vh; object-fit: contain; }
  .wait, .error { position: absolute; margin: 0; padding: 0 16px; text-align: center; font-size: 13px; color: var(--text-dim); }
  .error { position: static; padding: 24px 16px; color: var(--danger); }
  .cams { margin-top: 10px; width: 100%; }
</style>
