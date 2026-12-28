export const TILE_SIZE: number;
export function tileKey(tx: number, ty: number): any;
export const libMyPaintPigmentMixer: unknown;
export function parseMyb(text: string): { brush: any };
export function resolveBrush(r: { color: number[]; brush: any; eraser: boolean; size: number | null; opacity: number | null }): any;
export class CompiledBrush { constructor(brush: any); }
export class BrushEngine {
  constructor(brush: CompiledBrush, mixer: unknown, seed: number);
  strokeTo(surface: TiledSurface, x: number, y: number, pressure: number, xtilt: number, ytilt: number, dtime: number, zoom: number, rotation: number, barrel: number): void;
}
export class TiledSurface {
  constructor(base: { get(key: any): Uint16Array | undefined }, options: { mixer: unknown; bounds: { x: number; y: number; width: number; height: number }; clip: null; alphaLocked: boolean });
  takeDirty(): any[];
  readTile(key: any): Uint16Array | undefined;
}
