// Run after npm run build with electron tests/electron-expert-smoke.cjs.
const { app, BrowserWindow,ipcMain } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const assert = require("node:assert/strict");
const root = path.resolve(__dirname, "..");
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "euler-ui-"));
app.setPath("userData", profile);
const output = process.env.EULER_SMOKE_OUTPUT || path.join(root, "release", "qa");
fs.mkdirSync(output, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function storeScreens({js,act,check,shot,win,wc}) {
  const {replay}=await import("./hpd-replay.mjs");
  const {orch,run}=await replay(path.join(profile,"offline-store"));
  assert.equal(run.status,"completed",run.lastError);
  let reads=0;
  ipcMain.handle("hpd-test-evidence",(_,req)=>{reads++;return orch.readEvidence(req)});
  const entries=[...run.tasks,run.finalTask].flatMap(t=>t.dispatches.map(d=>({t,d})));
  const agents=[...new Set(entries.map(e=>e.d.agentId))].map(id=>{
    const rounds=entries.filter(e=>e.d.agentId===id),last=rounds.at(-1);
    const review=last.d.role!=="开发";
    return {record:{id,name:review?"审查":"库存账本与权限 API",role:review?"reviewer":"worker",status:"completed",runner:"in-process",sandbox:review?"read-only":"workspace-write",executionId:last.d.executionId,
      updatedAt:Date.now(),createdAt:Date.now()-143000,completedAt:Date.now(),modelLabel:"本地模型替身",usage:{totalTokens:100,inputTokens:7,cacheReadTokens:93},supervisorNotes:[]},
      blocks:rounds.flatMap(({t,d})=>[
        {executionId:d.executionId,kind:"user_message",sender:"scheduler",id:t.id+"-goal",text:t.title},
        {executionId:d.executionId,kind:"tool",callId:t.id+"-read",toolName:"read",args:{path:"README.md"},output:"已检查",isError:false,status:"done"},
        {executionId:d.executionId,kind:"text",id:t.id+"-result",text:review?'{"confidence":95}':t.id==="ledger"?"库存与记账逻辑已完成。10 项核心测试通过。":t.id==="api"?"登录与门店隔离已验证。":t.title+"完成。"}
      ])};
  });
  const geometry=[];
  const bounds=async name=>{
    const result=await js(`(()=>{const rect=el=>{const {left,top,right,bottom}=el.getBoundingClientRect();return {left,top,right,bottom}};
      const stage=rect(q('.hpd-stage')),controls=rect(q('.hpd-zoom')),nodes=[...document.querySelectorAll('.hpd-node')].map(rect);
      return {width:innerWidth,height:innerHeight,stage,controls,nodes,overflow:q('.expert-progress').scrollWidth-q('.expert-progress').clientWidth}})()`);
    geometry.push({name,...result});
    assert.equal(result.nodes.length,6);
    assert.ok(result.nodes.every(n=>n.top>35&&n.bottom<result.height),JSON.stringify(result));
    assert.ok(result.nodes.every(n=>n.left>=result.stage.left-1&&n.right<=result.stage.right+1&&n.top>=result.stage.top-1&&n.bottom<result.controls.top));
    assert.ok(result.overflow<2);
  };
  run.messageId="u0";
  run.completedAt=Date.now();
  run.startedAt=run.completedAt-2251000;
  await act(`window.store=${JSON.stringify(run)};window.mockAgents=${JSON.stringify(agents)};window.baseTurn={...turn(0),text:"请完成多门店进销存系统"};window.delivery={id:'delivery-'+store.runId,role:'assistant',timestamp:store.completedAt,isFinalReport:true,blocks:[{kind:"text",id:"done",text:store.finalSummary}]};patch({theme:"light",expertRuns:[store],messages:[baseTurn,delivery]});pushEvent({type:'subagent_event',event:{type:'snapshot',agents:mockAgents}})`);
  await check("!q('.task-body') && !q('.expert-progress progress')");
  await act("q('.task-heading').click()");
  await check(`document.querySelectorAll('.hpd-row').length===6&&!q('.hpd-row [aria-expanded]')&&q('.task-heading').innerText.includes("6/6") && !q('.expert-progress').innerText.includes('销售响应')`);
  await shot("01-list-light-1440");
  await act("patch({messages:[baseTurn]});btn('依赖图').click()");
  await bounds("light");
  await shot("02-graph-light-1440");
  await act("q('.hpd-node').focus();q('.hpd-node').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}))");
  await check("document.activeElement.classList.contains('hpd-node')&&document.activeElement!==q('.hpd-node')");
  await act("document.activeElement.click()");
  await check("document.querySelectorAll('.hpd-graph .hpd-detail').length===1 && !q('.hpd-review')");
  await shot("graph-selected");
  await act(`q('[aria-label="放大查看"]').click()`);
  await bounds("large");
  await shot("graph-fullscreen");
  const esc=`q('.hpd-stage').dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))`;
  await act(esc);
  await check("!q('.hpd-graph .hpd-detail')&&q('.hpd-overlay')");
  await act(esc);
  await act(`q('[aria-label="放大"]').click();window.zoom=q('.hpd-zoom').innerText;patch({expertRuns:[{...store}]})`);
  await sleep(160);
  await act("window.z=q('.hpd-zoom').innerText;patch({expertRuns:[{...store}]})");
  await check("q('.hpd-zoom').innerText===z");
  await act(`q('[aria-label="适应窗口"]').click();btn("列表").click()`);
  await act(`window.openStep=n=>document.querySelectorAll('.hpd-row button')[n].click();openStep(1)`);
  await check(`q('.hpd-review').innerText.includes("10 项核心测试")&&!q('.hpd-review').innerText.includes("登录与门店隔离已验证")`);
  await shot("03-ledger-light-three");
  await act("q('[aria-label=运行详情]').click()");
  await act("document.querySelectorAll('.hpd-audit')[1].querySelectorAll('button')[1].click()");
  await act("[...document.querySelectorAll('.hpd-review summary')].find(b=>b.innerText==='查看证据').click()");
  await act("[...document.querySelectorAll('.hpd-review button')].find(b=>b.innerText.includes('中文 样例.ts')).click()");
  await check("q('.hpd-review pre').textContent.includes('named=true')");
  await shot("evidence-source");
  await act("window.hostile=structuredClone(store);hostile.tasks[1].reviews[0].snapshot.checks[0].evidence='javascript:alert(1) file:///other ../../server/core/中文 样例.ts:1';patch({expertRuns:[hostile]})");
  await check("!q('.hpd-review details[open] button') && !q('.hpd-review a')");
  await act("patch({expertRuns:[store]})");
  await act("[...document.querySelectorAll('.hpd-review button')].find(b=>b.innerText.includes('中文 样例.ts')).click()");
  await act("q('[aria-label=运行详情]').click()");
  assert.equal(reads,2);reads=0;
  const source=path.join(run.workspace,"server/core/中文 样例.ts");
  fs.writeFileSync(source,"changed");
  await act("q('.hpd-review details[open] button').click()");
  await act("q('.hpd-review details[open] button').click()");
  await check("q('.hpd-review').innerText.includes('文件已变化')");
  assert.equal(reads,1); reads=0;
  await act(`openStep(4)`);
  await check(`q('.hpd-review').innerText.includes("登录与门店隔离已验证")&&!q('.hpd-review').innerText.includes("10 项核心测试")`);
  await shot("03-api-light-three");
  await act("window.business=structuredClone(mockAgents);const data=business.find(a=>a.record.id===store.tasks[4].agentId);data.blocks.find(b=>b.id==='api-result').text=JSON.stringify({confidence:99,example:'普通业务数据'});pushEvent({type:'subagent_event',event:{type:'snapshot',agents:business}})");
  await check("q('.hpd-review').innerText.includes('普通业务数据')&&!btn('查看原始 JSON')");
  await act("pushEvent({type:'subagent_event',event:{type:'snapshot',agents:mockAgents}})");
  await act(`patch({theme:"dark"});btn("依赖图").click()`);
  await bounds("three-dark");
  await shot("02-three-dark");
  await act("window.w0=q('.hpd-stage').clientWidth;const divider=[...document.querySelectorAll('.cursor-col-resize')].at(-1);divider.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,clientX:900}));window.dispatchEvent(new MouseEvent('mousemove',{clientX:955}));window.dispatchEvent(new MouseEvent('mouseup'))");
  await check("q('.hpd-stage').clientWidth>w0");
  await bounds("resized");
  await act("window.waiting=structuredClone(store);waiting.tasks.at(-1).status='pending';waiting.tasks.at(-1).verificationSummary=undefined;waiting.tasks[4].status='running';patch({expertRuns:[waiting]})");
  await act("[...document.querySelectorAll('.hpd-node')].at(-1).click()");
  await check("q('.hpd-graph .hpd-detail').innerText.includes('等待 实现登录')");
  const pos=await js("(()=>{const b=q('.hpd-stage').getBoundingClientRect();return {x:Math.ceil(b.left)+4,y:Math.ceil(b.top)+4}})()");
  for (const type of ['mouseDown','mouseUp']) wc.sendInputEvent({type,...pos,button:'left',clickCount:1});
  await sleep(200);
  await check("!q('.hpd-graph .hpd-detail') && document.activeElement.classList.contains('hpd-node')");
  await act("patch({expertRuns:[store]})");
  await act(`btn("列表").click();q('[aria-label="运行详情"]').click()`);
  await act(`[...document.querySelectorAll('.hpd-audit')].at(-1).querySelector('button').click()`);
  await check(`q('.hpd-review').innerText.includes("通过，有提醒") && !q('.hpd-review').innerText.includes("confidence")`);
  assert.equal(reads,0);
  await act("q('.task-heading').click();patch({messages:[baseTurn,delivery]})");
  await check("document.querySelectorAll('.expert-progress').length===1 && !q('.expert-progress summary')");
  await act("patch({expertRuns:[{...store,status:'running',phase:'reviewing'}]})");
  await check("q('.task-heading').innerText.includes('最终验收中') && q('.task-heading').innerText.includes('6/6') && document.querySelectorAll('.hpd-row').length===6");
  await act("patch({expertRuns:[store]})");
  await shot("04-final-dark");
  await act("patch({theme:'light'})");
  await shot("04-final-light");
  await act("btn('查看原始 JSON').click()");
  await check("q('.hpd-review pre').textContent.length>8192");
  assert.equal(reads,1);
  await act("q('.hpd-review button:last-of-type')&&[...document.querySelectorAll('.hpd-review button')].find(b=>b.innerText==='关闭').click()");
  await act(`window.failure=structuredClone(store);Object.assign(failure.finalTask.reviews[0].snapshot,{verdict:"REJECT",confidence:99,summary:"必要检查未通过"});failure.finalTask.reviews[0].snapshot.checks[0].status="failed";patch({expertRuns:[failure]})`);
  await check("q('.hpd-review').innerText.includes('未通过')&&q('.hpd-review').innerText.includes('99 分')");
  await shot("04-rejected-99");
  await act(`window.gap=structuredClone(failure);gap.finalTask.reviews[0].snapshot.verdict="missing";patch({expertRuns:[gap]})`);
  await check("q('.hpd-review').innerText.includes('待补证')");
  await act("window.streaming=structuredClone(store);streaming.finalTask.dispatches.at(-1).status='running';streaming.finalTask.reviews=[];patch({expertRuns:[streaming]})");
  await check("q('.hpd-review').innerText.includes('正在核对')&&!q('.hpd-review').innerText.includes('confidence')");
  await act("patch({expertRuns:[store]})");
  fs.writeFileSync(run.finalTask.reviews[0].outputRef,"damaged");
  await act("btn('查看原始 JSON').click()");
  await check("q('.hpd-review').innerText.includes('已损坏')");
  await act(`q('[title="收起右侧工作台"]').click();patch({expertRuns:[store],messages:[baseTurn,delivery],theme:"dark",expertMode:{reducedMotion:true}})`);
  await act("q('.task-heading').click()");
  if(await js("!!q('.hpd-audit')"))await act("q('[aria-label=运行详情]').click()");
  await shot("01-list-dark");
  win.setSize(1024,768);
  wc.setZoomFactor(1.25);
  await sleep(300);
  await shot("01-narrow-125-reduced");
  await act("btn('依赖图').click()");
  await bounds("narrow-125");
  await shot("02-narrow-125");
  wc.setZoomFactor(1);
  await act(`patch({theme:"light",expertMode:{reducedMotion:false},messages:[turn(0)]})`);
  fs.writeFileSync(path.join(output,"geometry.json"),JSON.stringify(geometry,null,2));
}
function preload() {
  const model = {
    provider: "mock",
    id: "hydrogen",
    name: "Gemini 4 Hydrogen",
    available: true,
    contextWindow: 272000,
    reasoning: true,
    thinkingLevels: ["high", "xhigh"],
  };
  const state = {
    activeWorkspace: "Euler",
    workspaces: [{ path: "Euler", name: "Euler" }],
    sessions: [],
    activeSessionId: "A",
    activeSessionFile: null,
    messages: [],
    models: [model],
    activeModel: model,
    thinkingLevel: "xhigh",
    permissionMode: "regular",
    planReturnMode: "regular",
    theme: "light",
    isStreaming: false,
    queuedMessages: { steering: [], followUp: [] },
    contextWindow: {
      usedTokens: 0,
      percent: 0,
      contextWindow: 272000,
      sessionUsage: { costUsd: 0, totalTokens: 0 },
      subagentUsage: { costUsd: 0, totalTokens: 0 },
    },
    skills: Array.from({ length: 12 }, (_, i) => ({
      name: `skill-${i + 1}`,
      description: "技能",
      source: "local",
    })),
    commands: ["plan", "compact", "new", "memory", "reload", "custom"].map((name) => ({
      name,
      source: name === "custom" ? "extension" : "builtin",
      description: name,
    })),
    subagents: [],
    pendingApprovals: [],
    pendingQuestions: [],
    expertEnabled: false,
    expertMode: { reducedMotion: false },
    expertRuns: [],
    piVersion: "1.9.0",
    onboardingCompleted: true,
  };
  const now = Date.now();
  const agent = {
    record: {
      id: "w",
      name: "前端执行器",
      role: "worker",
      status: "completed",
      runner: "in-process",
      sandbox: "workspace-write",
      task: "调整输入框工具栏布局",
      lastSummary: "已完成调整",
      updatedAt: now,
      createdAt: now,
      completedAt: now,
      modelLabel: "Gemini 4 Hydrogen",
      usage: { totalTokens: 100 },
      supervisorNotes: [{ id: "s1", timestamp: now, message: "检查了窄窗口布局" }],
    },
    blocks: [{ kind: "text", id: "r", text: "已完成调整" }],
  };
  state.subagents = [agent];
  window.streamNotes = (count) =>
    window.pushEvent({
      type: "subagent_event",
      event: {
        type: "snapshot",
        agents: [
          {
            ...agent,
            record: {
              ...agent.record,
              updatedAt: now + count,
              supervisorNotes: Array.from({ length: count }, (_, i) => ({
                id: "n" + i,
                message: "汇报内容 " + i,
                timestamp: now + i,
              })),
            },
          },
        ],
      },
    });
  window.fixture = {
    sessionId: "A",
    runId: "r1", schemaVersion:3,
    messageId: "u0",
    title: "对话界面与实时进度",
    summary: "调整对话工具栏，接入实时任务状态。",
    status: "pending_approval",
    createdAt: now,
    paths: [{ id: "p", name: "界面", effectiveTier: "light", taskIds: ["1", "2", "3"] }],
    tasks: ["定义任务状态", "调整输入框工具栏", "接入实时进度"].map((title, i) => ({
      id: String(i + 1),
      orderIndex: i + 1,
      pathId: "p",
      title,
      description: "检查浅色、深色与窄窗口下的显示效果。",
      status: "pending",
      ownedPaths: ["src/ui.tsx"],
      deps: i ? [String(i)] : [],
    })),
    totalCostUsd: 0,
    totalWeightedTokens: 0,
  };
  window.turn = (i) => ({
    role: "user",
    id: "u" + i,
    timestamp: now,
    text: `第 ${i + 1} 轮 · 调整对话界面与实时进度`,
  });
  window.patch = (p) => window.pushEvent({ type: "session_state", state: p });
  window.confirm=()=>true;
  window.euler = new Proxy(
    {
      bootstrap: async () => state,
      listProviderAccounts:async()=>["openai","openai-codex"].map(id=>({id,name:id,configured:true,authType:"oauth",supportsOAuth:true,modelCount:6})),
      setImagePin:async (sessionId,ref,pinned)=>{
        window.lastPin = [sessionId,ref,pinned];
        window.attachment.reference.pinned=pinned;
        window.patch({messages:[{...window.turn(0),attachments:[structuredClone(window.attachment)]}]});
      },
      getCodexSubscription: async (force,provider) => {
        if (provider === "openai") return {connected:true,fast:false,error:"当前订阅尚未返回额度数据，收到用量信息后将自动显示。"};
        if (force) window.usageRefreshed = true;
        return { connected:true, fast:window.fastOn ?? false, usage:{
          plan:"plus", updatedAt:Date.now(), limited:false, unlimited:false, windows:[
            {used:force ? 17 : 15, seconds:18000, resetAt:Date.now()+5400000},
            {used:49, seconds:604800, resetAt:Date.now()+345600000, secondary:true}
          ]}};
      },
      setCodexFast: async enabled => {
        window.fastOn = enabled;
        window.patch({models:[model, {...window.codex,codexFast:enabled}]});
        return enabled;
      },
      executeExpertRun:async id=>{window.started=(window.started??[]).concat(id);await new Promise(r=>setTimeout(r,90));return {ok:true}},
      cancelExpertRun:async id=>{window.stopped=id;return {ok:true}},
      updateExpertPlanPathTier:async (...args)=>{window.changeTier=args;return {ok:true}},
      expertEvidence: async request=>require("electron").ipcRenderer.invoke("hpd-test-evidence",request),
      getSettings: async () => ({
        defaultProvider: "mock",
        defaultModel: "hydrogen",
        defaultThinkingLevel: "high",
        compaction: { enabled: true, reserveTokens: 100, keepRecentTokens: 100 },
        modelsJsonRaw: "{}",
      }),
      onHostEvent: (cb) => {
        window.pushEvent = cb;
        return () => {};
      },
      windowIsMaximized: async () => false,
      setSessionExpertMode: async (id, enabled) =>
        window.pushEvent({ type: "expert_mode_changed", sessionId: id, enabled }),
      resumeExpertRun: async (payload) => {window.resumePayload = payload; return {ok:true}},
      pickAttachments: async () => {
        window.picked = true;
        return [];
      },
      runSlashCommand: async (text) => {
        window.command = text;
        return { ok: true };
      },
    },
    { get: (obj, key) => obj[key] ?? (async () => []) },
  );
  window.q = (s) => document.querySelector(s);
  window.btn = (text) => [...document.querySelectorAll("button")].find((b) => b.innerText.trim() === text);
}
const preloadPath = path.join(profile, "fixture.cjs");
fs.writeFileSync(preloadPath, `(${preload.toString()})();`);
app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    frame: false,
    width: 1440,
    height: 900,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: false,
      nodeIntegration: false,
      backgroundThrottling: false,
      offscreen: true,
    },
  });
  const wc = win.webContents;
  const errors = [];
  wc.on("console-message", ({ level, message }) => {
    if (level === "error") {
      errors.push(message);
      console.error(message.slice(0, 450));
    }
  });
  const js = (script) => wc.executeJavaScript(script);
  const act = async (script) => {
    await js(script);
    await sleep(110);
  };
  const check = async (script) => assert.ok(await js(`Boolean(${script})`), script);
  const shot = async (name) => {
    await sleep(400);
    const img = await wc.capturePage();
    fs.writeFileSync(path.join(output, name + ".png"), img.toPNG());
  };
  try {
    await win.loadFile(path.join(root, "out/renderer/index.html"));
    await sleep(650);
    await check(`q('textarea[placeholder="输入消息…"]') && !q('.expert-curve') && !btn('快捷命令')`);
    await act(`window.previousModel = {provider:"mock",id:"hydrogen",name:"Gemini 4 Hydrogen",available:true,contextWindow:272000,reasoning:true,thinkingLevels:["high","xhigh"]};
      window.codex = {...previousModel,provider:"openai-codex",id:"gpt-6.2-sol",name:"GPT-6.2 Sol",codexSubscription:true,codexFast:false};
      patch({models:[previousModel,codex],activeModel:codex})`);
    await act(`window.toggleModels = () => q(".composer-tools button span.truncate").closest('button').click(); toggleModels()`);
    await check(`q('.composer-model-menu').innerText.includes('ChatGPT Plus') && q('.composer-model-menu').innerText.includes('剩余 85%') && q('.composer-model-menu').innerText.includes('剩余 51%')`);
    await act(`q('button[aria-label="Fast 模式"]').click()`);
    await check(`fastOn && q('button[aria-label="Fast 模式"]').ariaChecked==='true'`);
    await act(`q('button[aria-label="刷新套餐用量"]').click()`);
    await check(`usageRefreshed && q('.composer-model-menu').innerText.includes('剩余 83%') && q('.composer-model-menu').getBoundingClientRect().top >= 0`);
    await shot("codex-usage");
    await act(`q('button[aria-label="Fast 模式"]').click()`);
    await check(`!fastOn`);
    await act(`patch({models:[previousModel],activeModel:previousModel})`);
    await check(`!q('button[aria-label="Fast 模式"]')`);
    await act(`toggleModels()`);
    await act(`window.attachment = {id:'photo',name:'参考.png',mimeType:'image/png',isImage:true,
      reference:{sessionId:'A',ref:'e0:1',pinned:false},dataUrl:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a+vkAAAAASUVORK5CYII='};
      window.patch({messages:[{...turn(0),attachments:[structuredClone(attachment)]}]})`);
    await act(`q('button[aria-label="固定参考图"]').click()`);
    await check(`lastPin.join('/')==='A/e0:1/true' && q('button[aria-label="取消固定参考图"]')`);
    await act(`q('button[aria-label="取消固定参考图"]').click()`);
    await check(`lastPin.join('/')==='A/e0:1/false'`);
    await act(`patch({messages:[]})`);
    await act(`q('.expert-switch').click()`);
    await check(`q('.expert-curve svg') && q('.expert-switch').ariaChecked==='true'`);
    await shot("curve-light");
    await sleep(700);
    await check(`!q('.expert-curve')`);
    await act(`q('button[aria-label="添加或运行"]').click()`);
    await shot("menu");
    await act(`btn('内置命令').click()`);
    await check(`!q('.composer-add').innerText.includes('/plan')`);
    await act(`q('.composer-add input').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`);
    await act(`btn('技能').click()`);
    await check(`q('.composer-add').innerText.includes('skill-12')`);
    await act(`btn('skill-12').click()`);
    await check(`q('textarea').value.includes('$skill-12')`);
    await act(`q('button[aria-label="添加或运行"]').click()`);
    await act(`btn('上传文件或图片').click()`);
    await check(`window.picked`);
    await act(
      `window.patch({activeSessionId:'demo',messages:[turn(0)],expertRuns:[{...fixture,sessionId:'demo'}]})`,
    );
    await act(`window.patch({activeSessionId:'A',messages:[turn(0)],expertRuns:[fixture]})`);
    await check(`q('.task-body') && !q('.hpd-graph')`);
    await act("btn('核对计划').click()");
    await check("q('.hpd-detail select')&&btn('开始执行')");
    await act("btn('核对计划').click()");
    await act("btn('修改计划').click()");
    await check("btn('取消修改') && btn('开始执行').disabled");
    await act("btn('取消修改').click()");
    await shot("plan");
    await act("btn('核对计划').click()");
    await act("const pathSelect=q('.hpd-detail select');pathSelect.value='expert';pathSelect.dispatchEvent(new Event('change',{bubbles:true}))");
    await check("changeTier.join(',')==='r1,p,expert'");
    await act("btn('核对计划').click();btn('开始执行').click();btn('开始执行').click()");
    await check("started.length===1 && started[0]==='r1'");
    await act(`btn('依赖图').click()`);
    await check(`document.querySelectorAll('.hpd-node').length===3`);
    await shot("graph");
    await act(`q('[aria-label="放大查看"]').click()`);
    await check(`q('.hpd-overlay')`);
    await act(`q('[aria-label="退出大图"]').click()`);
    await act(`btn('列表').click()`);
    await act(
      `patch({theme:'dark',expertRuns:[{...fixture,status:'running',tasks:fixture.tasks.map((t,i)=>({...t,status:['completed','running','pending'][i],agentId:i===1?'w':undefined}))}]})`,
    );
    await shot("dark");
    await act("btn('停止执行').click()");
    await check("stopped==='r1'");
    await act(`q('.expert-switch').click()`);
    await act(`q('.expert-switch').click()`);
    await shot("curve-dark");
    await sleep(650);
    await act(`q('.hpd-row button').click()`);
    await sleep(350);
    await shot("three-columns");
    await check("document.body.innerText.includes('历史记录，无法定位该轮')");
    await act("patch({expertRuns:[]})");
    await check(`document.body.innerText.includes('子代理汇报')`);
    await act(`[...document.querySelectorAll('.fold-title')].find(b=>b.innerText.includes('子代理汇报')).click()`);
    await check(`document.body.innerText.includes('检查了窄窗口布局')`);
    await act(`streamNotes(60)`);
    await act(
      `window.notes=[...document.querySelectorAll('.fold-title')].find(b=>b.innerText.includes('子代理汇报')).closest('.overflow-y-auto');notes.dispatchEvent(new WheelEvent('wheel',{deltaY:-150}));notes.scrollTop=120`,
    );
    await check(`notes.scrollTop===120 && q('.reading-jump')`);
    await shot("scroll-panel-before");
    await act("window.panelTop=notes.scrollTop;window.visibleAnchor=el=>[...el.querySelectorAll('[data-turn-group-id],[data-anchor]')].find(n=>n.getBoundingClientRect().top>=el.getBoundingClientRect().top);window.panelAnchor=visibleAnchor(notes);window.panelY=panelAnchor.getBoundingClientRect().top");
    await act("panelAnchor.querySelector('button').click()");
    await act("panelAnchor.querySelector('button').click()");
    for(let n=61;n<=90;n++) await js("streamNotes("+n+"); new Promise(r=>requestAnimationFrame(()=>r(true)))");
    await shot("scroll-panel-after");
    await check("Math.abs(notes.scrollTop-panelTop)<=4");
    const panelDrift=await js("notes.scrollTop-panelTop");
    const panelAnchorDrift=await js("panelAnchor.getBoundingClientRect().top-panelY");
    assert.ok(Math.abs(panelAnchorDrift)<=4);
    await check(`notes.scrollTop===120 && notes.innerText.includes('汇报内容 69')`);
    await act(`q('[title="收起右侧工作台"]').click()`);
    await storeScreens({js,act,check,shot,win,wc});
    win.setSize(690, 760);
    await act(`patch({theme:'light',expertRuns:[{...fixture,runId:'single',tasks:fixture.tasks.slice(0,1)}]})`);
    await shot("narrow");
    await act(`window.paused={...fixture,runId:'answer',status:'paused',phase:'waiting',tasks:[{...fixture.tasks[0],status:'waiting_reply',question:{owner:'user'},lastError:'确认请求格式',pause:{id:'pause1',action:'answer',reason:'reply'}}]};patch({expertRuns:[paused]})`);
    await check(`btn('回复并继续').disabled && !btn('重新修复')`);
    await act(`patch({expertRuns:[paused,{...paused,runId:'another',title:'另一个暂停任务'}]})`);
    await act(`pushEvent({type:'expert_resume_choices',sessionId:'B',runIds:['answer','another']})`);
    await check(`!q('.resume-choices')`);
    await act(`pushEvent({type:'expert_resume_choices',sessionId:'A',runIds:['answer','another']})`);
    await check(`q('.resume-choices').innerText.includes('另一个暂停任务')`);
    await act(`q('.resume-choices button').click()`);
    await check(`!q('.resume-choices')`);
    await act(`patch({expertRuns:[paused]})`);
    await act(`pushEvent({type:'expert_resume_choices',sessionId:'A',runIds:['answer']})`);
    await check(`document.activeElement===q('.task-recovery textarea')`);
    await act(`const ta=q('.task-recovery textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(ta,'沿用契约');ta.dispatchEvent(new Event('input',{bubbles:true}))`);
    await shot("recovery-reply");
    await act("patch({expertRuns:[{...paused,tasks:[...paused.tasks,{...paused.tasks[0],id:'2',title:'另一问题',pause:{id:'pauseB',action:'answer',reason:'reply'}}]}]})");
    await check("q('[aria-label=待处理步骤]') && q('.task-recovery textarea').value==='沿用契约'");
    await act("const swap=q('[aria-label=待处理步骤]');swap.value='pauseB';swap.dispatchEvent(new Event('change',{bubbles:true}))");
    await check("q('.task-recovery textarea').value===''");
    await act("patch({expertRuns:[paused]})");
    await act(`btn('回复并继续').click()`);
    await check(`resumePayload.sessionId==='A' && resumePayload.runId==='answer' && resumePayload.answer==='沿用契约' && resumePayload.pauseId==='pause1'`);
    await act("window.v4={version:4,minutes:120,deadline:Date.now()+7200000,tokenLimit:5000000,approvals:1,interventions:0,recoveries:2,coordinations:1,contractRepairs:1,events:[]};patch({expertRuns:[{...fixture,runId:'auto',autonomy:v4,status:'running',tasks:[{...fixture.tasks[0],status:'running',recovery:{reason:'等待探测',until:Date.now()+60000}}]}]})");
    await check("!q('.expert-progress').innerText.includes('剩余预算') && q('.hpd-note').innerText.includes('等待探测')");
    await act("q('[aria-label=运行详情]').click()");
    await check("q('.hpd-detail').innerText.includes('500 万')");
    await act("q('[aria-label=运行详情]').click()");
    await shot("v4-recovering");
    await act("patch({expertRuns:[{...paused,runId:'limit',autonomy:{...v4,budgetStop:'已达到计划上限'},totalWeightedTokens:5000000,tasks:[{...fixture.tasks[0],status:'waiting_evidence',developmentDone:true,lastError:'已达到计划上限',pause:{id:'limit-id',action:'verify',reason:'budget'}}]}]})");
    await check("btn('追加预算并继续') && !btn('重新修复')");
    await act("btn('追加预算并继续').click()");
    await check("resumePayload.runId==='limit' && resumePayload.extendBudget && resumePayload.pauseId==='limit-id'");
    await act(`patch({expertRuns:[{...paused,runId:'service',tasks:[{...fixture.tasks[0],status:'waiting_service',developmentDone:true,lastError:'验收服务暂时不可用',pause:{id:'pause2',action:'verify',reason:'service'}}]}]})`);
    await check(`btn('重新验收') && !btn('重新修复')`);
    await act(`btn('更换验收模型').click()`);
    await act(`const s=q('.task-recovery select');s.selectedIndex=1;s.dispatchEvent(new Event('change',{bubbles:true}))`);
    await act(`btn('重新验收').click()`);
    await check(`resumePayload.action==='verify' && resumePayload.reviewerRoute.modelId==='hydrogen'`);
    await act(`patch({expertRuns:[{...paused,runId:'failed-checks',tasks:[{
      ...fixture.tasks[0], status:'failed', confidence:98, rejections:3, repairs:2, maxRejections:2,
      lastError:'核对工单动作的字段约定', pause:{id:'p-defect',action:'repair',reason:'defect'},
      acceptanceItems:[{id:'http',description:'响应字段一致',required:true},{id:'role',description:'分派权限明确',required:true},{id:'doc',description:'附加说明',required:false}],
      checks:[{id:'http',status:'passed',evidence:'字段表一致'},{id:'role',status:'failed',evidence:'缺少分派人字段约定'},{id:'doc',status:'failed',evidence:'缺少示例'}]
    }]}]})`);
    await check(`btn('重新修复') && q('.hpd-note').innerText.includes('已尝试修复 2 次 · 98 分')`);
    await act(`q('[aria-label=运行详情]').click()`);
    await check(`['必要 · 通过','必要 · 未通过','可选 · 未通过','缺少分派人字段约定'].every(s=>q('.hpd-note').innerText.includes(s))`);
    await shot("review-failure");
    await act(`patch({expertRuns:[{...paused,runId:'final',tasks:[{...fixture.tasks[0],status:'completed'}],finalTask:{...fixture.tasks[0],id:'@final',title:'最终验收',status:'waiting_evidence',pause:{id:'pause3',action:'finalize',reason:'evidence'}}}]})`);
    await act(`btn('继续总验收').click()`);
    await check(`resumePayload.taskId==='@final' && resumePayload.action==='finalize'`);
    await check(`!btn('定向修复一次')`);
    await act(`patch({expertRuns:[{...paused,runId:'defect',tasks:[{...fixture.tasks[0],status:'completed'}],finalTask:{...fixture.tasks[0],id:'@final',title:'最终验收',status:'failed',lastError:'必要命令失败',pause:{id:'pause4',action:'finalize',reason:'defect'}}}]})`);
    await act(`btn('定向修复一次').click()`);
    await check(`resumePayload.taskId==='@final' && resumePayload.action==='repair' && resumePayload.pauseId==='pause4'`);
    await act(`patch({expertRuns:[{...fixture,runId:'offline',status:'completed',finalSummary:'**已验收** · 7 项均通过',tasks:[{...fixture.tasks[0],status:'completed'}]}]})`);
    await act(`q('.expert-progress .task-heading').click()`);
    await act(`q('.expert-progress summary').click()`);
    await check(`q('.expert-progress .pi-markdown strong').innerText==='已验收' && !btn('重新验收')`);
    await shot("delivery-offline");
    await act(`patch({expertRuns:[{...paused,schemaVersion:undefined,runId:'legacy'}]})`);
    await check(`!btn('开始执行') && !btn('回复并继续')`);
    await act(`patch({expertRuns:[{...fixture,runId:'single',tasks:fixture.tasks.slice(0,1)}]})`);
    await check(
      `q('main').getBoundingClientRect().right<=innerWidth+1 && !btn('依赖图') && q('.composer-tools').scrollWidth <= q('.composer-tools').clientWidth`,
    );
    await act(
      `patch({messages:Array.from({length:10},(_,i)=>turn(i)),expertRuns:Array.from({length:10},(_,i)=>({...fixture,runId:'history'+i,messageId:'u'+i,status:'completed',tasks:[{...fixture.tasks[0],status:'completed'}]}))})`,
    );
    await check(
      `document.querySelectorAll('[data-turn-group-id] .expert-progress').length===10 && !q('.task-body')`,
    );
    await shot("history");
    await act(
      `window.sc=q('[data-turn-group-id]').closest('.overflow-y-auto');sc.dispatchEvent(new WheelEvent('wheel',{deltaY:-200}));sc.scrollTop=40`,
    );
    await check(`q('.reading-jump') && sc.scrollTop===40`);
    await act(`patch({messages:Array.from({length:12},(_,i)=>turn(i))})`);
    await check("sc.scrollTop===40");
    await shot("scroll-chat-before");
    await act("window.chatTop=sc.scrollTop;window.chatAnchor=visibleAnchor(sc);window.chatY=chatAnchor.getBoundingClientRect().top");
    await act("chatAnchor.querySelector('.task-heading').click()");
    await act("chatAnchor.querySelector('.task-heading').click()");
    for(let n=0;n<30;n++) await js("patch({messages:[...Array.from({length:12},(_,i)=>turn(i)),{...turn(12),text:'流更新 "+n+"'}]});new Promise(r=>requestAnimationFrame(()=>r(true)))");
    await shot("scroll-chat-after");
    const chatDrift=await js("sc.scrollTop-chatTop");
    assert.ok(Math.abs(chatDrift)<=4);
    const chatAnchorDrift=await js("chatAnchor.getBoundingClientRect().top-chatY");
    assert.ok(Math.abs(chatAnchorDrift)<=4);
    fs.writeFileSync(path.join(output,"scroll.json"),JSON.stringify({panelDrift,chatDrift,chatAnchorDrift,panelAnchorDrift,updates:30}));
    await act(`patch({activeSessionId:'B',expertEnabled:false,messages:[],expertRuns:[]})`);
    await check(`q('.expert-switch').ariaChecked==='false'`);
    await act(`pushEvent({type:'expert_mode_changed',sessionId:'A',enabled:true})`);
    await check(`q('.expert-switch').ariaChecked==='false'`);
    await act(
      `patch({activeSessionId:'A',expertEnabled:true,messages:Array.from({length:12},(_,i)=>turn(i)),expertRuns:Array.from({length:10},(_,i)=>({...fixture,runId:'history'+i,messageId:'u'+i,status:'completed',tasks:[{...fixture.tasks[0],status:'completed'}]}))})`,
    );
    await check(`!q('.expert-curve') && q('.reading-jump') && Math.abs(sc.scrollTop-40)<3`);
    await act(`patch({expertMode:{reducedMotion:true}})`);
    await act(`q('.expert-switch').click()`);
    await act(`q('.expert-switch').click()`);
    await check(`!q('.expert-curve') && q('.expert-switch').ariaChecked==='true'`);
    win.setSize(1320, 820);
    await act(`btn('设置').click()`);
    await act(`btn('账号与服务商').click()`);
    await check(`document.querySelectorAll('button[aria-label="Fast 模式"]').length===2 && document.querySelectorAll('button[aria-label="刷新套餐用量"]').length===1`);
    await shot("subscription-settings");
    await act(`btn('专家模式').click()`);
    await act("q('.expert-limits summary').click()");
    await act(`q('.expert-review-settings').scrollIntoView({block:'center'})`);
    await check(
      `Array.from(document.querySelectorAll('.expert-review-settings > div')).every(row=>row.offsetHeight===64)`,
    );
    await check(
      `Array.from(document.querySelectorAll('.expert-review-settings input')).filter(n=>n.type==='number' && getComputedStyle(n).borderWidth==='0px' && getComputedStyle(n.parentElement).borderWidth!=='0px').length===4`,
    );
    await check("q('[aria-label=单计划时长上限]').value==='120' && q('[aria-label=\"单计划加权 Token 上限\"]').value==='500'");
    await shot("settings");
    await act(`q('input[aria-label="节点放行阈值"]').focus()`);
    await shot("settings-focus");
    await act(`patch({theme:'dark'});q('input[aria-label="最终修复上限"]').focus()`);
    await shot("settings-dark");
    win.setSize(690, 760);
    await sleep(200);
    await act(`patch({theme:'light'});q('.expert-review-settings').scrollIntoView({block:'center'})`);
    await shot("settings-narrow");
    await check(
      `Array.from(document.querySelectorAll('.expert-review-settings > div')).every(row=>row.offsetHeight===64 && row.scrollWidth<=row.clientWidth && row.getBoundingClientRect().right<=innerWidth)`,
    );
    assert.deepEqual(errors, []);
    console.log("Euler Electron renderer smoke passed");
  } catch (e) {
    console.error(e, await js("document.body.innerText.slice(-420)"));
    await shot("failure");
    process.exitCode = 1;
  } finally {
    win.destroy();
    app.exit(process.exitCode || 0);
  }
});
