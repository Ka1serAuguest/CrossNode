// Remote Node 18 compatible. Project operations use MCP rather than a project mount.
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { sessionTimeoutSchema, startSessionDeadline } from './session-time-limit.ts';
import { z } from 'zod';
import { runtimeSettingsSchema, nodeChildEnvironment } from './runtime-settings.ts';
import { nativeAgentEnvironment } from './native-config.ts';
import { sanitizeToolEvent } from '../../mcp-bridge/src/content.ts';
import { nativeImageInputsSchema } from './image-input.ts';
import { dashboardUpdateSchema } from '../../contracts/src/dashboard.ts';
import { createClaudeRuntime, type ClaudeRuntime } from './claude-runtime.ts';
import { nativeControlsSchema } from './native-controls.ts';
import { nativeApprovalBroker } from './native-approval.ts';
import { nativeUserInputBroker } from './native-user-input.ts';
import { nativeElicitationBroker } from './native-elicitation.ts';
import { nativeUserDialogBroker } from './native-user-dialog.ts';
import { RuntimeBridgeGate } from './runtime-bridge-gate.ts';
const input = z
  .object({
    provider: z.literal('claude'),
    executable: z.string().min(1),
    executable_args: z.array(z.string()).max(10).default([]),
    mcp_config: z.string().min(1),
    prompt: z.string().min(1).max(100000),
    model: z.string().max(200).optional(),
    resume: z.string().max(100).optional(),
    monitor_stdin: z.boolean(),
    timeout_ms: sessionTimeoutSchema,
    runtime: runtimeSettingsSchema.optional(),
    images: nativeImageInputsSchema.optional(),
    native_controls: nativeControlsSchema.optional(),
    native_cwd: z.string().min(1).optional(),
    execution_node: z.string().min(1).optional(),
    mode: z.enum(['default','plan']).optional(),
    native_goal: z.string().trim().min(1).max(4000).optional(),
  })
  .strict()
  .parse(JSON.parse(await fs.readFile(process.argv[2], 'utf8')));

{
  // Both permission surfaces share the streaming protocol and lifecycle.
  // Absence of native_controls still selects the restricted Claude tool set.
  // Use the same control protocol as resident sessions so one-shot sessions can
  // surface native approvals instead of silently denying them in print mode.
  const abort = new AbortController();
  let runtime: ClaudeRuntime | undefined, gate: RuntimeBridgeGate | undefined;
  let stopReason: 'timeout'|'cancelled'|null = null;
  let dialogCancelled=false, inputAnchor:{message_id?:string;native_session_id?:string}|undefined,
    dialogReceipt:{native_input_id?:string;native_session_id?:string}|undefined;
  const emit = (value: unknown) => {
    const event=value as {method?:string;params?:Record<string,any>};
    if(event.method==='crossnode/promptAnchor')inputAnchor=event.params;
    if(event.method==='crossnode/nativeDialogSettled'&&['edit_prompt','cancelled'].includes(event.params?.decision))dialogReceipt=event.params;
    return process.stdout.write(JSON.stringify(sanitizeToolEvent(value)) + '\n');
  };
  const cancel = () => { stopReason ??= 'cancelled'; abort.abort(); };
  const signals = ['SIGTERM','SIGHUP','SIGINT'] as const;
  process.stdout.on('error',cancel);
  for(const signal of signals) process.on(signal,cancel);
  if(input.monitor_stdin){
    process.stdin.resume();process.stdin.once('data',cancel);process.stdin.once('end',cancel);
  }
  const disposeDeadline = startSessionDeadline(input.timeout_ms,()=>{
    stopReason='timeout';abort.abort();emit({type:'crossnode.error',code:'SESSION_TIMEOUT'});
  });
  let exitCode=1;
  try {
    abort.signal.throwIfAborted();
    const bridge = input.native_controls ? await (async()=>{
      gate=await RuntimeBridgeGate.open(path.dirname(input.mcp_config),input.mcp_config);
      return gate.activate(input.mcp_config,abort.signal,{
        mode:input.mode==='plan'||input.native_controls?.permission_mode==='plan'?'plan':'default',
        onImageTransfer:activity=>emit({method:'crossnode/imageTransferProgress',params:activity}),
      });
    })():undefined;
    runtime=await createClaudeRuntime({
      executable:input.executable,executableArgs:input.executable_args,
      cwd:input.native_controls?(input.native_cwd??path.dirname(input.mcp_config)):path.dirname(input.mcp_config),imageOutputDir:path.dirname(input.mcp_config),mcpConfig:gate?.mcpConfig??input.mcp_config,
      model:input.model,resume:input.resume,reasoningEffort:input.runtime?.reasoning_effort,
      autoCompact:input.runtime?.auto_compact,
      webSearch:input.runtime?.web_search==='disabled'?'disabled':'live',
      env:input.runtime?await nativeAgentEnvironment('claude',input.runtime):nodeChildEnvironment(),
      nativeControls:input.native_controls,signal:abort.signal,
      nativeUserDialogSupported: !!bridge && input.native_controls?.permission_mode !== 'crossnode_read_only',
      progress:phase=>emit({method:'crossnode/runtimeProgress',params:{phase}}),
      stderr:chunk=>process.stderr.write(chunk),
      dashboard:update=>{const parsed=dashboardUpdateSchema.safeParse(update);if(parsed.success)emit({method:'crossnode/dashboard',params:parsed.data});},
    });
    const result=await runtime.prompt({prompt:input.prompt,mode:input.mode,images:input.images,
      nativeControls:input.native_controls,nativeGoal:input.native_goal,
      nativeApproval:bridge?nativeApprovalBroker(bridge,'claude',input.execution_node??'local',abort.signal):undefined,
      nativeUserInput:bridge?nativeUserInputBroker(bridge,'claude',input.execution_node??'local',abort.signal):undefined,
      nativeElicitation:bridge?nativeElicitationBroker(bridge,input.execution_node??'local',abort.signal):undefined,
      nativeUserDialog:bridge?nativeUserDialogBroker(bridge,input.execution_node??'local',abort.signal):undefined,
      signal:abort.signal,emit,
    });
    exitCode=result.status==='completed'?0:1;
    if(result.status==='cancelled'&&inputAnchor?.message_id&&dialogReceipt?.native_input_id===inputAnchor.message_id&&
        dialogReceipt.native_session_id===inputAnchor.native_session_id&&result.sessionId===inputAnchor.native_session_id){
      dialogCancelled=true;stopReason='cancelled';
    }
  } catch(error) {
    if(!abort.signal.aborted)emit({type:'crossnode.error',code:(error as {code?:string}).code??'AGENT_UNAVAILABLE'});
  } finally {
    disposeDeadline();
    await runtime?.close();
    await gate?.close();
    for(const signal of signals)process.off(signal,cancel);
    process.stdin.off('data',cancel);process.stdin.off('end',cancel);process.stdin.pause();
    emit({type:'crossnode.exit',exit_code:exitCode,signal:null,cancelled:stopReason==='cancelled',stop_reason:stopReason,
      ...(dialogCancelled?{native_dialog_confirmed:true}:{})});
    // Keep the error listener through the final write: pipe errors can arrive
    // asynchronously after the owner has closed its reader.
    process.exitCode=exitCode;
  }
}
