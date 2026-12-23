import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { appendFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { importTs, makeTempDir, REPO_ROOT } from "./helpers.mjs";
const {branchImages,projectImages,imageContextExtension,guardRequestSize,MAX_REQUEST_BYTES} = await importTs(join(REPO_ROOT,
  "packages/pi-hybrid-subagents/extensions/hybrid-subagents/image-context.ts"));
const {parseCodexSession} = await importTs(join(REPO_ROOT,"src/main/migration/parsers.ts"));
const {runChunkedRollingCompaction,createSafeCompactionExtension} = await importTs(join(REPO_ROOT,"src/main/safe-compaction.ts"));
const {SettingsStore} = await importTs(join(REPO_ROOT,"src/main/settings-store.ts"));
const text = text=>({type:"text", text});
const image = data=>({type:"image",data,mimeType:"image/png"});
const user = (...parts)=>({role:"user",content:parts,timestamp:2});
const assistant = {role:"assistant",content:[text("Noted.")],model:"gpt-6.2-astra",api:"openai-responses",provider:"openai",
  timestamp:3,stopReason:"stop",usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{}}};
const entries = messages=>messages.map((message,i)=>({type:"message",id:"e"+i,message}));
const count = messages=>messages.flatMap(m=>m.content).filter(p=>p?.type==="image").length;

test("7 screenshots are sent once, even before token compaction, and remain locally readable",async t=>{
  const pi=path=>import(pathToFileURL(join(REPO_ROOT,"node_modules/@earendil-works/pi-ai/dist",path)).href);
  const {OPENAI_MODELS}=await pi("providers/openai.models.js");
  const {stream}=await pi("api/openai-responses.js");
  const {createInitialSystemMessage}=await pi("utils/transcript.js");
  const setup=createInitialSystemMessage("Test",["inspect_file","tool_search"].map(name=>({
    name,description:"search",parameters:{type:"object",properties:{}}
  })));
  const first=user(text("check"),...Array.from({length:7},(_,i)=>image(Buffer.alloc(1540400,i+1).toString("base64"))));
  const follow=[first,assistant,user(text("continue"))];
  const branch=entries(follow);
  const measure=async messages=>{
    let size, calls=0;
    const request=stream(OPENAI_MODELS["gpt-6.2-astra"],{messages:[setup,...messages]},{
      apiKey:"offline-only",fetch:async()=>{calls++;throw Error("offline")},maxRetries:0,
      onPayload:body=>{size=Buffer.byteLength(JSON.stringify(body));throw Error("offline probe")}
    });
    await request.result();
    assert.equal(calls,0);
    return size;
  };
  const before=await measure(follow);
  const projected=projectImages(follow,branch);
  const after=await measure(projected);
  assert.equal(count(projected),0);
  assert.equal(count(projectImages([first],branch)),7);
  assert.equal(count(follow),7);
  assert.ok(before>14000000 && after<3000);
  assert.match(projected[0].content[1].text,/e0:1/);
  assert.equal(count(projectImages(follow,branch,["e0:1"])),1);
  assert.equal(count(projectImages(follow.slice(-1),branch,["e0:3"])),1);
  t.diagnostic("OpenAI Responses JSON bytes (local): "+before+" -> "+after);
});

test("No image loss on abort, error, tool output, or absent original. Reopen is branch-scoped",async()=>{
  const screenshot=user(text("view"),image("YQ=="));
  const next=user(text("continue"));
  const original=entries([screenshot,assistant,next]);
  for (const stopReason of ["error","aborted"]) {
    assert.equal(count(projectImages([screenshot,{...assistant,stopReason},next],original)),1);
  }
  assert.equal(count(projectImages([screenshot,assistant,next],[])),1);
  const tool={role:"toolResult",timestamp:5,toolName:"read",toolCallId:"abc",content:[text("foo"),image("Yg==")]};
  const history=[screenshot,{...assistant,stopReason:"toolUse"},tool];
  assert.equal(count(projectImages(history,entries(history))),2);
  const complete=[...history,assistant,next];
  const result=projectImages(complete,entries(complete));
  assert.equal(result[2].toolCallId,"abc");
  assert.equal(count(result),0);
  let handler;
  imageContextExtension().factory({on(){},registerTool(tool){handler=tool.execute}});
  const load=ref=>handler("test",{ref},null,null,{model:{input:["image"]},sessionManager:{getBranch:()=>original}});
  const opened = await load("e0:1");
  assert.equal(opened.details.eulerImageRef,"e0:1");
  const restored = [...original.map(e=>e.message), {...tool,...opened,toolName:"read_session_image"}];
  assert.equal(projectImages(restored,entries(restored)).at(-1).content.at(-1).data,"YQ==");
  await assert.rejects(load("e2:1"),/当前会话分支/);
});

const use={...assistant,stopReason:"toolUse"};
const output=(callId,parts,extra={})=>({role:"toolResult",toolName:"read",toolCallId:callId,
  content:parts,timestamp:7,isError:false,...extra});
const pixels=messages=>messages.flatMap(m=>m.content).filter(p=>p?.type==="image").map(p=>p.data);

test("A legacy chain of five image reopens remains a single original across tools, steering and retries",async()=>{
  const raw=[user(image("YQ==")),use,output("skill",[text("skill")])];
  for(let i=0;i<5;i++){
    const before=projectImages(raw,entries(raw));
    assert.deepEqual(pixels(before),["YQ=="]);
    const prior="e"+(i===0?0:raw.length-3)+":1";
    raw.push(use,output("open-"+i,[text("Reference "+prior),image("YQ==")],
      {toolName:"read_session_image",details:{ref:prior}}),use,output("work-"+i,[text("work")]));
  }
  raw.push({...assistant,stopReason:"error"},user(text("keep working")),use);
  const branch=entries(raw), index=branchImages(branch);
  assert.equal(index.byRef.size,6);
  for(const id of index.byRef.keys()) assert.equal(index.canonical(id),"e0:1");
  const projected=projectImages(raw,branch);
  assert.deepEqual(pixels(projected),["YQ=="]);
  assert.equal(count(raw),6);
  assert.equal(projected.filter(m=>m.role==="toolResult").length,11);
  let handler;
  imageContextExtension().factory({on(){},registerTool(tool){handler=tool.execute}});
  const newest=Array.from(index.byRef.keys()).at(-1);
  const reopened=await handler("call",{ref:newest},null,null,{model:{input:["image"]},sessionManager:{getBranch:()=>branch}});
  assert.equal(reopened.details.eulerImageRef,"e0:1");
  assert.equal(count([reopened]),0);
  const complete=[...raw,assistant,user(text("new task"))];
  assert.equal(count(projectImages(complete,entries(complete))),0);
  assert.deepEqual(pixels(projectImages(complete,entries(complete),[newest,"e0:1"])),["YQ=="]);
});

test("Eight identical screenshot reads share one attachment, changed content remains distinct",()=>{
  const raw=[user(text("test layout"))];
  for(let n=0;n<8;n++){
    raw.push(use,output("mobile-"+n,[image("YQ==")]));
    assert.deepEqual(pixels(projectImages(raw,entries(raw))),["YQ=="]);
  }
  raw.push(use,output("mobile-v2",[image("Yg==")]));
  const projected=projectImages(raw,entries(raw));
  assert.deepEqual(pixels(projected),["YQ==","Yg=="]);
  assert.deepEqual(projected.map(m=>m.toolCallId),raw.map(m=>m.toolCallId));
});

test("Compaction and a small budget keep pins and the freshest available reference on the same branch",()=>{
  const summary={role:"compactionSummary",summary:"working",timestamp:20};
  const raw=[user(image("YQ==")),use,output("file1",[image("Yg==")]),use,output("file2",[image("Yw==")])];
  const branch=entries(raw);
  assert.deepEqual(pixels(projectImages(raw,branch,[],8)),["Yg==","Yw=="]);
  assert.deepEqual(pixels(projectImages(raw,branch,["e0:1"],8)),["YQ==","Yw=="]);
  assert.deepEqual(pixels(projectImages([summary,use,raw.at(-1)],branch,["e0:1"],8)).sort(),["YQ==","Yw=="].sort());
  const restore=output("reload",[text("ref")],{toolName:"read_session_image",details:{eulerImageRef:"e2:1"}});
  raw.push(use,restore);
  assert.deepEqual(pixels(projectImages(raw,entries(raw),["e0:1"],8)),["YQ==","Yg=="]);
  raw.push(assistant,user(text("other")));
  assert.equal(count(projectImages([summary,raw.at(-1)],entries(raw))),0);
  assert.deepEqual(pixels(projectImages([summary,raw.at(-1)],entries(raw),["e0:1"])),["YQ=="]);
  assert.equal(count(projectImages([user(text("fresh")),restore],entries([restore]))),0);
});

test("Serialized payload guard respects upstream transforms and stops oversized requests before sending",async()=>{
  const agent={onPayload:async p=>({...p,extra:"中"})};
  let observed=0;
  guardRequestSize(agent,bytes=>{observed=bytes});
  assert.deepEqual(await agent.onPayload({}),{extra:"中"});
  assert.equal(observed,Buffer.byteLength(JSON.stringify({extra:"中"})));
  await assert.rejects(agent.onPayload({text:"x".repeat(MAX_REQUEST_BYTES)}),/32 MiB/);
});

test("Summaries split size errors only. No Pi fallback after terminal service failure",async()=>{
  const preparation={firstKeptEntryId:"e2",messagesToSummarize:Array.from({length:16},()=>user(text("long example ".repeat(430)))),
    isSplitTurn:false,turnPrefixMessages:[],tokensBefore:10000};
  for (const reason of ["401 unauthorized","403 forbidden","429 rate limited","502 upstream down","AbortError","network timeout","400 bad field","quota exceeded"]) {
    let attempts=0;
    const invokeSummaryLlm=async()=>{attempts++;return {text:"",stopReason:"error",errorMessage:reason}};
    await assert.rejects(runChunkedRollingCompaction({preparation,branchEntries:[],modelContextWindow:272000,invokeSummaryLlm}));
    assert.equal(attempts,1,reason);
    let hook;
    createSafeCompactionExtension({getSessionRuntime:()=>({model:{contextWindow:272000},invokeSummaryLlm})})({on:(_event,fn)=>{hook=fn}});
    assert.deepEqual(await hook({preparation,branchEntries:[]}),{cancel:true});
    assert.equal(attempts,2);
  }
  let attempts=0;
  const result=await runChunkedRollingCompaction({preparation,branchEntries:[],modelContextWindow:272000,
    invokeSummaryLlm:async()=>++attempts===1?{text:"",stopReason:"error",errorMessage:"413 Request too large"}:{text:"summary",stopReason:"stop"}});
  assert.equal(attempts,3);
  assert.equal(result.summary,"summary");
});

test("Codex import streams >48 MiB of image records including split Unicode and a final unterminated line",t=>{
  const {dir,cleanup}=makeTempDir("large-jsonl");
  t.after(cleanup);
  const filename=join(dir,"rollout.jsonl");
  const msg=(role,content)=>JSON.stringify({type:"response_item",payload:{type:"message",role,content}});
  writeFileSync(filename,"\ufeff"+JSON.stringify({type:"session_meta",payload:{id:"large"}})+"\r\n"+msg("user","对照截图")+"\r\n");
  const part=msg("user",[{type:"input_image",image_url:"data:image/png;base64,"+"x".repeat(1024*1024)}])+"\r\n";
  for(let i=0;i<49;i++)appendFileSync(filename,part);
  appendFileSync(filename,"broken line\n"+msg("assistant","从头到尾✅"));
  const result=parseCodexSession(filename);
  assert.equal(result.sourceId,"large");
  assert.equal(result.messages[0].text,"对照截图");
  assert.equal(result.messages.at(-1).text,"从头到尾✅");
  assert.match(result.messages[1].text,/含 1 张图片/);
  assert.ok(JSON.stringify(result.messages).length<20000);
});

test("Image pins and optional Fast preferences persist and clear independently",t=>{
  const {dir,cleanup}=makeTempDir("image-pins");
  t.after(cleanup);
  const store=new SettingsStore(dir,dir,dir,dir);
  assert.equal(store.codexFast,false);
  store.setCodexFast(true);
  store.saveImagePins("session",["e1:1"]);
  const opened=new SettingsStore(dir,dir,dir,dir);
  assert.equal(opened.codexFast,true);
  assert.deepEqual(opened.imagePins("other"),[]);
  assert.deepEqual(opened.imagePins("session"),["e1:1"]);
  opened.removeSessionMetadata("session");
  assert.deepEqual(opened.imagePins("session"),[]);
});
