import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { createFixture } from './fixture.ts';
const base = path.resolve('.crossnode', 'desktop-smoke-' + Date.now());
await fs.mkdir(path.dirname(base), { recursive: true });
const fixture = await createFixture(base);
const evidence = path.resolve('.crossnode', 'desktop-smoke.json');
const executable = path.resolve(process.argv[2] ?? ('dist/native/crossnode-desktop' + (process.platform === 'win32' ? '.exe' : '')));
// This file is exclusively produced by this dedicated smoke command.
await fs.unlink(evidence).catch(() => {});
const code = await new Promise<number | null>((resolve, reject) => {
  const child = spawn(
    executable,
    ['--smoke', '--config', fixture.hostFile],
    { windowsHide: true, stdio: 'pipe' },
  );
  child.stdout.on('data', (chunk) => process.stdout.write(chunk));
  child.stderr.on('data', (chunk) => process.stderr.write(chunk));
  const timer = setTimeout(() => {
    child.kill();
    reject(new Error('Native desktop did not finish its window and browser checks within 90 seconds.'));
  }, 90000);
  child.once('error', (error) => {
    clearTimeout(timer);
    reject(error);
  });
  child.once('close', (value) => {
    clearTimeout(timer);
    resolve(value);
  });
});
if (code !== 0)
  throw new Error('Desktop exited with ' + code + '; inspect .crossnode/desktop-host.log');
const report = JSON.parse(await fs.readFile(evidence, 'utf8'));
if (report.native_window_created !== true || report.webview_page_loaded !== true)
  throw new Error('The native Owner window did not complete its page load.');
// The Host stdout watcher can finish before the smoke worker exits. Check its
// actual observations even if Windows reported a successful process exit.
if (!report.native_theme_dark_verified || !report.native_theme_light_verified ||
    !report.geometry?.centered || !report.geometry?.within_work_area || !report.browser_dock?.passed)
  throw new Error('Native desktop checks failed. Inspect ' + evidence);
const lockRemains = await fs.access(path.join(fixture.state, 'host.lock')).then(
  () => true,
  () => false,
);
const launchRemains = await fs.access(path.join(fixture.state, 'workbench-launch.json')).then(
  () => true,
  () => false,
);
if (lockRemains || launchRemains)
  throw new Error('Native shell did not cleanly close its local Host.');
const result = {
  ...report,
  host_lock_removed: true,
  launch_file_removed: true,
  at: new Date().toISOString(),
  fixture: base,
};
await fs.writeFile(evidence, JSON.stringify(result, null, 2));
console.log(JSON.stringify(result));
