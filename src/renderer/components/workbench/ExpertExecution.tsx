import React, {useState} from "react";
import type {ExpertRunState,ExpertLocator,ExpertPlanTask,SubagentPreviewState,ChatContentBlock} from "@shared/ipc";
import {pathLetter} from "@shared/expert-stats";
import {Fold} from "../Reading";
import {MarkdownView,AssistantTurnView} from "../MessageBlocks";

export function executions(run:ExpertRunState) {
  const tasks=run.finalTask?[...run.tasks,run.finalTask]:run.tasks;
  return tasks.flatMap(task=>{
    const entries:ExpertLocator[]=[...task.dispatches??[]];
    for(const r of task.reviews??[]) if(!entries.some(e=>e.executionId===r.id))
      entries.push({sessionId:run.sessionId,runId:run.runId,pathId:task.pathId,taskId:task.id,agentId:r.agentId,
        attemptId:r.attemptId,executionId:r.id,role:"验收"});
    for(const c of task.commandRecords??[]) entries.push({sessionId:run.sessionId,runId:run.runId,
      pathId:task.pathId,taskId:task.id,agentId:"",attemptId:c.attemptId,executionId:c.id,role:"命令"});
    return entries.map((loc,index)=>({task,loc,label:(task.id==="@final"?"":pathLetter(run,task.pathId)+" "+task.orderIndex+" ")+
      task.title+" · "+loc.role+" "+(index+1)}));
  });
}

function Evidence({loc,commandId,index,line,label}:{loc:ExpertLocator;commandId?:string;index?:number;line?:number;label:string}) {
  const [value,set]=useState<{text?:string;error?:string}>();
  return <><button onClick={async()=>{
    if(value){set(undefined);return;}
    try {set(await window.euler.expertEvidence({sessionId:loc.sessionId,runId:loc.runId,taskId:loc.taskId,
      pathId:loc.pathId,agentId:loc.agentId,attemptId:loc.attemptId,executionId:loc.executionId,role:loc.role,fileIndex:index,commandId}));}
    catch {set({error:"原文不可用"});}
  }}>{value?"关闭":label}</button>
  {value?.error&&<p role="alert">{value.error}</p>}
  {value?.text!==undefined&&<><button onClick={()=>void navigator.clipboard.writeText(value.text!)}>复制</button>
    <pre ref={el=>{if(el&&line) el.scrollTop=(line-1)*parseFloat(getComputedStyle(el).lineHeight)}}>{value.text}</pre></>}
  </>;
}

function Proof({text,files,loc}:{text:string;files:string[];loc:ExpertLocator}) {
  const normalized=text.replaceAll("\\","/");
  return <>{text}{files.map((file,index)=>{
    const name=file.replaceAll("\\","/");
    const at=normalized.indexOf(name);
    if (at<0 || at && /[\w./:-]/.test(normalized[at-1])) return null;
    const suffix=normalized.slice(at+name.length);
    if (/^[\w./-]/.test(suffix)) return null;
    const range=suffix.match(/^:(\d+)(?:-\d+)?/);
    return <Evidence key={index} loc={loc} index={index} line={Number(range?.[1])} label={name+(range?.[0]??"")}/>;
  })}</>;
}

function Review({task,loc}:{task:ExpertPlanTask;loc:ExpertLocator}) {
  const review=task.reviews?.find(r=>r.id===loc.executionId && r.agentId===loc.agentId && r.attemptId===loc.attemptId);
  const snap=review?.snapshot;
  const files=Object.keys(snap?.files??{});
  const commands=task.commandRecords?.filter(c=>loc.role==="命令"?c.id===loc.executionId:snap?.commands.includes(c.id));
  const live=task.dispatches?.some(d=>d.executionId===loc.executionId&&d.status==="running");
  const title=live?"正在核对":!review&&!loc.executionId?"历史记录，无法定位该轮":!review?"结果不可用":!snap?"历史无裁决":
    snap.verdict==="ACCEPT"?snap.issues?.length?"通过，有提醒":"通过":snap.verdict==="missing"?"待补证":snap.verdict==="invalid"?"结果不可用":"未通过";
  const items=task.acceptanceItems?.map(item=>{
    const check=snap?.checks?.find(c=>c.id===item.id);
    const rank=!item.required?3:check?.status==="failed"?0:check?.status==="passed"&&check.evidence?2:1;
    return {item,check,rank};
  }).sort((a,b)=>a.rank-b.rank);
  return <div className="hpd-review">
    {commands?.map(c=><section key={c.id}><strong>{c.command}</strong>
      <p>{c.cancelled?"已取消":c.timedOut?"超时":c.exitCode!==0?"命令失败 · "+c.exitCode:c.tests?.reason??"退出码 0"}</p>
      <Evidence loc={loc} commandId={c.id} label="查看命令输出"/></section>)}
    {loc.role!=="命令"&&<>
      <h3>{task.id==="@final"?"最终验收":"步骤验收"}　{title} {snap?.confidence!==undefined&&snap.confidence+" 分"}</h3>
      {snap&&<><p>{snap.summary}</p>
        {items?.map(({item,check,rank})=><section key={item.id}>
          <small style={{color:rank===0?"var(--status-err)":rank===2?"var(--status-ok)":"var(--text-muted)"}}>
            {rank===0?"未通过":rank===1?"待核实":rank===2?"通过":check?.status==="passed"?"可选通过":check?.status==="failed"?"可选失败":"跳过"}
          </small>{item.description}
          {rank<2&&<p>{check?.evidence?.slice(0,160)||"尚无有效证据"}</p>}
          {check?.evidence&&<details><summary>查看证据</summary><Proof text={check.evidence} files={files} loc={loc}/></details>}
        </section>)}
        {!!snap.issues?.length&&<h3>需要注意</h3>}
        {snap.issues?.map(i=><section key={i.id}><strong>{i.severity==="blocker"?"阻断 · ":""}{i.description}</strong>
          <p><Proof text={(i.location??"")+" "+i.evidence} files={files} loc={loc}/></p></section>)}
      </>}
      {review&&<Evidence loc={loc} label="查看原始 JSON"/>}
    </>}
  </div>;
}

export function ExpertExecution({run,loc,agent,panelKey}:{run:ExpertRunState;loc:ExpertLocator;agent?:SubagentPreviewState;panelKey:string}) {
  const task=loc.taskId==="@final"?run.finalTask:run.tasks.find(t=>t.id===loc.taskId);
  if (!task || task.pathId!==loc.pathId) return <p>历史记录，无法定位该轮</p>;
  const dispatch=task.dispatches?.find(d=>d.executionId===loc.executionId && d.agentId===loc.agentId && d.attemptId===loc.attemptId);
  const blocks=agent?.blocks.filter(b=>!!loc.executionId && b.executionId===loc.executionId)??[];
  const reviewing=["验收","总验收","仲裁","命令"].includes(loc.role);
  const process:ChatContentBlock[]=blocks.filter((b,n)=>b.kind==="tool" || b.kind==="thinking" ||
    !reviewing && loc.role!=="技术协调" && b.kind==="text" && (n!==blocks.length-1 || dispatch?.status!=="completed"));
  const duration=dispatch?.endedAt?" · "+Math.ceil((dispatch.endedAt-dispatch.startedAt)/1000)+" 秒":"";
  const final=blocks.at(-1);
  const notes=new Map(agent?.record.supervisorNotes.filter(n=>n.executionId===loc.executionId&&loc.executionId).map(n=>[n.eventId??n.timestamp,n]));
  return <div className="hpd-review" data-anchor={panelKey}>
    <h3>{pathLetter(run,task.pathId)} {task.id!=="@final"&&task.orderIndex} {task.title}</h3>
    {blocks.map(b=>b.kind!=="user_message"?null:b.sender==="user"?<p key={b.id}>{b.text}</p>:
      <Fold key={b.id} id={panelKey+b.id} title="任务说明"><p>{b.text}</p></Fold>)}
    {process.length>0&&<Fold id={panelKey+"process"} title={"执行过程 · "+process.filter(b=>b.kind==="tool").length+" 次调用"+duration}>
      <AssistantTurnView messages={[{id:loc.executionId,role:"assistant",blocks:process,timestamp:dispatch?.startedAt??0}]}/></Fold>}
    {[...notes.values()].map(n=><p key={n.eventId??n.timestamp}>{n.message}</p>)}
    {loc.role==="技术协调"?<p>只读协调结果请在运行详情查看。</p>:reviewing?<Review task={task} loc={loc}/>:!dispatch||!blocks.length?<p>历史记录，无法定位该轮</p>:
      dispatch.status==="completed"&&final?.kind==="text"?<MarkdownView content={final.text} baseCwd={agent?.record.cwd}/>:
        <p>{dispatch.reason??(dispatch.endedAt?"没有可确认的最终答复":"执行中")}</p>}
    {task.question?.attemptId===loc.attemptId&&<p>{task.question.text}</p>}
  </div>;
}
