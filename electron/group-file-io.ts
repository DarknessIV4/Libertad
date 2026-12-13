// The disk side of the files of a group (electron/group-hub.ts keeps to node:crypto and the project's own files, so everything that touches the disk is here)
import { promises as fsp, createReadStream, openSync, closeSync, writeSync, rmSync, existsSync, statSync, ftruncateSync } from 'node:fs';
import { createHash } from 'node:crypto';

export type FileHandle = fsp.FileHandle;
export const openForAppend = (p: string): number => openSync(p, 'a', 0o600);
export const openForWrite = (p: string): number => openSync(p, 'w', 0o600);
// A file written in several places at once (parts of it from different people): opened so that a write goes where it is told, which an
// append handle does not do. It is created if it is not there.
export const openForPlaced = (p: string): number => { closeSync(openSync(p, 'a', 0o600)); return openSync(p, 'r+'); };
export const writeAt = (fd: number, bytes: Uint8Array, position: number): void => {
  for (let done = 0; done < bytes.length;) done += writeSync(fd, bytes, done, bytes.length - done, position + done);
};
export const cutTo = (fd: number, size: number): void => { try { ftruncateSync(fd, size); } catch { /* closed */ } };
export const writeBytes = (fd: number, bytes: Uint8Array): void => { writeSync(fd, bytes); };
export const closeFd = (fd: number): void => { try { closeSync(fd); } catch { /* closed */ } };
export const removeFile = (p: string): void => { try { rmSync(p, { force: true }); } catch { /* none */ } };
export const fileExists = (p: string): boolean => existsSync(p);
export const fileSize = (p: string): number => statSync(p).size;
export const openForRead = (p: string): Promise<FileHandle> => fsp.open(p, 'r');

export async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}
