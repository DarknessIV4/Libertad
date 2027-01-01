// Draw Together's Save and Send to chat: the page as a PNG at its own size, to this device or to the chat of where the sketch is
import { desktop } from './native.ts';
import { drawRoom } from './draw-room.svelte.ts';
import { voiceGroup } from './draw-host.ts';
import { files } from './files.svelte.ts';
import { originalImage } from './images.ts';
import { groupFiles } from './group-files.svelte.ts';
import { groups } from './groups.svelte.ts';
import { p2p } from './p2p.svelte.ts';

// The layers that are shown, bottom first, on the white of the page
export function composePage(layers: HTMLCanvasElement[], width: number, height: number): Promise<File> {
  const page = document.createElement('canvas');
  page.width = width; page.height = height;
  const c = page.getContext('2d')!;
  c.fillStyle = '#ffffff';
  c.fillRect(0, 0, width, height);
  for (const layer of layers) c.drawImage(layer, 0, 0);
  const now = new Date(), two = (n: number) => String(n).padStart(2, '0');
  const name = `drawing-${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}.png`;
  return new Promise((resolve, reject) => page.toBlob(b => (b ? resolve(new File([b], name, { type: 'image/png' })) : reject(new Error('Could not make the picture.'))), 'image/png'));
}

type Picker = (o: { suggestedName: string; types: { accept: Record<string, string[]> }[] }) => Promise<FileSystemFileHandle>;

// Asks where to save and writes it there. False: the person cancelled
export async function savePage(file: File): Promise<boolean> {
  if (desktop?.files?.saveFrame) return (await desktop.files.saveFrame(file.name, new Uint8Array(await file.arrayBuffer()))) !== null;
  const picker = (globalThis as { showSaveFilePicker?: Picker }).showSaveFilePicker;
  if (picker) {
    try {
      const out = await (await picker.call(globalThis, { suggestedName: file.name, types: [{ accept: { 'image/png': ['.png'] } }] })).createWritable();
      await out.write(file);
      await out.close();
      return true;
    } catch (e) {
      if ((e as Error).name === 'AbortError') return false;
      throw e;
    }
  }
  // No picker here: handed to the system as a download
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url; a.download = file.name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  return true;
}

// Sends it as me to the chat of the group call or the server the sketch is on. Returns what to tell the person.
export async function sendPage(file: File): Promise<string> {
  const s = drawRoom.session ?? voiceGroup();
  const call = s?.kind === 'group' ? p2p.state.group : null;
  if (call && !call.groupId) return 'This call\'s chat can not take pictures. Use Save instead.';
  const me = s && s.kind !== 'group' && s.status === 'connected' ? s.client?.self : null;
  if (s && me) {
    const limit = s.client!.config.imageMessageLength || 1024 * 1024;
    // Without file sharing a server only takes what fits in a message, and it is not made smaller here
    if (!files.supported(s) && !(await originalImage(file, limit - 64))) return 'This server can not take the picture at full size. Use Save instead.';
    return (await s.sendFiles([file], `ch:${me.channelId}`)) ? 'Sent to the chat.' : 'Not sent. The chat says why.';
  }
  const group = call?.groupId ?? groups.activeId;
  if (!group) return 'There is no chat to send to.';
  const r = await groupFiles.send(group, [file], '', undefined, true);
  return r.sent ? 'Sent to the chat.' : `Not sent: ${r.failed[0] ?? 'try again'}.`;
}
