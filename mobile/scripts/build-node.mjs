import * as esbuild from 'esbuild';
import { copyFile, mkdir, readFile, readdir, rm, cp, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

// Bundles the Mumble backend (mobile/nodejs/src) into one CommonJS file for Node.js for Mobile Apps
// (nodejs-mobile, run by the capacitor-nodejs plugin). Capacitor's webDir is dist-android, and the plugin
// looks for its Node project in <webDir>/nodejs (its `nodeDir` setting), so that is where the bundle goes.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// `bridge` is the module nodejs-mobile provides to the app's Node code
// `utp-native` is WebTorrent's optional native addon (not built for phones; torrent.ts turns uTP off)
// `hyperdht` is Friends and calls (src p2p.ts): it and its native parts (sodium-native, udx-native) are copied next to the bundle
// with their Android prebuilds instead (see copyPackages), because a native addon is loaded from a file, not from a bundle
export const external = ['bridge', 'utp-native', 'hyperdht'];
export const aliases = {
  // electron/subtitles.ts (shared with the desktop app) imports Electron's `net`: here it is Node's fetch
  electron: path.join(root, 'mobile', 'nodejs', 'src', 'electron-shim.ts'),
  // WebRTC peers need a native addon; see the stub
  'webrtc-polyfill': path.join(root, 'mobile', 'nodejs', 'src', 'webrtc-stub.ts')
};

// The packages that are not bundled, and everything they need at run time
export const shipped = ['hyperdht'];

const exists = (p) => stat(p).then(() => true, () => false);

// Finds a package the way Node does: in node_modules next to the one that asks, then in each folder above it
async function findPackage(name, fromDir) {
  for (let dir = fromDir; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, 'node_modules', name);
    if (await exists(path.join(candidate, 'package.json'))) return candidate;
    if (path.dirname(dir) === dir) return null;
  }
}

// Copies the packages in `names` and everything they depend on from the project's node_modules into <outDir>/node_modules,
// leaving out native prebuilds for other systems: a phone needs android-*, a computer that runs the tests needs its own.
// A dependency that is optional and missing is skipped (that is what optional means); a missing one is an error.
export async function copyPackages(outDir, names = shipped, { host = false } = {}) {
  const target = path.join(outDir, 'node_modules');
  await rm(target, { recursive: true, force: true });
  await mkdir(target, { recursive: true });
  const seen = new Set();
  const keep = (dir) => dir.startsWith('android-') || (host && dir === `${process.platform}-${process.arch}`);

  async function visit(name, fromDir, optional) {
    const dir = await findPackage(name, fromDir);
    if (!dir) {
      if (optional) return;
      throw new Error(`Cannot ship ${name}: it is not installed (run npm install)`);
    }
    if (seen.has(dir)) return;
    seen.add(dir);
    const manifest = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'));
    // A package inside another's own node_modules travels with that one; the rest go to the top level.
    // Scoped packages (@hyperswarm/secret-stream) live one folder deeper: <root>/node_modules/@scope/name
    const rel = path.relative(path.join(root, 'node_modules'), dir);
    const inRoot = !rel.startsWith('..') && !path.isAbsolute(rel) && !rel.split(path.sep).includes('node_modules');
    if (inRoot) await cp(dir, path.join(target, rel), { recursive: true, dereference: true });
    for (const dep of Object.keys(manifest.dependencies ?? {})) await visit(dep, dir, false);
    for (const dep of Object.keys(manifest.optionalDependencies ?? {})) await visit(dep, dir, true);
  }
  for (const name of names) await visit(name, root, false);

  // Native prebuilds: <package>/prebuilds/<platform>-<arch>/
  async function prune(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const full = path.join(dir, entry.name);
      if (entry.name === 'prebuilds') {
        for (const sub of await readdir(full, { withFileTypes: true })) if (sub.isDirectory() && !keep(sub.name)) await rm(path.join(full, sub.name), { recursive: true, force: true });
      } else await prune(full);
    }
  }
  await prune(target);
  await linkToNode(target);
  return [...seen].length;
}

// nodejs-mobile loads its Node runtime (libnode.so) privately, so a native addon built for Node can not find Node's own API
// (napi_create_uint32 and the rest) when the phone loads it: "cannot locate symbol napi_...". The way nodejs-mobile builds its
// own addons is to link them to libnode.so; for prebuilt ones that is the same thing done afterwards: libnode.so is added to the
// libraries the addon needs, and the phone's linker then finds Node's API there. Needs the `patchelf` program (pip install patchelf).
export const NODE_LIBRARY = 'libnode.so';

async function androidAddons(dir) {
  const found = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...await androidAddons(full));
    else if (entry.name.endsWith('.node') && path.basename(path.dirname(full)).startsWith('android-') && path.basename(path.dirname(path.dirname(full))) === 'prebuilds') found.push(full);
  }
  return found;
}

async function linkToNode(target) {
  const files = await androidAddons(target);
  if (!files.length || process.env.LIBERTAD_SKIP_PATCHELF === '1') return;
  const patchelf = process.env.PATCHELF || 'patchelf';
  try { execFileSync(patchelf, ['--version'], { stdio: 'ignore' }); } catch {
    throw new Error('Friends need `patchelf` to prepare their native parts for Android (it links them to libnode.so). Install it (pip install patchelf, or your system package) and build again. Set PATCHELF=/path/to/patchelf if it is not on the PATH.');
  }
  for (const file of files) {
    const needed = execFileSync(patchelf, ['--print-needed', file], { encoding: 'utf8' }).split('\n');
    if (!needed.includes(NODE_LIBRARY)) execFileSync(patchelf, ['--add-needed', NODE_LIBRARY, file]);
  }
}

// `host`: keep the prebuilds of this computer too, so the backend can run here (the tests); the APK needs only the phone's
export async function build(outDir = path.join(root, 'dist-android', 'nodejs'), { host = false } = {}) {
  await mkdir(outDir, { recursive: true });
  await esbuild.build({
    entryPoints: [path.join(root, 'mobile', 'nodejs', 'src', 'main.ts')],
    outfile: path.join(outDir, 'index.js'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    // nodejs-mobile is Node 18 (18.20 at the time of writing); esbuild lowers the syntax, not the APIs
    target: 'node18',
    external,
    alias: aliases,
    legalComments: 'none',
    logLevel: 'info'
  });
  // nodejs-mobile's Node has no ICU: a regex with \p{...} is a SyntaxError when the file loads, and Node exits (the app closes at once).
  // Fail here instead of on the phone.
  const text = await readFile(path.join(outDir, 'index.js'), 'utf8');
  const bad = [...text.matchAll(/\\[pP]\{[^}]*\}/g)].map(m => m[0]);
  if (bad.length) throw new Error(`The backend bundle has Unicode property escapes (${[...new Set(bad)].join(', ')}), which Node on Android can not parse. Write the class out (see electron/subtitles.ts).`);
  // Friends and calls: hyperdht and the native parts it needs, loaded from here at run time
  await copyPackages(outDir, shipped, { host });
  // The plugin starts the folder's package.json `main`
  await copyFile(path.join(root, 'mobile', 'nodejs', 'package.json'), path.join(outDir, 'package.json'));
  return outDir;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const out = process.argv[2];
  await build(out ? path.resolve(out) : undefined);
}
