import * as fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import type { ClientChannel } from 'ssh2';
import type { CatalogProfile } from '../../agent-host/src/model-catalog.ts';
import { quotaReaderResultSchema, unavailableQuota, type QuotaReaderResult } from '../../agent-host/src/quota-reader-contract.ts';
import { readRemoteBundleText } from '../../platform/src/protected-runtime.ts';
import { type Nodes } from './nodes.ts';
import { execRemoteNodeChannel, WINDOWS_LOGON_EXEC_FAILED_EXIT } from './windows-logon-exec.ts';

/** Cache only reviewed code, addressed by hash; profiles and credentials are not saved here. */
function bootstrap(digest: string, bundle?: string) {
  return `import fs from 'node:fs/promises'; import path from 'node:path'; import os from 'node:os';
import {createHash,randomUUID} from 'node:crypto'; import {pathToFileURL} from 'node:url';
const expected=${JSON.stringify(digest)},dir=path.join(os.homedir(),'.crossnode-quota-readers'),file=path.join(dir,expected+'.mjs');
const uid=process.getuid?.(), hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const secure=(s,d)=>!s.isSymbolicLink()&&(d?s.isDirectory():s.isFile()&&s.nlink===1)&&(uid===undefined||s.uid===uid)&&(process.platform==='win32'||(s.mode&0o077)===0);
let ready=false;
try {
 try {await fs.mkdir(dir,{mode:0o700});}catch(e){if(e.code!=='EEXIST')throw e;}
 if(!secure(await fs.lstat(dir),true))throw new Error('Unsafe cache');
 let stat;try{stat=await fs.lstat(file);}catch(e){if(e.code!=='ENOENT')throw e;}
 if(stat){if(!secure(stat,false))throw new Error('Unsafe runner');ready=hash(await fs.readFile(file))===expected;}
 ${bundle === undefined ? '' : `if(!ready){const bytes=Buffer.from(${JSON.stringify(Buffer.from(bundle).toString('base64'))},'base64');if(hash(bytes)!==expected)throw new Error('Invalid bundle');
 const tmp=path.join(dir,expected+'.'+randomUUID()+'.tmp');try{await fs.writeFile(tmp,bytes,{flag:'wx',mode:0o600});await fs.rename(tmp,file);}finally{await fs.unlink(tmp).catch(()=>{});}
 ready=secure(await fs.lstat(file),false)&&hash(await fs.readFile(file))===expected;}`}
}catch{process.stdout.write(JSON.stringify({cache_status:'unavailable'})+'\\n');process.exit(0);}
if(!ready){process.stdout.write(JSON.stringify({cache_status:'missing'})+'\\n');process.exit(0);}
await import(pathToFileURL(file).href);
`;
}

export async function readRemoteQuota(profile: CatalogProfile, nodes: Nodes, signal: AbortSignal, refresh = false): Promise<QuotaReaderResult> {
  if (profile.node_id === 'local') return unavailableQuota(profile.provider, 'unsupported_provider');
  const node = nodes.config(profile.node_id);
  const executable = profile.executable ?? (profile.provider === 'codex' ? node.remote_codex : profile.provider === 'claude' ? node.remote_claude : profile.provider === 'dsh' ? node.remote_dsh : profile.provider === 'minimax' ? node.remote_minimax : profile.provider === 'zcode' ? node.remote_zcode : profile.provider === 'grok' ? node.remote_grok : undefined);
  // DSH reads its selected provider's quota through this Node runner; only
  // Codex and Claude need their CLI for native account/status metadata.
  if (!executable && profile.provider !== 'dsh' && profile.provider !== 'minimax') return unavailableQuota(profile.provider, 'reader_unavailable');
  const bundle = await readRemoteBundleText('crossnode-agent-quota.mjs', new URL('../../../dist/remote/crossnode-agent-quota.mjs', import.meta.url)).catch(() => null);
  if (!bundle || Buffer.byteLength(bundle) > 4*1024*1024) return unavailableQuota(profile.provider, 'reader_unavailable');
  const digest = createHash('sha256').update(bundle).digest('hex');
  const nodeArgs = ['--input-type=module','-','--profile-base64',Buffer.from(JSON.stringify({...profile,executable})).toString('base64'),...(refresh?['--refresh']:[])];
  const useWindowsLogon = profile.provider === 'antigravity' && node.remote_platform === 'windows';
  const deadline = performance.now()+(profile.provider === 'antigravity' ? 48000 : 32000);
  const execute = (source:string, allowLogon = useWindowsLogon) => new Promise<QuotaReaderResult | {cache_status:string}>(resolve => {
    let channel:ClientChannel | undefined, settled=false, size=0, text='';
    const decoder=new StringDecoder('utf8'); const owned=new AbortController();
    const finish=(result:QuotaReaderResult | {cache_status:string})=>{
      if(settled)return;settled=true;clearTimeout(timer);signal.removeEventListener('abort',abort);owned.abort();channel?.close();resolve(result);
    };
    const abort=()=>finish(unavailableQuota(profile.provider,'node_disconnected'));
    const timer=setTimeout(()=>finish(unavailableQuota(profile.provider,'read_failed')),Math.max(1,deadline-performance.now()));
    signal.addEventListener('abort',abort,{once:true}); if(signal.aborted){abort();return;}
    void execRemoteNodeChannel(nodes,node.id,nodeArgs,{useWindowsLogon:allowLogon,signal:owned.signal}).then(({channel:stream,usedWindowsLogon})=>{
      channel=stream;if(settled){stream.close();return;}
      stream.stderr.resume();
      stream.on('data',(bytes:Buffer)=>{size+=bytes.length;if(size>32768)finish(unavailableQuota(profile.provider,'read_failed'));else text+=decoder.write(bytes);});
      stream.once('error',()=>finish(unavailableQuota(profile.provider,'read_failed')));
      stream.once('close',(code:number|null)=>{
        if(usedWindowsLogon&&code===WINDOWS_LOGON_EXEC_FAILED_EXIT&&!text.trim()){finish({cache_status:'windows_logon_fallback'});return;}
        try {const raw=JSON.parse((text+decoder.end()).trim());
          if(raw?.cache_status==='missing'||raw?.cache_status==='unavailable'){finish({cache_status:raw.cache_status});return;}
          const parsed=quotaReaderResultSchema.parse(raw);if(parsed.update.provider!==profile.provider)throw new Error('Provider mismatch');finish(parsed);
        } catch {finish(unavailableQuota(profile.provider,'read_failed'));}
      });
      try {stream.end(source);}catch{finish(unavailableQuota(profile.provider,'read_failed'));}
    },()=>finish(unavailableQuota(profile.provider,'node_disconnected')));
  });
  let logonAllowed = useWindowsLogon;
  const run = async (source: string) => {
    const first = await execute(source, logonAllowed);
    if ('cache_status' in first && first.cache_status === 'windows_logon_fallback') {
      logonAllowed = false;
      return await execute(source, false);
    }
    return first;
  };
  let result=await run(bootstrap(digest));
  if ('cache_status' in result && result.cache_status==='missing' && !signal.aborted) result=await run(bootstrap(digest,bundle));
  if ('cache_status' in result && !signal.aborted) result=await run(bundle);
  return 'cache_status' in result ? unavailableQuota(profile.provider,'reader_unavailable') : result;
}
