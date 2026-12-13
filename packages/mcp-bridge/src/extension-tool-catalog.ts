import {createHash} from 'node:crypto';
import {canonical} from '../../p0-host/src/hash.ts';
import {fail} from '../../contracts/src/index.ts';
import type {Tool} from '@modelcontextprotocol/sdk/types.js';

export interface ExtensionToolAlias {definition:Tool; extension_id:string; tool:string}
export const extensionToolPrefix='ext_';
const object=(value:unknown):value is Record<string,any>=>!!value&&typeof value==='object'&&!Array.isArray(value);

/** Keep the schema as a resource of its own: local $refs must continue to
 * address the original root, not the idempotency wrapper around it. */
export function extensionToolAlias(extension:Record<string,any>,tool:Tool):ExtensionToolAlias {
  if(!object(tool.inputSchema)||tool.inputSchema.type!=='object')fail('INVALID_RESPONSE','Invalid frozen MCP input schema.');
  const digest=createHash('sha256').update(canonical({extension:extension.id,definition:extension.definition_hash,
    name:tool.name,schema:tool.inputSchema})).digest('hex');
  // Keep alias length <= 49 chars (`ext_` + <=24 + `_` + 20) so client prefixes
  // such as `mcp_crossnode_` (14 chars) remain within the 64-char tool-name limit.
  const label=tool.name.replace(/[^a-zA-Z0-9_-]/g,'_').slice(0,24)||'tool';
  const schema=structuredClone(tool.inputSchema) as Record<string,unknown>;
  schema.$id??='urn:crossnode:extension-tool:'+digest;
  return {extension_id:extension.id,tool:tool.name,definition:{
    name:extensionToolPrefix+label+'_'+digest.slice(0,20),
    description:`${extension.name??extension.id} / ${tool.name}. ${tool.description??''} Executes through the current Crossnode authorization; reuse the same idempotency_key for the same intent.`,
    inputSchema:{type:'object',...(typeof schema.$schema==='string'?{$schema:schema.$schema}:{}),
      properties:{arguments:schema,idempotency_key:{type:'string',minLength:1,maxLength:100,pattern:'^[a-zA-Z0-9_-]{1,100}$'}},
      required:['arguments','idempotency_key'],additionalProperties:false},
    // Third-party hints never grant authority. Host policy decides every call.
    annotations:{readOnlyHint:false,destructiveHint:true,openWorldHint:true},
  }};
}

/** One frozen, grant-scoped catalog. Pagination never mixes snapshots. */
export async function readExtensionTools(call:(args:Record<string,unknown>)=>Promise<unknown>):Promise<ExtensionToolAlias[]> {
  const result:ExtensionToolAlias[]=[];let offset=0,limit=20,snapshot:string|undefined;
  while(true){
    let response:any;
    try{response=await call({offset,limit});}
    catch(error){if((error as {code?:string}).code==='OUTPUT_LIMIT'&&limit>1){limit=1;continue;}throw error;}
    const page=response?.data;
    if(!object(page)||typeof page.snapshot_hash!=='string'||!Array.isArray(page.extensions)||
       !Number.isSafeInteger(page.total)||!Number.isSafeInteger(page.next_offset)||typeof page.complete!=='boolean')
      fail('INVALID_RESPONSE','The frozen extension catalog is unavailable.');
    if(snapshot!==undefined&&snapshot!==page.snapshot_hash)fail('VERSION_CONFLICT','Extension snapshot changed during discovery.');
    snapshot=page.snapshot_hash;
    for(const extension of page.extensions){
      if(!object(extension)||extension.kind!=='mcp')continue;
      if(typeof extension.id!=='string'||typeof extension.definition_hash!=='string'||!Array.isArray(extension.tools))
        fail('INVALID_RESPONSE','Invalid frozen extension entry.');
      for(const tool of extension.tools){
        if(!object(tool)||typeof tool.name!=='string')fail('INVALID_RESPONSE','Invalid frozen extension tool.');
        result.push(extensionToolAlias(extension,tool as Tool));
      }
    }
    if(page.complete)break;
    if(page.next_offset<=offset||page.next_offset>page.total)fail('INVALID_RESPONSE','Invalid extension catalog cursor.');
    // Older hosts only provide next_offset. A skill-only tail needs no further alias discovery.
    const nextMcp=page.next_mcp_offset;
    if(nextMcp===page.total)break;
    offset=Number.isSafeInteger(nextMcp)&&nextMcp>=page.next_offset&&nextMcp<page.total
      ? nextMcp : page.next_offset;
  }
  if(new Set(result.map(item=>item.definition.name)).size!==result.length)
    fail('INVALID_RESPONSE','Ambiguous extension tool aliases.');
  return result;
}
