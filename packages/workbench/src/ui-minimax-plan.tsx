import { useState } from 'react';
import { mutate, read } from './lib-api.ts';
import { useResource } from './lib-hooks.ts';
import { ErrorNote, useAction } from './ui-kit.tsx';
import { Select } from './ui-select.tsx';
import { t, useLocale } from './lib-i18n.ts';
import { Icon } from './ui-icons.tsx';
import { toast } from './lib-store.ts';
import { copyText } from './ui-file-refs.tsx';

function VariableName({ region, name }: { region: string; name: string }) {
  const label = t('复制变量名', 'Copy variable name');
  return <div className="row">
    <span>{region}</span>
    <code className="selectable grow" style={{ overflowWrap: 'anywhere', minWidth: 0 }}>{name}</code>
    <button type="button" className="btn quiet sm icon" aria-label={label + ' · ' + region} title={label}
      onClick={() => void copyText(name).then(
        () => toast(t('已复制变量名', 'Variable name copied'), 'ok'),
        () => toast(t('请选中变量名手动复制', 'Select the variable name to copy it manually')),
      )}>
      <Icon name="copy" size={14} />
    </button>
  </div>;
}

export function MinimaxPlanHelp() {
  useLocale();
  const quota = useResource('minimax-plan', signal => read('system.minimax_plan_quota.get', {}, signal));
  const status = quota.data;
  const action = useAction();
  const [region, setRegion] = useState<'cn' | 'io'>();
  const [key, setKey] = useState('');
  const site = region ?? (status?.configured ? status.site : 'cn');
  const save = t('保存密钥', 'Save key');
  const clear = t('清除', 'Clear');
  const update = (value: string | null) => {
    const label = value ? save : clear;
    void action.run(label, async () => {
      await mutate('system.minimax_plan_quota.set', value ? { site, key: value } : { key: null }, label);
      setKey('');
      setRegion(undefined);
      quota.reload();
    }, value ? t('本机密钥已保存', 'Local key saved') : t('本机密钥已清除', 'Local key cleared'));
  };
  return (
    <details className="agents-disclosure">
      <summary><Icon name="chev" size={13} className="agents-disc-chev" />{t('配置 M Plan 余量（可选）', 'Set up M Plan quota (optional)')}</summary>
      <div className="agents-disc-body stack tight">
        <div className="row">
          <strong>{t('本机', 'Local node')}</strong>
          {status?.configured ? <span className="pill">
            {status.site === 'cn' ? t('中国站', 'China') : t('国际站', 'Global')} · {status.masked} · {status.source === 'env'
              ? t('系统环境变量', 'OS environment') : t('本机文件', 'Local file')}
          </span> : status && <span className="pill">{t('未配置', 'Not configured')}</span>}
          {status?.source === 'file' && <button type="button" className="btn quiet sm" disabled={!!action.busy}
            onClick={() => update(null)}>{clear}</button>}
        </div>
        <ErrorNote error={quota.error} onRetry={quota.reload} />
        <ErrorNote error={action.error} />
        {status && status.source !== 'env' && <>
          <p>{t('密钥保存在本机，同一节点的成员共用额度读数，无需重启。', 'The key stays on this node. Members share the quota reading. No restart needed.')}</p>
          <div className="row">
            <Select className="select" aria-label={t('站点', 'Region')} value={site} disabled={!!action.busy}
              onChange={event => setRegion(event.target.value === 'io' ? 'io' : 'cn')}>
              <option value="cn">{t('中国站', 'China')}</option>
              <option value="io">{t('国际站', 'Global')}</option>
            </Select>
            <input className="input grow" type="password" autoComplete="new-password" value={key}
              aria-label={t('M Plan 订阅密钥', 'M Plan key')} placeholder={t('M Plan 订阅密钥', 'M Plan key')}
              disabled={!!action.busy} onChange={event => setKey(event.currentTarget.value)}
              onKeyDown={event => {
                if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
                event.preventDefault();
                if (key.trim()) update(key.trim());
              }} />
            <button type="button" className="btn primary sm" disabled={!key.trim() || !!action.busy}
              onClick={() => update(key.trim())}>{save}</button>
          </div>
        </>}
        <strong>{t('远程节点', 'Remote nodes')}</strong>
        <p>{t('在远程节点上设置以下任一系统环境变量，值为对应站点的 M Plan 订阅密钥。系统环境变量优先于本机文件。',
          'On a remote node, set one OS environment variable to the M Plan key for your region. Environment variables override the local file.')}</p>
        <VariableName region={t('中国站', 'China')} name="CROSSNODE_MINIMAX_CN_QUOTA_KEY" />
        <VariableName region={t('国际站', 'Global')} name="CROSSNODE_MINIMAX_QUOTA_KEY" />
        <p>{t('重启对应节点的 Crossnode 后刷新额度。同一节点的成员共用这个读数，两项都设置时优先使用中国站。日常对话仍用原来的 mcode 登录。',
          'Restart Crossnode on that node and refresh quota. Members on the node share this reading. China takes priority if both are set. Chat keeps its current mcode sign-in.')}</p>
      </div>
    </details>
  );
}
