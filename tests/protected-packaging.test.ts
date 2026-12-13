import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, createSecretKey, randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { transform as esbuildTransform } from 'esbuild';
import {
  buildProtectedPack,
  deriveDomainKeys,
  ProtectedArchive,
} from '../packages/platform/src/protected-pack.ts';
import {
  computeMachineFingerprint,
  evaluateBetaPolicy,
  generateBetaKeypair,
  signBetaLicense,
  verifyBetaLicense,
} from '../packages/platform/src/beta-license.ts';
import { registerProtectedRuntimeForTest } from '../packages/platform/src/protected-runtime.ts';
import { obfuscateJs } from '../scripts/protected-obfuscate.ts';
import { compileProtectedEntryBytecode } from '../scripts/protected-bytecode.ts';
import { generateProtectedBootLoaderSource } from '../scripts/cn-boot-template.ts';
import {
  collectProtectedRemoteEntries,
  formatPackKeyFile,
  sourceRoot,
  writeRuntimeManifest,
} from '../scripts/build-installed-runtime.ts';
import { macosBuildEnvironment } from '../scripts/build-macos.ts';
import { validateRuntime } from '../scripts/validate-release.ts';
import { Host } from '../packages/p0-host/src/host.ts';
import { WorkbenchServer } from '../packages/workbench/server.ts';
import { BetaActivationGate } from '../packages/workbench/beta-activation-gate.ts';
// @ts-expect-error Pure JS standalone server module
import { createActivationServer } from '../services/beta-activation-server/server.mjs';

const execFileAsync = promisify(execFile);

test('DSH desktop reader is available to protected runners and the workbench host', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-dsh-pack-'));
  const archives: ProtectedArchive[] = [];
  t.after(async () => {
    await Promise.all(archives.map((archive) => archive.close()));
    await fs.rm(root, { recursive: true, force: true });
  });
  const remote = path.join(root, 'remote');
  await fs.mkdir(remote);
  const reader = 'crossnode-dsh-desktop.mjs';
  await fs.writeFile(path.join(remote, reader), 'desktop reader');
  await fs.writeFile(path.join(remote, 'crossnode-dsh-session.mjs'), 'host bundle');
  const pack = path.join(root, 'app.cnpack');
  const { keys } = await buildProtectedPack(pack, {
    masterKey: randomBytes(32),
    salt: randomBytes(32),
    version: '0.2.1',
    nodeVersion: process.versions.node,
    platform: 'darwin-arm64',
    buildId: 'dsh-desktop-test',
    entries: await collectProtectedRemoteEntries(remote),
  });
  const runner = await ProtectedArchive.open(pack, { index: keys.index, runners: keys.runners });
  archives.push(runner);
  assert.equal(await runner.readText('remote/' + reader), 'desktop reader');
  await assert.rejects(runner.readText('remote/crossnode-dsh-session.mjs'), /domain|host/i);
  const host = await ProtectedArchive.open(pack, keys);
  archives.push(host);
  assert.equal(await host.readText('remote/' + reader), 'desktop reader');
  assert.equal(await host.readText('remote/crossnode-dsh-session.mjs'), 'host bundle');
});

test('CNPK v1 archive hides filenames & contents, enforces domain isolation, streams ranges, and detects tampering', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-cnpk-'));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  const masterKey = randomBytes(32);
  const videoPayload = Buffer.concat([
    Buffer.from('00000018667479706d703432', 'hex'), // MP4 ftyp header
    randomBytes(180_000), // spans multiple 64 KiB chunks
  ]);
  const hostPayload = Buffer.from('SECRET_HOST_BYTECODE_MARKER_998877', 'utf8');
  const workerPayload = Buffer.from('SECRET_WORKER_BYTECODE_MARKER_112233', 'utf8');
  const packPath = path.join(dir, 'app.cnpack');

  const built = await buildProtectedPack(packPath, {
    masterKey,
    version: '0.1.0',
    nodeVersion: process.versions.node,
    platform: process.platform === 'win32' ? 'windows-x86_64' : 'darwin-arm64',
    buildId: 'beta-test-001',
    beta: {
      channel: 'beta',
      build_id: 'beta-test-001',
      watermark: 'Internal Test',
    },
    entries: [
      { path: 'workbench/assets/avatar-ABCDEF12.mp4', domain: 'assets', bytes: videoPayload },
      { path: 'native/workbench-host.jsc', domain: 'host', bytes: hostPayload, source_len: 1234 },
      { path: 'native/connection-service.jsc', domain: 'workers', bytes: workerPayload, source_len: 456 },
      { path: 'workbench/empty.txt', domain: 'assets', bytes: Buffer.alloc(0) },
    ],
  });

  // Zero plaintext filenames or payload markers in raw encrypted archive.
  const rawPack = await fs.readFile(packPath);
  assert.equal(rawPack.includes(Buffer.from('avatar-ABCDEF12.mp4')), false);
  assert.equal(rawPack.includes(Buffer.from('SECRET_HOST_BYTECODE_MARKER')), false);
  assert.equal(rawPack.includes(Buffer.from('SECRET_WORKER_BYTECODE_MARKER')), false);
  assert.equal(rawPack.includes(Buffer.from('ftypmp42')), false);

  // Domain isolation: workers-only key set cannot read assets or host entries.
  const workerOnly = await ProtectedArchive.open(packPath, {
    index: built.keys.index,
    workers: built.keys.workers,
  });
  try {
    assert.deepEqual(await workerOnly.readEntry('native/connection-service.jsc'), workerPayload);
    await assert.rejects(
      () => workerOnly.readEntry('workbench/assets/avatar-ABCDEF12.mp4'),
      (err: NodeJS.ErrnoException) => err.code === 'EACCES',
    );
    await assert.rejects(
      () => workerOnly.readEntry('native/workbench-host.jsc'),
      (err: NodeJS.ErrnoException) => err.code === 'EACCES',
    );
  } finally {
    await workerOnly.close();
  }

  // Full archive: random-access chunked range reads across 64 KiB chunk boundaries.
  const full = await ProtectedArchive.open(packPath, built.keys);
  try {
    assert.equal(full.betaPolicy()?.watermark, 'Internal Test');
    assert.deepEqual(await full.readEntry('workbench/empty.txt'), Buffer.alloc(0));
    assert.deepEqual(
      await full.readRange('workbench/assets/avatar-ABCDEF12.mp4', 0, 15),
      videoPayload.subarray(0, 16),
    );
    assert.deepEqual(
      await full.readRange('workbench/assets/avatar-ABCDEF12.mp4', 65_500, 131_200),
      videoPayload.subarray(65_500, 131_201),
    );
    assert.deepEqual(
      await full.readRange(
        'workbench/assets/avatar-ABCDEF12.mp4',
        videoPayload.length - 25,
        videoPayload.length - 1,
      ),
      videoPayload.subarray(videoPayload.length - 25),
    );
  } finally {
    await full.close();
  }

  // Tampering with 1 byte in ciphertext must fail GCM authentication.
  const tamperedPath = path.join(dir, 'tampered.cnpack');
  const tampered = Buffer.from(rawPack);
  const workerMeta = (await ProtectedArchive.open(packPath, built.keys));
  const targetMeta = workerMeta.stat('native/connection-service.jsc')!;
  await workerMeta.close();
  tampered[targetMeta.offset + 5] ^= 0x01;
  await fs.writeFile(tamperedPath, tampered);
  const tamperedArchive = await ProtectedArchive.open(tamperedPath, built.keys);
  try {
    await assert.rejects(() => tamperedArchive.readEntry('native/connection-service.jsc'));
  } finally {
    await tamperedArchive.close();
  }

  // Tampering with header must fail index AAD verification on open().
  const headerTamperedPath = path.join(dir, 'header-tampered.cnpack');
  const headerTampered = Buffer.from(rawPack);
  headerTampered[20] ^= 0x80;
  await fs.writeFile(headerTamperedPath, headerTampered);
  await assert.rejects(() => ProtectedArchive.open(headerTamperedPath, built.keys));
});

test('Ed25519 closed-beta licensing enforces signature, expiry, version, machine binding, and watermark', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-beta-lic-'));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  const { publicKeyBase64, privateKeyPem } = generateBetaKeypair();
  const future = new Date(Date.now() + 7 * 24 * 3600_000).toISOString();
  const past = new Date(Date.now() - 3600_000).toISOString();
  const machine = computeMachineFingerprint();

  const signed = signBetaLicense(
    {
      schema_version: 1,
      tester_id: 'tester-07',
      label: 'Alice',
      issued_at: new Date().toISOString(),
      expires_at: future,
      max_version: '0.2.0',
      machine_hash: machine,
    },
    privateKeyPem,
  );
  const raw = JSON.stringify(signed);
  assert.equal(verifyBetaLicense(raw, publicKeyBase64, { currentVersion: '0.1.0', machineHash: machine }).valid, true);
  assert.equal(verifyBetaLicense(raw, publicKeyBase64, { currentVersion: '0.3.0', machineHash: machine }).code, 'BETA_VERSION_EXCEEDED');
  assert.equal(verifyBetaLicense(raw, publicKeyBase64, { currentVersion: '0.1.0', machineHash: '0'.repeat(32) }).code, 'BETA_MACHINE_MISMATCH');

  const tampered = JSON.stringify({ ...signed, payload: { ...signed.payload, label: 'Mallory' } });
  assert.equal(verifyBetaLicense(tampered, publicKeyBase64).code, 'BETA_LICENSE_INVALID');

  const expiredPolicy = evaluateBetaPolicy({ channel: 'beta', build_id: 'b1', expires_at: past });
  assert.equal(expiredPolicy.allowed, false);
  assert.equal(expiredPolicy.code, 'BETA_EXPIRED');

  const reqPolicy = {
    channel: 'beta',
    build_id: 'b2',
    expires_at: future,
    license_pubkey: publicKeyBase64,
    require_license: true,
    watermark: 'Crossnode 内测',
  };
  const missing = evaluateBetaPolicy(reqPolicy, { runtimeRoot: dir, dataRoot: dir });
  assert.equal(missing.allowed, false);
  assert.equal(missing.code, 'BETA_LICENSE_REQUIRED');

  const licPath = path.join(dir, 'beta-license.json');
  await fs.writeFile(licPath, raw, 'utf8');
  const ok = evaluateBetaPolicy(reqPolicy, { runtimeRoot: dir, dataRoot: dir, currentVersion: '0.1.0' });
  assert.equal(ok.allowed, true);
  assert.equal(ok.info.licensed, true);
  assert.equal(ok.info.tester_id, 'tester-07');
  assert.match(ok.info.watermark ?? '', /Alice/);
});

test('AST obfuscator vaults plaintext strings while preserving ESM and CJS execution semantics', async () => {
  const cjsSrc = `
    const path = require('node:path');
    function secretCheck() {
      const token = "ULTRA_SECRET_PROPRIETARY_PROMPT_ALPHA";
      return path.posix.join("crossnode-private", token);
    }
    module.exports = { secretCheck };
  `;
  const obfCjs = await obfuscateJs(cjsSrc, { format: 'cjs', target: 'node24' });
  assert.equal(obfCjs.includes('ULTRA_SECRET_PROPRIETARY_PROMPT_ALPHA'), false);
  assert.equal(/[^\x00-\x7f]/.test(obfCjs), false);
  const mod = { exports: {} as any };
  new Function('exports', 'require', 'module', obfCjs)(
    mod.exports,
    createRequire(import.meta.url),
    mod,
  );
  assert.equal(mod.exports.secretCheck(), 'crossnode-private/ULTRA_SECRET_PROPRIETARY_PROMPT_ALPHA');

  const esmSrc = `
    import path from 'node:path';
    export const label = "CONFIDENTIAL_FRONTEND_RESOURCE_STRING";
    export const joined = path.posix.join("ui", label);
  `;
  const obfEsm = await obfuscateJs(esmSrc, { format: 'esm', target: 'es2022' });
  assert.equal(obfEsm.includes('CONFIDENTIAL_FRONTEND_RESOURCE_STRING'), false);
  assert.equal(/[^\x00-\x7f]/.test(obfEsm), false);
  assert.match(obfEsm, /^import\s+/);
});

test('WorkbenchServer serves encrypted CNPK assets with auth gate, ETag 304, beta bootstrap, and streaming MP4 Range', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-protected-srv-'));
  t.after(async () => {
    registerProtectedRuntimeForTest(undefined);
    await fs.rm(dir, { recursive: true, force: true });
  });

  const workspace = path.join(dir, 'workspace');
  const stateDir = path.join(dir, 'state');
  await fs.mkdir(workspace, { recursive: true });
  await fs.mkdir(stateDir, { recursive: true });

  const masterKey = randomBytes(32);
  const packPath = path.join(dir, 'app.cnpack');
  const videoBytes = randomBytes(150_000);
  const htmlBytes = Buffer.from('<!doctype html><html><head><title>Crossnode</title></head><body>ok</body></html>', 'utf8');
  const jsBytes = Buffer.from('console.log("ok");', 'utf8');

  const built = await buildProtectedPack(packPath, {
    masterKey,
    version: '0.1.0',
    nodeVersion: process.versions.node,
    platform: 'windows-x86_64',
    buildId: 'beta-srv-test',
    beta: {
      channel: 'beta',
      build_id: 'beta-srv-test',
      watermark: 'Beta Tester #42',
    },
    entries: [
      { path: 'workbench/index.html', domain: 'assets', bytes: htmlBytes },
      { path: 'workbench/chunks/view-ABCD1234.js', domain: 'assets', bytes: jsBytes, etag: '"chunk-1"' },
      { path: 'workbench/assets/clip-EFGH5678.mp4', domain: 'assets', bytes: videoBytes },
    ],
  });

  const archive = await ProtectedArchive.open(packPath, built.keys);
  registerProtectedRuntimeForTest({
    runtimeRoot: dir,
    packPath,
    entry: 'native/workbench-host.jsc',
    keys: {
      index: createSecretKey(built.keys.index),
      assets: createSecretKey(built.keys.assets),
    },
    betaInfo: {
      protected: true,
      channel: 'beta',
      build_id: 'beta-srv-test',
      watermark: 'Beta Tester #42',
      licensed: false,
      license_required: false,
    },
  });

  const host = await Host.open({
    protocol_version: '0.1',
    node_id: 'local-test',
    workspace: { id: 'ws-1', root: workspace },
    state_dir: stateDir,
    grants: [],
    acknowledge_p0_limits: true,
  });
  const server = new WorkbenchServer(host, {
    protectedArchive: archive,
    allowQuotaReads: false,
  });
  try {
    const launch = await server.listen();
    // Unauthenticated asset request must be rejected with 401.
    const unauth = await fetch(`${launch.endpoint}/assets/clip-EFGH5678.mp4`);
    assert.equal(unauth.status, 401);

    // Redeem one-time launch link to receive HttpOnly owner cookie.
    const login = await fetch(launch.launch_url, { redirect: 'manual' });
    assert.equal(login.status, 303);
    const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';
    assert.match(cookie, /^crossnode_owner=/);

    // HTML includes beta watermark info in bootstrap script.
    const htmlRes = await fetch(`${launch.endpoint}/`, { headers: { Cookie: cookie } });
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get('x-robots-tag'), 'noindex');
    const html = await htmlRes.text();
    assert.match(html, /Beta Tester #42/);

    // Immutable JS asset supports ETag / 304.
    const jsRes = await fetch(`${launch.endpoint}/chunks/view-ABCD1234.js`, { headers: { Cookie: cookie } });
    assert.equal(jsRes.status, 200);
    assert.equal(await jsRes.text(), jsBytes.toString('utf8'));
    const etag = jsRes.headers.get('etag');
    assert.equal(etag, '"chunk-1"');
    const notMod = await fetch(`${launch.endpoint}/chunks/view-ABCD1234.js`, {
      headers: { Cookie: cookie, 'If-None-Match': etag! },
    });
    assert.equal(notMod.status, 304);

    // MP4 supports cross-chunk HTTP Range streaming (206) and rejects invalid ranges (416).
    const rangeRes = await fetch(`${launch.endpoint}/assets/clip-EFGH5678.mp4`, {
      headers: { Cookie: cookie, Range: 'bytes=60000-130000' },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get('content-range'), `bytes 60000-130000/${videoBytes.length}`);
    const rangeBuf = Buffer.from(await rangeRes.arrayBuffer());
    assert.deepEqual(rangeBuf, videoBytes.subarray(60000, 130001));

    const badRange = await fetch(`${launch.endpoint}/assets/clip-EFGH5678.mp4`, {
      headers: { Cookie: cookie, Range: 'bytes=999999-1000000' },
    });
    assert.equal(badRange.status, 416);
  } finally {
    await server.close();
    await host.close();
    await archive.close();
  }
});

test('End-to-end Rust crossnode-launch boots encrypted V8 bytecode without plaintext source and blocks NODE_OPTIONS', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-e2e-protected-'));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  const runtime = path.join(dir, 'runtime');
  await fs.mkdir(path.join(runtime, 'dist/native'), { recursive: true });
  const nodeName = process.platform === 'win32' ? 'node.exe' : 'node';
  await fs.copyFile(process.execPath, path.join(runtime, nodeName));
  if (process.platform !== 'win32') await fs.chmod(path.join(runtime, nodeName), 0o755);

  const masterKey = randomBytes(32);
  const salt = randomBytes(32);
  const keys = deriveDomainKeys(masterKey, salt);

  // Compile real scripts/connection-service.ts to obfuscated CJS V8 bytecode.
  const bc = await compileProtectedEntryBytecode({
    entry: 'scripts/connection-service.ts',
    nodeExecutable: process.execPath,
    virtualName: 'connection-service.cjs',
  });
  assert.ok(bc.bytecode.length > 0 && bc.sourceLength > 0);

  await buildProtectedPack(path.join(runtime, 'app.cnpack'), {
    masterKey,
    salt,
    version: '0.1.0',
    nodeVersion: process.versions.node,
    platform: process.platform === 'win32' ? 'windows-x86_64' : 'darwin-arm64',
    buildId: 'beta-e2e-launch',
    entries: [
      {
        path: 'native/connection-service.jsc',
        domain: 'workers',
        bytes: bc.bytecode,
        source_len: bc.sourceLength,
      },
    ],
  });

  const bootMin = await esbuildTransform(generateProtectedBootLoaderSource(), {
    loader: 'js',
    minify: true,
    charset: 'ascii',
    target: 'node24',
  });
  await fs.writeFile(path.join(runtime, 'dist/native/cn-boot.cjs'), bootMin.code, 'utf8');

  // Build native/runtime-launcher with ONLY index/workers/runners keys (never assets/host).
  const keyFile = path.join(dir, 'launcher-keys.env');
  await fs.writeFile(
    keyFile,
    formatPackKeyFile({ index: keys.index, workers: keys.workers, runners: keys.runners }),
    { mode: 0o600 },
  );
  const cargoTarget = path.join(dir, 'cargo-target');
  await execFileAsync(
    'cargo',
    [
      'build',
      '--release',
      '--locked',
      '--manifest-path',
      path.join(sourceRoot, 'native/runtime-launcher/Cargo.toml'),
    ],
    {
      cwd: sourceRoot,
      windowsHide: true,
      env: {
        ...process.env,
        CROSSNODE_PROTECTED: '1',
        CROSSNODE_PACK_KEY_FILE: keyFile,
        CROSSNODE_BETA_EXPIRES_MS: '0',
        CARGO_TARGET_DIR: cargoTarget,
      },
    },
  );
  await fs.rm(keyFile, { force: true });

  const launcherName = process.platform === 'win32' ? 'crossnode-launch.exe' : 'crossnode-launch';
  const launcherDest = path.join(runtime, 'dist/native', launcherName);
  await fs.copyFile(path.join(cargoTarget, 'release', launcherName), launcherDest);
  if (process.platform !== 'win32') await fs.chmod(launcherDest, 0o755);

  // Confirm raw launcher binary does NOT contain contiguous key hex or raw key bytes.
  const launcherBytes = await fs.readFile(launcherDest);
  assert.equal(launcherBytes.includes(keys.index), false);
  assert.equal(launcherBytes.includes(keys.workers), false);
  assert.equal(launcherBytes.includes(keys.assets), false);
  assert.equal(launcherBytes.includes(keys.host), false);
  assert.equal(launcherBytes.includes(Buffer.from(keys.index.toString('hex'))), false);

  // Execute protected V8 bytecode via Rust launcher -> 1-shot loopback handoff -> cn-boot.cjs.
  const { stdout } = await execFileAsync(launcherDest, ['connection-service', 'help'], {
    cwd: runtime,
    windowsHide: true,
    env: { ...process.env, NODE_OPTIONS: '--inspect=9999' }, // launcher must strip NODE_OPTIONS!
  });
  assert.match(stdout, /Crossnode connection service/);

  // Direct execution of cn-boot.cjs with --inspect must be blocked.
  await assert.rejects(() =>
    execFileAsync(process.execPath, ['--inspect=0', path.join(runtime, 'dist/native/cn-boot.cjs')], {
      cwd: runtime,
      windowsHide: true,
    }),
  );
});

test('macOS protected build environment & validateRuntime reject plaintext leaks', async (t) => {
  const macProtected = macosBuildEnvironment(
    { PATH: '/usr/bin', APPLE_ID: 'secret', TAURI_SIGNING_PRIVATE_KEY: 'secret' },
    '/tmp/staging',
    { keyFile: '/tmp/staging/desktop-keys.env', betaExpiresMs: 1_900_000_000_000 },
  );
  assert.equal(macProtected.CROSSNODE_PROTECTED, '1');
  assert.equal(macProtected.CROSSNODE_PACK_KEY_FILE, '/tmp/staging/desktop-keys.env');
  assert.equal(macProtected.CROSSNODE_BETA_EXPIRES_MS, '1900000000000');
  assert.equal(macProtected.APPLE_ID, undefined);
  assert.equal(macProtected.TAURI_SIGNING_PRIVATE_KEY, undefined);

  const macStandard = macosBuildEnvironment({ CROSSNODE_PROTECTED: '1', PATH: '/usr/bin' }, '/tmp/staging');
  assert.equal(macStandard.CROSSNODE_PROTECTED, undefined);
  assert.equal(macStandard.CROSSNODE_PACK_KEY_FILE, undefined);

  // Verify validateRuntime rejects any .ts file leaked into a protected runtime.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-validate-prot-'));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });
  const rt = path.join(dir, 'runtime');
  await fs.mkdir(path.join(rt, 'dist/native'), { recursive: true });
  await fs.mkdir(path.join(rt, 'scripts'), { recursive: true });
  await fs.mkdir(path.join(rt, 'licenses'), { recursive: true });

  const darwin = process.platform === 'darwin';
  const termBytes = Buffer.from('stub-terminal');
  const termHash = createHash('sha256').update(termBytes).digest('hex');
  const termFile = `crossnode-terminal-${termHash.slice(0, 16)}${darwin ? '' : '.exe'}`;
  const write = async (rel: string, data: Buffer | string) => {
    const full = path.join(rt, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, data);
  };
  await write(darwin ? 'node' : 'node.exe', 'node');
  await write('app.cnpack', Buffer.concat([Buffer.from([0x43, 0x4e, 0x50, 0x4b, 0x00, 0x01, 0x00, 0x00]), Buffer.alloc(64)]));
  await write('dist/native/cn-boot.cjs', "'use strict';");
  await write(darwin ? 'dist/native/crossnode-launch' : 'dist/native/crossnode-launch.exe', 'launch');
  if (!darwin) {
    for (const h of ['crossnode-executor.exe', 'crossnode-syshelper.exe', 'crossnode-agent-process.exe', 'crossnode-credentials.exe', 'crossnode-file-picker.exe']) {
      await write('dist/native/' + h, 'helper');
    }
  }
  await write('dist/native/' + termFile, termBytes);
  await write('dist/native/crossnode-terminal.json', JSON.stringify({ file: termFile, sha256: termHash }));
  await write('scripts/verify-installed-runtime.mjs', '// ok');
  await write('CLOSED_BETA_NOTICE.txt', 'proprietary');
  await write('THIRD_PARTY_NOTICES.md', 'notices');
  await write('licenses/Node-LICENSE.txt', 'node');
  await write('licenses/npm-inventory.json', '[]');
  await write('licenses/cargo-inventory.json', '[]');
  if (darwin) {
    for (const exec of ['node', 'dist/native/' + termFile, 'dist/native/crossnode-launch']) {
      await fs.chmod(path.join(rt, exec), 0o755);
    }
  }
  const release = JSON.parse(await fs.readFile(path.join(sourceRoot, 'release.json'), 'utf8'));
  await writeRuntimeManifest(rt, release, undefined, { protected: true, build_id: 'beta-val' });
  const checked = await validateRuntime(rt);
  assert.equal(checked.protected, true);

  // Adding a plaintext .ts file must fail protected runtime validation.
  await write('scripts/leak.ts', 'export const leaked = true;');
  await writeRuntimeManifest(rt, release); // also verifies writeRuntimeManifest preserves protected: true!
  await assert.rejects(() => validateRuntime(rt), /must not expose plaintext artifact/);
});

test('Online one-time activation burns code permanently, binds hardware, unlocks WorkbenchServer, and supports signed revocation', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-online-act-'));
  t.after(async () => {
    registerProtectedRuntimeForTest(undefined);
    await fs.rm(dir, { recursive: true, force: true });
  });

  // 1) Spin up real zero-dependency activation server on ephemeral loopback port.
  const actServer = createActivationServer({
    dataDir: path.join(dir, 'server-data'),
    adminToken: 'test-admin-secret-token',
    watermarkPrefix: 'Crossnode 内测',
  });
  const actAddr = await actServer.listen(0, '127.0.0.1');
  try {

  // Health endpoint exposes the Ed25519 public key.
  const health = (await (await fetch(`${actAddr.url}/health`)).json()) as {
    ok: boolean;
    public_key_base64: string;
  };
  assert.equal(health.ok, true);
  assert.equal(health.public_key_base64, actServer.publicKeyBase64);

  // Admin generates 1 unlimited-expiry invite code for 张三.
  const genRes = await fetch(`${actAddr.url}/api/v1/admin/codes/generate`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer test-admin-secret-token',
    },
    body: JSON.stringify({
      count: 1,
      tester_id: 'tester-zs',
      label: '张三',
      watermark: 'Crossnode 内测 · {label} ({tester_id})',
    }),
  });
  assert.equal(genRes.status, 201);
  const genData = (await genRes.json()) as {
    ok: boolean;
    codes: Array<{ code: string; tester_id: string; expires_at: string | null }>;
  };
  const inviteCode = genData.codes[0]!.code;
  assert.equal(genData.codes[0]!.expires_at, null);

  // 2) Stage encrypted CNPK archive and locked WorkbenchServer.
  const workspace = path.join(dir, 'workspace');
  const stateDir = path.join(dir, 'state');
  const dataRoot = path.join(dir, 'installed-data');
  await fs.mkdir(workspace, { recursive: true });
  await fs.mkdir(stateDir, { recursive: true });
  await fs.mkdir(dataRoot, { recursive: true });

  const masterKey = randomBytes(32);
  const packPath = path.join(dir, 'app.cnpack');
  const videoBytes = randomBytes(80_000);
  const htmlBytes = Buffer.from('<!doctype html><html><head><title>Crossnode</title></head><body>WORKBENCH_UNLOCKED_BODY</body></html>', 'utf8');
  const betaPolicy = {
    channel: 'beta',
    build_id: 'beta-online-001',
    watermark: 'Crossnode 内测',
    license_pubkey: actServer.publicKeyBase64,
    activation_url: actAddr.url,
    require_license: true,
  };
  const built = await buildProtectedPack(packPath, {
    masterKey,
    version: '0.1.0',
    nodeVersion: process.versions.node,
    platform: 'windows-x86_64',
    buildId: 'beta-online-001',
    beta: betaPolicy,
    entries: [
      { path: 'workbench/index.html', domain: 'assets', bytes: htmlBytes },
      { path: 'workbench/assets/clip-EFGH5678.mp4', domain: 'assets', bytes: videoBytes },
    ],
  });
  const archive = await ProtectedArchive.open(packPath, built.keys);
  const machineA = 'a'.repeat(32);
  const licensePath = path.join(dataRoot, 'beta-license.json');
  const initialInfo = {
    protected: true,
    channel: 'beta',
    build_id: 'beta-online-001',
    watermark: 'Crossnode 内测',
    licensed: false,
    license_required: true,
    activated: false,
    activation_url: actAddr.url,
    activation_code: 'BETA_LICENSE_REQUIRED',
  };
  registerProtectedRuntimeForTest({
    runtimeRoot: dir,
    packPath,
    entry: 'native/workbench-host.jsc',
    keys: {
      index: createSecretKey(built.keys.index),
      assets: createSecretKey(built.keys.assets),
    },
    betaInfo: initialInfo,
    betaPolicy,
  });

  const gate = new BetaActivationGate({
    policy: betaPolicy,
    initialInfo,
    appVersion: '0.1.0',
    licenseSavePath: licensePath,
    machineHash: machineA,
  });
  assert.equal(gate.isUnlocked(), false);

  const host = await Host.open({
    protocol_version: '0.1',
    node_id: 'local-test',
    workspace: { id: 'ws-1', root: workspace },
    state_dir: stateDir,
    grants: [],
    acknowledge_p0_limits: true,
  });
  const server = new WorkbenchServer(host, {
    protectedArchive: archive,
    activationGate: gate,
    allowQuotaReads: false,
  });
  try {
    const launch = await server.listen();
    const login = await fetch(launch.launch_url, { redirect: 'manual' });
    const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';

    // While locked: '/' shows activation page (NOT workbench), and assets/RPC are blocked with 403!
    const lockedHome = await fetch(`${launch.endpoint}/`, { headers: { Cookie: cookie } });
    assert.equal(lockedHome.status, 200);
    const lockedHtml = await lockedHome.text();
    assert.match(lockedHtml, /激活此设备/);
    assert.equal(lockedHtml.includes('WORKBENCH_UNLOCKED_BODY'), false);
    server.backend.preferences.set('zh-TW');
    const twHome = await fetch(launch.endpoint + '/', { headers: { Cookie: cookie } });
    assert.match(await twHome.text(), /啟用此裝置/);
    const twScript = await fetch(launch.endpoint + '/__beta_gate.js', { headers: { Cookie: cookie } });
    assert.match(await twScript.text(), /請輸入內測啟用碼/);
    assert.equal(gate.isUnlocked(), false);
    server.backend.preferences.set('zh-CN');

    const lockedAsset = await fetch(`${launch.endpoint}/assets/clip-EFGH5678.mp4`, {
      headers: { Cookie: cookie },
    });
    assert.equal(lockedAsset.status, 403);

    const lockedRpc = await fetch(`${launch.endpoint}/api/v1/rpc`, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        Origin: launch.endpoint,
        'Content-Type': 'application/json',
        'X-Crossnode-Control': '1',
      },
      body: JSON.stringify({ method: 'projects.list', params: {} }),
    });
    assert.equal(lockedRpc.status, 403);

    // Invalid code fails and leaves gate locked.
    const badAct = await fetch(`${launch.endpoint}/api/v1/beta/activate`, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        Origin: launch.endpoint,
        'Content-Type': 'application/json',
        'X-Crossnode-Control': '1',
      },
      body: JSON.stringify({ code: 'CN-0000-0000-0000' }),
    });
    assert.equal(badAct.status, 404);
    assert.equal(gate.isUnlocked(), false);

    // Forged license signed by attacker key is rejected.
    const attackerKeys = generateBetaKeypair();
    const forged = signBetaLicense(
      {
        schema_version: 1,
        tester_id: 'fake',
        label: 'Attacker',
        issued_at: new Date().toISOString(),
        expires_at: null,
        machine_hash: machineA,
      },
      attackerKeys.privateKeyPem,
    );
    await assert.rejects(() => gate.importSignedLicense(JSON.stringify(forged)));
    assert.equal(gate.isUnlocked(), false);

    // 3) Activate with valid one-time invite code!
    const okAct = await fetch(`${launch.endpoint}/api/v1/beta/activate`, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        Origin: launch.endpoint,
        'Content-Type': 'application/json',
        'X-Crossnode-Control': '1',
      },
      body: JSON.stringify({ code: inviteCode }),
    });
    assert.equal(okAct.status, 200);
    assert.equal(gate.isUnlocked(), true);

    // Now '/' serves real workbench with personalized watermark, and MP4 streams!
    const unlockedHome = await fetch(`${launch.endpoint}/`, { headers: { Cookie: cookie } });
    assert.equal(unlockedHome.status, 200);
    const unlockedHtml = await unlockedHome.text();
    assert.match(unlockedHtml, /WORKBENCH_UNLOCKED_BODY/);
    assert.match(unlockedHtml, /Crossnode 内测 · 张三 \(tester-zs\)/);

    const unlockedAsset = await fetch(`${launch.endpoint}/assets/clip-EFGH5678.mp4`, {
      headers: { Cookie: cookie, Range: 'bytes=0-1023' },
    });
    assert.equal(unlockedAsset.status, 206);

    // 4) Reusing the exact same code on a second machine (or same machine) MUST fail with 409 CODE_ALREADY_USED!
    const reuseOther = await fetch(`${actAddr.url}/api/v1/beta/activate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: inviteCode, machine_hash: 'b'.repeat(32) }),
    });
    assert.equal(reuseOther.status, 409);
    assert.equal(((await reuseOther.json()) as { code: string }).code, 'CODE_ALREADY_USED');

    const reuseSame = await fetch(`${actAddr.url}/api/v1/beta/activate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: inviteCode, machine_hash: machineA }),
    });
    assert.equal(reuseSame.status, 409);
    assert.equal(((await reuseSame.json()) as { code: string }).code, 'CODE_ALREADY_USED');

    // 5) Copying saved beta-license.json to another machine fails hardware binding check!
    const savedLicenseRaw = await fs.readFile(licensePath, 'utf8');
    const copyCheck = verifyBetaLicense(savedLicenseRaw, actServer.publicKeyBase64, {
      machineHash: 'b'.repeat(32),
    });
    assert.equal(copyCheck.valid, false);
    assert.equal(copyCheck.code, 'BETA_MACHINE_MISMATCH');

    // 6) Admin revokes tester -> signed revocation receipt immediately re-locks client & deletes license!
    const revokeRes = await fetch(`${actAddr.url}/api/v1/admin/codes/revoke`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer test-admin-secret-token',
      },
      body: JSON.stringify({ tester_id: 'tester-zs', reason: '测试资格已收回' }),
    });
    assert.equal(revokeRes.status, 200);

    await gate.checkRevocationOnce();
    assert.equal(gate.isUnlocked(), false);
    assert.equal(await fs.access(licensePath).then(() => true, () => false), false);

    const postRevokeAsset = await fetch(`${launch.endpoint}/assets/clip-EFGH5678.mp4`, {
      headers: { Cookie: cookie },
    });
    assert.equal(postRevokeAsset.status, 403);
  } finally {
    await server.close();
    await host.close();
    await archive.close();
  }
  } finally {
    await actServer.close();
  }
});
