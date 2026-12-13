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
  return (
    <details className="agents-disclosure">
      <summary><Icon name="chev" size={13} className="agents-disc-chev" />{t('配置 M Plan 余量（可选）', 'Set up M Plan quota (optional)')}</summary>
      <div className="agents-disc-body stack tight">
        <p>{t('在运行 MiniMax 的节点上，将下列一个环境变量设为该站点的 M Plan 订阅 Key。无需填写档案的环境变量引用。',
          'Set one environment variable on the node that runs MiniMax to the M Plan key for your region. Leave it out of the profile environment references.')}</p>
        <VariableName region={t('中国站', 'China')} name="CROSSNODE_MINIMAX_CN_QUOTA_KEY" />
        <VariableName region={t('国际站', 'Global')} name="CROSSNODE_MINIMAX_QUOTA_KEY" />
        <p>{t('重启对应节点的 Crossnode 后刷新额度。同一节点的成员共用这个读数，两项都设置时优先使用中国站。日常对话仍用原来的 mcode 登录。',
          'Restart Crossnode on that node and refresh quota. Members on the node share this reading. China takes priority if both are set. Chat keeps its current mcode sign-in.')}</p>
      </div>
    </details>
  );
}
