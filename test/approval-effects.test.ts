import { test } from 'node:test';
import assert from 'node:assert/strict';
import { approvalPresentation } from '../src/agents/approval.js';
import { CardRegistry } from '../src/channels/cards.js';
import { larkCard } from '../src/channels/lark-cards.js';
import { wecomCard } from '../src/channels/wecom-cards.js';
import { dingCardData } from '../src/channels/dingtalk-cards.js';
import { incoming } from './helpers.js';
import type { Interaction } from '../src/core/types.js';
import { randomUUID } from 'node:crypto';

const present = (command: string) => approvalPresentation({ command, cwd: '/work' }, '/work');
test('compound and wrapped requests lead with the impactful operation and retain all recognized effects', () => {
  for (const [command, operation, object] of [
    ['uv run --no-sync pytest -q && rm -rf ./output', '删除文件或目录', './output'],
    ['sudo systemctl restart demo.service', '以提升权限执行命令', 'demo.service'],
    ['git push origin main', '推送 Git 远程仓库', 'origin main'],
    ['npm publish --access public', '发布软件包', 'public'],
    ['chmod 777 ./output', '修改文件权限或所有者', './output'],
    ["psql -c 'DELETE FROM demo_records WHERE id=42'", '删除数据库数据或结构', 'demo_records'],
    ['docker compose restart api', '修改容器或容器服务', 'api'],
    [`/bin/sh -c 'rm -rf ./output' && echo done`, '删除文件或目录', './output'],
    ['kubectl delete deployment demo', '修改 Kubernetes 资源', 'demo'],
    [
      "python3 -c \"import subprocess; subprocess.run(['rm','-rf','./output'])\"",
      '删除文件或目录',
      './output',
    ],
    [
      'python3 -c "cursor.execute(\'UPDATE demo_records SET value=42\')"',
      '修改数据库数据或结构',
      'demo_records',
    ],
  ]) {
    const r = present(command!);
    assert.ok(r.approvalSummary!.operation.startsWith(operation!), command);
    assert.ok(JSON.stringify(r.approvalSummary).includes(object!), command);
    assert.equal(r.approvalSections![0]!.value, command);
    assert.doesNotMatch(JSON.stringify(r.approvalSummary), /安全|自动批准|只读/);
  }
  const mixed = present('uv run --no-sync pytest -q && rm -rf ./output').approvalSummary!;
  assert.match(JSON.stringify(mixed.facts), /pytest/);
  assert.match(mixed.operation, /另含/);
  const summary = present('launchctl kickstart -k gui/$UID/com.example.worker').approvalSummary!;
  assert.match(summary.operation, /系统服务重启/);
  assert.match(JSON.stringify(summary.facts), /com\.example\.worker/);
});

test('network summaries show submission semantics and targets while omitting credentials and bodies', () => {
  const r = present(
    "curl -fsS -XPOST -H 'Authorization: Bearer PRIVATE_VALUE' --data='PRIVATE_BODY' 'http://user:PRIVATE_PASSWORD@127.0.0.1:8780/api/jobs?token=PRIVATE_QUERY' -o artifacts/reply.json",
  );
  const summary = JSON.stringify(r.approvalSummary);
  assert.match(summary, /提交数据/);
  assert.match(summary, /127\.0\.0\.1:8780\/api\/jobs/);
  assert.match(summary, /artifacts\/reply.json/);
  assert.doesNotMatch(summary, /PRIVATE_/);
  assert.match(r.detail, /PRIVATE_BODY/); // Only the explicit complete-request view retains the original.
  assert.match(
    present('curl -XDELETE http://127.0.0.1:8780/api/jobs/1').approvalSummary!.operation,
    /删除远端/,
  );
  assert.match(
    present('curl -K options.conf http://127.0.0.1:8780/api/status').approvalSummary!.operation,
    /未解析/,
  );
  assert.match(
    present(
      'curl --max-time 10 http://127.0.0.1:8780/api/status --next -XPOST http://127.0.0.1:8780/api/start',
    ).approvalSummary!.operation,
    /提交数据/,
  );
  const upload = present('curl -T ./report.csv https://files.example.org/upload');
  assert.match(JSON.stringify(upload.approvalSummary), /发送本地文件/);
  assert.match(JSON.stringify(upload.approvalSummary), /report\.csv/);
  const redirect = present('curl -L http://127.0.0.1:8780/api/status');
  assert.match(JSON.stringify(redirect.approvalSummary), /目的地址由服务响应决定/);
});

test('examples, comments, unknown scripts and dynamic targets are not presented as proven service actions', () => {
  for (const command of [
    "echo 'rm -rf ./output'",
    'echo hello # note; rm -rf ./output',
    `python3 -c 'notes="""subprocess.run(["rm", "-rf", "./output"])"""'`,
    `python3 -c 'items.remove("example")'`,
    'uv run custom-tool task.json',
  ])
    assert.doesNotMatch(present(command).approvalSummary!.operation, /删除|系统服务/);
  const dynamic = present(
    `python3 -c "import subprocess; label='com.example.worker'; label=lookup(); subprocess.run(['launchctl','kickstart','-k',label])"`,
  );
  assert.match(JSON.stringify(dynamic.approvalSummary), /动态目标/);
  assert.doesNotMatch(
    JSON.stringify(dynamic.approvalSummary!.facts.filter((f) => f.label !== '命令预览')),
    /com\.example\.worker/,
  );
});

test('native file changes distinguish deletion and rename targets from generic edits', () => {
  const r = approvalPresentation(
    {
      changes: {
        '/work/obsolete.txt': { kind: 'delete' },
        '/work/old.txt': { kind: { type: 'update', movePath: '/work/new.txt' } },
      },
    },
    '/work',
  );
  assert.match(r.approvalSummary!.operation, /删除文件/);
  assert.match(r.approvalSummary!.operation, /移动或重命名/);
  assert.match(JSON.stringify(r.approvalSummary!.facts), /new\.txt/);
});

test('all card renderers preserve the semantic operation even when risk and policy are present', () => {
  const command = 'systemctl restart demo.service';
  const r: Interaction = {
    id: randomUUID(),
    sessionId: randomUUID(),
    kind: 'approval',
    title: 'Native tool permission',
    createdAt: Date.now(),
    ...present(command),
    approvalRisk: {
      level: 'high',
      rule: 'test',
      reason: '需要确认系统服务影响',
      automatic: false,
      version: '1',
      fingerprint: 'example',
    },
    approvalContext: { label: '常规操作自动批准', description: '高风险转人工' },
  };
  const p = new CardRegistry().open(incoming(''), r, () => {}).cards[0]!;
  const lark = larkCard(p) as any;
  assert.match(lark.header.title.content, /系统服务/);
  const wecom = wecomCard(p);
  assert.match(wecom.main_title!.title!, /系统服务/);
  assert.match(wecom.sub_title_text!, /系统服务/);
  assert.match(JSON.stringify(wecom.horizontal_content_list), /demo\.service/);
  assert.ok(wecom.horizontal_content_list!.length <= 6);
  assert.match(dingCardData(p).title!, /系统服务/);
  p.status = '审批已超时，未批准';
  assert.match((larkCard(p) as any).header.title.content, /系统服务/);
  assert.match(wecomCard(p).main_title!.title!, /系统服务/);
});
