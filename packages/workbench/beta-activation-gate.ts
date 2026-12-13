import * as fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { WorkbenchLocale } from '../coordinator/src/preferences.ts';
import type { BetaPackPolicy } from '../platform/src/protected-pack.ts';
import {
  computeMachineFingerprint,
  defaultBetaLicenseSavePath,
  evaluateBetaPolicy,
  verifyBetaLicense,
  verifyRevocationReceipt,
  type BetaStatusInfo,
} from '../platform/src/beta-license.ts';
import {
  getProtectedBetaInfo,
  getProtectedBetaPolicy,
  protectedRuntimeRoot,
  updateProtectedBetaInfo,
} from '../platform/src/protected-runtime.ts';

export interface BetaActivationGateOptions {
  policy: BetaPackPolicy;
  initialInfo: BetaStatusInfo;
  appVersion: string;
  licenseSavePath: string;
  machineHash?: string;
  onUnlocked?: (info: BetaStatusInfo) => void;
  onRevoked?: (reason: string) => void;
}

function normalizeInviteCode(raw: string): string {
  return raw.trim().toUpperCase().replace(/\s+/g, '');
}

async function writeAtomicPrivate(filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temp = `${filePath}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await fs.writeFile(temp, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await fs.rename(temp, filePath);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

export class BetaActivationGate {
  private readonly policy: BetaPackPolicy;
  private readonly appVersion: string;
  private readonly licenseSavePath: string;
  private readonly machineHash: string;
  private readonly onUnlocked?: (info: BetaStatusInfo) => void;
  private readonly onRevoked?: (reason: string) => void;
  private unlocked: boolean;
  private statusInfo: BetaStatusInfo;
  private lockCode: string;
  private lockReason: string;
  private revocationTimer?: ReturnType<typeof setInterval>;

  constructor(options: BetaActivationGateOptions) {
    this.policy = { ...options.policy };
    this.appVersion = options.appVersion;
    this.licenseSavePath = path.resolve(options.licenseSavePath);
    this.machineHash = options.machineHash ?? computeMachineFingerprint();
    this.onUnlocked = options.onUnlocked;
    this.onRevoked = options.onRevoked;
    this.statusInfo = { ...options.initialInfo };
    this.unlocked =
      options.initialInfo.activated !== false &&
      (!options.policy.require_license || options.initialInfo.licensed);
    this.lockCode = options.initialInfo.activation_code ?? 'BETA_LICENSE_REQUIRED';
    this.lockReason =
      options.initialInfo.activation_reason ??
      '请输入您的专属内测激活码完成本机绑定。每个激活码仅限激活一台设备，激活后即永久失效。';
  }

  static createFromProtectedRuntime(options: {
    appVersion: string;
    dataRoot?: string;
    stateDir?: string;
    onUnlocked?: (info: BetaStatusInfo) => void;
    onRevoked?: (reason: string) => void;
  }): BetaActivationGate | undefined {
    const policy = getProtectedBetaPolicy();
    const info = getProtectedBetaInfo();
    if (!policy || !info) return undefined;
    if (!policy.require_license && !policy.activation_url) return undefined;
    const savePath = defaultBetaLicenseSavePath({
      dataRoot: options.dataRoot ?? process.env.CROSSNODE_INSTALLED_DATA,
      stateDir: options.stateDir,
      runtimeRoot: protectedRuntimeRoot(),
    });
    return new BetaActivationGate({
      policy,
      initialInfo: info,
      appVersion: options.appVersion,
      licenseSavePath: savePath,
      onUnlocked: options.onUnlocked,
      onRevoked: options.onRevoked,
    });
  }

  isUnlocked(): boolean {
    return this.unlocked;
  }

  status() {
    return {
      unlocked: this.unlocked,
      code: this.unlocked ? 'OK' : this.lockCode,
      reason: this.unlocked ? undefined : this.lockReason,
      machine_hash: this.machineHash,
      has_server: Boolean(this.policy.activation_url),
      build_id: this.policy.build_id,
      channel: this.policy.channel,
      tester_id: this.statusInfo.tester_id,
      tester_label: this.statusInfo.tester_label,
      watermark: this.statusInfo.watermark,
    };
  }

  private async commitVerifiedLicense(rawJson: string): Promise<BetaStatusInfo> {
    if (!this.policy.license_pubkey) {
      throw Object.assign(new Error('当前安装包未配置内测验证公钥。'), {
        code: 'BETA_CONFIG_INVALID',
      });
    }
    const verified = verifyBetaLicense(rawJson, this.policy.license_pubkey, {
      currentVersion: this.appVersion,
      machineHash: this.machineHash,
    });
    if (!verified.valid || !verified.license) {
      throw Object.assign(new Error(verified.reason ?? '内测授权校验失败。'), {
        code: verified.code ?? 'BETA_LICENSE_INVALID',
      });
    }
    if (!verified.license.machine_hash) {
      throw Object.assign(new Error('服务器返回的授权未绑定当前设备指纹，已拒绝。'), {
        code: 'BETA_MACHINE_MISMATCH',
      });
    }

    await writeAtomicPrivate(this.licenseSavePath, rawJson.trim() + '\n');

    const evaluated = evaluateBetaPolicy(this.policy, {
      currentVersion: this.appVersion,
      explicitLicensePath: this.licenseSavePath,
      machineHash: this.machineHash,
    });
    if (!evaluated.allowed) {
      await fs.rm(this.licenseSavePath, { force: true }).catch(() => {});
      throw Object.assign(new Error(evaluated.reason ?? '内测授权未通过策略校验。'), {
        code: evaluated.code ?? 'BETA_LICENSE_INVALID',
      });
    }

    const nextInfo: BetaStatusInfo = {
      ...evaluated.info,
      activated: true,
      licensed: true,
      ...(this.policy.activation_url ? { activation_url: this.policy.activation_url } : {}),
    };
    this.statusInfo = nextInfo;
    this.unlocked = true;
    this.lockCode = 'OK';
    this.lockReason = '';
    updateProtectedBetaInfo(nextInfo);
    this.onUnlocked?.(nextInfo);
    return nextInfo;
  }

  async activateWithCode(rawCode: string): Promise<BetaStatusInfo> {
    const code = normalizeInviteCode(rawCode);
    if (!code || code.length < 6 || code.length > 128) {
      throw Object.assign(new Error('请输入格式正确的内测激活码。'), {
        code: 'INVALID_REQUEST',
      });
    }
    const baseUrl = this.policy.activation_url?.trim();
    if (!baseUrl) {
      throw Object.assign(new Error('当前安装包未配置在线激活服务器，请使用离线授权导入。'), {
        code: 'ACTIVATION_SERVER_UNCONFIGURED',
      });
    }
    const endpoint = baseUrl.replace(/\/+$/, '') + '/api/v1/beta/activate';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          code,
          machine_hash: this.machineHash,
          app_version: this.appVersion,
          platform: process.platform,
          arch: process.arch,
        }),
        signal: controller.signal,
      });
    } catch {
      throw Object.assign(new Error('无法连接到内测激活服务器，请检查网络连接后重试。'), {
        code: 'ACTIVATION_NETWORK_ERROR',
      });
    } finally {
      clearTimeout(timer);
    }

    let body: any;
    try {
      body = await response.json();
    } catch {
      throw Object.assign(new Error('激活服务器返回了无效响应。'), {
        code: 'ACTIVATION_BAD_RESPONSE',
      });
    }
    if (!response.ok || !body?.ok || !body?.license) {
      const serverCode = typeof body?.code === 'string' ? body.code : 'ACTIVATION_REJECTED';
      const serverMessage =
        typeof body?.message === 'string' && body.message.trim()
          ? body.message.trim()
          : serverCode === 'CODE_ALREADY_USED'
            ? '该激活码已被使用并永久失效，无法再次激活。'
            : serverCode === 'CODE_REVOKED'
              ? '该激活码已被管理员吊销。'
              : serverCode === 'CODE_INVALID'
                ? '激活码无效，请核对后重试。'
                : '激活失败，请联系发布方。';
      throw Object.assign(new Error(serverMessage), { code: serverCode });
    }

    return this.commitVerifiedLicense(JSON.stringify(body.license));
  }

  async importSignedLicense(rawJson: string): Promise<BetaStatusInfo> {
    if (!rawJson || rawJson.length > 64 * 1024) {
      throw Object.assign(new Error('授权文件内容无效。'), { code: 'BETA_LICENSE_INVALID' });
    }
    return this.commitVerifiedLicense(rawJson);
  }

  /**
   * Non-blocking online revocation check.
   * Offline testers continue working uninterrupted; ONLY a cryptographically valid
   * Ed25519-signed `'revoked'` receipt from the activation server revokes & locks the app.
   */
  async checkRevocationOnce(): Promise<void> {
    if (
      !this.unlocked ||
      !this.policy.activation_url ||
      !this.policy.license_pubkey ||
      !this.statusInfo.tester_id
    ) {
      return;
    }
    const endpoint = this.policy.activation_url.replace(/\/+$/, '') + '/api/v1/beta/verify';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          tester_id: this.statusInfo.tester_id,
          activation_id: this.statusInfo.activation_id,
          machine_hash: this.machineHash,
        }),
        signal: controller.signal,
      });
      if (!res.ok) return;
      const body = (await res.json()) as { receipt?: unknown };
      const verified = verifyRevocationReceipt(body?.receipt, this.policy.license_pubkey);
      if (
        verified.valid &&
        verified.status === 'revoked' &&
        verified.tester_id === this.statusInfo.tester_id
      ) {
        this.unlocked = false;
        this.lockCode = 'BETA_LICENSE_REVOKED';
        this.lockReason = verified.reason || '该内测授权已被管理员吊销，无法继续使用。';
        await fs.rm(this.licenseSavePath, { force: true }).catch(() => {});
        const lockedInfo: BetaStatusInfo = {
          ...this.statusInfo,
          licensed: false,
          activated: false,
          activation_code: this.lockCode,
          activation_reason: this.lockReason,
        };
        this.statusInfo = lockedInfo;
        updateProtectedBetaInfo(lockedInfo);
        this.onRevoked?.(this.lockReason);
      }
    } catch {
      // Offline / transient network errors never lock out legitimately activated testers.
    } finally {
      clearTimeout(timer);
    }
  }

  startBackgroundRevocationCheck(): void {
    if (!this.policy.activation_url || !this.policy.license_pubkey) return;
    void this.checkRevocationOnce();
    if (!this.revocationTimer) {
      this.revocationTimer = setInterval(() => {
        void this.checkRevocationOnce();
      }, 30 * 60 * 1000);
      this.revocationTimer.unref();
    }
  }

  stop(): void {
    if (this.revocationTimer) {
      clearInterval(this.revocationTimer);
      this.revocationTimer = undefined;
    }
  }

  async renderActivationPageHtml(styleNonce: string, locale: WorkbenchLocale = 'zh-CN'): Promise<string> {
    const isZhTw = locale === 'zh-TW';
    const zh = isZhTw ? (await import('./src/lib-zh-tw.ts')).toTraditionalZh : (text: string) => text;
    const escapedReason = zh(this.lockReason)
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;');
    const escapedMachine = this.machineHash
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;');
    const escapedBuild = this.policy.build_id
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;');
    const fontStack = isZhTw
      ? 'system-ui,-apple-system,"Segoe UI",Roboto,"PingFang TC","Microsoft JhengHei","PingFang SC","Microsoft YaHei",sans-serif'
      : 'system-ui,-apple-system,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif';
    return `<!doctype html>
<html lang="${isZhTw ? 'zh-TW' : 'zh-CN'}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${zh('Crossnode · 内测激活')}</title>
<style nonce="${styleNonce}">
:root{color-scheme:dark light;--bg:#0d1016;--card:#151a24;--border:rgba(255,255,255,.1);--text:#eef2f7;--muted:#8f9bb3;--accent:#4f8cff;--accent-h:#3b7bf6;--err:#ff6b72;--ok:#3cd070;--inp:#0b0e14}
@media(prefers-color-scheme:light){:root{--bg:#f4f6fa;--card:#ffffff;--border:rgba(15,23,42,.12);--text:#111827;--muted:#64748b;--accent:#2563eb;--accent-h:#1d4ed8;--err:#dc2626;--ok:#15803d;--inp:#f8fafc}}
*{box-sizing:border-box;margin:0;padding:0}
body{min-height:100vh;display:flex;align-items:center;justify-content:center;background:var(--bg);color:var(--text);font-family:${fontStack};padding:24px}
.card{width:100%;max-width:460px;background:var(--card);border:1px solid var(--border);border-radius:16px;padding:30px 28px;box-shadow:0 20px 50px rgba(0,0,0,.22)}
.badge{display:inline-block;font-size:12px;font-weight:600;letter-spacing:.04em;color:var(--accent);background:rgba(79,140,255,.12);padding:4px 10px;border-radius:999px;margin-bottom:14px}
h1{font-size:22px;font-weight:700;margin-bottom:8px}
.sub{font-size:13.5px;line-height:1.6;color:var(--muted);margin-bottom:22px}
label{display:block;font-size:12.5px;font-weight:600;color:var(--muted);margin-bottom:8px}
input,textarea{width:100%;background:var(--inp);color:var(--text);border:1px solid var(--border);border-radius:10px;padding:12px 14px;font-size:15px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;outline:none;transition:border-color .15s}
input:focus,textarea:focus{border-color:var(--accent)}
input{letter-spacing:.08em;text-transform:uppercase}
button{width:100%;margin-top:14px;padding:12px 16px;border:none;border-radius:10px;background:var(--accent);color:#fff;font-size:14.5px;font-weight:600;cursor:pointer;transition:background .15s,opacity .15s}
button:hover{background:var(--accent-h)}
button:disabled{opacity:.55;cursor:not-allowed}
.msg{margin-top:14px;font-size:13px;line-height:1.5;min-height:20px}
.msg.err{color:var(--err)}
.msg.ok{color:var(--ok)}
.meta{margin-top:22px;padding-top:16px;border-top:1px solid var(--border);font-size:12px;color:var(--muted);display:flex;flex-direction:column;gap:6px}
.fp{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;word-break:break-all;color:var(--text);opacity:.85}
details{margin-top:14px;font-size:12.5px;color:var(--muted)}
summary{cursor:pointer;user-select:none}
textarea{margin-top:10px;min-height:92px;font-size:12px;resize:vertical}
</style>
</head>
<body>
<main class="card">
  <span class="badge">${zh('Crossnode 内测版')} · ${escapedBuild}</span>
  <h1>${zh('激活此设备')}</h1>
  <p class="sub">${escapedReason}</p>
  <form id="activate-form">
    <label for="code-input">${zh('一次性内测激活码')}</label>
    <input id="code-input" name="code" autocomplete="off" spellcheck="false" placeholder="CN-XXXX-XXXX-XXXX" required>
    <button id="submit-btn" type="submit">${zh('验证并绑定当前设备')}</button>
  </form>
  <div id="status-msg" class="msg" role="alert"></div>
  <details>
    <summary>${zh('使用离线授权文件（beta-license.json）')}</summary>
    <textarea id="license-json" placeholder="${zh('粘贴管理员签发的 beta-license.json 内容...')}"></textarea>
    <button id="import-btn" type="button">${zh('导入离线授权')}</button>
  </details>
  <div class="meta">
    <div>${zh('规则：每个激活码仅限使用一次，激活后立即作废且绑定本机硬件；已激活设备可离线长期使用。')}</div>
    <div>${zh('设备指纹：')}<span class="fp" id="machine-fp">${escapedMachine}</span></div>
  </div>
</main>
<script src="/__beta_gate.js"></script>
</body>
</html>`;
  }

  async activationPageScript(locale: WorkbenchLocale = 'zh-CN'): Promise<string> {
    const zh = locale === 'zh-TW' ? (await import('./src/lib-zh-tw.ts')).toTraditionalZh : (text: string) => text;
    return `'use strict';
(function(){
  var form = document.getElementById('activate-form');
  var input = document.getElementById('code-input');
  var submitBtn = document.getElementById('submit-btn');
  var importBtn = document.getElementById('import-btn');
  var licenseBox = document.getElementById('license-json');
  var msg = document.getElementById('status-msg');
  function show(text, kind){
    msg.textContent = text || '';
    msg.className = 'msg' + (kind ? ' ' + kind : '');
  }
  async function postJson(path, body){
    var res = await fetch(path, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        'X-Crossnode-Control': '1'
      },
      body: JSON.stringify(body)
    });
    var data = await res.json().catch(function(){ return {}; });
    if(!res.ok || !data.ok){
      var errText = (data && data.error && data.error.message) || (data && data.message) || ${JSON.stringify(zh('操作失败，请重试。'))};
      throw new Error(errText);
    }
    return data;
  }
  if(form){
    form.addEventListener('submit', async function(ev){
      ev.preventDefault();
      var code = (input.value || '').trim();
      if(!code){ show(${JSON.stringify(zh('请输入内测激活码。'))}, 'err'); return; }
      submitBtn.disabled = true;
      show(${JSON.stringify(zh('正在连接服务器验证并绑定设备...'))}, '');
      try{
        await postJson('/api/v1/beta/activate', { code: code });
        show(${JSON.stringify(zh('激活成功！正在进入 Crossnode...'))}, 'ok');
        window.location.replace('/');
      }catch(err){
        show(err instanceof Error ? err.message : String(err), 'err');
        submitBtn.disabled = false;
      }
    });
  }
  if(importBtn){
    importBtn.addEventListener('click', async function(){
      var raw = (licenseBox.value || '').trim();
      if(!raw){ show(${JSON.stringify(zh('请粘贴 beta-license.json 内容。'))}, 'err'); return; }
      importBtn.disabled = true;
      show(${JSON.stringify(zh('正在校验离线授权签名...'))}, '');
      try{
        await postJson('/api/v1/beta/import-license', { license_json: raw });
        show(${JSON.stringify(zh('授权验证通过！正在进入 Crossnode...'))}, 'ok');
        window.location.replace('/');
      }catch(err){
        show(err instanceof Error ? err.message : String(err), 'err');
        importBtn.disabled = false;
      }
    });
  }
})();
`;
  }
}
