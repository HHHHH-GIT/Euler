import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { resolve, relative, isAbsolute, sep } from "node:path";
import type { TestCounts, TestEvidence, TestPolicy } from "@shared/ipc";
import { digest } from "./checkpoints";

export function validPolicy(policy?: TestPolicy) {
  return policy === undefined || !!policy && ["node","tap","json"].includes(policy.format) &&
    (policy.minimum === undefined || Number.isSafeInteger(policy.minimum) && policy.minimum > 0) &&
    (policy.format !== "json" || typeof policy.report === "string" && !!policy.report &&
      !/^(?:[\\/])|:|(?:^|[\\/])\.\.(?:$|[\\/])/.test(policy.report));
}

// Resolve one component at a time. Never follow a reparse point, even one that leads back inside.
export function localFile(root: string, name: string, max = 1_000_000) {
  if (!name || isAbsolute(name) || /[:\0]/.test(name)) return;
  try {
    if (lstatSync(root).isSymbolicLink()) return;
    const base = realpathSync.native(root);
    let path = base;
    for (const part of name.replaceAll("\\","/").replace(/^\.\//,"").split("/")) {
      if (!part || part === "." || part === ".." || /^\.git$/i.test(part)) return;
      path = resolve(path,part);
      if (lstatSync(path).isSymbolicLink()) return;
    }
    path = realpathSync.native(path);
    const rel = relative(base,path);
    if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) return;
    const stat = lstatSync(path);
    if (stat.isFile() && stat.nlink===1 && stat.size <= max) return {path,name:rel,stat};
  } catch { /* missing or unreadable */ }
}

export function reportFile(cwd: string, policy?: TestPolicy) {
  const file = policy?.format === "json" && policy.report && localFile(cwd,policy.report,4_194_304);
  if (file) return { time:file.stat.mtimeMs, body:readFileSync(file.path,"utf8"), ino:file.stat.ino };
}

function counts(total:number,passed:number,failed:number,skipped=0,todo=0): TestCounts {
  if (![total,passed,failed,skipped,todo].every(v=>Number.isSafeInteger(v) && v>=0) ||
      total!==passed+failed+skipped+todo) throw Error("报告计数冲突或不完整");
  return {total,executed:passed+failed,passed,failed,skipped,todo};
}

export function measureTests(policy:TestPolicy, output:string, report?:string):TestEvidence {
  const steps: TestCounts[] = [];
  const source = policy.report ?? policy.format;
  try {
    if (policy.format === "json") {
      if (!report) throw Error("缺少本轮新生成的 JSON 测试报告");
      const data = JSON.parse(report);
      for (const d of Array.isArray(data)?data:[data])
        steps.push(counts(d.tests ?? d.numTotalTests,d.pass ?? d.numPassedTests,d.fail ?? d.numFailedTests,
          d.skipped ?? d.numPendingTests,d.todo ?? d.numTodoTests));
    } else {
      const lines = output.replace(/\x1b\[[0-9;]*m/g,"").split(/\r?\n/);
      let stats: Record<string,number> = {};
      let tap:{result:string,indent:number,suite:boolean}[] = [], plan:number|undefined;
      let topLevel = 0;
      function finish() {
        const summary = Object.keys(stats).length ? counts(stats.tests,stats.pass,stats.fail,stats.skipped,stats.todo) : undefined;
        // Node's plan counts top-level points, but its summary counts tests at every depth, excluding suites.
        if ((plan !== undefined && plan !== topLevel) || (tap.length && !topLevel))
          throw Error("TAP 计划与明细冲突");
        const tests = tap.filter(t=>!t.suite);
        const n = (key:string)=>tests.filter(t=>t.result===key).length;
        const actual = counts(tests.length,n("pass"),n("fail"),n("skip"),n("todo"));
        const hasDetails = topLevel>0 || plan!==undefined;
        const allSkipped = topLevel>0 && tap.every(t=>t.indent>0 || t.result==="skip" || t.result==="todo");
        if ((allSkipped && actual.executed) ||
            (tap.some(t=>t.suite && t.result==="fail") && !actual.failed) ||
            (summary && hasDetails && JSON.stringify(actual)!==JSON.stringify(summary)))
          throw Error("TAP 汇总与明细冲突");
        const step = summary ?? (plan===undefined ? undefined : actual);
        if (!step) throw Error("测试报告不完整");
        steps.push(step);
        stats={}; tap=[]; plan=undefined; topLevel=0;
      }
      for (const line of lines) {
        const stat = line.match(/^(?:#|ℹ)\s+(tests|pass|fail|skipped|todo|cancelled)\s+(\d+)\s*$/);
        if (stat) {
          if (stat[1]==="tests" && "tests" in stats) finish();
          if (stat[1] in stats || stat[1]==="cancelled" && +stat[2]) throw Error("测试报告重复或已取消");
          stats[stat[1]]=+stat[2];
        } else if (/^TAP version /.test(line) && (plan!==undefined || "tests" in stats)) finish();
        else if (/^1\.\.\d+/.test(line)) {
          if (plan!==undefined) finish();
          plan=parseInt(line.slice(3));
        } else if (/^(?:not )?ok\b/.test(line) || policy.format==="node" && /^\s+(?:not )?ok\s+\d+\b/.test(line)) {
          if ("tests" in stats || plan!==undefined && topLevel===plan) finish();
          const point = line.trimStart();
          const indent = line.length-point.length;
          if (!indent) topLevel++;
          const result = /#\s*skip\b/i.test(point)?"skip":/#\s*todo\b/i.test(point)?"todo":point.startsWith("not")?"fail":"pass";
          tap.push({result,indent,suite:false});
        } else if (policy.format==="node" && /^\s+type: ['"]suite['"]\s*$/.test(line)) {
          const last = tap.at(-1);
          if (last && line.indexOf("type:")===last.indent+2) last.suite=true;
        }
      }
      if (tap.length || plan!==undefined || Object.keys(stats).length) finish();
    }
    if (!steps.length) throw Error("无法确认实际测试数量");
    const count=steps.reduce((sum,s)=>sum+s.executed,0);
    const failed=steps.some(s=>s.failed>0);
    const missing=steps.some(s=>!s.executed) || count<(policy.minimum??1);
    return {source,steps,status:failed?"failed":missing?"missing":"valid",
      reason:"实际执行 "+count+" 项，"+(failed?"存在失败断言":missing?"测试覆盖不足（含空步骤、跳过或待办）":"测试通过"),
      reportDigest:report?digest(report):undefined};
  } catch (err) { return {source,steps,status:"missing",reason:String(err)}; }
}
