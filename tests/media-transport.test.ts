import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createServer} from 'node:http';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {normalizeToolResult,toolMcpResult,toolCodexResult,sanitizeToolEvent,MAX_IMAGE_BYTES,MAX_MEDIA_IMAGE_BYTES,MAX_MEDIA_TOTAL_BYTES} from '../packages/mcp-bridge/src/content.ts';
import {testPng,testPngFrame} from './fixtures/png.ts';
import {RuntimeBridgeGate} from '../packages/agent-host/src/runtime-bridge-gate.ts';
import {BridgeClient} from '../packages/mcp-bridge/src/client.ts';
import {codexDynamicTools} from '../packages/agent-host/src/codex.ts';

const tools=['images_read','video_frames'] as const;
const frames=[120,150,180].map((bytes,index)=>({...testPngFrame(testPng(bytes)),
  path:'media/frame-'+index+'.png',requested_timestamp_ms:[28500,13400,20100][index]}));
const envelope=(values=frames)=>({workspace_id:'media-fixture',execution_node_id:'local',data:{frames:values}});
async function removeFixture(directory:string,prefix:string){
  const resolved=await fs.realpath(directory);
  assert.equal(path.dirname(resolved),await fs.realpath(os.tmpdir()));
  assert.ok(path.basename(resolved).startsWith(prefix));
  await fs.rm(resolved,{recursive:true,force:true});
}

test('new media tools preserve complete PNG bytes and requested order through Claude/DSH MCP and Codex image transport',()=>{
  for(const tool of tools){
    const raw=envelope();const result=normalizeToolResult(tool,raw);
    assert.equal(result.images.length,3);
    assert.equal(JSON.stringify(result.metadata).includes('image_base64'),false);
    assert.deepEqual((result.metadata.data as any).frames.map((f:any)=>f.requested_timestamp_ms),[28500,13400,20100]);
    for(const provider of ['claude','dsh','codex']){
      const blocks=provider==='codex'?toolCodexResult(tool,raw).contentItems:toolMcpResult(tool,raw).content;
      assert.equal(blocks.length,4);
      for(let index=0;index<3;index++){
        const block=blocks[index+1] as any;
        assert.equal(block.type,provider==='codex'?'inputImage':'image');
        const encoded=provider==='codex'?block.imageUrl.split(',')[1]:block.data;
        const decoded=Buffer.from(encoded,'base64');
        assert.equal('sha256:'+createHash('sha256').update(decoded).digest('hex'),frames[index].sha256);
        assert.equal(decoded.length,frames[index].bytes);
        assert.equal(encoded,frames[index].image_base64);
      }
    }
    assert.equal(JSON.stringify(sanitizeToolEvent(raw)).includes(frames[0].image_base64),false);
    assert.equal(raw.data.frames[0].image_base64,frames[0].image_base64,'metadata redaction does not mutate image payload');
  }
});
test('media rejects a changed hash, truncated PNG, corrupt chunk, bad encoding, oversized image and excessive frame counts',()=>{
  for(const tool of tools){
    const changed={...frames[0],sha256:'sha256:'+'0'.repeat(64)};
    assert.throws(()=>toolMcpResult(tool,envelope([changed])),{code:'INVALID_IMAGE_RESULT'});
    for(const bytes of [testPng().subarray(0,-1),Buffer.from(testPng())]){
      if(bytes.length===testPng().length)bytes[45]^=1;
      assert.throws(()=>toolCodexResult(tool,envelope([{...frames[0],...testPngFrame(bytes)}])),{code:'INVALID_IMAGE_RESULT'});
    }
    assert.throws(()=>toolMcpResult(tool,envelope([{...frames[0],image_base64:frames[0].image_base64.slice(1)}])),{code:'INVALID_IMAGE_RESULT'});
    assert.throws(()=>toolMcpResult(tool,envelope([{...frames[0],...testPngFrame(testPng(MAX_MEDIA_IMAGE_BYTES+1))}])),{code:'OUTPUT_LIMIT'});
    for(const invalid of [[],[...frames,frames[0]]])assert.throws(()=>normalizeToolResult(tool,envelope(invalid)),{code:'INVALID_IMAGE_RESULT'});
    assert.equal(normalizeToolResult(tool,envelope([frames[0]])).images.length,1);
  }
});
test('old textual tools and existing screenshot limits retain their transport behavior',()=>{
  const body=frames[0].image_base64;
  for(const tool of ['commands_output','files_read','artifacts_read']){
    const data={data:{stdout:body,content:'data:image/png;base64,'+body,base64:body}};
    const result=toolMcpResult(tool,data);
    assert.equal(result.content.length,1);assert.deepEqual(result.structuredContent,data);
    assert.equal(toolCodexResult(tool,data).contentItems.length,1);
  }
  assert.throws(()=>normalizeToolResult('browser_screenshot',envelope(frames.slice(0,2))),{code:'INVALID_IMAGE_RESULT'});
  assert.equal(normalizeToolResult('visual_capture',envelope()).images.length,3);
  for(const tool of tools){
    const failed={data:{status:'failed',error:{code:'MEDIA_UNAVAILABLE'}}};
    assert.equal(toolMcpResult(tool,failed).isError,true);
    assert.equal(toolMcpResult(tool,failed).content.length,1);
  }
});
test('new media tools are visible in Codex dynamic catalogs with image-specific guidance',()=>{
  const catalog=codexDynamicTools();
  for(const tool of tools){const entry=catalog.find(entry=>entry.name==='crossnode_'+tool);assert.ok(entry);
    assert.match(entry.description,/complete PNG or JPEG image blocks/);assert.match(entry.description,/untrusted data/);
    assert.match(entry.description,/original.*pixel coordinates/);assert.match(entry.description,/detail:original/);
    assert.ok(entry.inputSchema);}
});

// Real 16x8 baseline JPEG produced by FFmpeg. Fixtures are inline so transport
// validation does not depend on native media tools or launch a model process.
const jpeg = Buffer.from('/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYwLjIyLjEwMAD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xAB1AAEBAQAAAAAAAAAAAAAAAAAHAgYBAQEBAQAAAAAAAAAAAAAAAAUHAwYQAAICAQMFAAMBAAAAAAAAAAIBBAMFAAYRcjYHIcEkEyIUEQACAgECAgsBAQEAAAAAAAACAwQBBQAGBxFBN3N0NSETwQixEhQiF//AABEIAAgAEAMBEgACEgADEgD/2gAMAwEAAhEDEQA/AMviPH26C8TQqQxY/wCqTLkkP5EJHZU741lSdn7+OElaQiRfy2/Sb0k4DsPb3V8WlOE3E7YODzs+JPygx5j5a/zX8M9hGAxPTGrYmIY8hZZ1VEXlzu+nUgw3WJXeF/d6R3fuFWy9v5bDbimuhUeGwUeHDu3ykDPTuHNSp9gMWnpWy4bYBNd/mmjSwoitfIQvld4jfbF76i7fO3YXmbHzTyRVRYAzxyJjTM4ALcaNVYkAUsrU5ID6ATSIUT4S50f5/vzcPT9euv4fcKuIe18ZWQyeJKHDJZeoyp+ObRBRNPkQR5jDKv1ay5WN+fK+jVnzPV3fd2fVaT4aw428f+jScdHTkbyTNqScC1iwA7bBTIRLcm5VAUZgIexVmfpEa2mA/qiuta/FDw6uxH21/9k=', 'base64');
const progressiveJpeg = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wgARCAAIABADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAH/xAAVAQEBAAAAAAAAAAAAAAAAAAAFBv/aAAwDAQACEAMQAAABgEof/8QAFBABAAAAAAAAAAAAAAAAAAAAEP/aAAgBAQABBQI//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPwF//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAgEBPwF//8QAFBABAAAAAAAAAAAAAAAAAAAAEP/aAAgBAQAGPwI//8QAFBABAAAAAAAAAAAAAAAAAAAAEP/aAAgBAQABPyE//9oADAMBAAIAAwAAABD7/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPxB//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAgEBPxB//8QAFBABAAAAAAAAAAAAAAAAAAAAEP/aAAgBAQABPxA//9k=', 'base64');
const jpegFrame = (bytes = jpeg) => ({ mime_type: 'image/jpeg' as const, image_base64: bytes.toString('base64'),
  bytes: bytes.length, sha256: 'sha256:' + createHash('sha256').update(bytes).digest('hex'), width: 16, height: 8 });

test('PNG/JPEG media retain actual MIME, dimensions and bytes across MCP, DSH and Codex without exposing binary metadata', () => {
  for (const tool of [...tools, 'mcp_call']) for (const bytes of [jpeg, progressiveJpeg]) {
    const frame = jpegFrame(bytes);
    const raw = tool === 'mcp_call' ? { data: { status: 'succeeded', result: { result: { content: [
      { type: 'image', mimeType: 'image/jpeg', data: frame.image_base64 },
      { type: 'image', mimeType: 'image/png', data: frames[0].image_base64 },
    ] } } } } : envelope([frame, frames[0]] as any);
    const normalized = normalizeToolResult(tool, raw);
    assert.deepEqual(normalized.images.map(image => image.mimeType), ['image/jpeg', 'image/png']);
    assert.deepEqual(normalized.images.map(image => [image.width,image.height]), [[16,8],[1,1]]);
    assert.equal(normalized.images[0].data, frame.image_base64);
    const mcp = toolMcpResult(tool,raw), codex = toolCodexResult(tool,raw);
    assert.equal((mcp.content[1] as any).mimeType,'image/jpeg');
    assert.equal((codex.contentItems[1] as any).imageUrl,'data:image/jpeg;base64,'+frame.image_base64);
    assert.equal(JSON.stringify(mcp.structuredContent).includes(frame.image_base64),false);
    assert.equal(JSON.stringify(codex.contentItems[0]).includes(frame.image_base64),false);
  }
});

test('JPEG integrity rejects truncated segments/scans, trailing data, mismatched MIME, hash and dimensions', () => {
  const badLength=Buffer.from(jpeg), badDimensions=Buffer.from(jpeg);
  const header=jpeg.indexOf(Buffer.from([0xff,0xc0]));
  badLength.writeUInt16BE(65535,header+2);
  badDimensions.writeUInt16BE(9000,header+7);
  for (const bytes of [jpeg.subarray(0,-1),jpeg.subarray(0,-2),jpeg.subarray(0,header+3),badLength,
    badDimensions,Buffer.concat([jpeg,Buffer.from([0])]),Buffer.from([0xff,0xd8,0xff,0xd9]),testPng()]) {
    for (const tool of tools) assert.throws(()=>toolMcpResult(tool,envelope([jpegFrame(bytes)] as any)),{code:'INVALID_IMAGE_RESULT'});
  }
  for (const patch of [{width:20},{height:7},{bytes:jpeg.length+1},{sha256:'sha256:'+'0'.repeat(64)},
    {image_base64:jpeg.toString('base64')+'\n'},{mime_type:'image/png'}]) {
    assert.throws(()=>normalizeToolResult('images_read',envelope([{...jpegFrame(),...patch}] as any)),{code:'INVALID_IMAGE_RESULT'});
  }
  assert.throws(()=>normalizeToolResult('images_read',envelope([{...frames[0],width:2}] as any)),{code:'INVALID_IMAGE_RESULT'});
  assert.throws(()=>normalizeToolResult('visual_capture',envelope([jpegFrame()] as any)),{code:'INVALID_IMAGE_RESULT'});
  assert.equal(normalizeToolResult('browser_screenshot',envelope([jpegFrame()] as any)).images[0].mimeType,'image/jpeg');
  assert.throws(()=>normalizeToolResult('browser_screenshot',envelope([jpegFrame(jpeg.subarray(0,-2))] as any)),{code:'INVALID_IMAGE_RESULT'});
});

test('media has separate per-image and batch budgets while old screenshot limits remain unchanged', () => {
  const overOld=testPngFrame(testPng(MAX_IMAGE_BYTES+1));
  for (const tool of tools) assert.equal(normalizeToolResult(tool,envelope([overOld] as any)).images[0].bytes,MAX_IMAGE_BYTES+1);
  for (const tool of ['visual_capture','browser_screenshot'])
    assert.throws(()=>normalizeToolResult(tool,envelope([overOld] as any)),{code:'OUTPUT_LIMIT'});
  const full=testPngFrame(testPng(MAX_MEDIA_IMAGE_BYTES)), second=testPngFrame(testPng(MAX_MEDIA_TOTAL_BYTES-MAX_MEDIA_IMAGE_BYTES));
  assert.equal(normalizeToolResult('images_read',envelope([full,second] as any)).images.reduce((sum,image)=>sum+image.bytes,0),MAX_MEDIA_TOTAL_BYTES);
  for(const tool of tools) assert.throws(()=>normalizeToolResult(tool,envelope([full,full] as any)),{code:'OUTPUT_LIMIT'});
  const mcp={data:{status:'succeeded',result:{result:{content:[full,full].map(f=>({type:'image',mimeType:'image/png',data:f.image_base64}))}}}};
  assert.throws(()=>normalizeToolResult('mcp_call',mcp),{code:'OUTPUT_LIMIT'});
});
test('media transport gives bounded decoding a sixty-second response window without changing older reads',async t=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'crossnode-media-timeout-'));
  t.after(()=>removeFixture(directory,'crossnode-media-timeout-'));
  const token=path.join(directory,'capability.token');await fs.writeFile(token,'fixture-media-capability-'.repeat(3));
  t.mock.timers.enable({apis:['setTimeout']});
  let entered:()=>void=()=>{}, responseSignal:AbortSignal|undefined;
  t.mock.method(globalThis,'fetch',async(_url:unknown,options?:RequestInit)=>{
    responseSignal=options!.signal!;
    const body=new ReadableStream<Uint8Array>({start(controller){
      responseSignal!.addEventListener('abort',()=>controller.error(responseSignal!.reason),{once:true});
    }});
    entered();
    return new Response(body,{status:200});
  });
  const bridge=new BridgeClient({endpoint:'http://127.0.0.1:12345',token_file:token});
  for(const [tool,args,long] of [
    ['images_read',{paths:['frame.png']},true],
    ['video_frames',{path:'clip.mp4',timestamps_ms:[0]},true],
    ['documents_read',{path:'paper.pdf',mode:'pages',pages:'1'},true],
    ['files_read',{paths:['readme.md']},false],
    ['commands_output',{operation_id:'operation'},false],
    ['artifacts_read',{artifact_id:'artifact',offset:0,limit:100,encoding:'base64'},false],
  ] as const){
    const started=new Promise<void>(resolve=>{entered=resolve;});
    const rejected=assert.rejects(bridge.call(tool,args),{code:'INVALID_RESPONSE'});
    await started;await new Promise(setImmediate);
    t.mock.timers.tick(14999);assert.equal(responseSignal?.aborted,false,tool);
    if(long){t.mock.timers.tick(45000);assert.equal(responseSignal?.aborted,false,tool+' must not stop at 15 seconds');}
    t.mock.timers.tick(1);await rejected;
    assert.equal(responseSignal?.aborted,true,tool+' stops after its idle deadline');
  }
});
test('resident runtime plan mode admits media reads through direct Codex and MCP paths, and still fences inactive turns',async t=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'crossnode-media-gate-'));
  const calls:string[]=[];const server=createServer(async(req,res)=>{
    let body='';for await(const chunk of req)body+=chunk;calls.push(JSON.parse(body).tool);
    res.setHeader('Content-Type','application/json');res.end(JSON.stringify({ok:true,result:envelope()}));
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const token=path.join(directory,'capability.token'),bridgeFile=path.join(directory,'bridge.json'),mcp=path.join(directory,'mcp.json');
  await fs.writeFile(token,'fixture-media-capability-'.repeat(3));
  await fs.writeFile(bridgeFile,JSON.stringify({endpoint:'http://127.0.0.1:'+(server.address() as {port:number}).port,token_file:token}));
  await fs.writeFile(mcp,JSON.stringify({mcpServers:{crossnode:{command:process.execPath,args:['synthetic.mjs'],env:{CROSSNODE_BRIDGE_CONFIG:bridgeFile}}}}));
  const gate=await RuntimeBridgeGate.open(directory,mcp);
  t.after(async()=>{await gate.close();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await removeFixture(directory,'crossnode-media-gate-');});
  const direct=await gate.activate(mcp,new AbortController().signal,{mode:'plan'});
  const transport=new BridgeClient(JSON.parse(await fs.readFile(gate.bridgeConfig,'utf8')));
  const image=await direct.call('images_read',{paths:['frame.png']});
  assert.equal(toolCodexResult('images_read',image).contentItems.length,4);
  const video=await transport.call('video_frames',{path:'clip.mp4',timestamps_ms:[28500,13400,20100]});
  assert.equal(toolMcpResult('video_frames',video).content.length,4);
  assert.deepEqual(calls,['images_read','video_frames']);
  await assert.rejects(direct.call('commands_exec',{}),{code:'SCOPE_DENIED'});
  await gate.deactivate();
  await assert.rejects(direct.call('images_read',{paths:['frame.png']}),{code:'GRANT_REVOKED'});
});
