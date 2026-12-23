import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { importTs, makeTempDir, REPO_ROOT } from "./helpers.mjs";

const { PublicSubscriptionLimits, CodexLimits, parseCodexLimits, codexSpeedExtension, hasFast } =
  await importTs(join(REPO_ROOT,"src/main/codex-subscription.ts"));
const token = account => "test."+Buffer.from(JSON.stringify({
  "https://api.openai.com/auth":{chatgpt_account_id:account}
})).toString("base64url")+".test";
const fixture = {
  plan_type:"plus",rate_limit:{
    primary_window:{used_percent:0,limit_window_seconds:18000,reset_after_seconds:600},
    secondary_window:{used_percent:100,limit_window_seconds:604800,reset_at:1900000000},
    allowed:false
  },credits:{balance:"12.50"},email:"omit@example.com",
  additional_rate_limits:[{limit_name:"Other",rate_limit:{primary_window:{used_percent:8.5}}}]
};

test("Codex usage maps actual windows and rejects missing values without leaking raw fields", () => {
  const result = parseCodexLimits(fixture,1000);
  assert.deepEqual(result.windows.map(w=>[w.group,w.used,w.resetAt]), [
    [undefined,0,601000],[undefined,100,1900000000000],["Other",8.5,undefined]
  ]);
  assert.equal(result.creditBalance,12.5);
  assert.equal(result.limited,true);
  assert.equal(JSON.stringify(result).includes("email"),false);
  assert.throws(()=>parseCodexLimits({rate_limit:{primary_window:{used_percent:null}}},0));
  assert.deepEqual(parseCodexLimits({plan_type:"team",rate_limit:null},0).windows,[]);
});

test("Codex usage deduplicates, respects forced refresh, account switch, logout and stale failures", async () => {
  let account = "account-A", status = 200, hits = 0;
  const runtime = {
    isUsingSubscription: p=>!!account && p==="openai-codex",
    getAuth: async ()=>({auth:{apiKey:token(account)}})
  };
  const api = new CodexLimits(async (url, init) => {
    hits++;
    assert.equal(url,"https://chatgpt.com/backend-api/wham/usage");
    assert.equal(init.headers.Authorization,"Bearer "+token(account));
    assert.equal(init.headers["ChatGPT-Account-Id"],account);
    assert.equal(init.redirect,"error");
    return Response.json(fixture,{status});
  });
  const [first,second] = await Promise.all([api.read(runtime),api.read(runtime)]);
  assert.equal(first.usage.plan,"plus");
  assert.deepEqual(second,first);
  await api.read(runtime);
  assert.equal(hits,1);
  status=429;
  assert.ok((await api.read(runtime,true)).usage);
  account="account-B";
  assert.equal((await api.read(runtime)).usage,undefined);
  status=200;
  await api.read(runtime);
  status=401;
  assert.equal((await api.read(runtime,true)).usage,undefined);
  assert.equal(hits,5);
  const pending=api.read(runtime);
  api.clear();
  assert.deepEqual(await pending,{});
  account="";
  assert.deepEqual(await api.read(runtime),{});
  assert.equal(hits,5);
  assert.match((await api.read({isUsingSubscription:()=>true,getAuth:async()=>{throw Error("secret")}})).error,/重新登录/);
});

test("Fast is confined to supported OAuth models, excludes relays and explicit tiers", () => {
  const model={id:"gpt-6.3-astra",provider:"openai-codex",api:"openai-codex-responses",baseUrl:"https://chatgpt.com/backend-api"};
  let handler, enabled=true;
  codexSpeedExtension(()=>enabled).factory({on:(name,h)=>{if(name==="before_provider_request")handler=h;}});
  const apply=(overrides={},oauth=true,payload={})=>handler({payload:{model:model.id,...payload}},
    {model:{...model,...overrides},modelRegistry:{isUsingOAuth:()=>oauth}});
  assert.equal(apply().service_tier,"priority");
  assert.equal(apply({},false),undefined);
  assert.equal(apply({provider:"openai"}),undefined);
  assert.equal(apply({baseUrl:"https://example.org/backend-api"}),undefined);
  assert.equal(apply({},true,{service_tier:"flex"}),undefined);
  assert.equal(apply({},true,{model:"other"}),undefined);
  assert.equal(hasFast({...model,id:"gpt-5.6-sol"}),false);
  enabled=false;
  assert.equal(apply(),undefined);
});

test("Real Pi OAuth session sends priority only when requested, with an offline transport", async t => {
  const {dir,cleanup}=makeTempDir("codex-subscription");
  t.after(cleanup);
  const originalAgentDir=process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR=dir;
  t.after(()=>{if(originalAgentDir===undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR=originalAgentDir});
  const authPath=join(dir,"auth.json");
  writeFileSync(join(dir,"settings.json"),JSON.stringify({transport:"sse",retry:{enabled:false}}));
  writeFileSync(authPath,JSON.stringify({
    "openai":{type:"oauth",access:"fake-public",refresh:"fake",expires:Date.now()+3600000},
    "openai-codex":{
    type:"oauth",access:token("test-account"),refresh:"test",expires:Date.now()+3600000,accountId:"test-account"
  }}));
  const requests=[];
  const urls=[];
  const orig=globalThis.fetch;
  t.after(()=>{globalThis.fetch=orig});
  globalThis.fetch=async (url,init)=>{
    if(!String(url).endsWith("/responses")) throw Error("offline");
    const raw=typeof init.body==="string" ? init.body : (await import("node:zlib")).zstdDecompressSync(init.body).toString();
    requests.push(JSON.parse(raw));
    urls.push(String(url));
    const response={id:"resp_1",object:"response",status:"completed",output:[],usage:{input_tokens:1,output_tokens:1,total_tokens:2}};
    return new Response("data: "+JSON.stringify({type:"response.completed",response})+"\n\n",{headers:{"content-type":"text/event-stream","x-codex-primary-used-percent":"34","x-codex-primary-window-minutes":"300","x-codex-primary-reset-at":"1900000000"}});
  };
  const pi=await import("@earendil-works/pi-coding-agent");
  const runtime=await pi.ModelRuntime.create({modelsPath:join(dir,"models.json"),authPath,modelsStorePath:join(dir,"models-store.json")});
  const model=runtime.getModel("openai-codex","gpt-6.2-sol");
  assert.ok(hasFast(model));
  const api=new CodexLimits(async()=>Response.json(fixture));
  assert.equal((await api.read(runtime)).usage.plan,"plus");
  let enabled=false;
  const {imageContextExtension,guardRequestSize}=await importTs(join(REPO_ROOT,"packages/pi-hybrid-subagents/extensions/hybrid-subagents/image-context.ts"));
  const publicLimits=new PublicSubscriptionLimits();
  const bus=pi.createEventBus();
  const {SubagentBridge}=await importTs(join(REPO_ROOT,"src/main/subagent-bridge.ts"));
  bus.on("euler:codex-fast", event=>{
    const model=runtime.getModel(event.provider,event.modelId);
    if(enabled && model && hasFast(model) && runtime.isUsingSubscription(event.provider)) event.enable();
  });
  const settingsManager=pi.SettingsManager.inMemory({transport:"sse",retry:{enabled:false},packages:[join(REPO_ROOT,"packages/pi-hybrid-subagents")]});
  const resourceLoader=new pi.DefaultResourceLoader({cwd:dir,agentDir:dir,settingsManager,
    eventBus:bus,noSkills:true,noContextFiles:true,extensionFactories:[codexSpeedExtension(()=>enabled,publicLimits),imageContextExtension(),pi.createToolSearchExtension()]});
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors,[]);
  const {session}=await pi.createAgentSession({cwd:dir,agentDir:dir,modelRuntime:runtime,model,settingsManager,resourceLoader,
    sessionManager:pi.SessionManager.inMemory(dir),sessionStartEvent:{type:"session_start",reason:"startup"}});
  t.after(()=>session.dispose());
  const bytes=[];
  guardRequestSize(session.agent,n=>bytes.push(n));
  await session.bindExtensions({mode:"rpc"});
  for (const fast of [false,true,false]) {
    enabled=fast;
    await session.prompt("offline fixture");
    assert.equal(session.messages.at(-1)?.errorMessage,undefined);
  }
  assert.deepEqual(requests.map(r=>r.service_tier),[undefined,"priority",undefined]);
  assert.equal(publicLimits.read().usage,undefined);
  await session.setModel(runtime.getModel("openai","gpt-6.2-sol"));
  enabled=true;
  const img={type:"image",mimeType:"image/png",data:readFileSync(join(REPO_ROOT,"docs/images/installer-ui.png")).toString("base64")};
  await session.prompt("look",{images:Array(7).fill(img)});
  assert.equal(session.messages.at(-1)?.errorMessage,undefined);
  assert.equal(urls.at(-1),"https://api.openai.com/v1/responses");
  assert.equal(requests.at(-1).service_tier,"priority");
  assert.equal(requests.at(-1).store,false);
  assert.equal(requests.at(-1).stream,true);
  assert.equal(requests.at(-1).max_output_tokens,undefined);
  assert.equal(requests.at(-1).tools?.some(t=>t.type==="tool_search")??false,false);
  assert.equal(JSON.stringify(requests.at(-1)).match(/data:image/g)?.length,1,"identical inputs are projected once");
  assert.equal(session.sessionManager.getBranch().findLast(e=>e.message?.role==="user").message.content.filter(c=>c.type==="image").length,7);
  assert.equal(publicLimits.read().usage?.windows[0]?.used,34);
  enabled=false;
  await session.prompt("continue");
  assert.equal(session.messages.at(-1)?.errorMessage,undefined);
  assert.equal(requests.at(-1).service_tier,undefined);
  assert.ok(!JSON.stringify(requests.at(-1)).includes("data:image"));
  assert.ok(JSON.stringify(requests.at(-1)).includes("Earlier image"));
  assert.equal(bytes.length,5);
  assert.ok(session.sessionManager.getBranch().some(e=>e.message?.content?.some?.(p=>p.type==="image")));
  const bridge=new SubagentBridge(bus,()=>{});
  t.after(()=>bridge.dispose());
  await bridge.checkExpertSupport(5);
  bridge.selectSession(session.sessionManager.getSessionId());
  enabled=true;
  const spawned=await bridge.spawnSubagent({role:"reviewer",name:"offline",cwd:dir,task:"offline transport",
    context:"fresh",silentMailbox:true,worktree:false,sandbox:"read-only",model:"openai/gpt-6.2-sol",
    checkRunBudget:Object.assign(()=>undefined,{policy:5})});
  assert.ok(spawned.ok,spawned.error);
  await bridge.waitForSubagentRunEnd(spawned.record.id,AbortSignal.timeout(12000));
  assert.equal(requests.length,6);
  assert.equal(requests.at(-1).service_tier,"priority");
  assert.equal(urls.at(-1),"https://api.openai.com/v1/responses");
  const gen=publicLimits.generation;
  publicLimits.clear();
  publicLimits.observe(gen,{"x-codex-primary-used-percent":"45"});
  assert.equal(publicLimits.read().usage,undefined);
});
