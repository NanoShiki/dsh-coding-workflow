import { randomUUID } from 'node:crypto';
import {
  DECISIONS, DESIGN, INDEX, MACRO, REQUIREMENTS, SHARED, TASKS,
  editDocument, initializeChange, initializeTask, readDocument,
} from './storage.js';

const CHANGE_STAGES = ['requirements', 'macro', 'planning'];
const TASK_STAGES = ['design', 'implementation', 'review'];
const STAGE_GUIDANCE = {
  requirements: '整理原始需求，列出待澄清项、范围和可验收目标。不要替用户决定关键取舍。成果写入 requirements。',
  macro: '与用户讨论项目现状、可行性、架构、边界和风险，不展开到具体代码细节。方案写入 macro，关键取舍用 decision 追加。',
  planning: '按通过的宏观方案拆分可独立验收的小任务，列出每个任务的目标、范围、验收条件和依赖。成果写入 tasks，告知 Manager 据此建任务。',
  design: '设计当前任务的接口、数据结构、类或模块与测试方案。与用户讨论关键取舍，方案写入 design，决策用 decision 追加。不要实现。',
  implementation: '读取已批准的设计，按范围实现并运行测试。报告主要代码变更和验证结果。设计无法落地时报告阻塞，不要擅自扩大改动。',
  review: '独立审查当前任务的实现、已批准的设计和验收条件，不修改项目代码。完成时用 pass、revise-code 或 revise-design 记录结论和依据。',
};

const DOCUMENTS = {
  requirements: [REQUIREMENTS, false], macro: [MACRO, false], tasks: [TASKS, false],
  shared: [SHARED, false], index: [INDEX, true], design: [DESIGN, true],
};

function text(value, name, limit = 4000) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) {
    throw new Error(`${name} must contain 1–${limit} characters.`);
  }
  return value.trim();
}

function key(value, name) {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/.test(value)) {
    throw new Error(`${name} must start with a lowercase letter and contain only lowercase letters, digits or hyphens (max 48).`);
  }
  return value;
}

function formatLine(value) {
  return value.replace(/[\r\n]+/g, ' ');
}

function appendEntry(prior, author, note) {
  return `${prior.trimEnd()}\n\n- ${new Date().toISOString()} · ${author} · ${formatLine(note)}\n`;
}

function setSection(prior, heading, body) {
  const index = prior.indexOf(`\n${heading}\n`);
  if (index === -1) throw new Error(`Document section is missing: ${heading}`);
  return `${prior.slice(0, index)}\n${heading}\n\n${body}\n`;
}

function appendDecision(prior, actor, note) {
  if (!prior.includes(`\n${DECISIONS}\n`)) throw new Error('The decision log heading is missing.');
  return appendEntry(prior, actor, note);
}

function writeMacro(prior, body) {
  const heading = `\n${DECISIONS}\n`;
  const start = prior.lastIndexOf(heading);
  if (start === -1) throw new Error('The decision log heading is missing.');
  return `# 宏观设计方案\n\n${body}\n${prior.slice(start)}`;
}

function stateLabel(change) {
  const done = change.tasks.filter(task => task.phase === 'accepted').length;
  return { done, total: change.tasks.length, phase: change.phase };
}

function phaseForTask(change, task) {
  return change.phase === 'execution' && task.dependencies.every(id => change.tasks.find(item => item.id === id)?.phase === 'accepted')
    ? task.phase : null;
}

function requireStage(change, task, stage) {
  const expected = task ? phaseForTask(change, task) : change.phase;
  if (stage !== expected) throw new Error('This stage is not available. Check the workflow phase and task dependencies.');
}

function target(change, taskId) {
  if (taskId === undefined || taskId === null) return null;
  const task = change.tasks.find(item => item.id === taskId);
  if (!task) throw new Error('Task not found in this Change.');
  return task;
}

function taskStagePhase(stage, outcome) {
  if (stage === 'design') return 'design-gate';
  if (stage === 'implementation') return 'review';
  if (outcome === 'pass') return 'acceptance';
  return outcome === 'revise-design' ? 'design' : 'implementation';
}

function invalidate(task, from) {
  for (const stage of TASK_STAGES.slice(TASK_STAGES.indexOf(from))) {
    const node = task.nodes[stage];
    if (node) node.status = 'queued';
  }
  task.phase = from;
}

export class Workflow {
  constructor(storage, changes, host) {
    this.storage = storage;
    this.changes = changes;
    this.host = host;
    this.queue = Promise.resolve();
    this.dispatching = new Set();
  }

  async mutate(changeId, operation) {
    const next = this.queue.then(async () => {
      const changes = structuredClone(this.changes);
      const change = changes.find(item => item.id === changeId);
      const rollbacks = [];
      const defer = undo => rollbacks.push(undo);
      try {
        const value = await operation(change, changes, defer);
        await this.storage.commit(changes);
        this.changes = changes;
        return value;
      } catch (error) {
        const failures = [];
        for (const undo of rollbacks.reverse()) {
          try { await undo(); } catch (failure) { failures.push(failure); }
        }
        if (failures.length) throw new AggregateError([error, ...failures], 'Workflow update and document rollback failed.');
        throw error;
      }
    });
    this.queue = next.catch(() => {});
    return next;
  }

  identity(sessionId) {
    if (!sessionId) return null;
    for (const change of this.changes) {
      if (change.managerId === sessionId) return { role: 'manager', changeId: change.id };
      const stages = [[null, change.nodes], ...change.tasks.map(task => [task.id, task.nodes])];
      for (const [taskId, nodes] of stages) {
        for (const [stage, node] of Object.entries(nodes)) {
          if (node.sessionId === sessionId) return { role: 'worker', changeId: change.id, taskId, stage };
        }
      }
    }
    return null;
  }

  list(workspaceId) {
    return this.changes.filter(change => change.workspaceId === workspaceId).map(change => ({
      id: change.id, slug: change.slug, title: change.title, ...stateLabel(change),
    }));
  }

  get(id) {
    const change = this.changes.find(item => item.id === id);
    if (!change) throw new Error('Change not found.');
    return change;
  }

  isActive({ changeId, taskId, stage }) {
    const change = this.get(changeId);
    const task = target(change, taskId);
    const node = (task?.nodes ?? change.nodes)[stage];
    return (task ? phaseForTask(change, task) : change.phase) === stage &&
      ['running', 'retry'].includes(node?.status);
  }

  async create({ workspaceId, title, slug, request }) {
    const workspace = this.host.workspace(workspaceId);
    if (!workspace) throw new Error('Select a DSH workspace.');
    title = text(title, 'title', 100);
    slug = key(slug, 'slug');
    request = text(request, 'requirements', 20000);
    const id = await this.mutate(null, async (_change, changes, defer) => {
      if (changes.some(change => change.workspacePath === workspace.path && change.slug === slug)) {
        throw new Error('That Change already exists in this workspace.');
      }
      const change = {
        id: randomUUID(), workspacePath: workspace.path, workspaceId, slug, title,
        managerId: randomUUID(), ready: false, summary: '', phase: 'requirements', nodes: {}, tasks: [],
      };
      defer(await initializeChange(change, request));
      changes.unshift(change);
      return change.id;
    });
    // The pending Change and its reserved manager ID survive an interrupted create.
    await this.ensureManager(id);
    return this.get(id);
  }

  async ensureManager(id) {
    if (this.get(id).ready) return this.get(id).managerId;
    return this.mutate(id, async change => {
      if (!change.ready) {
        await this.host.createManager(change);
        change.ready = true;
      }
      return change.managerId;
    });
  }

  async owner(action, args) {
    if (action === 'projects') return this.host.workspaces();
    if (action === 'context') {
      const identity = this.identity(args.sessionId);
      if (!identity) return null;
      const change = this.get(identity.changeId);
      const workspace = this.host.workspace(change.workspaceId);
      return { ...identity, change, project: workspace ? { id: workspace.id, title: workspace.title } : null };
    }
    if (action === 'create') return this.create(args);
    const { workspaceId, changeId } = args;
    if (!this.host.workspace(workspaceId)) throw new Error('Select an existing DSH workspace.');
    if (action === 'list') return { changes: this.list(workspaceId), subagentsEnabled: this.host.canDispatch() };
    if (!['get', 'document', 'manager', 'decide'].includes(action)) throw new Error('Unknown owner action.');
    const change = this.changes.find(item => item.id === changeId && item.workspaceId === workspaceId);
    if (!change) throw new Error('Change not found in this project.');
    if (action === 'document') return this.document(change, args.taskId, args.document);
    if (action === 'manager') return this.ensureManager(changeId);
    if (action === 'decide') return this.decide(args);
    return change;
  }

  document(change, taskId, name) {
    const spec = Object.hasOwn(DOCUMENTS, name) ? DOCUMENTS[name] : undefined;
    if (!spec) throw new Error('Unknown document.');
    const [filename, taskScoped] = spec;
    const task = taskScoped ? target(change, taskId) : null;
    if (taskScoped && !task) throw new Error('Choose a task document.');
    return readDocument(change, task, filename);
  }

  async decide({ changeId, taskId, choice, note }) {
    note = text(note, 'decision', 4000);
    const interrupted = [];
    const result = await this.mutate(changeId, async (change, _changes, defer) => {
      if (!change) throw new Error('Change not found.');
      const task = target(change, taskId);
      if (!task && ['macro-gate', 'planning', 'execution'].includes(change.phase)) {
        if (change.phase === 'macro-gate' && choice === 'approve') {
          change.phase = change.executionStarted ? 'execution' : 'planning';
        } else if (choice === 'revise-design') {
          change.phase = 'macro';
          change.nodes.macro.status = 'queued';
          if (change.nodes.planning && change.nodes.planning.status !== 'reported') {
            if (change.nodes.planning.published) interrupted.push(change.nodes.planning.sessionId);
            change.nodes.planning.status = 'queued';
          }
          for (const item of change.tasks) {
            if (item.phase === 'accepted') continue;
            for (const node of Object.values(item.nodes)) {
              if (node.status === 'running' && node.published) interrupted.push(node.sessionId);
            }
            invalidate(item, 'design');
          }
        } else {
          throw new Error('This macro design decision is not available.');
        }
        defer(await editDocument(change, null, MACRO, prior => appendDecision(prior, '人工 · ' + choice, note)));
        change.gateNote = note;
        return change;
      }
      if (task && ['design-gate', 'acceptance'].includes(phaseForTask(change, task))) {
        if (choice === 'approve') {
          task.phase = task.phase === 'design-gate' ? 'implementation' : 'accepted';
          if (change.tasks.every(item => item.phase === 'accepted')) change.phase = 'complete';
        } else if (choice === 'revise-design' || (task.phase === 'acceptance' && choice === 'revise-code')) {
          invalidate(task, choice === 'revise-design' ? 'design' : 'implementation');
        } else {
          throw new Error('This task decision is not available.');
        }
        defer(await editDocument(change, task, INDEX, prior => appendDecision(prior, '人工 · ' + choice, note)));
        task.gateNote = note;
        return change;
      }
      throw new Error('The Change or task is not awaiting this decision.');
    });
    for (const sessionId of interrupted) {
      try { this.host.interrupt(sessionId); } catch (error) { this.host.error(error); }
    }
    return result;
  }

  async agent(action, args, agent, signal) {
    const identity = this.identity(agent.id);
    if (!identity) throw new Error('Open or create a Change in the workflow panel to use this tool.');
    const { changeId, role, taskId, stage } = identity;
    if (action === 'get') return this.get(changeId);
    if (action === 'document') {
      if (role === 'worker' && args.taskId !== undefined && args.taskId !== taskId) throw new Error('Only your own task documents are available here.');
      return this.document(this.get(changeId), role === 'worker' ? taskId : args.taskId, args.document);
    }
    if (role === 'manager') {
      if (action === 'dispatch') return this.dispatch(changeId, args, agent, signal);
      return this.manage(changeId, action, args);
    }
    return this.report(changeId, taskId, stage, agent.id, action, args);
  }

  async manage(changeId, action, args) {
    return this.mutate(changeId, async (change, _changes, defer) => {
      if (action === 'summary') {
        change.summary = text(args.summary, 'summary', 4000);
      } else if (action === 'add-task') {
        if (change.phase !== 'planning' || change.nodes.planning?.status !== 'reported') {
          throw new Error('Wait for the planning subagent to finish before adding tasks.');
        }
        const id = key(args.id, 'task id');
        if (change.tasks.some(task => task.id === id)) throw new Error('Task id already exists.');
        if (!Array.isArray(args.criteria) || args.criteria.length < 1 || args.criteria.length > 20) {
          throw new Error('Provide 1–20 acceptance criteria.');
        }
        const dependencies = args.dependencies ?? [];
        if (!Array.isArray(dependencies) || dependencies.some(dep => !change.tasks.some(task => task.id === dep))) {
          throw new Error('Dependencies must refer to existing tasks in this Change.');
        }
        const task = {
          id, title: formatLine(text(args.title, 'title', 100)), description: text(args.description, 'description'),
          criteria: args.criteria.map(item => formatLine(text(item, 'criterion', 500))),
          dependencies: [...new Set(dependencies)], phase: 'design', progress: 0, summary: '', nodes: {},
        };
        defer(await initializeTask(change, task));
        const entry = `- [${task.id}](tasks/${task.id}/index.md) · ${task.title}`;
        defer(await editDocument(change, null, TASKS, prior => `${prior.trimEnd()}\n\n${entry}\n`));
        change.tasks.push(task);
      } else if (action === 'start-execution') {
        if (change.phase !== 'planning' || change.nodes.planning?.status !== 'reported' || !change.tasks.length) {
          throw new Error('Execution requires a reported plan and at least one task.');
        }
        change.phase = 'execution';
        change.executionStarted = true;
      } else {
        throw new Error('Only Change coordination actions are available to the Manager.');
      }
      return change;
    });
  }

  async dispatch(changeId, { taskId, stage, instructions, retry }, agent, signal) {
    const nodeKey = JSON.stringify([changeId, taskId ?? null, stage]);
    if (this.dispatching.has(nodeKey)) throw new Error('This stage is already being dispatched.');
    if (!this.host.canDispatch()) throw new Error('Enable the DSH continuable in-process subagent provider (spawn).');
    if (instructions !== undefined) instructions = text(instructions, 'instructions', 8000);
    const stages = taskId == null ? CHANGE_STAGES : TASK_STAGES;
    if (!stages.includes(stage)) throw new Error('Unknown workflow stage.');
    this.dispatching.add(nodeKey);
    let reserved;
    try {
      reserved = await this.mutate(changeId, (change) => {
        const task = target(change, taskId);
        requireStage(change, task, stage);
        const nodes = task?.nodes ?? change.nodes;
        const prior = nodes[stage];
        if (prior?.status === 'reported' || (prior?.status === 'running' && retry !== true)) {
          throw new Error('Stage already dispatched. Use retry only when the child needs to resume.');
        }
        const node = {
          sessionId: prior?.sessionId ?? randomUUID(), attempt: (prior?.attempt ?? 0) + 1,
          status: 'running', published: prior?.published ?? false,
        };
        if (task) task.progress = 0;
        nodes[stage] = node;
        return { change, task, node };
      });
      signal.throwIfAborted();
      const { change, task, node } = reserved;
      const folder = `changes/${change.slug}`;
      const prompt = [
        `你是 Change「${change.title}」的 ${stage} 子代理。`, STAGE_GUIDANCE[stage],
        `Change 文件目录：${folder}。`,
        task && `任务：${task.title}。任务文件：${folder}/tasks/${task.id}/index.md 和 design.md。`,
        (task?.gateNote ?? change.gateNote) && `最近的反馈：${task?.gateNote ?? change.gateNote}`,
        '使用 coding_workflow 的 get/document 了解本次范围；用 progress 报告进展，用 finish 提交成果。人工确认由用户在面板中完成。',
        instructions && `Manager 补充说明：${instructions}`,
      ].filter(Boolean).join('\n\n');
      const activation = await this.host.dispatch({
        parent: agent, sessionId: node.sessionId, priorAttempt: node.attempt > 1, prompt,
        label: formatLine((task ? `${task.title} · ` : '') + stage), signal,
      });
      if (activation) {
        const reconcile = () => this.markRetry(changeId, taskId, stage, node.attempt);
        void activation.result.then(reconcile, reconcile).catch(error => this.host.error(error));
      }
      await this.mutate(changeId, change => {
        const current = (target(change, taskId)?.nodes ?? change.nodes)[stage];
        if (current?.sessionId === node.sessionId) current.published = true;
      });
      return { sessionId: node.sessionId, stage, taskId: taskId ?? null };
    } catch (error) {
      if (reserved) await this.markRetry(changeId, taskId, stage, reserved.node.attempt);
      throw error;
    } finally {
      this.dispatching.delete(nodeKey);
    }
  }

  async markRetry(changeId, taskId, stage, attempt) {
    await this.mutate(changeId, change => {
      const task = target(change, taskId);
      const node = (task?.nodes ?? change.nodes)[stage];
      if (node?.attempt === attempt && node.status === 'running') node.status = 'retry';
    });
  }

  async report(changeId, taskId, stage, sessionId, action, args) {
    return this.mutate(changeId, async (change, _changes, defer) => {
      const task = target(change, taskId);
      requireStage(change, task, stage);
      const node = (task?.nodes ?? change.nodes)[stage];
      if (node?.sessionId !== sessionId || !['running', 'retry'].includes(node.status)) {
        throw new Error('This child does not own the active node.');
      }
      if (action === 'progress') {
        if (!Number.isInteger(args.percent) || args.percent < 0 || args.percent > 100) throw new Error('percent must be an integer from 0 to 100.');
        node.progress = args.percent;
        node.summary = text(args.summary, 'summary');
        if (task) { task.progress = args.percent; task.summary = node.summary; }
      } else if (action === 'write') {
        const body = text(args.markdown, 'markdown', 100000);
        const file = { requirements: REQUIREMENTS, macro: MACRO, planning: TASKS, design: DESIGN }[stage];
        if (!file) throw new Error('This stage reports results through progress, decision, shared-note and finish.');
        defer(await editDocument(change, task, file, prior => {
          if (stage === 'requirements') return setSection(prior, '## 整理结果', body);
          if (stage === 'macro') return writeMacro(prior, body);
          return `${stage === 'design' ? '# 详细设计' : '# 任务管理'}\n\n${body}\n`;
        }));
        node.documentWritten = true;
      } else if (action === 'decision' || action === 'shared-note') {
        const note = text(args.note, 'note');
        if (action === 'shared-note' && !task) throw new Error('Shared notes are for task subagents.');
        if (action === 'decision' && !task && stage !== 'macro') throw new Error('Use the macro design stage for Change decisions.');
        const shared = action === 'shared-note';
        defer(await editDocument(change, shared ? null : task, shared ? SHARED : task ? INDEX : MACRO, prior =>
          shared ? appendEntry(prior, task.id, note) : appendDecision(prior, stage, note)));
      } else if (action === 'finish') {
        const summary = text(args.summary, 'summary');
        if (['requirements', 'macro', 'planning', 'design'].includes(stage) && !node.documentWritten) {
          throw new Error('Write the deliverable document before finishing.');
        }
        if (stage === 'review' && !['pass', 'revise-code', 'revise-design'].includes(args.outcome)) {
          throw new Error('Choose a review outcome: pass, revise-code or revise-design.');
        }
        node.status = 'reported';
        node.progress = 100;
        node.summary = summary;
        if (task) {
          defer(await editDocument(change, task, INDEX, prior => appendDecision(prior, stage, summary)));
          task.gateNote = summary;
          task.summary = summary;
          task.progress = 100;
          const next = taskStagePhase(stage, args.outcome);
          if (stage === 'review' && args.outcome !== 'pass') invalidate(task, next);
          else task.phase = next;
        } else if (stage === 'requirements') {
          change.phase = 'macro';
        } else if (stage === 'macro') {
          change.phase = 'macro-gate';
        }
      } else {
        throw new Error('A subagent can only update its own stage.');
      }
      return { phase: task?.phase ?? change.phase, node, path: `changes/${change.slug}` };
    });
  }
}
