<script lang="ts">
  import { onMount, onDestroy } from 'svelte';
  import jsQR from 'jsqr';
  import { PartCollector, parsePairCode } from '../lib/qr.ts';

  // Looks through the camera for a Libertad code, and `found` gets its text once; other codes are only mentioned.
  // want 'identity': the identity (codes 1 to 4). With `extra` the phone is also going to read the WebRTC code (5), so the steps count one more.
  // want 'extra': the WebRTC code (5), the text after LBTW: of it. The identity is complete before this one is looked for.
  let { found, want = 'identity', extra = false }: { found: (text: string) => void; want?: 'identity' | 'extra'; extra?: boolean } = $props();

  const PREFIX = 'LIBERTAD-ID1:';
  const parts = new PartCollector();

  let video = $state<HTMLVideoElement>();
  let note = $state('Starting the camera...');
  let stream: MediaStream | null = null;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const canvas = document.createElement('canvas');

  function stop() {
    stopped = true;
    clearTimeout(timer);
    stream?.getTracks().forEach(t => t.stop());
    stream = null;
  }

  function look() {
    if (stopped || !video) return;
    const w = video.videoWidth, h = video.videoHeight;
    if (w && h && video.readyState >= 2) {
      // A dense code needs the camera's full detail: it is read at the size the camera gives, up to 1280 wide
      const scale = Math.min(1, 1280 / w);
      canvas.width = Math.round(w * scale);
      canvas.height = Math.round(h * scale);
      const g = canvas.getContext('2d', { willReadFrequently: true })!;
      g.drawImage(video, 0, 0, canvas.width, canvas.height);
      const img = g.getImageData(0, 0, canvas.width, canvas.height);
      const hit = jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' });
      if (hit?.data) {
        if (want === 'extra') {
          const code = parsePairCode(hit.data);
          if (code) { stop(); found(code); return; }
          note = hit.data.startsWith('LBTD:') ? 'Identity done. Keep the camera on the code until the fifth one (WebRTC) shows.' : 'That QR code is not the WebRTC code.';
        } else if (parsePairCode(hit.data)) {
          // The fifth code can come first (they are shown in turn); it is read once the identity is complete
          note = 'Keep the camera on the code until the identity has all its parts.';
        } else {
          const whole = parts.add(hit.data);
          if (whole !== null && whole.startsWith(PREFIX)) { stop(); found(whole); return; }
          note = whole === null && parts.total
            ? `Got ${parts.have} of ${parts.total + (extra ? 1 : 0)} codes. Keep the camera on the code...`
            : 'That QR code is not a Libertad identity.';
        }
      }
    }
    timer = setTimeout(look, 120);
  }

  onMount(async () => {
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('This device has no camera access.');
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } } });
      if (stopped) { stop(); return; }
      video!.srcObject = stream;
      await video!.play();
      note = want === 'extra' ? 'Identity imported. Keep the camera on the QR code until the fifth code (WebRTC) shows.' : 'Point the camera at the QR code on your other device.';
      look();
    } catch (e) {
      const name = (e as Error).name;
      note = name === 'NotAllowedError' || name === 'SecurityError'
        ? 'Libertad does not have permission to use the camera. Allow it in the phone\'s settings for this app, then try again.'
        : name === 'NotFoundError' ? 'No camera was found on this device.' : `The camera could not be started: ${(e as Error).message}`;
    }
  });
  onDestroy(stop);
</script>

<div class="scan">
  <video bind:this={video} muted playsinline></video>
  <p aria-live="polite">{note}</p>
</div>

<style>
  .scan { display: flex; flex-direction: column; align-items: center; gap: 10px; margin-top: 14px; }
  video { width: 100%; max-height: 55vh; background: #000; object-fit: cover; }
  p { margin: 0; text-align: center; color: var(--text-dim); font-size: 14px; }
</style>
