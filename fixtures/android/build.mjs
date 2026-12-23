/** Builds the fixture APK with the SDK command line tools, without Gradle. */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { androidSdk, javaHome } from '../../dist/mobile/tools.js';

const here = fileURLToPath(new URL('.', import.meta.url));
const out = join(here, 'build');
const [sdk, java] = [androidSdk(), javaHome()];
if (!sdk || !java) throw new Error('Android SDK and Java are required');
const win = process.platform === 'win32';
const latest = (dir) =>
  join(
    sdk,
    dir,
    readdirSync(join(sdk, dir))
      .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
      .at(-1),
  );
const tools = latest('build-tools');
const platform = readdirSync(join(sdk, 'platforms'))
  .filter((p) => existsSync(join(sdk, 'platforms', p, 'android.jar')))
  .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
  .at(-1);
const androidJar = join(sdk, 'platforms', platform, 'android.jar');
const bin = (n) => join(java, 'bin', win ? `${n}.exe` : n);
const run = (cmd, args) => execFileSync(cmd, args, { stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, JAVA_HOME: java } });

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, 'classes'), { recursive: true });
const src = join(here, 'src', 'dev', 'coresweep', 'orchard');
run(bin('javac'), [
  '-source',
  '11',
  '-target',
  '11',
  '-Xlint:-options',
  '-classpath',
  androidJar,
  '-d',
  join(out, 'classes'),
  ...readdirSync(src).map((f) => join(src, f)),
]);
const classes = join(out, 'classes', 'dev', 'coresweep', 'orchard');
run(bin('java'), [
  '-cp',
  join(tools, 'lib', 'd8.jar'),
  'com.android.tools.r8.D8',
  '--lib',
  androidJar,
  '--min-api',
  '26',
  '--output',
  out,
  ...readdirSync(classes).map((f) => join(classes, f)),
]);
const raw = join(out, 'raw.apk');
run(join(tools, win ? 'aapt2.exe' : 'aapt2'), ['link', '-o', raw, '--manifest', join(here, 'AndroidManifest.xml'), '-I', androidJar]);
run(bin('jar'), ['uf', raw, '-C', out, 'classes.dex']);
const aligned = join(out, 'aligned.apk');
run(join(tools, win ? 'zipalign.exe' : 'zipalign'), ['-f', '4', raw, aligned]);
// A throwaway key: the fixture is never distributed.
const key = join(out, 'debug.keystore');
run(bin('keytool'), [
  '-genkeypair',
  '-keystore',
  key,
  '-storepass',
  'android',
  '-keypass',
  'android',
  '-alias',
  'a',
  '-keyalg',
  'RSA',
  '-validity',
  '10000',
  '-dname',
  'CN=CoreSweep Fixture',
  '-noprompt',
]);
const apk = join(out, 'orchard.apk');
run(bin('java'), ['-jar', join(tools, 'lib', 'apksigner.jar'), 'sign', '--ks', key, '--ks-pass', 'pass:android', '--out', apk, aligned]);
console.log(apk);
