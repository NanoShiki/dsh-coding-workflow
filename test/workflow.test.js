import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { StateFile } from '../storage.js';
import { Workflow } from '../workflow.js';

async function fixture(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'coding-workflow-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = { id: 'workspace', title: 'Example', path: join(root, 'workspace') };
  await mkdir(workspace.path);
  const storage = new StateFile(join(root, 'profile'));
  const host = {
    workspace: id => id === workspace.id ? workspace : null,
    workspaces: () => [workspace],
    createManager: async () => {},
    canDispatch: () => true,
    dispatch: async () => null,
    interrupt: () => {},
    error: error => { throw error; },
  };
  const workflow = new Workflow(storage, await storage.load(), host);
  const change = await workflow.create({
    workspaceId: workspace.id, title: '同步', slug: 'sync', request: '保留未提交的本地草稿。',
  });
  const call = (id, action, args = {}) => workflow.agent(action, args, { id }, new AbortController().signal);
  const manager = (action, args) => call(change.managerId, action, args);
  const child = async (stage, taskId) => (await manager('dispatch', { stage, taskId })).sessionId;
  const owner = (action, args) => workflow.owner(action, { workspaceId: workspace.id, changeId: change.id, ...args });
  const decide = (choice, taskId) => owner('decide', { taskId, choice, note: '用户已核对方案' });
  const document = (name, taskId) => owner('document', { taskId, document: name });
  async function writeFinish(stage, taskId) {
    const id = await child(stage, taskId);
    await assert.rejects(call(id, 'finish', { summary: '无文档' }), /deliverable/);
    await call(id, 'write', { markdown: '设计与验收内容' });
    await call(id, 'finish', { summary: '已提交' });
    return id;
  }
  return { workflow, storage, host, workspace, change, call, manager, child, decide, document, writeFinish };
}

test('native child identities own their nodes, with independent human gates and a resumable review loop', async t => {
  const { change, workflow, manager, call, child, decide, document, writeFinish, storage, host } = await fixture(t);
  await assert.rejects(call('unrelated', 'get'), /Open or create/);
  await assert.rejects(manager('write', { markdown: 'x' }), /coordination/);
  const requirements = await writeFinish('requirements');
  assert.match(await document('requirements'), /保留未提交的本地草稿/);
  const macro = await child('macro');
  await assert.rejects(call(requirements, 'progress', { percent: 10, summary: '别的阶段' }), /not available/);
  await call(macro, 'decision', { note: '决策留在末尾' });
  await call(macro, 'write', { markdown: '减少跨模块耦合' });
  await call(macro, 'finish', { summary: '宏观方案待确认' });
  assert.match(await document('macro'), /减少跨模块耦合[\s\S]*## 决策日志[\s\S]*决策留在末尾/);
  await assert.rejects(manager('dispatch', { stage: 'planning' }), /not available/);
  await assert.rejects(manager('decide', {}), /coordination/);
  await decide('approve');
  await writeFinish('planning');
  const task = id => ({ id, title: id, description: '实现草稿保护', criteria: ['草稿可恢复'] });
  await manager('add-task', task('draft'));
  await manager('add-task', { ...task('followup'), dependencies: ['draft'] });
  assert.match(await document('tasks'), /tasks\/draft\/index.md/);
  await manager('start-execution');
  await assert.rejects(manager('dispatch', { stage: 'design', taskId: 'followup' }), /dependencies/);
  const design = await writeFinish('design', 'draft');
  await assert.rejects(call(design, 'document', { taskId: 'followup', document: 'design' }), /own task/);
  await decide('approve', 'draft');
  const implementation = await child('implementation', 'draft');
  await call(implementation, 'progress', { percent: 35, summary: '已检查现有代码' });
  await call(implementation, 'finish', { summary: '实现和测试完成' });
  const review = await child('review', 'draft');
  await call(review, 'finish', { summary: '补充草稿覆盖用例', outcome: 'revise-code' });
  assert.equal(await child('implementation', 'draft'), implementation);
  await call(implementation, 'shared-note', { note: '草稿在独立存储中维护。' });
  await call(implementation, 'finish', { summary: '测试已补齐' });
  assert.equal(await child('review', 'draft'), review);
  await call(review, 'finish', { summary: '审查通过', outcome: 'pass' });
  await decide('approve', 'draft');
  assert.match(await document('index', 'draft'), /用户已核对方案/);
  assert.match(await document('shared'), /草稿在独立存储/);
  const resumed = new Workflow(storage, await storage.load(), host);
  assert.deepEqual(resumed.identity(review), { role: 'worker', changeId: change.id, stage: 'review', taskId: 'draft' });
  assert.equal(workflow.get(change.id).tasks[0].phase, 'accepted');
  await writeFinish('design', 'followup');
});

test('concurrent dispatch reserves one child; a failed start reuses it', async t => {
  const { change, workflow, manager, host, child } = await fixture(t);
  const attempts = [];
  host.dispatch = async request => {
    attempts.push(request.sessionId);
    if (attempts.length === 1) throw new Error('Start failed');
    return null;
  };
  const result = await Promise.allSettled([child('requirements'), child('requirements')]);
  assert.deepEqual(result.map(item => item.status), ['rejected', 'rejected']);
  assert.equal(attempts.length, 1);
  assert.equal(workflow.get(change.id).nodes.requirements.status, 'retry');
  const retry = await child('requirements');
  assert.deepEqual(attempts, [retry, retry]);
  assert.equal(workflow.get(change.id).nodes.requirements.published, true);
  await assert.rejects(manager('dispatch', { stage: 'requirements' }), /already dispatched/);
});

test('rejects directory traversal and symbolic link targets', async t => {
  const { workspace, workflow, document } = await fixture(t);
  await assert.rejects(workflow.create({
    workspaceId: workspace.id, title: 'Bad', slug: '../example', request: 'bad',
  }), /slug/);
  const requirements = join(workspace.path, 'changes', 'sync', '需求清单.md');
  await rm(requirements);
  await symlink(join(workspace.path, 'changes', 'sync', '技术文档.md'), requirements);
  await assert.rejects(document('requirements'), /regular file/);
});

test('reopening macro design pauses active children and requires design confirmation again', async t => {
  const { workflow, host, change, manager, writeFinish, decide, child, call } = await fixture(t);
  await writeFinish('requirements');
  const macro = await writeFinish('macro');
  await decide('approve');
  await writeFinish('planning');
  await manager('add-task', { id: 'active', title: '同步', description: '处理中', criteria: ['测试完成'] });
  await manager('start-execution');
  const design = await child('design', 'active');
  const interrupted = [];
  host.interrupt = id => interrupted.push(id);
  await decide('revise-design');
  assert.deepEqual(interrupted, [design]);
  assert.equal(workflow.isActive(workflow.identity(design)), false);
  await assert.rejects(call(design, 'progress', { percent: 12, summary: '旧设计' }), /not available/);
  assert.equal(await writeFinish('macro'), macro);
  await decide('approve');
  assert.equal(workflow.get(change.id).phase, 'execution');
  assert.equal(await child('design', 'active'), design);
});

test('existing workspaces are listed as projects and Changes stay in their owning project', async t => {
  const { workflow, host, workspace, change, storage } = await fixture(t);
  const other = { id: 'other-project', title: workspace.title, path: join(workspace.path, '..', 'other-project') };
  await mkdir(other.path);
  host.workspaces = () => [workspace, other];
  host.workspace = id => host.workspaces().find(item => item.id === id);
  const projects = await workflow.owner('projects', {});
  assert.deepEqual(projects, [workspace, other]);
  assert.deepEqual((await workflow.owner('list', { workspaceId: other.id })).changes, []);
  await assert.rejects(workflow.owner('list', {}), /existing DSH workspace/);

  const otherChange = await workflow.owner('create', {
    workspaceId: other.id, slug: change.slug, title: '另一个项目', request: '另一个项目的需求。',
  });
  const reloaded = new Workflow(storage, await storage.load(), host);
  for (const [projectId, expected] of [[workspace.id, change], [other.id, otherChange]]) {
    const result = await reloaded.owner('list', { workspaceId: projectId });
    assert.deepEqual(result.changes.map(item => item.id), [expected.id]);
    const context = await reloaded.owner('context', { sessionId: expected.managerId });
    assert.equal(context.project.id, projectId);
    assert.equal(context.change.id, expected.id);
  }
  for (const action of ['get', 'document', 'manager', 'decide']) {
    await assert.rejects(reloaded.owner(action, { workspaceId: workspace.id, changeId: otherChange.id }), /not found in this project/);
  }
});
