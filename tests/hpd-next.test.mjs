import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { importTs, REPO_ROOT, makeTempDir } from "./helpers.mjs";
const load = name => importTs(join(REPO_ROOT,"src/main/hpd",name+".ts"));
const {validateExpertDag} = await load("dag-validator");
const {verifyExpertTask, scoreReview} = await load("verifier");
const {plan,historical} = JSON.parse(readFileSync(join(REPO_ROOT,"tests/fixtures/hpd-store.json")));
const chain = {paths:["a","b"].map(id=>({id,name:id})),tasks:["a","b","a"].map((pathId,n)=>({id:String(n),pathId,title:"task "+n,deps:n?[String(n-1)]:[]}))};
test("A02 interleaved paths are serial",()=> assert.equal(validateExpertDag(chain,1).hasParallelism,false));
test("B03 exit zero alone cannot satisfy a test contract", async()=>{
 const task = {...plan.tasks[1],testPolicy:{format:"node"}};
 const result = await verifyExpertTask({task,verificationMode:"command_only",runCommand:async()=>({exitCode:0,output:"# tests 0\\n# pass 0\\n# fail 0"})});
 assert.equal(result.pause,true);
});
test("D01/D05 final stage and exact selection are separate from task rows",()=>{
 const source = readFileSync(join(REPO_ROOT,"src/renderer/components/ExpertDagCard.tsx"),"utf8");
 assert.doesNotMatch(source,/row\\(run\\.finalTask\\)/);
 assert.match(source,/executionId|ExpertLocator/);
});

import {replay} from "./hpd-replay.mjs";
const {measureTests,localFile}=await load("test-evidence");
const {observeProgress,parseDecision}=await load("autonomy");
const {failureKind,retryDelay}=await load("checkpoints");
const {groupPaths}=await load("path-policy");
const {developmentStats,roleStats}=await importTs(join(REPO_ROOT,"src/shared/expert-stats.ts"));
for(const fault of [false,true]) test("A03/B01/B02 offline store replay fault="+fault,async t=>{
 const temp=makeTempDir("store-replay");t.after(temp.cleanup);
 const {orch,run,entered,calls,agents}=await replay(temp.dir,fault);
 assert.equal(run.status,"completed",run.lastError);
 assert.equal(entered,3);
 assert.equal(run.paths.length,3);
 assert.equal(agents.size,7);
 for(const role of ["开发","验收"]){
   const stats=roleStats(run,role);
   assert.equal(stats.instances,3);
   assert.equal(stats.possible,3);
   assert.equal(stats.continued,3);
 }
 assert.equal(run.tasks.flatMap(t=>t.acceptanceItems).length,13);
 assert.equal(run.finalTask.checks.length,5);
 assert.equal(run.autonomy.interventions,0);
 assert.equal(run.autonomy.approvals,1);
 assert.equal(run.autonomy.recoveries,fault?3:0);
 assert.equal(run.totalWeightedTokens,calls.length*100);
 assert.equal(run.autonomy.input,run.totalWeightedTokens);
 assert.equal(run.autonomy.cacheWrite,run.totalWeightedTokens/2);
 const stats=developmentStats(run);
 assert.equal(stats.peak,3);assert.ok(stats.overlap>0);
 const ledger=run.tasks.find(t=>t.id==="ledger");
 assert.deepEqual(ledger.commandRecords.map(c=>c.tests.steps[0].executed),fault?[0,0,10]:[10]);
 assert.equal(ledger.rejections,0);
 assert.equal(ledger.reviews.length,1);
 assert.equal(ledger.maxRejections,1);
 assert.equal(calls.filter(c=>c.taskId==="browser-checks"&&!c.review).length,1);
 assert.match(run.finalSummary,/重复记账/);assert.ok(!run.finalSummary.includes(run.runId));
 assert.equal(run.finalTask.reviews[0].snapshot.verdict,"ACCEPT");
 for(const task of run.tasks){
   assert.deepEqual(task.reviews[0].snapshot.checks.map(c=>c.id),task.acceptanceItems.map(i=>i.id));
   assert.equal(task.dispatches.filter(d=>d.role==="验收").length,1);
   for(const id of task.deps)assert.equal(task.inputVersions[id],run.tasks.find(x=>x.id===id).snapshotVersion);
 }
 const d=ledger.dispatches.at(-1);
 assert.ok(orch.readEvidence(d).text.length>8192);
 assert.ok(orch.readEvidence({...d,sessionId:"other"}).error);
 assert.ok(orch.readEvidence({...d,executionId:"old"}).error);
 assert.ok(orch.readEvidence({...d,fileIndex:0}).text.includes("round"));
 writeFileSync(ledger.reviews[0].outputRef,"damaged");assert.match(orch.readEvidence(d).error,/损坏/);
 if(process.env.HPD_REPLAY_OUTPUT)writeFileSync(join(process.env.HPD_REPLAY_OUTPUT,fault?"disconnect.json":"normal.json"),JSON.stringify({stats,approvals:run.autonomy.approvals,interventions:run.autonomy.interventions,recoveries:run.autonomy.recoveries,original:run.strategy.proposed,tasks:[...run.tasks,run.finalTask].map(t=>({task:t.id,path:t.pathId,repairs:t.repairs??0,dispatches:t.dispatches,counts:t.commandRecords?.map(c=>c.tests?.steps)}))},null,2));
});
test("B01 historical 98/99 are rejected, 99 with proof accepted",()=>{
 assert.deepEqual(historical.ledger.map(r=>scoreReview(JSON.stringify({confidence:r.confidence,summary:"review",issues:[],checks:Object.entries(r.checks).map(([id,status])=>({id,status,evidence:"fixture"}))}),plan.tasks[1],80).verdict),["REJECT","REJECT","ACCEPT"]);
});
test("A04/A05 stable grouping, fixed split, invalid references",()=>{
 const dag=structuredClone(chain);dag.tasks.pop();
 const get=()=>{const graph=validateExpertDag(dag,1);groupPaths(graph,{maxConcurrentPaths:2},false);return graph.paths.length};
 assert.equal(get(),1);assert.equal(get(),1);dag.paths[0].separate=true;assert.equal(get(),2);
 dag.paths[0].separate=false;dag.paths[1].tier="light";assert.equal(get(),2);
 delete dag.tasks[0].pathId;assert.equal(validateExpertDag(dag,1).ok,false);
});
test("A06 half-open development spans ignore review",()=>{
 const tasks=["a","b"].map((pathId,n)=>({dispatches:[{pathId,startedAt:n*10,endedAt:n*10+10,role:"开发"},{pathId,startedAt:1,endedAt:20,role:"验收"}]}));
 assert.deepEqual(developmentStats({tasks}),{peak:1,overlap:0});
});
test("B03 TAP Node JSON missing failure and skipped contracts",()=>{
 for(const [output,status] of [["1..0","missing"],["ok 1 # SKIP\n1..1","missing"],["not ok 1 # TODO\n1..1","missing"],["not ok 1\n1..1","failed"],["ok 1\n1..1","valid"],["# tests 2\n# pass 1\n# fail 0","missing"],["0 个","missing"],["ℹ tests 1\nℹ pass 1\nℹ fail 0","valid"]])
   assert.equal(measureTests({format:"tap"},output).status,status,output);
 assert.equal(measureTests({format:"json"},"").status,"missing");
 assert.equal(measureTests({format:"json"},"",'{"tests":2,"pass":2,"fail":0}').status,"valid");
});
test("B07 nested provider status and retry header",()=>{
 for(const code of ["EPIPE","UND_ERR_SOCKET","EAI_AGAIN","bad gateway","too many requests","internal server error"])assert.equal(failureKind({cause:{code}}),"network");
 assert.equal(failureKind({status:429,code:"insufficient_quota"}),"account");
 assert.equal(retryDelay({cause:{headers:{"Retry-After":"7"}}}),7000);
});
test("B09 real paths, CRLF, junction and false quotes",t=>{
 const tmp=makeTempDir("path-check");t.after(tmp.cleanup);
 const root=join(tmp.dir,"root");mkdirSync(root);mkdirSync(join(tmp.dir,"root2"));
 writeFileSync(join(tmp.dir,"root2","x"),"external");
 symlinkSync(join(tmp.dir,"root2"),join(root,"link"),"junction");
 assert.equal(localFile(root,"link/x"),undefined);assert.equal(localFile(root,"../root2/x"),undefined);
 writeFileSync(join(root,"中文 File.ts"),"abc\r\ndef");
 const owner={id:"provider",pathId:"a",status:"completed",maxRejections:1,rejections:0,deps:[]},consumer={id:"consumer",pathId:"b",deps:[]};
 const run={tasks:[owner,consumer],approval:{scope:{provider:["中文 File.ts"]}},workspace:root};
 const d={action:"repair",ownerTaskId:"provider",location:process.platform==="win32"?"中文 FILE.ts:1":"中文 File.ts:1",answer:"核对实现",evidence:"abc\ndef"};
 assert.equal(parseDecision(JSON.stringify(d),run,consumer)?.owner,owner);
 assert.equal(parseDecision(JSON.stringify({...d,evidence:"abcd"}),run,consumer),undefined);
 assert.equal(readFileSync(join(root,"中文 File.ts"),"utf8"),"abc\r\ndef");
});
test("C03/C04 repeat tool guard persists and ignores waits and new results",()=>{
 const run={strategy:{}},task={};
 const observe=(i,name="read",file="a")=>observeProgress(run,task,"开发",name,{file,timestamp:i},10);
 for(let i=0;i<60;i++){assert.equal(observe(i,"wait"),undefined);assert.equal(observe(i,"read",String(i)),undefined);}
 for(let i=1;i<=30;i++){const result=observe(i);assert.equal(!!result,i%10===0);if(result)assert.equal(result.stop,i===30);if(i===13)task.progress=structuredClone(task.progress);}
});

test("A09/A10 same IDs X Y X use complete contracts, route changes create an isolated reviewer",async t=>{
 const temp=makeTempDir("rounds");t.after(temp.cleanup);
 const {ExpertOrchestrator}=await load("orchestrator");
 const {RunBudget}=await load("autonomy");
 const requests=[];
 const respond=async opts=>{
   const id=opts.agentId??"agent-"+requests.length;
   const executionId="execution-"+requests.length;
   (opts.onStarted??opts.onDispatched)?.(id,executionId);
   requests.push({id,prompt:opts.task??opts.message,executionId});
   return {id,executionId,status:"completed",lastSummary:JSON.stringify({summary:"accepted",confidence:90,issues:[],
     checks:[{id:"shared",status:"passed",evidence:"evidence-"+executionId},{id:"irrelevant",status:"passed",evidence:"old"}]}),
     usage:{weightedTokens:requests.length*10}};
 };
 const config={verificationMode:"review_only",reviewThreshold:80,reuseReviewer:true,reviewerRoute:{provider:"offline",modelId:"test"}};
 const run={strategy:{version:5},executionConfig:config,sessionId:"s",runId:"id",status:"running",totalWeightedTokens:0,totalCostUsd:0,
   paths:[{id:"one"}],tasks:["X","Y"].map(id=>({id,title:id,description:"contract-"+id,pathId:"one",ownedPaths:[id],deps:[],acceptanceItems:[
    {id:"shared",required:true,evidence:"proof",description:"contract-"+id}]}))};
 const orch=new ExpertOrchestrator(temp.dir,{spawnWorker:respond,continueWorker:respond,onRunUpdated:()=>{},readReview:r=>r.lastSummary});
 const ctx={activeAgents:new Set(),controller:new AbortController(),budget:new RunBudget(run),liveUsage:new Map(),reviewers:new Map()};
 const [x,y]=run.tasks;
 for(const task of [x,y,x]){
   await orch.review(run,ctx,task,temp.dir,"","");assert.match(requests.at(-1).prompt,new RegExp("任务 "+task.id+"：contract-"+task.id));
   assert.equal(task.checks.length,1);
 }
 assert.equal(new Set(requests.map(r=>r.id)).size,1);
 assert.equal(x.reviews.length,2);assert.equal(y.reviews.length,1);
 assert.equal(x.reviews[0].snapshot.checks[0].evidence,"evidence-execution-0");
 run.paths[0].worktreeBranch="other";
 await orch.review(run,ctx,x,temp.dir,"","");
 assert.notEqual(requests[3].id,requests[0].id);
 config.reuseReviewer=false;
 await orch.review(run,ctx,x,temp.dir,"","");
 assert.notEqual(requests[4].id,requests[3].id);
 config.reuseReviewer=true;
 orch.hooks.getAgent=()=>({contextLimit:100,usage:{lastContextTokens:99}});
 await orch.review(run,ctx,x,temp.dir,"","");
 assert.notEqual(requests[5].id,requests[4].id);
 orch.hooks.getAgent=()=>undefined;
 const other=join(temp.dir,"other");mkdirSync(other);
 await orch.review(run,ctx,x,other,"","");
 assert.notEqual(requests[6].id,requests[5].id);
 config.reviewerRoute.modelId="alternate";
 await orch.review(run,ctx,x,other,"","");
 assert.notEqual(requests[7].id,requests[6].id);
});
test("B03 previous JSON cannot pass an unchanged rerun without a new report",async t=>{
 const temp=makeTempDir("stale");t.after(temp.cleanup);
 const {ExpertOrchestrator}=await load("orchestrator");
 const report=join(temp.dir,"results.json");
 const task={id:"x",deps:[],ownedPaths:["src"],testPolicy:{format:"json",report:"results.json"}};
 const run={sessionId:"s",runId:"id",strategy:{version:5},executionMode:"full",tasks:[task]};
 writeFileSync(report,JSON.stringify({tests:20,pass:20,fail:0}));
 let rewrite=false;
 const orch=new ExpertOrchestrator(temp.dir,{onRunUpdated:()=>{},runCommand:async()=>{
   if(rewrite)writeFileSync(report,JSON.stringify({tests:4,pass:4,fail:0}));
   return {exitCode:0,output:"ok"};
 }});
 const cmd=()=>orch.command(run,task,"mock",temp.dir,new AbortController().signal);
 assert.equal((await cmd()).tests.status,"missing");
 await new Promise(r=>setTimeout(r,20));rewrite=true;
 assert.equal((await cmd()).tests.steps[0].executed,4);
});

test("A05 invalid ownership, bad fork and renamed graph preserve graph semantics",()=>{
 for(const patch of [
   g=>g.tasks.push(structuredClone(g.tasks[0])),
   g=>g.paths[0].forkFromTaskId="missing",
   g=>g.paths.push(structuredClone(g.paths[0])),
   g=>g.tasks[0].ownedPaths=["../bad"]
 ]){const g=structuredClone(plan);patch(g);assert.equal(validateExpertDag(g,1).ok,false);}
 const graph=structuredClone(plan);
 for(const p of graph.paths){p.id="renamed-"+p.id;if(p.forkFromTaskId)p.forkFromTaskId="renamed-"+p.forkFromTaskId;}
 for(const t of graph.tasks){
   t.id="renamed-"+t.id;t.pathId="renamed-"+t.pathId;t.deps=t.deps.map(id=>"renamed-"+id);
   for(const i of t.acceptanceItems)i.evidenceTaskId="renamed-"+i.evidenceTaskId;
 }
 graph.paths.reverse();
 const result=validateExpertDag(graph,1);
 const stats=groupPaths(result,{maxConcurrentPaths:3},false);
 assert.equal(result.paths.length,3);assert.equal(stats.scheduledPeak,3);
});
test("A06 actual scheduling at limits 1,2,3 serializes wildcard, parent and empty scopes",async t=>{
 const {ExpertOrchestrator}=await load("orchestrator");
 const {DEFAULT_EXPERT_MODE_CONFIG}=await importTs(join(REPO_ROOT,"src/main/settings-store.ts"));
 for(const [maxConcurrentPaths,scopes,expected] of [
   [1,[["a"],["b"],["c"]],1],[2,[["a"],["b"],["c"]],2],[3,[["a"],["b"],["c"]],3],
   [3,[[],["b"]],1],[3,[["a/**"],["b"]],1],[3,[["src\\"],["src/test"]],1],[3,[["src"],["src-other"]],2],
 ]){
   const tmp=makeTempDir("cap");t.after(tmp.cleanup);
   const cwd=join(tmp.dir,"workspace");mkdirSync(cwd);
   const done=Promise.withResolvers();let peak=0,active=0;
   const orch=new ExpertOrchestrator(tmp.dir,{getConfig:()=>({...DEFAULT_EXPERT_MODE_CONFIG,maxConcurrentPaths,verificationMode:"command_only"}),
     getWorkspaceCwd:()=>cwd,getWorktreesBaseDir:()=>join(tmp.dir,"trees"),getActiveSessionModel:()=>null,
     runCommand:async()=>({exitCode:0,output:"ok"}),spawnWorker:async opts=>{
       const id=opts.name;opts.onStarted(id);peak=Math.max(peak,++active);await new Promise(r=>setTimeout(r,15));active--;
       return {id,status:"completed",lastSummary:"done",usage:{weightedTokens:1}};
     },onRunUpdated(){},onRunFinished:done.resolve});
   const tasks=scopes.map((ownedPaths,n)=>({id:"t"+n,pathId:"p"+n,ownedPaths,title:"t"+n,acceptanceCommand:"mock"}));
   const made=orch.createPendingPlan({title:"cap",summary:"test",sessionId:"s",executionMode:"full",markdown:"# cap",
     dag:{tasks,paths:tasks.map(t=>({id:t.pathId,name:t.pathId}))}});
   assert.equal(made.run.strategy.scheduledPeak,expected);
   await orch.executeRun(made.run.runId);
   const run=await done.promise;
   assert.equal(run.status,"completed",run.lastError);assert.equal(peak,expected);
 }
});
test("C05 ledger separates unknown, delayed cumulative totals and unpriced cache writes",async()=>{
 const {ExpertOrchestrator}=await load("orchestrator");
 const {limitReason}=await load("autonomy");
 const orch=new ExpertOrchestrator(".",{});
 const run={totalWeightedTokens:0,totalCostUsd:0,autonomy:{tokenLimit:100},strategy:{version:5}};
 for(const n of [10,10,7,20])orch.accumulateUsage(run,{id:"a",usage:{weightedTokens:n,cacheWriteTokens:n}});
 assert.equal(run.totalWeightedTokens,20);
 assert.equal(run.autonomy.cacheRead+run.autonomy.input,0);
 assert.equal(run.autonomy.cacheWrite,20);
 assert.equal(run.usageByAgent.a.costSource,"unknown");
 orch.accumulateUsage(run,{id:"b",usage:{}});
 assert.match(limitReason(run),/无法确认/);
});

test("A08 dependency board stays at the accepted version after a later trunk write",async t=>{
 const tmp=makeTempDir("board");t.after(tmp.cleanup);
 const {orch,run}=await replay(tmp.dir);
 const base=run.tasks.find(x=>x.id==="base"),consumer=run.tasks.find(x=>x.id==="browser-checks");
 const prior=orch.boardContext(run,consumer,run.workspace);
 assert.ok(prior.includes(base.snapshotVersion));
 writeFileSync(join(run.workspace,"package.json"),'{"scripts":{"later-private-script":"mock"}}');
 const delayed=orch.boardContext(run,consumer,run.workspace);
 assert.equal(prior,delayed);
 assert.ok(!delayed.includes("later-private-script"));
 base.snapshotVersion="reopened";
 assert.throws(()=>orch.boardContext(run,consumer,run.workspace),/快照版本失效/);
 const api=run.tasks.find(x=>x.id==="api");
 assert.doesNotThrow(()=>orch.boardContext(run,api,run.workspace));
});
test("C01/C02 policy reaches the extension guard, ordinary soft advice survives and scope rotates",async t=>{
 const {ExpertOrchestrator}=await load("orchestrator");
 const tmp=makeTempDir("scope");t.after(tmp.cleanup);
 const {createChildGuardExtension}=await importTs(join(REPO_ROOT,"packages/pi-hybrid-subagents/extensions/hybrid-subagents/policy.ts"));
 const {buildTransientBudgetNudge}=await importTs(join(REPO_ROOT,"packages/pi-hybrid-subagents/extensions/hybrid-subagents/budget.ts"));
 const orch=new ExpertOrchestrator(tmp.dir,{});
 const run={strategy:{version:5},status:"running"},task={ownedPaths:["first/"]};
 const makeGuard=role=>orch.dispatch.run({run,task,role},()=>orch.budgetCheck(()=>undefined));
 let guard=makeGuard("开发");
 const handlers={};
 createChildGuardExtension({agentId:"mock",workspaceRoot:tmp.dir,sandbox:"workspace-write",onBudgetCheck:()=>({exceeded:false}),
   writeScope:()=>guard.scope,getRunBudgetNudge:()=>guard.policy===5?guard.guidance():buildTransientBudgetNudge(900,1000,true)}).factory({
   registerTool(){},on(name,fn){handlers[name]=fn}
 });
 const input={messages:[{role:"user",content:"goal"}]};
 const write=path=>handlers.tool_call({toolName:"write",input:{path}});
 assert.equal(write("first/a"),undefined);assert.ok(write("other/a").block);
 task.ownedPaths=["second/"];guard=makeGuard("开发");
 assert.ok(write("first/a").block);assert.equal(write("second/a"),undefined);
 for(const role of ["开发","验收","总验收","最终修复"]){guard=makeGuard(role);assert.equal(handlers.context(input),undefined);}
 guard={};assert.match(handlers.context(input).messages[0].content,/budget_status/);
});

test("C01 application stop settles delayed usage once and releases all reservations",async t=>{
 const tmp=makeTempDir("stop-meter");t.after(tmp.cleanup);
 const {ExpertOrchestrator}=await load("orchestrator");
 const {DEFAULT_EXPERT_MODE_CONFIG}=await importTs(join(REPO_ROOT,"src/main/settings-store.ts"));
 const ready=Promise.withResolvers();
 let ended=false;
 const orch=new ExpertOrchestrator(tmp.dir,{
   getConfig:()=>DEFAULT_EXPERT_MODE_CONFIG,getActiveSessionModel:()=>null,getWorkspaceCwd:()=>tmp.dir,
   getWorktreesBaseDir:()=>join(tmp.dir,"trees"),onRunUpdated(){},
   getAgent:()=>({id:"w",executionId:"ex",usage:{weightedTokens:ended?70:10}}),
   stopWorker:async()=>{ended=true},
   spawnWorker:async opts=>{
     opts.onStarted("w","ex");ready.resolve();
     await new Promise(resolve=>opts.signal.addEventListener("abort",resolve,{once:true}));
     throw Error("abort");
   }
 });
 const plan=orch.createPendingPlan({sessionId:"s",title:"x",summary:"x",markdown:"x",executionMode:"full",dag:{tasks:[{id:"step",title:"test"}]}});
 await orch.executeRun(plan.run.runId);await ready.promise;
 orch.usageEvent("w",{weightedTokens:10});
 await orch.cancelRun(plan.run.runId);
 orch.usageEvent("w",{weightedTokens:70});
 const run=orch.getRun(plan.run.runId);
 assert.equal(run.totalWeightedTokens,70);assert.equal(run.autonomy.reserved,0);
});

test("B03 Node positive summaries cannot override contradictory TAP details",()=>{
 const cases = [
   ["1..0",2],
   ["not ok 1 - broken\n1..1",3],
   ["ok 1 - ignored # SKIP\n1..1",2],
   ["not ok 1 - pending # TODO\n1..1",2],
   ["ok 1 - single\n1..1",3],
   ["    not ok 1 - broken\n    1..1\nok 1 - parent\n1..1",2],
 ];
 const statuses=cases.map(([details,total])=>measureTests({format:"node"},
   "TAP version 13\n"+details+"\n# tests "+total+"\n# pass "+total+"\n# fail 0").status);
 assert.deepEqual(statuses,cases.map(()=>"missing"));
});

test("B03 Node real nested TAP counts child tests and excludes suite containers",()=>{
 const env={...process.env};
 delete env.NODE_TEST_CONTEXT;
 const output=execFileSync(process.execPath,["--test-reporter=tap","-e",[
   "const {test,describe,it}=require('node:test');",
   "test('parent',async t=>{await t.test('child',()=>{});await t.test('skipped',{skip:true},()=>{});});",
   "describe('suite',()=>it('inner',()=>{}));",
 ].join("\n")],{encoding:"utf8",windowsHide:true,env});
 assert.match(output,/^1\.\.2$/m);
 const result=measureTests({format:"node"},output);
 assert.equal(result.status,"valid",output);
 assert.deepEqual(result.steps,[{total:4,executed:3,passed:3,failed:0,skipped:1,todo:0}]);
});
