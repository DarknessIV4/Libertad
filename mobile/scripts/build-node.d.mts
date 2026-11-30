export function build(outDir?: string, options?: { host?: boolean }): Promise<string>;
export function copyPackages(outDir: string, names?: string[], options?: { host?: boolean }): Promise<number>;
export const shipped: string[];
export const external: string[];
export const aliases: Record<string, string>;
export const NODE_LIBRARY: string;
