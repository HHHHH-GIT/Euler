import React, { useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { usePanel } from "./Reading";
import { ChevronRight, Minus,Plus,Maximize2,Minimize2,Scan,Ellipsis } from "lucide-react";
import { developmentStats,pathLetter,roleStats } from "@shared/expert-stats";
import type {ExpertLocator} from "@shared/ipc";
import { MarkdownView } from "./MessageBlocks";
import type {
  ModelItem,
  ExpertModelRoute,
  ResumeAction,
  ExpertPlanPath,
  ExpertPlanTask,
  ExpertRunState,
  ExpertTaskStatus,
  ExpertTier,
  ThemeMode,
} from "@shared/ipc";


export interface ExpertDagCardProps {
  run: ExpertRunState;
  theme: ThemeMode;
  isBusy?: boolean;
  onExecute: (runId: string) => Promise<void>;
  onCancel: (runId: string) => Promise<void>;
  onDismiss: (runId: string) => Promise<void>;
  onTogglePathTier: (runId: string, pathId: string, nextTier: ExpertTier) => Promise<void>;
  models: ModelItem[];
  focusPause?: number;
  editing?:boolean; hasDelivery?:boolean;
  onOpenSubagent: (agentId: string, locator?:ExpertLocator) => void;
  onPreviewFile: (filePath: string) => void;
  onRequestRevision: () => void;
}

function getTaskStatusLabel(status: ExpertTaskStatus): string {
  switch (status) {
    case "pending":
      return "等待依赖";
    case "ready":
      return "就绪";
    case "running":
      return "执行中";
    case "waiting_reply":
      return "等待答复";
    case "waiting_service":
      return "等待服务";
    case "waiting_evidence":
      return "等待验证";
    case "verifying":
      return "验收中";
    case "retrying":
      return "正在自动修复";
    case "completed":
      return "已完成";
    case "failed":
      return "失败";
    case "blocked":
      return "等待上游";
    case "cancelled":
      return "已中止";
  }
}

interface DagLayoutNode {
  task: ExpertPlanTask;
  path: ExpertPlanPath;
  layer: number;
  x: number;
  y: number;
}

interface DagLayoutEdge {
  from: DagLayoutNode;
  to: DagLayoutNode;
  kind: "dep" | "seq";
}

function computeDagLayout(
  paths: ExpertPlanPath[],
  tasks: ExpertPlanTask[],
): {
  nodes: DagLayoutNode[];
  edges: DagLayoutEdge[];
  width: number;
  height: number;
} {
  if (tasks.length === 0) {
    return { nodes: [], edges: [], width: 420, height: 160 };
  }

  const pathById = new Map<string, ExpertPlanPath>();
  const pathOrder = new Map<string, number>();
  paths.forEach((p, idx) => {
    pathById.set(p.id, p);
    pathOrder.set(p.id, idx);
  });

  const sortedTasks = [...tasks].sort((a, b) => a.orderIndex - b.orderIndex);
  const taskById = new Map<string, ExpertPlanTask>();
  for (const t of sortedTasks) taskById.set(t.id, t);

  // Build intra-path sequential predecessor map so same-path tasks flow left-to-right cleanly
  const seqPred = new Map<string, string>();
  const lastInPath = new Map<string, string>();
  for (const t of sortedTasks) {
    const prev = lastInPath.get(t.pathId);
    if (prev) seqPred.set(t.id, prev);
    lastInPath.set(t.pathId, t.id);
  }

  // Compute longest path layer on augmented graph (deps + intra-path sequential edges)
  const layerMap = new Map<string, number>();
  const visiting = new Set<string>();
  const computeLayer = (id: string): number => {
    if (layerMap.has(id)) return layerMap.get(id)!;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const task = taskById.get(id);
    if (!task) {
      visiting.delete(id);
      return 0;
    }
    let maxPred = -1;
    for (const dep of task.deps) {
      if (taskById.has(dep)) {
        maxPred = Math.max(maxPred, computeLayer(dep));
      }
    }
    const sp = seqPred.get(id);
    if (sp && taskById.has(sp)) {
      maxPred = Math.max(maxPred, computeLayer(sp));
    }
    visiting.delete(id);
    const layer = maxPred + 1;
    layerMap.set(id, layer);
    return layer;
  };

  for (const t of sortedTasks) {
    computeLayer(t.id);
  }

  const maxLayer = Math.max(0, ...layerMap.values());
  const byLayer = new Map<number, ExpertPlanTask[]>();
  for (const t of sortedTasks) {
    const l = layerMap.get(t.id) ?? 0;
    const arr = byLayer.get(l) ?? [];
    arr.push(t);
    byLayer.set(l, arr);
  }

  // Sort nodes within each layer by path order then orderIndex
  for (const [, arr] of byLayer) {
    arr.sort((a, b) => {
      const pa = pathOrder.get(a.pathId) ?? 0;
      const pb = pathOrder.get(b.pathId) ?? 0;
      if (pa !== pb) return pa - pb;
      return a.orderIndex - b.orderIndex;
    });
  }

  const maxRows = Math.max(1, ...Array.from(byLayer.values(), (a) => a.length));
  const padX = 94;
  const padY = 48;
  const colGap = 208;
  const rowGap = 92;

  const width = Math.max(460, padX * 2 + maxLayer * colGap + 40);
  const height = Math.max(194, padY * 2 + (maxRows - 1) * rowGap + 32);

  const fallbackPath: ExpertPlanPath = paths[0] ?? {
    id: "main",
    name: "主路径",
    tier: "expert",
    effectiveTier: "expert",
    colorIndex: 0,
    status: "pending",
  };

  const nodeById = new Map<string, DagLayoutNode>();
  const nodes: DagLayoutNode[] = [];

  for (let l = 0; l <= maxLayer; l++) {
    const arr = byLayer.get(l) ?? [];
    const span = (arr.length - 1) * rowGap;
    const startY = (height - 16) / 2 - span / 2;
    const x = padX + l * colGap;
    arr.forEach((task, rowIdx) => {
      const path = pathById.get(task.pathId) ?? fallbackPath;
      const node: DagLayoutNode = {
        task,
        path,
        layer: l,
        x,
        y: startY + rowIdx * rowGap,
      };
      nodes.push(node);
      nodeById.set(task.id, node);
    });
  }

  // Edges: explicit deps + implicit intra-path seq edges (deduplicated)
  const edges: DagLayoutEdge[] = [];
  const edgeKeys = new Set<string>();
  for (const t of sortedTasks) {
    const toNode = nodeById.get(t.id);
    if (!toNode) continue;
    for (const depId of t.deps) {
      const fromNode = nodeById.get(depId);
      if (!fromNode) continue;
      const key = `${depId}->${t.id}`;
      if (!edgeKeys.has(key)) {
        edgeKeys.add(key);
        edges.push({ from: fromNode, to: toNode, kind: "dep" });
      }
    }
    const sp = seqPred.get(t.id);
    if (sp) {
      const fromNode = nodeById.get(sp);
      const key = `${sp}->${t.id}`;
      if (fromNode && !edgeKeys.has(key)) {
        edgeKeys.add(key);
        edges.push({ from: fromNode, to: toNode, kind: "seq" });
      }
    }
  }

  return { nodes, edges, width, height };
}

function tone(t: ExpertPlanTask) {
  if (t.status === "completed") return "var(--status-ok)";
  if (t.status === "failed") return "var(--status-err)";
  if (t.pause || t.status === "retrying") return "var(--status-warn)";
  return ["running", "verifying"].includes(t.status) ? "var(--accent)" : "var(--text-muted)";
}

function formatTokens(value: number) {
  return value >= 10000 ? (Math.floor(value / 100) / 100).toLocaleString("zh-CN") + " 万" : value.toLocaleString("zh-CN");
}

function Recovery({
  run,
  task,
  models,
  focus,
}: {
  run: ExpertRunState;
  task: ExpertPlanTask;
  models: ModelItem[];
  focus?: number;
}) {
  const [answer,setAnswer]=usePanel(run.sessionId+":"+run.runId+":"+task.pause!.id+":draft","");
  const [change, setChange] = useState(false);
  const [route, choose] = useState<ExpertModelRoute>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const pause = task.pause!;
  const a = run.autonomy;
  const extend = !!a && run.status === "paused" && !a.usageUnknown &&
    (a.budgetStop?.includes("时间预算") || (a.deadline ?? Infinity) <= Date.now() || run.totalWeightedTokens >= a.tokenLimit);
  React.useEffect(() => {
    if (focus) {
      box.current?.scrollIntoView({ block: "center" });
      box.current?.querySelector("textarea")?.focus({ preventScroll: true });
    }
  }, [focus]);
  async function resume(action: ResumeAction) {
    if (busy) return;
    if (extend && !window.confirm("确认追加本次计划额度？会话及账户上限仍然有效。")) return;
    setBusy(true);
    try {
      const res = await window.euler.resumeExpertRun({
        sessionId: run.sessionId,
        runId: run.runId,
        taskId: task.id,
        pauseId: pause.id,
        extendBudget: extend || undefined,
        action,
        answer: action === "answer" ? answer : undefined,
        reviewerRoute: change ? route : undefined,
      });
      if(res.ok) setAnswer("");
      if (!res.ok) setError(res.error ?? "无法恢复该步骤");
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  }
  const labels = {
    answer: "回复并继续",
    verify: "重新验收",
    execute: "继续执行",
    repair: "重新修复",
    repair_expert: "使用专家模型修复",
    finalize: "继续总验收",
  };
  const command = task.commandRecords?.at(-1);
  return (
    <div ref={box} className="task-recovery">
      {task.developmentDone && (
        <p>开发已完成{command?.exitCode === 0 && !command.timedOut && !command.cancelled && (!command.tests || command.tests.status==="valid") ? " · 验收命令已通过" : ""}</p>
      )}
      {task.question && <p>等待{task.question.owner === "user" ? "用户" : "主代理"}答复</p>}
      {pause.action === "answer" && (
        <textarea
          aria-label="输入回复"
          rows={2}
          placeholder="输入回复…"
          value={answer}
          onChange={(e) => setAnswer(e.target.value)}
        />
      )}
      {extend && a && <p>继续将追加 {a.minutes} 分钟与 {formatTokens(run.executionConfig?.runTokenLimit ?? 5000000)} 加权 Token，仍受会话限制。</p>}
      {error && <p role="alert">{error}</p>}
      <div className="task-controls justify-end">
        {pause.action === "verify" && run.executionConfig?.verificationMode !== "command_only" && (
          <>
            <button onClick={() => setChange(!change)}>{change ? "取消更换" : "更换验收模型"}</button>
            {change && (
              <select
                aria-label="验收模型"
                value={route ? `${route.provider}/${route.modelId}` : ""}
                onChange={(e) => {
                  const m = models.find((m) => `${m.provider}/${m.id}` === e.target.value);
                  choose(
                    m
                      ? {
                          provider: m.provider,
                          modelId: m.id,
                          thinkingLevel: m.thinkingLevels.includes("low") ? "low" : m.thinkingLevels[0],
                        }
                      : undefined,
                  );
                }}
              >
                <option value="">选择模型</option>
                {models
                  .filter((m) => m.available)
                  .map((m) => (
                    <option key={`${m.provider}/${m.id}`} value={`${m.provider}/${m.id}`}>
                      {m.provider} / {m.name}
                    </option>
                  ))}
              </select>
            )}
          </>
        )}
        {task.id === "@final" && pause.action === "finalize" && pause.reason === "defect" && (
          <button disabled={busy} onClick={() => void resume("repair")}>
            定向修复一次
          </button>
        )}
        {pause.action === "repair" && run.paths.find((p) => p.id === task.pathId)?.effectiveTier === "light" && (
          <button disabled={busy} onClick={() => void resume("repair_expert")}>
            {labels.repair_expert}
          </button>
        )}
        <button
          className="primary"
          disabled={busy || (change && !route) || (pause.action === "answer" && !answer.trim())}
          onClick={() => void resume(pause.action)}
        >
          {extend ? "追加预算并继续" : labels[pause.action]}
        </button>
      </div>
    </div>
  );
}

function tint(run:ExpertRunState,id:string) {
  const index=run.paths.find(p=>p.id===id)?.colorIndex??0;
  return { "--lane":["#447bcc","#169587","#8870c8","#b57a24","#508d51","#53869e"][index%6] } as React.CSSProperties;
}

function DependencyGraph({run,actions}:{run:ExpertRunState;actions:(task:ExpertPlanTask)=>React.ReactNode}) {
  const container=useRef<HTMLDivElement>(null);
  const [size,resize]=useState(0);
  const [viewport,setViewport]=useState(window.innerHeight);
  const [large,expand]=useState(false);
  const [selected,select]=useState<string>();
  const [font,refresh]=useState(0);
  const [view,setView]=usePanel(run.sessionId+":"+run.runId+":view5",{scale:0,x:0,y:0,width:0});
  const arrow=useId().replace(/:/g,"");
  const drag=useRef<{x:number;y:number;dx:number;dy:number}|undefined>(undefined);
  const signature=JSON.stringify(run.tasks.map(t=>[t.id,t.title,t.pathId,t.deps,t.orderIndex]));
  React.useLayoutEffect(()=>{
    const el=container.current!;
    const measure=()=>{resize(el.clientWidth);setViewport(window.innerHeight)};
    const observer=new ResizeObserver(measure);
    window.addEventListener("resize",measure);
    observer.observe(el);
    resize(el.clientWidth);
    void document.fonts.ready.then(()=>refresh(n=>n+1));
    if (large) el.focus({preventScroll:true});
    return ()=>{observer.disconnect();window.removeEventListener("resize",measure)};
  },[large]);
  const geometry=useMemo(()=>{
    const layout=computeDagLayout(run.paths,run.tasks);
    const layers=Math.max(...layout.nodes.map(n=>n.layer))+1;
    const rows=Math.max(...layout.nodes.map(n=>layout.nodes.filter(x=>x.layer===n.layer).length));
    const vertical=size<layers*204;
    const w=vertical?Math.max(154,Math.min(208,(size-40)/rows-10)):194;
    const ctx=document.createElement("canvas").getContext("2d")!;
    ctx.font="14px "+getComputedStyle(document.body).fontFamily;
    const lines=layout.nodes.map(n=>Math.ceil(ctx.measureText(n.task.title).width/(w-24)));
    const h=44+20*Math.min(4,Math.max(2,...lines));
    const gap=vertical?10:20;
    const width=vertical?rows*(w+gap)-gap+32:layers*(w+36)-36+24;
    const height=vertical?layers*(h+32)-32+20:rows*(h+gap)-gap+32;
    for (const n of layout.nodes) {
      const level=layout.nodes.filter(x=>x.layer===n.layer);
      const offset=level.indexOf(n)-(level.length-1)/2;
      n.x=vertical?width/2+offset*(w+gap):12+w/2+n.layer*(w+36);
      n.y=vertical?10+h/2+n.layer*(h+32):height/2+offset*(h+gap);
    }
    return {...layout,width,height,w,h,vertical};
  },[signature,size,font]);
  const {width,height,w,h,vertical,nodes,edges}=geometry;
  const limit=large?viewport-148:Math.max(165,Math.min(580,viewport-352,Math.max(240,height+15)));
  const fit=Math.max(.08,Math.min(1,(size-8)/width,limit/height));
  const manual=view.width===size && !!view.scale;
  const scale=manual?view.scale:fit, x=manual?view.x:0,y=manual?view.y:0;
  const zoom=(s:number)=>setView({width:size,scale:Math.min(3,Math.max(.08,s)),x:x*s/scale,y:y*s/scale});
  const focus=(id?:string)=>container.current?.querySelectorAll<HTMLButtonElement>(".hpd-node")[nodes.findIndex(n=>n.task.id===id)]?.focus({preventScroll:true});
  const close=()=>{focus(selected);select(undefined)};
  const current=run.tasks.find(t=>t.id===selected);
  const path=run.paths.find(p=>p.id===current?.pathId);
  const related=new Set([selected]);
  for (const {from,to} of edges) if ([from.task.id,to.task.id].includes(selected??"")) {related.add(from.task.id);related.add(to.task.id);}
  const graph=<div className={"hpd-graph"+(large?" hpd-overlay":"")} onKeyDown={e=>{
    if (e.key==="Escape") {e.stopPropagation(); if(selected) close(); else expand(false);}
  }}>
    <div ref={container} className="hpd-stage" tabIndex={0} aria-label="任务依赖关系" style={{height:limit+48}}
      onPointerDown={e=>{
        if ((e.target as Element).closest("button")) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current={x:e.clientX,y:e.clientY,dx:x,dy:y};
      }}
      onPointerMove={e=>{
        const p=drag.current;
        if (p && e.buttons) setView({width:size,scale,x:p.dx+e.clientX-p.x,y:p.dy+e.clientY-p.y});
      }}
      onPointerUp={e=>{const p=drag.current; if (p && Math.hypot(e.clientX-p.x,e.clientY-p.y)<4) close();drag.current=undefined;}}
      onLostPointerCapture={()=>{drag.current=undefined}}>
      <div className="hpd-board" style={{width,height,transform:"translate(-50%,-50%) translate("+x+"px,"+y+"px) scale("+scale+")"}}>
        <svg width={width} height={height} aria-label="任务依赖关系">
          <defs><marker id={arrow} markerWidth="7" markerHeight="7" refX="6" refY="3" orient="auto"><path d="M0 0L6 3L0 6Z" fill="context-stroke"/></marker></defs>
          {edges.map(({from:a,to:b,kind})=>{
            const jump=b.layer-a.layer>1;
            const start=vertical?[a.x,a.y+h/2]:[a.x+w/2,a.y];
            const end=vertical?[b.x,b.y-h/2-2]:[b.x-w/2-2,b.y];
            const [sx,sy]=start,[ex,ey]=end;
            const d=vertical?(jump?"V"+(sy+12)+"H"+(sx<width/2?6:width-6)+"V"+(ey-10)+"H"+ex:"C"+sx+" "+(sy+18)+" "+ex+" "+(ey-18)+" "+end):
              jump?"H"+(sx+14)+"V"+(sy<height/2?6:height-6)+"H"+(ex-12)+"V"+ey:"C"+(sx+20)+" "+sy+" "+(ex-20)+" "+ey+" "+end;
            const active=selected===a.task.id||selected===b.task.id;
            return <path key={a.task.id+"/"+b.task.id} style={tint(run,a.task.pathId)} fill="none"
              d={"M"+start+d+(jump?"L"+end:"")} markerEnd={"url(#"+arrow+")"} strokeWidth={active?2:1.3}
              stroke={active?"var(--accent)":a.task.pathId===b.task.pathId?"var(--lane)":"var(--text-faint)"} strokeDasharray={kind==="seq"?"4 4":undefined}>
              <title>{kind==="seq"?"路径顺序":"前置依赖"}</title></path>;
          })}
        </svg>
        {nodes.map(n=>{
          const t=run.tasks.find(t=>t.id===n.task.id)!;
          return <button key={t.id} className="hpd-node" aria-pressed={selected===t.id} title={t.title}
            style={{...tint(run,t.pathId),top:n.y-h/2,left:n.x-w/2,width:w,height:h,opacity:selected&&!related.has(t.id)?.58:1}}
            onFocus={()=>{
              if (Math.abs((n.x-width/2)*scale+x)+w*scale/2>size/2 || Math.abs((n.y-height/2)*scale+y)+h*scale/2>limit/2)
                setView({width:size,scale,x:(width/2-n.x)*scale,y:(height/2-n.y)*scale});
            }}
            onClick={()=>select(t.id)}
            onKeyDown={e=>{
              if (!e.key.startsWith("Arrow")) return;
              e.preventDefault();
              const horizontal=["ArrowRight","ArrowLeft"].includes(e.key);
              const sign=["ArrowRight","ArrowDown"].includes(e.key)?1:-1;
              const candidates=nodes.map(m=>({id:m.task.id,d:sign*(horizontal?m.x-n.x:m.y-n.y),off:Math.abs(horizontal?m.y-n.y:m.x-n.x)}))
                .filter(m=>m.d>0).sort((a,b)=>a.d+a.off*1.5-b.d-b.off*1.5);
              if(candidates.length) focus(candidates[0].id);
            }}>
            <span>{t.orderIndex}. {t.title}</span>
            <small><b>{pathLetter(run,t.pathId)}</b> <span style={{color:tone(t)}}>{getTaskStatusLabel(t.status)}</span></small>
          </button>;
        })}
      </div>
      <div className="hpd-zoom">
        <button aria-label="缩小" onClick={()=>zoom(scale/1.2)}><Minus size={15}/></button>
        <button aria-label="回到 100%" onClick={()=>zoom(1)}>{Math.round(scale*100)}%</button>
        <button aria-label="放大" onClick={()=>zoom(scale*1.2)}><Plus size={15}/></button>
        <button aria-label="适应窗口" onClick={()=>setView({width:size,scale:0,x:0,y:0})}><Scan size={15}/></button>
        <button aria-label={large?"退出大图":"放大查看"} onClick={()=>expand(!large)}>{large?<Minimize2 size={15}/>:<Maximize2 size={15}/>}</button>
      </div>
    </div>
    {current && <section className="hpd-detail">
      <strong>{current.title}</strong>
      <p>{pathLetter(run,current.pathId)} · {current.executionRoute??path?.resolvedModelLabel??path?.effectiveTier} · {getTaskStatusLabel(current.status)}</p>
      <p>{current.pause?.message??current.lastError??current.verificationSummary??run.tasks.filter(t=>current.deps.includes(t.id)&&t.status!=="completed").map(t=>"等待 "+t.title).join("、")}</p>
      {actions(current)}
    </section>}
  </div>;
  return large?createPortal(graph,document.body):graph;
}

export function ExpertDagCard(props:ExpertDagCardProps) {
  const {run}=props, key=run.sessionId+":"+run.runId+":v5";
  const legacy=run.schemaVersion!==3;
  const done=legacy||run.status==="completed"||run.status==="cancelled";
  const pending=!legacy&&run.status==="pending_approval";
  const running=!legacy&&run.status==="running";
  const [collapsed,collapse]=usePanel(key+":collapsed:"+done,done);
  const [graph,showGraph]=usePanel(key+":graph",false);
  const [details,showDetails]=useState(false);
  const [busy,setBusy]=useState(false);
  const [chosen,choose]=useState("");
  const [now,tick]=useState(Date.now);
  React.useEffect(()=>{if(running){const timer=setInterval(()=>tick(Date.now()),1000);return ()=>clearInterval(timer)}},[running]);
  const tasks=[...run.tasks].sort((a,b)=>a.orderIndex-b.orderIndex);
  const stages=run.finalTask?[...tasks,run.finalTask]:tasks;
  const pauses=done?[]:stages.filter(t=>t.pause).sort((a,b)=>a.pause!.at-b.pause!.at);
  const active=pauses.find(t=>t.pause!.id===chosen)??pauses[0];
  const complete=tasks.filter(t=>t.status==="completed").length;
  const many=tasks.length>1;
  const a=run.autonomy,cfg=run.executionConfig??run.strategy?.config;
  const secs=Math.max(0,Math.floor(((run.completedAt??now)-(run.startedAt??now))/1000));
  const phases={integrating:"集成中",repairing:"最终修复中",reviewing:"最终验收中",applying:"正在应用",waiting:"等待处理",stopping:"正在停止"};
  const statuses={pending_approval:"待批准",running:"执行中",completed:"已完成",failed:"未交付",paused:"已暂停",cancelled:"已停止"};
  const status=legacy?"历史记录":running && run.phase && !(run.phase==="waiting"&&tasks.some(t=>t.status==="running"))?phases[run.phase]:statuses[run.status];
  const retry=stages.find(t=>t.recovery);
  const stats=developmentStats(run);
  const cache=(a?.cacheRead??0)+(a?.input??0);
  const guard=useRef(false);
  async function act(fn:(id:string)=>Promise<void>){
    if (guard.current) return;
    guard.current=true;setBusy(true);
    try {await fn(run.runId)} finally {guard.current=false;setBusy(false)}
  }
  function open(t:ExpertPlanTask,review=false) {
    const raw=t.reviews?.at(-1);
    const d=t.dispatches?.findLast(d=>review?d.executionId===raw?.id:["开发","最终修复","冲突处理"].includes(d.role));
    const cmd=t.commandRecords?.at(-1);
    const commandFirst=review && cmd && (!raw || cmd.finishedAt>raw.at && (!cmd.tests || cmd.tests.status!=="valid" || cmd.exitCode!==0));
    if (commandFirst) {
      props.onOpenSubagent("",{sessionId:run.sessionId,runId:run.runId,taskId:t.id,pathId:t.pathId,agentId:"",role:"命令",
        attemptId:cmd.attemptId,executionId:cmd.id});
      return;
    }
    const agent=d?.agentId??(review?raw?.agentId??t.reviewerId:t.agentId)??"";
    const locator:ExpertLocator=d??{sessionId:run.sessionId,runId:run.runId,taskId:t.id,pathId:t.pathId,agentId:agent,
      role:review?raw?"验收":"命令":"开发",attemptId:(review?raw?.attemptId??cmd?.attemptId:t.attemptId)??"",
      executionId:review?raw?.id??cmd?.id??"":t.lastExecutionId??""};
    props.onOpenSubagent(agent,locator);
  }
  const actions=(t:ExpertPlanTask)=><div className="task-controls">
    {t.agentId && <button onClick={()=>open(t)}>查看执行</button>}
    {(t.reviewerId||t.reviews?.length||t.commandRecords?.length)?<button onClick={()=>open(t,true)}>查看验收</button>:null}
  </div>;
  const config=<section className="hpd-detail">
    <strong>{pending?"核对计划":"运行详情"}</strong>
    <p>{run.executionMode==="full"?"完全权限":"常规权限"} · {run.isolationMode==="git_worktree"?"隔离工作树":"共享工作区"} · {cfg?.verificationMode} · 阈值 {cfg?.reviewThreshold??"未记录"} · 并发上限 {cfg?.maxConcurrentPaths??"未记录"}</p>
    {a&&<><p>计划上限 {a.minutes} 分钟 · {formatTokens(a.tokenLimit)} 加权 Token {a.remainingSession!==undefined&&" · 会话可用 "+formatTokens(a.remainingSession)}</p>
    {!pending&&<>
      <p>批准 {a.approvals} 次 · 人工介入 {a.interventions} 次 · 自动恢复 {a.recoveries} 次</p>
      <p>图上并行 {run.strategy?run.strategy.parallel?"有":"无":"未知"} · 预计峰值 {run.strategy?.scheduledPeak??"未知"} · 实际开发 {stats?"峰值 "+stats.peak+" · 重叠 "+(stats.overlap/1000).toFixed(2)+" 秒":"未知"}</p>
      {["开发","验收","技术协调","仲裁","最终修复","总验收"].map(role=>{
        const stat=roleStats(run,role);
        return stat.calls?<p key={role}>{role} · {stat.instances} 个实例 · {stat.calls} 次派发 · 同任务追加 {stat.repeated} 次 · 跨任务复用 {stat.possible?stat.continued+"/"+stat.possible:"不适用"}</p>:null;
      })}
      <p>子代理 {a.usageUnknown?"用量未知":formatTokens(run.totalWeightedTokens)+" 加权 Token"} · {Object.values(run.usageByAgent??{}).some(v=>v.costSource==="estimated")?"含估算费用":"记录费用"} {run.totalCostUsd?"$"+run.totalCostUsd.toFixed(3):"未知"} · 规划费用未计入</p>
      <p>未缓存输入 {a.input??"未知"} · 缓存读取 {a.cacheRead??"未知"} · 写入 {a.cacheWrite??"未知"} · 输出 {a.output??"未知"} · 读取占比 {cache?((a.cacheRead??0)*100/cache).toFixed(1)+"%":"未知"}</p>
    </>}</>}
    {pending&&cfg&&<p>专家 {cfg.expertRoute?.modelId} · {cfg.expertRoute?.thinkingLevel??"默认"}　轻量 {cfg.lightRoute?.modelId} · {cfg.lightRoute?.thinkingLevel??"默认"}　验收 {cfg.reviewerRoute?.modelId??cfg.lightRoute?.modelId} · {cfg.reviewerRoute?.thinkingLevel??cfg.lightRoute?.thinkingLevel??"默认"}</p>}
    {run.paths.map(p=><div className="task-line" key={p.id}><span>{pathLetter(run,p.id)}　{p.name}</span>
      {pending?<select aria-label={p.name+"执行模型"} value={p.effectiveTier} onChange={e=>void props.onTogglePathTier(run.runId,p.id,e.target.value as ExpertTier)}>
        <option value="light">轻量模型</option><option value="expert">专家模型</option>
      </select>:null} {p.resolvedModelLabel}</div>)}
    {stages.map(t=><div key={t.id} className="hpd-audit">
      <strong>{pathLetter(run,t.pathId)} {t.title}</strong> {t.executionRoute}
      <p>{t.ownedPaths.join("、")||"范围未细分"} {t.acceptanceCommand && <code>{t.acceptanceCommand}</code>}</p>
      {t.testPolicy&&<p>真实测试 · {t.testPolicy.format} · 至少 {t.testPolicy.minimum??1} 项 {t.testPolicy.report}</p>}
      {t.acceptanceItems?.map(i=><p key={i.id}>{i.required?"必要":"可选"} · {i.description} · {i.evidence}</p>)}
      {actions(t)}
      {t.dispatches?.map(d=><button key={d.executionId} onClick={()=>props.onOpenSubagent(d.agentId,d)}>{d.role} · {d.reused?"续跑":"新建"} · {d.route} · {d.tokens??"未知"} 加权 Token</button>)}
      {t.commandRecords?.map(c=><p key={c.id}>{c.command} · 退出码 {c.exitCode} {c.tests?.reason} · {c.digest}</p>)}
      {t.history?.map((s,n)=><p key={n}>{s}</p>)}
    </div>)}
    {!run.finalTask&&run.finalItems?.map(i=><p key={i.id}>最终验收 · {i.description} · {i.evidence}</p>)}
    {run.finalCommand&&<code>{run.finalCommand}</code>}
    {run.finalTestPolicy&&<p>终验真实测试 · {run.finalTestPolicy.format} · 至少 {run.finalTestPolicy.minimum??1} 项 {run.finalTestPolicy.report}</p>}
    {run.preconditions?.map(x=><p key={x}>前提 · {x}</p>)}
    {run.exclusions?.map(x=><p key={x}>排除 · {x}</p>)}
    {run.issues?.map(i=><p key={i.id}>{i.resolved?"已解决":"未关闭"} · {i.description} {i.location} · {i.evidence}</p>)}
    {!pending&&<details><summary>操作记录与配置</summary><pre>{JSON.stringify({build:a?.build,extension:a?.extension,protocol:run.strategy?.protocol,config:cfg,usage:run.usageByAgent,changes:run.strategy?.reasons,proposed:run.strategy?.proposed,edges:run.strategy?.edges,dispatches:stages.flatMap(t=>t.dispatches??[]),events:a?.events,fingerprint:a?.deliveryFingerprint},null,2)}</pre></details>}
    <button onClick={()=>props.onPreviewFile(run.filePath)}>查看方案详情</button>
    <button onClick={()=>void navigator.clipboard.writeText(JSON.stringify({steps:tasks.length,status,stats,usage:run.totalWeightedTokens,approvals:a?.approvals,interventions:a?.interventions}))}>复制脱敏摘要</button>
  </section>;
  return <section className="expert-progress" data-testid="expert-run" data-status={run.status}>
    <header className="hpd-head">
      <button className="task-heading" aria-expanded={!collapsed} onClick={()=>collapse(!collapsed)}>
        <ChevronRight size={15} style={{transform:collapsed?"none":"rotate(90deg)"}}/><strong title={run.title}>{run.title}</strong>
        <span>{status}</span><span>{complete}/{tasks.length}{run.startedAt?" · "+Math.floor(secs/60)+"分"+secs%60+"秒":""}</span>
      </button>
      {!collapsed && many&&<div className="hpd-tabs">
        <button aria-pressed={!graph} onClick={()=>showGraph(false)}>列表</button>
        <button aria-pressed={graph} onClick={()=>showGraph(true)}>依赖图</button>
      </div>}
      {!collapsed&&!pending&&<button aria-label="运行详情" title="运行详情" aria-expanded={details} onClick={()=>showDetails(!details)}><Ellipsis size={16}/></button>}
    </header>
    {!collapsed&&<div className="task-body">
      {pending&&<p>{run.summary} · {run.executionMode==="full"?"完全权限":"常规权限"} · {a?.preflight??"等待运行检查"}</p>}
      {running&&<progress aria-label="已完成步骤" value={complete} max={tasks.length}/>}
      {graph&&many?<DependencyGraph run={run} actions={actions}/>:tasks.map(t=>
        <div key={t.id} className="hpd-row" style={tint(run,t.pathId)}>
          {many&&<><b>{pathLetter(run,t.pathId)}</b><span>{t.orderIndex}</span></>}
          <span>{t.title}</span><span style={{color:tone(t)}}>{getTaskStatusLabel(t.status)}</span>
          <div>{t.agentId?<button aria-label={"查看 "+t.title} onClick={()=>open(t)}>查看</button>:
            t.reviews?.length||t.reviewerId||t.commandRecords?.length?<button onClick={()=>open(t,true)}>查看验收</button>:null}</div>
        </div>)}
      {details&&config}
      {done&&!props.hasDelivery&&run.finalSummary&&<details><summary>历史交付</summary><MarkdownView content={run.finalSummary}/></details>}
      {pending&&<div className="task-controls">
        <button onClick={()=>showDetails(!details)} aria-expanded={details}>核对计划</button>
        <button disabled={busy} onClick={()=>void act(props.onDismiss)}>放弃</button>
        <button onClick={props.onRequestRevision}>{props.editing?"取消修改":"修改计划"}</button>
        <button className="primary" disabled={busy||props.isBusy||props.editing||!!run.strategy&&!a?.preflight?.startsWith("已检查")||!!a?.preflight&&!a.preflight.startsWith("已检查")} onClick={()=>void act(props.onExecute)}>开始执行</button>
      </div>}
    </div>}
    {retry&&<p className="hpd-note" role="status">{retry.recovery?.reason} · 正在继续{retry.id==="@final"?"最终验收":"第 "+retry.orderIndex+" 步"}</p>}
    {active&&<div className="hpd-note">
      {pauses.length>1&&<label>{pauses.length} 项需要处理 <select aria-label="待处理步骤" value={active.pause!.id} onChange={e=>choose(e.target.value)}>
        {pauses.map(t=><option key={t.id} value={t.pause!.id}>{t.title}</option>)}</select></label>}
      <p>{active.title} · {active.question?.text??active.pause!.message??active.lastError}</p>
      {active.pause?.reason==="defect"&&<>
        <p>已尝试修复 {active.repairs??0} 次 {active.confidence!==undefined&&" · "+active.confidence+" 分"}</p>
        {active.checks?.map(c=>{
          const item=active.acceptanceItems?.find(i=>i.id===c.id);
          return <p key={c.id}>{item?.required?"必要":"可选"} · {c.status==="failed"?"未通过":c.status==="passed"?"通过":"待核实"} · {item?.description} {c.evidence}</p>;
        })}
      </>}
      {active.question?.owner==="supervisor"&&running?<p>正在协调技术问题</p>:
        <Recovery key={active.pause!.id} run={run} task={active} models={props.models} focus={props.focusPause}/>}
      {actions(active)}
    </div>}
    {!active&&run.lastError&&<p className="hpd-note">{run.lastError}</p>}
    {running&&<div className="task-controls justify-end px-3"><button disabled={busy||run.phase==="stopping"&&!run.lastError} onClick={()=>void act(props.onCancel)}>{run.phase==="stopping"&&!run.lastError?"正在停止…":"停止执行"}</button></div>}
  </section>;
}
