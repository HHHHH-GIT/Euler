import type { ExpertModeConfig, ExpertPlanPath, ExpertPlanTask, ExpertRunState } from "@shared/ipc";
import { doOwnedPathsConflict, type ValidatedExpertDag } from "./dag-validator";

// Only fuse whole chains whose members are already ordered in the validated graph.
// This keeps every original resource edge and adds no new reachability.
export function groupPaths(graph: ValidatedExpertDag, config: ExpertModeConfig, isolated:boolean) {
  const tasks=graph.tasks;
  const proposed=Object.fromEntries(tasks.map(t=>[t.id,t.pathId]));
  const paths=structuredClone(graph.paths);
  const edges: NonNullable<ExpertRunState["strategy"]>["edges"]=[];
  const ancestors=new Map<string,Set<string>>();
  const last=new Map<string,string>();
  for (const t of tasks) {
    const before=new Set<string>();
    function add(from:string,source:string) {
      edges.push({from,to:t.id,source});
      before.add(from);
      for (const id of ancestors.get(from)!) before.add(id);
    }
    for (const dep of t.deps) add(dep,"dependency");
    const prior=last.get(t.pathId);
    if (prior) add(prior,"sequence");
    last.set(t.pathId,t.id);
    ancestors.set(t.id,before);
  }
  const reasons:string[]=[];
  function estimate() {
    const done=new Set<string>(), previous=new Map<string,string>();
    const extra=new Map<string,string>();
    for (const t of tasks) {
      if (previous.has(t.pathId)) extra.set(t.id,previous.get(t.pathId)!);
      previous.set(t.pathId,t.id);
    }
    let peak=0,steps=0;
    while(done.size<tasks.length) {
      const ready: ExpertPlanTask[]=[];
      for (const t of tasks) {
        if (done.has(t.id) || !t.deps.every(id=>done.has(id)) || extra.has(t.id) && !done.has(extra.get(t.id)!)) continue;
        if (!isolated && ready.some(a=>doOwnedPathsConflict(t.ownedPaths,a.ownedPaths))) continue;
        ready.push(t);
        if (ready.length>=config.maxConcurrentPaths) break;
      }
      if (!ready.length) throw Error("路径资源顺序存在环路");
      peak=Math.max(peak,ready.length);
      ready.forEach(t=>done.add(t.id));
      steps++;
    }
    return {scheduledPeak:peak,steps};
  }
  const initial=estimate();
  const members=(p:ExpertPlanPath)=>tasks.filter(t=>t.pathId===p.id);
  const order=(p:ExpertPlanPath)=>members(p)[0].orderIndex;
  let checked=0;
  search: for (;;) {
    const options=[];
    for (const [idx,a] of graph.paths.entries()) for (const b of graph.paths.slice(idx+1)) {
      if (++checked>512) { reasons.push("已达候选上限，保留已核验分组"); break search; }
      const left=members(a), right=members(b);
      const reason=a.tier!==b.tier?"档位不同":a.separate || b.separate?"显式隔离":
        left.length+right.length>12?"保留上下文余量":
        left.some(x=>right.some(y=>!ancestors.get(x.id)?.has(y.id) && !ancestors.get(y.id)?.has(x.id)))?"保留并行窗口":"";
      if (reason) { if (reasons.length<64) reasons.push(a.id+" / "+b.id+" · "+reason); continue; }
      const [keep,drop]=order(a)<order(b)?[a,b]:[b,a];
      const moved=members(drop);
      moved.forEach(t=>t.pathId=keep.id);
      const projected=estimate();
      moved.forEach(t=>t.pathId=drop.id);
      if (projected.steps>initial.steps || projected.scheduledPeak<initial.scheduledPeak) continue;
      const transfers=edges.filter(e=>left.some(t=>t.id===e.from) && right.some(t=>t.id===e.to) ||
        right.some(t=>t.id===e.from) && left.some(t=>t.id===e.to)).length;
      options.push({keep,drop,moved,transfers,size:left.length+right.length});
    }
    const best=options.sort((a,b)=>b.transfers-a.transfers || order(a.keep)-order(b.keep) || a.size-b.size ||
      a.keep.id.localeCompare(b.keep.id,"en") || a.drop.id.localeCompare(b.drop.id,"en"))[0];
    if (!best) break;
    const {keep,drop,moved}=best;
    moved.forEach(t=>t.pathId=keep.id);
    graph.paths=graph.paths.filter(p=>p!==drop);
    reasons.push(drop.id+" → "+keep.id+" · 同档且已串行，减少冷启动与交接");
    keep.name=members(keep).map(t=>t.title).join(" · ").slice(0,72);
  }
  graph.paths.sort((a,b)=>order(a)-order(b));
  graph.paths.forEach((p,index)=>{
    const seq=members(p);
    p.colorIndex=index;
    const first=seq[0];
    p.forkFromTaskId=first.deps.find(d=>d===p.forkFromTaskId) ?? (first.deps.length===1?first.deps[0]:undefined);
    for (const [n,t] of seq.entries()) {
      t.join=t.deps.length>=2 && t.deps.some(id=>tasks.find(x=>x.id===id)?.pathId!==p.id);
      if (n && !edges.some(e=>e.from===seq[n-1].id && e.to===t.id))
        edges.push({from:seq[n-1].id,to:t.id,source:"resource"});
    }
    p.isJoin=seq.some(t=>t.join);
  });
  return {proposed,paths,reasons,edges,parallel:graph.hasParallelism,...estimate()};
}

export function planBody(run: ExpertRunState) {
  const config=run.strategy!.config;
  return ["# "+run.title,run.summary,"## 执行与验收",run.executionMode+" · "+config.verificationMode+
    " · 并发上限 "+config.maxConcurrentPaths+" · "+run.autonomy?.minutes+" 分钟 · "+run.autonomy?.tokenLimit+" 加权 Token",
    "专家 "+JSON.stringify(config.expertRoute)+" · 轻量 "+JSON.stringify(config.lightRoute)+
      " · 审查 "+JSON.stringify(config.reviewerRoute??config.lightRoute)+" · 阈值 "+config.reviewThreshold+" 分",
    ...run.tasks.map(t=>{
      const p=run.paths.find(p=>p.id===t.pathId)!;
      return ["### "+t.orderIndex+". "+t.title+" / "+p.id+" · "+p.tier+" · "+p.resolvedModelLabel,
        t.description,"依赖 "+(t.deps.join("、")||"无")+" · 范围 "+(t.ownedPaths.join("、")||"未细分"),
        t.acceptanceCommand, t.testPolicy && JSON.stringify(t.testPolicy),
        ...t.acceptanceItems!.map(i=>"- "+i.id+" "+i.description+" / "+i.evidence+" ("+i.stage+" · "+i.evidenceSource+" · "+(i.required?"必要":"可选")+")")].filter(Boolean).join("\n");
    }),"## 最终验收",run.finalCommand,run.finalTestPolicy && JSON.stringify(run.finalTestPolicy),
    ...run.finalItems!.map(i=>"- "+i.description+" / "+i.evidence+" ("+i.evidenceSource+")"),
    ...run.preconditions!.map(x=>"前提 "+x),...run.exclusions!.map(x=>"排除 "+x)].filter(Boolean).join("\n\n")+"\n";
}
