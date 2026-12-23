import test from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { importTs, makeTempDir, REPO_ROOT } from "./helpers.mjs";

const {imageContextExtension,installImageReadCache}=await importTs(
  join(REPO_ROOT,"packages/pi-hybrid-subagents/extensions/hybrid-subagents/image-context.ts"));

test("Pi tool loop keeps a screenshot, reopens it from the branch and invalidates changed files",async t=>{
  const {dir,cleanup}=makeTempDir("vision-tool-loop");
  t.after(cleanup);
  const original=globalThis.fetch;
  t.after(()=>{globalThis.fetch=original});
  const authPath=join(dir,"auth.json");
  writeFileSync(authPath,JSON.stringify({openai:{type:"api_key",key:"sk-offline-only"}}));
  const file=join(dir,"screen.png");
  copyFileSync(join(REPO_ROOT,"docs/images/installer-ui.png"),file);
  writeFileSync(join(dir,"notes.txt"),"some text");
  const read={name:"read",args:{path:"screen.png"}};
  const notes={name:"read",args:{path:"notes.txt"}};
  const batch=[];
  const requests=[];
  globalThis.fetch=async(url,init)=>{
    if (!String(url).endsWith("/responses")) throw Error("offline only");
    const payload=JSON.parse(init.body);
    requests.push((JSON.stringify(payload.input).match(/data:image/g)??[]).length);
    const next=batch.shift();
    const n=requests.length;
    const output=next?[{type:"function_call",name:next.name,arguments:JSON.stringify(next.args),
      id:"fc_"+n,call_id:"call_"+n,status:"completed"}]:[];
    const response={id:"resp_"+n,object:"response",status:"completed",output,
      usage:{input_tokens:1,output_tokens:1,total_tokens:2}};
    const events=output.flatMap(item=>[
      {type:"response.output_item.added",item:{...item,status:"in_progress",arguments:""},output_index:0},
      {type:"response.output_item.done",item,output_index:0}
    ]);
    events.push({type:"response.completed",response});
    return new Response(events.map(e=>"data: "+JSON.stringify(e)+"\n\n").join(""),
      {headers:{"content-type":"text/event-stream"}});
  };
  const pi=await import("@earendil-works/pi-coding-agent");
  const runtime=await pi.ModelRuntime.create({modelsPath:join(dir,"models.json"),authPath,modelsStorePath:join(dir,"models-store.json")});
  const model=runtime.getModel("openai","gpt-6.2-sol");
  const settingsManager=pi.SettingsManager.inMemory({transport:"sse",retry:{enabled:false}});
  const loader=new pi.DefaultResourceLoader({cwd:dir,agentDir:dir,settingsManager,
    noExtensions:true,noSkills:true,noContextFiles:true,extensionFactories:[imageContextExtension()]});
  await loader.reload();
  const {session}=await pi.createAgentSession({cwd:dir,agentDir:dir,modelRuntime:runtime,model,
    settingsManager,resourceLoader:loader,sessionManager:pi.SessionManager.inMemory(dir),
    sessionStartEvent:{type:"session_start",reason:"startup"}});
  t.after(()=>session.dispose());
  const tool=session.getToolDefinition("read");
  const execute=tool.execute.bind(tool);
  let fileReads=0;
  tool.execute=async (id,input,...rest)=>{
    if(input.path==="screen.png") fileReads++;
    return execute(id,input,...rest);
  };
  installImageReadCache(session);
  await session.bindExtensions({mode:"rpc"});
  async function run(tools,expected){
    requests.length=0;
    batch.push(...tools);
    await session.prompt("offline test");
    assert.equal(session.messages.at(-1).errorMessage,undefined);
    assert.deepEqual(requests,expected);
  }
  await run([read,notes,read,notes,read],[0,1,1,1,1,1]);
  assert.equal(fileReads,1);
  const branch=session.sessionManager.getBranch();
  const originals=branch.filter(e=>e.message?.role==="toolResult"&&e.message.content.some(c=>c.type==="image"));
  assert.equal(originals.length,1);
  const ref=originals[0].id+":1";
  const reopen={name:"read_session_image",args:{ref}};
  await run([reopen,notes,reopen],[0,1,1,1]);
  await run([read,notes],[0,1,1]);
  assert.equal(fileReads,1);
  copyFileSync(join(REPO_ROOT,"docs/images/onboarding-welcome.png"),file);
  await run([read,notes,read],[0,1,1,1]);
  assert.equal(fileReads,2);
  assert.equal(session.messages.filter(m=>m.role==="toolResult"&&m.isError).length,0);
});
