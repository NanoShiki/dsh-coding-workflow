import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import { StateFile } from './storage.js';
import { Workflow } from './workflow.js';

const TOOL = 'coding_workflow';
const ACTIONS = [
  'get', 'document', 'summary', 'dispatch', 'add-task', 'start-execution',
  'progress', 'write', 'decision', 'shared-note', 'finish',
];
const DESCRIPTION = `Coordinate an active DSH Coding Workflow Change. Use get {} for phase, tasks and session links. Use document {document, taskId?} with requirements, macro, tasks, shared, index or design.
Manager actions: summary {summary}; dispatch {stage, taskId?, instructions?, retry?}; add-task {id,title,description,criteria,dependencies?} after planning; start-execution {}. Change stages are requirements, macro, planning. Task stages are design, implementation, review. Use retry only after checking that the child needs more work. The Manager only coordinates. It never develops or writes design documents.
Worker actions: progress {percent,summary}; write {markdown} for requirements, macro, planning or design deliverables; decision {note}; shared-note {note} for task notes; finish {summary,outcome?}, where review outcome is pass, revise-code or revise-design. Workers can update only their active node. The human confirms macro design, task design and acceptance in the Change panel.`;
const MANAGER = 'You are the manager of one DSH Coding Workflow Change. First call coding_workflow get. Only use coding_workflow to maintain the Change overview, dispatch native child sessions, and register the tasks proposed by the planning child. Delegate all requirements work, design, implementation and review. Never edit project files, develop, design, or approve on the user’s behalf. Ask the user in chat when a decision is needed. After dispatching, end the turn if only a child result remains. After a human decision, the user may ask you to continue.';

function object(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a JSON object.');
  return value;
}

class CodingWorkflow extends TypertRemoteService {
  static inject = ['profileContext', 'sessionController', 'workspaceRegistry', 'tools', 'systemPrompt', 'subagents', 'sandboxPolicy'];

  constructor(ctx) {
    super(ctx, 'codingWorkflow');
    initializeRemote.call(this);
    const storage = new StateFile(join(ctx.profileContext.dir, 'data', 'coding-workflow'));
    const provider = () => ctx.subagents.getProvider('spawn');
    this.workflow = undefined;
    this.ready = storage.load().then(changes => {
      const host = {
        workspace: id => ctx.workspaceRegistry.get(id),
        workspaces: () => ctx.workspaceRegistry.list().map(({ id, title, path }) => ({ id, title, path })),
        canDispatch: () => typeof provider()?.prepareContinuable === 'function',
        interrupt: id => ctx.subagents.interrupt(id, { kind: 'user' }),
        async createManager(change) {
          const { sessionId } = await ctx.sessionController.create({ workspaceId: change.workspaceId, sessionId: change.managerId });
          if (sessionId !== change.managerId) throw new Error('The reserved Manager session could not be restored.');
          const title = Array.from(change.title.replace(/\s+/g, ' ')).slice(0, 60).join('');
          await ctx.sessionController.rename({ sessionId, title: `${title} · Manager` }).catch(error => {
            ctx.logger?.warn?.('Could not name the Change Manager session: %s', error.message);
          });
        },
        async dispatch({ parent, sessionId, priorAttempt, prompt, label, signal }) {
          const content = [{ type: 'text', text: prompt }];
          if (priorAttempt) {
            const descendants = await ctx.subagents.listDescendants(parent.id, signal);
            if (descendants.some(entry => entry.id === sessionId && entry.parentId === parent.id)) {
              await ctx.subagents.sendMessage(parent, sessionId, content, { signal });
              return null;
            }
          }
          return ctx.subagents.startActivation({
            parent, provider: 'spawn', childId: sessionId, label, prompt: content, delivery: 'parent',
            maxDepth: ctx.subagents.resolveMaxDepth(), signal,
          });
        },
        error: error => ctx.logger?.warn?.('Coding Workflow: %s', error.message),
      };
      this.workflow = new Workflow(storage, changes, host);
      return this.workflow;
    });
    void this.ready.catch(error => ctx.logger?.warn?.('Coding Workflow state failed to load: %s', error.message));
    ctx.tools.guard(exec => {
      if (exec.agent && exec.name !== TOOL && !this.workflow) return 'Coding Workflow is loading or its state is unavailable.';
      if (exec.name === TOOL) return;
      const identity = this.workflow?.identity(exec.agent?.id);
      if (identity?.role === 'manager') {
        return 'The Change Manager can only use coding_workflow. Delegate development to a task subagent.';
      }
      if (identity?.role === 'worker' && !this.workflow.isActive(identity)) {
        return 'This child’s workflow stage is paused or finished. Use coding_workflow to read the current state.';
      }
    });
    ctx.systemPrompt.section({
      name: 'coding-workflow', order: 500, interpolate: false,
      text: ({ agent }) => this.workflow?.identity(agent?.id)?.role === 'manager' ? MANAGER : '',
    });
    ctx.tools.register(defineTool({
      name: TOOL,
      description: DESCRIPTION,
      parameters: {
        action: { type: 'string', enum: ACTIONS, required: true, description: 'Workflow action.' },
        params: { type: 'json', description: 'Arguments for this action.' },
      },
      output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute: async ({ action, params = {} }, exec) => {
        exec.signal.throwIfAborted();
        if (!exec.agent) throw new Error('This action requires a DSH agent session.');
        const workflow = await this.ready;
        const identity = workflow.identity(exec.agent.id);
        if (!identity) throw new Error('This session is not part of a Change.');
        if (['add-task', 'write', 'decision', 'shared-note', 'finish'].includes(action)) {
          const policy = ctx.sandboxPolicy.resolve({ session: exec.agent.session });
          const change = workflow.get(identity.changeId);
          const allowed = policy.mode === 'danger-full-access' ||
            (policy.mode === 'workspace-write' && await realpath(policy.workspaceRoot) === change.workspacePath);
          if (!allowed) throw new Error('Writing workflow documents requires write access to this Change workspace.');
        }
        exec.signal.throwIfAborted();
        return workflow.agent(action, object(params), exec.agent, exec.signal);
      },
    }));
  }

  async owner(action, params) {
    const principal = this.ctx.invocation?.peer?.principal;
    if (principal?.kind !== 'owner') throw new Error('Only the DSH owner may access the Change panel.');
    const workflow = await this.ready;
    return workflow.owner(action, object(params));
  }
}

let initializeRemote;
Remote(CodingWorkflow.prototype.owner, {
  kind: 'method', name: 'owner', static: false, private: false,
  addInitializer(initialize) { initializeRemote = initialize; },
});

export default CodingWorkflow;
