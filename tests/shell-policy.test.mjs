import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { importTs, SUBAGENTS_ROOT } from "./helpers.mjs";

const { evaluateReadOnlyShellCommand, evaluateWorkspaceWriteShellCommand } = await importTs(
  join(SUBAGENTS_ROOT, "extensions", "hybrid-subagents", "shell-policy.ts"),
);

const ALLOWED_CASES = [
  ["bash", "python --version"],
  ["powershell", "python --version"],
  ["bash", "node -v"],
  ["bash", "npm --version"],
  ["bash", "where python"],
  ["bash", "which git"],
  ["bash", "git status --short"],
  ["bash", "git branch -a"],
  ["bash", "git diff --stat"],
  ["bash", "git log -n 5 --oneline"],
  ["bash", "rg \"evaluateReadOnly\" src | head -n 20"],
  ["bash", "cat package.json | wc -l"],
  ["bash", "ls -la 2>&1"],
  ["bash", "git diff 2>/dev/null"],
  ["powershell", "Get-ChildItem src | Select-Object Name, Length"],
  ["powershell", "Get-Content package.json -TotalCount 20"],
  ["powershell", "Get-ChildItem src 2>$null"],
  ["powershell", "Test-Path package.json"],
  ["bash", "python -c \"print(1 + 2)\""],
  ["bash", "node -e \"console.log(process.version)\""],
  ["bash", "tsc --noEmit"],
  ["bash", "npx tsc --noEmit -p tsconfig.node.json"],
  ["bash", "eslint src"],
  ["bash", "prettier --check src"],
  ["bash", "pytest --collect-only"],
  ["bash", "curl -sI https://example.com"],
  ["bash", "echo \"rm -rf / is just a quoted string\""],
  ["bash", "git status && node -v"],
];

const BLOCKED_CASES = [
  ["bash", "rm -rf tmp", "file_mutation"],
  ["bash", "rm foo.txt", "file_mutation"],
  ["powershell", "del foo.txt", "file_mutation"],
  ["powershell", "Remove-Item foo.txt", "file_mutation"],
  ["bash", "mkdir newdir", "file_mutation"],
  ["bash", "touch created.txt", "file_mutation"],
  ["bash", "mv a.txt b.txt", "file_mutation"],
  ["bash", "cp a.txt b.txt", "file_mutation"],
  ["bash", "chmod 777 script.sh", "file_mutation"],
  ["powershell", "icacls foo.txt /grant Everyone:F", "file_mutation"],
  ["bash", "echo hi > out.txt", "redirection"],
  ["bash", "echo hi >> out.txt", "redirection"],
  ["powershell", "Get-ChildItem > list.txt", "redirection"],
  ["bash", "cat a.txt | tee out.txt", "file_mutation"],
  ["powershell", "Set-Content a.txt 'hello'", "file_mutation"],
  ["powershell", "Out-File a.txt", "file_mutation"],
  ["powershell", "shutdown /s /t 0", "system_admin"],
  ["powershell", "Restart-Computer", "system_admin"],
  ["powershell", "reg add HKCU\\Software\\Test", "system_admin"],
  ["powershell", "diskpart", "system_admin"],
  ["powershell", "format D:", "system_admin"],
  ["powershell", "netsh advfirewall set allprofiles state off", "system_admin"],
  ["powershell", "taskkill /F /PID 1234", "system_admin"],
  ["powershell", "Start-Process notepad", "system_admin"],
  ["bash", "sudo ls", "system_admin"],
  ["bash", "git commit -m 'test'", "tool_mutation"],
  ["bash", "git reset --hard HEAD", "tool_mutation"],
  ["bash", "git checkout main", "tool_mutation"],
  ["bash", "git clean -fd", "tool_mutation"],
  ["bash", "git push origin main", "tool_mutation"],
  ["bash", "git stash pop", "tool_mutation"],
  ["bash", "npm install lodash", "tool_mutation"],
  ["bash", "pip install requests", "tool_mutation"],
  ["bash", "sed -i 's/a/b/g' file.txt", "tool_mutation"],
  ["bash", "tsc", "tool_mutation"],
  ["bash", "eslint --fix src", "tool_mutation"],
  ["bash", "prettier --write src", "tool_mutation"],
  ["bash", "python -c \"open('x.txt', 'w').write('bad')\"", "inline_script_mutation"],
  ["bash", "node -e \"require('fs').writeFileSync('x.txt', 'bad')\"", "inline_script_mutation"],
  ["bash", "cmd /c del foo.txt", "file_mutation"],
  ["bash", "bash -c \"rm foo.txt\"", "file_mutation"],
  ["powershell", "powershell -Command \"Remove-Item foo.txt\"", "file_mutation"],
  ["powershell", "powershell -EncodedCommand ZQBjAGgAbwA=", "obfuscation"],
  ["bash", "echo $(rm -rf tmp)", "file_mutation"],
  ["bash", "curl -o out.bin https://example.com", "network_mutation"],
  ["bash", "curl -X POST https://example.com -d '{}'", "network_mutation"],
  ["bash", "eval \"rm foo.txt\"", "obfuscation"],
  ["powershell", "iex \"Get-ChildItem\"", "obfuscation"],
];

test("read-only shell policy allows safe inspection and non-mutating commands", () => {
  for (const [shell, cmd] of ALLOWED_CASES) {
    const res = evaluateReadOnlyShellCommand(cmd, shell);
    assert.equal(res.allowed, true, `Expected ALLOW for [${shell}] ${cmd}, got blocked: ${res.reason}`);
  }
});

test("read-only shell policy blocks file mutations, redirects, admin commands, wrappers, and mutating subcommands", () => {
  for (const [shell, cmd, expectedCat] of BLOCKED_CASES) {
    const res = evaluateReadOnlyShellCommand(cmd, shell);
    assert.equal(res.allowed, false, `Expected BLOCK for [${shell}] ${cmd}`);
    assert.ok(res.reason && res.reason.length > 0, `Blocked command should include a clear reason: ${cmd}`);
    if (expectedCat) {
      assert.equal(res.category, expectedCat, `Category mismatch for [${shell}] ${cmd}: got ${res.category}`);
    }
  }
});

test("read-only shell policy safely rewrites single git diff and rg commands", () => {
  const gitRes = evaluateReadOnlyShellCommand("git diff --stat", "bash");
  assert.equal(gitRes.allowed, true);
  assert.ok(gitRes.command?.includes("--no-pager") && gitRes.command?.includes("--no-ext-diff"));

  const rgRes = evaluateReadOnlyShellCommand("rg foo src", "bash");
  assert.equal(rgRes.allowed, true);
  assert.ok(rgRes.command?.includes("--no-config"));
});

test("workspace-write shell policy allows normal build/edit commands but blocks catastrophic commands", () => {
  assert.equal(evaluateWorkspaceWriteShellCommand("npm run build").allowed, true);
  assert.equal(evaluateWorkspaceWriteShellCommand("git commit -m 'ok'").allowed, true);
  assert.equal(evaluateWorkspaceWriteShellCommand("rm -rf /").allowed, false);
  assert.equal(evaluateWorkspaceWriteShellCommand("shutdown /s /t 0").allowed, false);
  assert.equal(evaluateWorkspaceWriteShellCommand("git push --force").allowed, false);
  assert.equal(evaluateWorkspaceWriteShellCommand("git reset --hard").allowed, false);
  assert.equal(evaluateWorkspaceWriteShellCommand("Remove-Item -Recurse C:\\Windows").allowed, false);
});
