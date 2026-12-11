import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
// @ts-expect-error apply.mjs is plain JavaScript with no declaration file
import { apply } from '../android/apply.mjs';

// A project the way `npx cap add android` leaves it (the parts apply.mjs touches)
async function project(activity: string, activityTag?: string) {
  const root = await mkdtemp(path.join(tmpdir(), 'libertad-apply-'));
  const main = path.join(root, 'android', 'app', 'src', 'main');
  await mkdir(path.join(main, 'java', 'dev', 'f0ck', 'Libertad'), { recursive: true });
  await writeFile(path.join(root, 'android', 'app', 'build.gradle'), 'android {\n    namespace = "dev.f0ck.Libertad"\n}\n\ndependencies {\n}\n');
  await writeFile(path.join(main, 'AndroidManifest.xml'), `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <application android:label="Libertad">
        ${activityTag ?? '<activity android:configChanges="orientation|keyboardHidden|keyboard|screenSize|locale|smallestScreenSize|screenLayout|uiMode|navigation|density" android:name=".MainActivity" android:launchMode="singleTask" android:exported="true">'}
        </activity>
    </application>
</manifest>
`);
  await writeFile(path.join(main, 'java', 'dev', 'f0ck', 'Libertad', 'MainActivity.java'), activity);
  return { root, manifest: path.join(main, 'AndroidManifest.xml'), activity: path.join(main, 'java', 'dev', 'f0ck', 'Libertad', 'MainActivity.java') };
}
const BARE = 'package dev.f0ck.Libertad;\n\nimport com.getcapacitor.BridgeActivity;\n\npublic class MainActivity extends BridgeActivity {}\n';

test('a fresh project gets the picture-in-picture plugin, its manifest entries and the two hand-overs', async () => {
  const p = await project(BARE);
  await apply(p.root);
  const manifest = await readFile(p.manifest, 'utf8');
  assert.match(manifest, /<activity android:supportsPictureInPicture="true"/);
  // Torrent Together's external player: the app may look for video players, and the plugin is there and registered
  assert.match(manifest, /<queries>[\s\S]*android:mimeType="video\/\*"[\s\S]*<\/queries>/);
  assert.equal(manifest.match(/<queries>/g)?.length, 1);
  assert.match(await readFile(path.join(path.dirname(p.activity), 'LibertadPlayerPlugin.java'), 'utf8'), /^package dev\.f0ck\.Libertad;/);
  const activity = await readFile(p.activity, 'utf8');
  assert.match(activity, /registerPlugin\(LibertadPipPlugin\.class\);/);
  assert.match(activity, /registerPlugin\(LibertadPlayerPlugin\.class\);/);
  assert.match(activity, /LibertadPipPlugin\.userLeaveHint\(this\);/);
  assert.match(activity, /LibertadPipPlugin\.modeChanged\(isInPictureInPictureMode, newConfig\);/);
  assert.match(await readFile(path.join(path.dirname(p.activity), 'LibertadPipPlugin.java'), 'utf8'), /^package dev\.f0ck\.Libertad;/);
  // the closing brace of the class is still the last thing in the file
  assert.equal(activity.trimEnd().endsWith('}'), true);
  // a second run finds nothing to do
  const again = await apply(p.root);
  assert.deepEqual(again, []);
});

test('a project set up before (two plugins registered) gets the others added', async () => {
  const old = `package dev.f0ck.Libertad;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(LibertadServicePlugin.class);
        registerPlugin(LibertadCapturePlugin.class);
        super.onCreate(savedInstanceState);
    }
}
`;
  const p = await project(old);
  const changes = await apply(p.root);
  const activity = await readFile(p.activity, 'utf8');
  // The two it had plus the other five that apply.mjs registers (PLUGINS there)
  assert.equal((activity.match(/registerPlugin\(/g) ?? []).length, 7);
  const gradle = await readFile(path.join(p.root, 'android', 'app', 'build.gradle'), 'utf8');
  assert.match(gradle, /org\.videolan\.android:libvlc-all:/);
  assert.equal((gradle.match(/libvlc-all/g) ?? []).length, 1);
  assert.match(activity, /public void onUserLeaveHint\(\)/);
  assert.ok(changes.some((c: string) => c.includes('picture-in-picture')));
  assert.deepEqual(await apply(p.root), []);
});

test('the activity is told to handle size changes itself when it did not', async () => {
  const p = await project(BARE, '<activity android:name=".MainActivity" android:configChanges="orientation|keyboard" android:exported="true">');
  await apply(p.root);
  const tag = /<activity[^>]*>/.exec(await readFile(p.manifest, 'utf8'))![0];
  for (const x of ['screenSize', 'smallestScreenSize', 'screenLayout', 'orientation', 'keyboard']) assert.ok(tag.includes(x), x);
  assert.equal((tag.match(/supportsPictureInPicture/g) ?? []).length, 1);
});

test('an activity with its own onUserLeaveHint is not rewritten', async () => {
  const own = `package dev.f0ck.Libertad;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(LibertadServicePlugin.class);
        registerPlugin(LibertadCapturePlugin.class);
        registerPlugin(LibertadPipPlugin.class);
        super.onCreate(savedInstanceState);
    }
    @Override public void onUserLeaveHint() {}
}
`;
  const p = await project(own);
  await assert.rejects(() => apply(p.root), /onUserLeaveHint/);
});

test('the small background service: boot receiver, its permissions, and the helper classes are added once', async () => {
  const p = await project(BARE);
  await apply(p.root);
  const manifest = await readFile(p.manifest, 'utf8');
  assert.match(manifest, /<receiver[\s\S]*android:name="\.LibertadBootReceiver"[\s\S]*android\.intent\.action\.BOOT_COMPLETED[\s\S]*<\/receiver>/);
  assert.equal(manifest.match(/\.LibertadBootReceiver/g)?.length, 1);
  for (const perm of ['RECEIVE_BOOT_COMPLETED', 'USE_FULL_SCREEN_INTENT', 'VIBRATE']) assert.match(manifest, new RegExp(`android\\.permission\\.${perm}`));
  const dir = path.dirname(p.activity);
  for (const name of ['LibertadBootReceiver', 'LibertadBackgroundPrefs', 'LibertadRingServer']) {
    assert.match(await readFile(path.join(dir, `${name}.java`), 'utf8'), /^package dev\.f0ck\.Libertad;/);
  }
  assert.deepEqual(await apply(p.root), []);
});

test('the background service survives the app being swiped away: stopWithTask is off, the watchdog and its alarm permission are there, also on an older manifest', async () => {
  const p = await project(BARE);
  await apply(p.root);
  let manifest = await readFile(p.manifest, 'utf8');
  assert.match(manifest, /<service[^>]*LibertadForegroundService[^>]*android:stopWithTask="false"/);
  assert.match(manifest, /android\.permission\.SCHEDULE_EXACT_ALARM/);
  const dir = path.dirname(p.activity);
  assert.match(await readFile(path.join(dir, 'LibertadWatchdog.java'), 'utf8'), /^package dev\.f0ck\.Libertad;/);
  // A manifest an earlier run made, without the attribute: it is added, once
  await writeFile(p.manifest, manifest.replace(' android:stopWithTask="false"', '').replace(/\s*android:stopWithTask="false"/, ''));
  await apply(p.root);
  manifest = await readFile(p.manifest, 'utf8');
  assert.equal(manifest.match(/android:stopWithTask/g)?.length, 1);
});

test('capacitor-nodejs is patched so a new Activity joins the running Node; again and again is a no-op; an unknown file is refused', async () => {
  const p = await project(BARE);
  const dir = path.join(p.root, 'node_modules', 'capacitor-nodejs', 'android', 'src', 'main', 'java', 'net', 'hampoelz', 'capacitor', 'nodejs');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'NodeProcess.java'), 'public class NodeProcess {}\n');
  await writeFile(path.join(dir, 'CapacitorNodeJS.java'), 'public class CapacitorNodeJS {}\n');
  await apply(p.root);
  assert.match(await readFile(path.join(dir, 'NodeProcess.java'), 'utf8'), /LIBERTAD-PATCH[\s\S]*releaseClaim[\s\S]*claimStart/);
  assert.match(await readFile(path.join(dir, 'CapacitorNodeJS.java'), 'utf8'), /LIBERTAD-PATCH[\s\S]*public static boolean startHeadless[\s\S]*NodeProcess\.claimStart\(\)/);
  assert.deepEqual(await apply(p.root), []);
  await writeFile(path.join(dir, 'NodeProcess.java'), '// something else\n');
  await assert.rejects(() => apply(p.root), /not the file this patch is for/);
});
