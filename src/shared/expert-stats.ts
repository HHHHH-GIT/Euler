import type { ExpertRunState } from "./ipc";

export function developmentStats(run:ExpertRunState) {
  const records=run.tasks.flatMap(t=>t.dispatches?.filter(d=>d.role==="开发")??[]);
  if (!records.length || records.some(d=>!d.endedAt)) return;
  const points=records.flatMap(d=>[{at:d.startedAt,id:d.pathId,delta:1},{at:d.endedAt!,id:d.pathId,delta:-1}])
    .sort((a,b)=>a.at-b.at || a.delta-b.delta);
  const count=new Map<string,number>();
  let last=points[0].at,peak=0,overlap=0;
  for (const p of points) {
    const active=[...count.values()].filter(v=>v>0).length;
    if (p.at>last) peak=Math.max(peak,active);
    if (active>1) overlap+=p.at-last;
    last=p.at;
    count.set(p.id,(count.get(p.id)??0)+p.delta);
  }
  return {peak,overlap};
}
export function pathLetter(run:ExpertRunState,id:string) {
  const n=run.paths.findIndex(p=>p.id===id);
  return n<0?"":n<26?String.fromCharCode(65+n):String(n+1);
}

export function roleStats(run:ExpertRunState, role:string) {
  const instances=new Set<string>();
  const prior=new Map<string,string>();
  let continued=0, possible=0, calls=0, repeated=0;
  for (const task of [...run.tasks,...run.finalTask?[run.finalTask]:[]]) {
    const rounds=task.dispatches?.filter(d=>d.role===role)??[];
    const first=rounds[0];
    if (!first) continue;
    for(const round of rounds) instances.add(round.agentId);
    calls+=rounds.length;
    repeated+=rounds.length-1;
    if(prior.has(task.pathId)){
      possible++;
      if(first.reused && prior.get(task.pathId)===first.agentId) continued++;
    }
    prior.set(task.pathId,rounds.at(-1)!.agentId);
  }
  return {instances:instances.size,continued,possible,calls,repeated};
}
