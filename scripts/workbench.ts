import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Host, readConfig } from '../packages/p0-host/src/host.ts';
import { WorkbenchServer } from '../packages/workbench/server.ts';
import { BetaActivationGate } from '../packages/workbench/beta-activation-gate.ts';
import { resolveDefaultWorkbenchConfig } from './workbench-storage.ts';
import { resolveInstalledWorkbenchConfig } from './installed-workbench-storage.ts';
import { assertInstalledUpdateComplete } from './installed-update-state.ts';
import { assertUpdateSchemaCompatible } from '../packages/coordinator/src/update-coordinator.ts';
import { NativeUpdateControl } from '../packages/coordinator/src/native-update-control.ts';
import { ApplicationConnectionLease } from '../packages/connection-service/src/application.ts';
import { acquireDesktopLock, acquireHostLock } from '../packages/p0-host/src/lock.ts';
import {
  closeProtectedArchive,
  getProtectedArchive,
  isProtectedRuntime,
} from '../packages/platform/src/protected-runtime.ts';

async function main() {
const startupEntry = performance.now();
const nodeBootMs = Math.round(process.uptime() * 1000);
const root = fileURLToPath(new URL('..', import.meta.url));
const installed = process.env.CROSSNODE_PACKAGED === '1';
await assertInstalledUpdateComplete();
// Installed components share a stable service identity, independent of source checkouts.
if (installed && process.env.CROSSNODE_INSTALLED_DATA)
  process.env.CROSSNODE_SERVICE_DIR = path.join(process.env.CROSSNODE_INSTALLED_DATA, 'service');
const configIndex = process.argv.indexOf('--config');
let configPath = process.argv[configIndex + 1];
if (configIndex < 0) {
  configPath = installed
    ? await resolveInstalledWorkbenchConfig({ dataRoot: process.env.CROSSNODE_INSTALLED_DATA, installRoot: root })
    : await resolveDefaultWorkbenchConfig(root);
}
const config = await readConfig(path.resolve(configPath));
await assertUpdateSchemaCompatible(config.state_dir);
const configReady = performance.now();
// The application stays exclusive even when its initial project is closed.
// Project Host locks still belong to the individual open/close lifecycle.
const applicationState = path.join(config.state_dir, 'workbench-runtime');
await fs.mkdir(applicationState, { recursive: true, mode: 0o700 });
const desktop = process.argv.includes('--desktop');
const applicationLock = await (desktop ? acquireDesktopLock(applicationState) : acquireHostLock(applicationState));
const appLockReady = performance.now();
let host: Host;
try { host = await Host.open(config); }
catch (error) { await applicationLock.close(); throw error; }
const hostOpenReady = performance.now();
const agentEndpoint = await host.listen();
const hostListenReady = performance.now();
// Owner-selected preview assets let the desktop shell display an independent
// frontend without copying it over the original project's source or build.
const previewAssets = process.env.CROSSNODE_WORKBENCH_ASSETS;
const protectedArchive =
  !previewAssets && isProtectedRuntime() ? await getProtectedArchive() : undefined;
let startedBackgroundWork = false;
let applicationLease: ApplicationConnectionLease | undefined;
let serverRef: WorkbenchServer | undefined;
const startPostActivationServices = () => {
  if (startedBackgroundWork || !serverRef) return;
  startedBackgroundWork = true;
  void serverRef.backend.nodes.startRecovery();
  if (process.argv.includes('--desktop')) {
    applicationLease = new ApplicationConnectionLease(undefined, (signal) =>
      serverRef!.backend.connectionAuthentication.restore(undefined, signal),
    ).start();
  }
};
const activationGate = protectedArchive
  ? BetaActivationGate.createFromProtectedRuntime({
      appVersion: protectedArchive.version,
      dataRoot: process.env.CROSSNODE_INSTALLED_DATA,
      stateDir: config.state_dir,
      onUnlocked: () => startPostActivationServices(),
    })
  : undefined;
const server = new WorkbenchServer(
  host,
  previewAssets
    ? { assetsRoot: path.resolve(previewAssets) }
    : protectedArchive
      ? { protectedArchive, ...(activationGate ? { activationGate } : {}) }
      : installed
        ? { assetsRoot: path.join(root, 'dist/workbench') }
        : {},
);
serverRef = server;
const backendReady = performance.now();
// Stable per-storage loopback port lets WebView2 keep HTTP disk cache and V8
// bytecode cache across launches, falling back transparently to port 0 if busy.
const preferredPort =
  configIndex < 0
    ? 49152 +
      (createHash('sha256')
        .update('crossnode-workbench-port:' + path.resolve(config.state_dir))
        .digest()
        .readUInt16BE(0) %
        10000)
    : undefined;
const launch = await server.listen(preferredPort ? { preferredPort } : {});
const actualPort = Number(new URL(launch.endpoint).port);
const serverListenReady = performance.now();
// Saved server logins restore task transports even when no bridge is registered.
// Agent requests also join preparation if they arrive before this sweep finishes.
if (!activationGate || activationGate.isUnlocked()) {
  startPostActivationServices();
}
if (!host.closed) await fs.writeFile(
  path.join(host.config.state_dir, 'ready.json'),
  JSON.stringify({
    endpoint: agentEndpoint,
    node_id: host.config.node_id,
    protocol_version: '0.1',
  }),
  { mode: 0o600 },
);
else await fs.unlink(path.join(host.config.state_dir, 'ready.json')).catch((error: NodeJS.ErrnoException) => {
  if (error.code !== 'ENOENT') throw error;
});
const launchFile = path.join(host.config.state_dir, 'workbench-launch.json');
await fs.writeFile(launchFile, JSON.stringify(launch), { mode: 0o600 });
if (process.argv.includes('--desktop'))
  console.log(JSON.stringify({ desktop_launch: launch.launch_url }));
else
  console.log(
    JSON.stringify({
      status: 'ready',
      endpoint: launch.endpoint,
      launch_file: launchFile,
      workspace: host.files.root,
    }),
  );
console.error(
  JSON.stringify({
    lifecycle: 'startup',
    node_boot_ms: nodeBootMs,
    config_ms: Math.round(configReady - startupEntry),
    app_lock_ms: Math.round(appLockReady - configReady),
    host_open_ms: Math.round(hostOpenReady - appLockReady),
    host_listen_ms: Math.round(hostListenReady - hostOpenReady),
    backend_new_ms: Math.round(backendReady - hostListenReady),
    server_listen_ms: Math.round(serverListenReady - backendReady),
    launch_files_ms: Math.round(performance.now() - serverListenReady),
    total_ms: Math.round(process.uptime() * 1000),
    grants: host.config.grants.length,
    compile_cache: Boolean(process.env.NODE_COMPILE_CACHE),
    port: actualPort,
    preferred_port_hit: preferredPort !== undefined && actualPort === preferredPort,
  }),
);
let stopping: Promise<void> | undefined;
let shutdownStarted: number | undefined;
function shutdownStage(stage: string, phase: string) {
  if (shutdownStarted === undefined) return;
  console.error(JSON.stringify({
    lifecycle: 'shutdown', stage, phase,
    elapsed_ms: Math.round(performance.now() - shutdownStarted),
  }));
}
async function shutdownStep<T>(stage: string, operation: () => Promise<T>): Promise<T> {
  shutdownStage(stage, 'begin');
  try { return await operation(); }
  finally { shutdownStage(stage, 'end'); }
}
server.backend.onShutdownStage = shutdownStage;
function stop(): Promise<void> {
  return (stopping ??= (async () => {
    shutdownStarted = performance.now();
    shutdownStage('request', 'begin');
    // Cancelling recovery precedes backend teardown; the Host remains available
    // until application-bound bridge workers and owned backend work have stopped.
    const results = await Promise.allSettled([
      shutdownStep('application.release', async () => applicationLease?.close()),
      shutdownStep('workbench.close', () => server.close()),
    ]);
    results.push(...(await Promise.allSettled([shutdownStep('host.close', () => host.close())])));
    await closeProtectedArchive();
    await Promise.all(
      ['ready.json', 'workbench-launch.json'].map((name) =>
        fs.unlink(path.join(host.config.state_dir, name)).catch(() => {}),
      ),
    );
    results.push(...(await Promise.allSettled([shutdownStep('application.lock', () => applicationLock.close())])));
    const failures = results.filter((result) => result.status === 'rejected');
    if (failures.length) {
      process.exitCode = 1;
      console.error(
        JSON.stringify({
          shutdown: 'incomplete',
          errors: failures.map((result) => String((result as PromiseRejectedResult).reason)),
        }),
      );
    }
    process.stdin.pause();
    if (process.connected) process.disconnect();
    shutdownStage('cleanup', 'end');
    const resourceSummary = () => process.getActiveResourcesInfo().reduce<Record<string, number>>((counts, kind) => {
      counts[kind] = (counts[kind] ?? 0) + 1;
      return counts;
    }, {});
    const checkExit = setTimeout(() => {
      console.error(JSON.stringify({lifecycle: 'shutdown', stage: 'still_running', resources: resourceSummary(), elapsed_ms: Math.round(performance.now() - shutdownStarted!)}));
    }, 500);
    checkExit.unref();
    process.once('exit', () => shutdownStage('process.exit', 'end'));
  })());
}
process.once('SIGINT', () => void stop());
void applicationLock.lost?.then(() => void stop());
process.once('SIGTERM', () => void stop());
process.on('message', (m) => {
  if ((m as { type?: string })?.type === 'shutdown') void stop();
});
if (desktop) {
  // Native CDP replies share the private parent pipe with shutdown control.
  // Never interpret a protocol message, or a partial line, as a close request.
  let input = '';
  const updates = new NativeUpdateControl({ updates: server.backend.updates, installed,
    closing: () => !!stopping,
    send: frame => {
      try { if (!process.stdout.destroyed) process.stdout.write(JSON.stringify(frame) + '\n'); }
      catch { void stop(); }
    },
  });
  const invalidInput = () => {
    console.error('Invalid desktop control frame; closing the owned Host.');
    process.exitCode = 1;
    void stop();
  };
  process.stdout.on('error', () => {
    void stop();
  });
  process.stdin.on('error', () => {
    void stop();
  });
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    input += chunk;
    if (Buffer.byteLength(input, 'utf8') > 16 * 1024 * 1024) { input = ''; invalidInput(); return; }
    let boundary: number;
    while ((boundary = input.indexOf('\n')) >= 0) {
      const line = input.slice(0, boundary).replace(/\r$/, '');
      input = input.slice(boundary + 1);
      if (line === 'shutdown') { void stop(); continue; }
      if (!line) continue;
      try {
        const frame: unknown = JSON.parse(line);
        // Silently ignore retired native_browser:1 frames from older desktop shells during rolling upgrades.
        if (frame && typeof frame === 'object' && (frame as { native_browser?: unknown }).native_browser === 1) continue;
        if (!updates.handle(frame)) invalidInput();
      } catch { invalidInput(); }
    }
  });
  process.stdin.resume();
  process.stdin.once('end', () => {
    void stop();
  });
}
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
