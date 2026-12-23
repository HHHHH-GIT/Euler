import { readFileSync,writeFileSync,mkdirSync } from "node:fs";
import {join,dirname} from "node:path";
import {importTs,REPO_ROOT} from "./helpers.mjs";
import {randomUUID} from "node:crypto";

export async function replay(dir,fault=false) {
 const {ExpertOrchestrator}=await importTs(join(REPO_ROOT,"src/main/hpd/orchestrator.ts"));
 const {DEFAULT_EXPERT_MODE_CONFIG}=await importTs(join(REPO_ROOT,"src/main/settings-store.ts"));
 const {plan}=JSON.parse(readFileSync(join(REPO_ROOT,"tests/fixtures/hpd-store.json")));
 // Keep the original six-node input. The ledger contract explicitly requires test assertions.
 const cwd=join(dir,"workspace");
 mkdirSync(cwd,{recursive:true});
 const done=Promise.withResolvers(),barrier=Promise.withResolvers();
 const agents=new Map(),calls=[],commands=[];
 let entered=0,attempt=0;
 const model=async opts=>{
   const id=opts.agentId??randomUUID(),executionId=randomUUID();
   const prompt=opts.task??opts.message;
   const agent=agents.get(id)??{role:opts.role,tokens:0};
   agents.set(id,agent);
   (opts.onStarted??opts.onDispatched)?.(id,executionId);
   const review=agent.role==="reviewer";
   const task=plan.tasks.find(t=>prompt.includes(review?"任务 "+t.title+"：":"你负责 "+t.id+"，"));
   const taskId=task?.id??"@final";
   calls.push({id,executionId,taskId,review,prompt});
   const usage={weightedTokens:agent.tokens+=100,inputTokens:agent.tokens,cacheReadTokens:agent.tokens*2,cacheWriteTokens:agent.tokens/2};
   if(review){
     const checks=(task?.acceptanceItems??plan.finalItems).map(i=>({id:i.id,status:"passed",evidence:task?.id==="ledger"?"server\\core\\中文 样例.ts:2-3":"已核对本轮记录"}));
     const lastSummary=JSON.stringify({confidence:task?99:95,summary:"必要检查均已核实",checks,issues:task?[]:[{id:"risk",severity:"minor",description:"销售响应丢失后刷新再录可能重复记账，先查流水。",evidence:"刷新后无法沿用原请求标识"}],padding:"x".repeat(10115)});
     return {id,executionId,usage,status:"completed",lastSummary};
   }
   if(task?.deps.length===1&&task.deps[0]==="base"&&(!fault||task.id!=="ledger"||!attempt)){
     if(++entered===3) barrier.resolve();
     await Promise.race([barrier.promise,new Promise((_,reject)=>setTimeout(()=>reject(Error("barrier failed")),3000).unref())]);
     await new Promise(r=>setTimeout(r,30));
   }
   if(taskId==="base")writeFileSync(join(cwd,"package.json"),JSON.stringify({scripts:Object.fromEntries(plan.tasks.map(t=>[t.acceptanceCommand.split(" ")[2],"mock"]))}));
   if(taskId==="ledger") {
     const file=join(cwd,++attempt===2?"tests/core/fixture.ts":"server/core/main.ts");
     mkdirSync(dirname(file),{recursive:true});writeFileSync(file,"export const round="+attempt);
     writeFileSync(join(cwd,"server/core/中文 样例.ts"),"// 行号测试\nexport const named=true;\n// 证据预览");
   }
   if(taskId==="browser-checks"){mkdirSync(join(cwd,"scripts/browser"),{recursive:true});writeFileSync(join(cwd,"scripts/browser/check.ts"),"export const ready=true");}
   if(fault && (taskId==="ledger"&&attempt<3 || taskId==="browser-checks")) return {id,executionId,status:"failed",lastError:"ECONNRESET",usage};
   return {id,executionId,usage,status:"completed",lastSummary:"完成 "+taskId};
 };
 const route={provider:"mock",modelId:"local",thinkingLevel:"high"};
 const orch=new ExpertOrchestrator(dir,{
   getConfig:()=>({...DEFAULT_EXPERT_MODE_CONFIG,maxRejections:1,maxConcurrentPaths:3,expertRoute:route,lightRoute:{...route,thinkingLevel:"low"}}),
   getActiveSessionModel:()=>null,getWorkspaceCwd:()=>cwd,getWorktreesBaseDir:()=>join(dir,"trees"),
   spawnWorker:model,continueWorker:model,stopWorker:async()=>{},readReview:r=>r.lastSummary,
   sleep:async()=>{},onRunFinished:r=>done.resolve(r),onRunUpdated:()=>{},
   runCommand:async cmd=>{
     commands.push(cmd);
     const count=fault && cmd===plan.tasks[1].acceptanceCommand&&attempt<3?0:10;
     return {exitCode:0,timedOut:false,output:"# tests "+count+"\n# pass "+count+"\n# fail 0\n# skipped 0\n# todo 0"};
   }
 });
 const made=orch.createPendingPlan({sessionId:"A",title:"做一套手机优先的多门店进销存",summary:"库存、调货与经营日报",markdown:"# 方案",executionMode:"full",dag:plan});
 if(!made.ok)throw Error(made.errors.join(" / "));
 await orch.executeRun(made.run.runId);
 const run=await done.promise;
 return {orch,run,calls,agents,commands,entered};
}
