window.__ModuleLoader__.load({
  id: '@nanoshiki/dsh-coding-workflow',
  factory(require) {
    const React = require('react');
    const { createElement: h, useCallback, useEffect, useState } = React;
    const ID = 'coding-workflow';
    const phases = {
      requirements: '需求整理', macro: '宏观设计', 'macro-gate': '等待确认宏观设计', planning: '任务拆分',
      execution: '执行中', complete: '已完成', design: '详细设计', 'design-gate': '等待确认详细设计',
      implementation: '代码实现', review: 'AI 审查', acceptance: '等待人工验收', accepted: '已验收',
    };
    const documents = {
      requirements: '需求清单', macro: '宏观设计方案', tasks: '任务管理', shared: '共享技术文档',
      index: '任务描述与决策', design: '详细设计',
    };
    const changeNodes = [['requirements', '需求整理'], ['macro', '宏观设计'], ['macro-gate', '人工确认'], ['planning', '任务拆分']];
    const taskNodes = [['design', '详细设计'], ['design-gate', '人工确认'], ['implementation', '代码实现'], ['review', 'AI 审查'], ['acceptance', '人工验收']];
    const buildInitialForm = () => ({ title: '', slug: '', request: '' });

    function useQuery(fetch, dependencies, interval = 0) {
      const [result, setResult] = useState({});
      useEffect(() => {
        let mounted = true;
        let timer;
        async function refresh() {
          try {
            const data = await fetch();
            if (mounted) setResult({ data });
          } catch (error) {
            if (mounted) setResult(previous => ({ ...previous, error: error.message }));
          } finally {
            if (mounted && interval) timer = setTimeout(refresh, interval);
          }
        }
        void refresh();
        return () => { mounted = false; clearTimeout(timer); };
      }, dependencies);
      return result;
    }

    function currentSession(ctx) {
      return Object.values(ctx.sessions.list.getSnapshot().byId)
        .find(session => (session.retainedBy.mainView ?? 0) > 0)?.id;
    }

    function errorMessage(error) {
      return error && h('p', { className: 'cw-error', role: 'alert' }, error);
    }

    function button(label, onClick, extra = {}) {
      return h('button', { type: 'button', onClick, ...extra }, label);
    }

    function StageFlow({ labels, nodes, phase, open, gate, order, blocked }) {
      return h('ol', { className: 'cw-flow', 'aria-label': '工作流节点' }, labels.map(([key, label]) => {
        const node = nodes[key];
        const human = key.endsWith('gate') || key === 'acceptance';
        const current = phase === key;
        const passed = human && order.indexOf(phase) > order.indexOf(key);
        const active = current && !blocked;
        const ready = Boolean(node?.published);
        const status = node?.status;
        const progress = typeof node?.progress === 'number' ? ` · ${node.progress}%` : '';
        const caption = human
          ? active ? '等待你处理' : passed ? '已确认' : '人工确认'
          : status === 'reported' ? '已提交结果' : status === 'running' ? '子代理处理中' + progress :
            status === 'retry' ? '等待继续' : ready ? '查看历史会话' : '等待 Manager 指派';
        return h('li', { key },
          h('button', {
            type: 'button', className: 'cw-node' + (active ? ' cw-active' : ''),
            disabled: human ? !active : !ready,
            onClick: () => human ? gate() : open(node.sessionId),
            'aria-current': active ? 'step' : undefined,
          },
          h('span', { className: 'cw-dot', 'data-complete': status === 'reported' || passed },
            status === 'reported' || passed ? '✓' : human ? '人' : 'AI'),
          h('span', null, h('strong', null, label), h('small', null, caption))),
        );
      }));
    }

    function CreateChange({ project, submit, cancel, busy, error }) {
      const [form, setForm] = useState(buildInitialForm);
      const set = (key, value) => setForm(previous => ({ ...previous, [key]: value }));
      return h('form', {
        className: 'cw-card cw-form',
        onSubmit: event => { event.preventDefault(); void submit(form); },
      },
      h('h2', null, '新建 Change'),
      h('p', { className: 'cw-path' }, project.path),
      h('label', null, '需求名称', h('input', {
        required: true, maxLength: 100, value: form.title, onChange: event => set('title', event.target.value),
      })),
      h('label', null, '目录名', h('input', {
        required: true, pattern: '[a-z][a-z0-9\\-]{0,47}', placeholder: 'improve-sync',
        value: form.slug, onChange: event => set('slug', event.target.value),
      })),
      h('label', null, '原始需求', h('textarea', {
        required: true, rows: 5, maxLength: 20000, value: form.request, onChange: event => set('request', event.target.value),
      })),
      errorMessage(error),
      h('div', { className: 'cw-buttons' },
        h('button', { className: 'cw-primary', disabled: busy, type: 'submit' }, busy ? '正在创建…' : '创建并打开 Manager'),
        button('取消', cancel, { disabled: busy })));
    }

    function Decision({ change, task, api, refresh, close }) {
      const [note, setNote] = useState('');
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const [paper, setPaper] = useState('');
      const macro = !task;
      const reopen = macro && change.phase !== 'macro-gate';
      const accept = task?.phase === 'acceptance';
      const review = task?.nodes.review?.summary;
      async function submit(choice) {
        if (!note.trim() || busy) return;
        setBusy(true);
        setError('');
        try {
          await api('decide', { changeId: change.id, taskId: task?.id, choice, note });
          refresh();
          close();
        } catch (failure) {
          setError(failure.message);
          setBusy(false);
        }
      }
      async function show(document) {
        try {
          setPaper(await api('document', { changeId: change.id, taskId: task?.id, document }));
        } catch (failure) { setError(failure.message); }
      }
      return h('section', { className: 'cw-card cw-form cw-decision', 'aria-label': '人工决策' },
        h('h3', null, reopen ? '重新讨论宏观设计' : macro ? '确认宏观设计' : accept ? '人工验收' : '确认详细设计'),
        h('div', { className: 'cw-buttons' },
          button(macro ? '查看宏观设计' : '查看详细设计', () => void show(macro ? 'macro' : 'design')),
          accept && button('查看任务与验收条件', () => void show('index'))),
        paper && h('pre', { className: 'cw-document' }, paper),
        accept && review && h('p', null, review),
        reopen && h('p', null, '未验收任务会回到详细设计，等待宏观方案重新确认。'),
        h('label', null, '决策与依据', h('textarea', {
          rows: 3, maxLength: 4000, value: note, onChange: event => setNote(event.target.value),
        })),
        errorMessage(error),
        h('div', { className: 'cw-buttons' },
          !reopen && button(accept ? '确认验收' : '确认设计', () => void submit('approve'), { className: 'cw-primary', disabled: busy || !note.trim() }),
          button(reopen ? '重新讨论' : '退回设计', () => void submit('revise-design'), { disabled: busy || !note.trim() }),
          accept && button('退回实现', () => void submit('revise-code'), { disabled: busy || !note.trim() }),
          button('取消', close, { disabled: busy })));
    }

    function Dashboard({ change, api, ctx, refresh }) {
      const [selectedTask, setTask] = useState('');
      const [decision, setDecision] = useState(null);
      const [doc, setDoc] = useState(null);
      const [error, setError] = useState('');
      const task = change.tasks.find(item => item.id === selectedTask) ?? change.tasks[0];
      const accepted = change.tasks.filter(item => item.phase === 'accepted').length;
      const dependencies = task?.dependencies.filter(id => change.tasks.find(item => item.id === id)?.phase !== 'accepted') ?? [];
      const blocked = change.phase !== 'execution' || dependencies.length > 0;
      function open(sessionId) {
        ctx.uiWorkspace.openSession({ parentSessionId: change.managerId, childSessionId: sessionId, mode: 'continuable' });
      }
      async function manager() {
        setError('');
        try {
          const id = await api('manager', { changeId: change.id });
          ctx.uiWorkspace.openSession(id);
        } catch (failure) { setError(failure.message); }
      }
      function show(document, taskId) {
        setDoc({ document, taskId });
        setDecision(null);
      }
      return h('main', { className: 'cw-main' },
        h('header', { className: 'cw-heading' },
          h('div', null, h('div', { className: 'cw-path' }, `changes/${change.slug}`), h('h1', null, change.title)),
          button(change.ready ? '打开 Manager ↗' : '重试创建 Manager', () => void manager(), { className: 'cw-primary' })),
        errorMessage(error),
        h('div', { className: 'cw-meta' }, h('span', { className: 'cw-pill' }, phases[change.phase]), h('span', null, `${accepted} / ${change.tasks.length} 个任务已验收`)),
        change.summary && h('p', { className: 'cw-summary' }, change.summary),
        h('nav', { className: 'cw-doc-links', 'aria-label': 'Change 文档' },
          ['requirements', 'macro', 'tasks', 'shared'].map(name => button(documents[name], () => show(name), { key: name }))),
        doc && h(Document, { key: JSON.stringify(doc), api, query: { changeId: change.id, ...doc }, close: () => setDoc(null) }),
        h('div', { className: 'cw-canvas' },
          h('section', null,
            h('div', { className: 'cw-row' }, h('h2', null, 'Change 流程'),
              ['planning', 'execution'].includes(change.phase) && button('重开宏观设计', () => setDecision('macro'))),
            h(StageFlow, { labels: changeNodes, nodes: change.nodes, phase: change.phase, open,
              gate: () => setDecision('macro'), order: ['requirements', 'macro', 'macro-gate', 'planning', 'execution', 'complete'] }),
            decision === 'macro' && h(Decision, { key: 'macro', change, api, refresh, close: () => setDecision(null) })),
          h('section', { className: 'cw-task-area' }, h('h2', null, '任务流程'),
            !change.tasks.length && h('p', { className: 'cw-empty' }, '任务拆分完成后，Manager 会在此登记任务。'),
            task && h(React.Fragment, null,
              h('div', { className: 'cw-task-list', 'aria-label': '任务列表' }, change.tasks.map(item =>
                button(item.title, () => { setTask(item.id); setDecision(null); setDoc(null); }, {
                  key: item.id, 'aria-pressed': task.id === item.id, title: phases[item.phase],
                }))),
              h('div', { className: 'cw-row cw-task-meta' },
                h('div', null, h('h3', null, task.title), h('span', null, phases[task.phase])),
                h('div', { className: 'cw-buttons' },
                  button('任务描述', () => show('index', task.id)), button('详细设计', () => show('design', task.id)))),
              task.summary && h('p', { className: 'cw-summary' }, task.summary),
              dependencies.length > 0 && h('p', null, `等待依赖任务验收：${dependencies.join('、')}`),
              h(StageFlow, { labels: taskNodes, nodes: task.nodes, phase: task.phase, open,
                blocked, gate: () => setDecision(task.id), order: ['design', 'design-gate', 'implementation', 'review', 'acceptance', 'accepted'] }),
              h('p', { className: 'cw-return' }, '↳ 审查或验收需要返工时，回到实现或详细设计'),
              decision === task.id && h(Decision, { key: task.id, change, task, api, refresh, close: () => setDecision(null) }),
            ))));
    }

    function Document({ api, query, close }) {
      const { data, error } = useQuery(() => api('document', query), [api, query.changeId, query.taskId, query.document]);
      return h('section', { className: 'cw-card' },
        h('div', { className: 'cw-row' }, h('h3', null, documents[query.document]), button('关闭', close)),
        errorMessage(error),
        data !== undefined ? h('pre', { className: 'cw-document' }, data) : !error && h('p', null, '正在读取…'));
    }

    function Workspace({ ctx, api, getSelection, select }) {
      const [selection, setSelection] = useState(getSelection);
      const projects = useQuery(() => api('projects'), [api], 3000);
      const project = projects.data?.find(item => item.id === selection.workspaceId);
      function choose(workspaceId, changeId = '') {
        const next = { workspaceId, changeId };
        select(next);
        setSelection(next);
      }
      if (project) return h(Project, {
        key: project.id, project, ctx, call: api, selected: selection.changeId,
        selectEntry: id => choose(project.id, id), back: () => choose(''),
      });
      return h('div', { className: 'cw-app' },
        h('aside', { className: 'cw-nav', 'aria-label': '项目列表' },
          h('h2', null, '项目'),
          errorMessage(projects.error),
          projects.data?.map(item => h('button', {
            key: item.id, className: 'cw-item', type: 'button', onClick: () => choose(item.id),
          }, h('strong', null, item.title), h('small', null, item.path)))),
        h('div', { className: 'cw-content' },
          h('div', { className: 'cw-empty' },
            h('h2', null, !projects.data ? '正在读取项目…' : projects.data.length ? '选择项目' : '暂无项目'),
            projects.data?.length === 0 && h('p', null, '在 DSH 中添加工作区后，项目会显示在这里。'))));
    }

    function Project({ project, ctx, call, selected, selectEntry, back }) {
      const api = useCallback((action, params = {}) => call(action, { ...params, workspaceId: project.id }), [call, project.id]);
      const [version, setVersion] = useState(0);
      const [search, setSearch] = useState('');
      const [creating, setCreating] = useState(false);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const refresh = () => setVersion(value => value + 1);
      const list = useQuery(() => api('list'), [api, version], 3000);
      const entries = list.data?.changes ?? [];
      async function create(values) {
        setBusy(true);
        setError('');
        try {
          const change = await api('create', values);
          setCreating(false);
          selectEntry(change.id);
          ctx.uiWorkspace.openSession(change.managerId);
        } catch (failure) {
          setError(failure.message);
        } finally {
          setBusy(false);
          refresh();
        }
      }
      return h('div', { className: 'cw-app' },
        h('aside', { className: 'cw-nav', 'aria-label': 'Change 列表' },
          button('← 所有项目', back, { disabled: busy, className: 'cw-back' }),
          h('strong', { className: 'cw-project-title', title: project.path }, project.title),
          h('h2', null, 'Changes'),
          button('+ 新建 Change', () => { setCreating(true); setError(''); }, { className: 'cw-primary' }),
          h('input', { type: 'search', placeholder: '搜索 Change', 'aria-label': '搜索 Change',
            value: search, onChange: event => setSearch(event.target.value) }),
          errorMessage(list.error),
          entries.filter(entry => (entry.title + ' ' + entry.slug).toLowerCase().includes(search.trim().toLowerCase()))
            .map(entry => h('button', { type: 'button', className: 'cw-item', key: entry.id, 'aria-pressed': !creating && selected === entry.id,
              onClick: () => { selectEntry(entry.id); setCreating(false); } },
            h('strong', null, entry.title), h('small', null, `${entry.slug} · ${phases[entry.phase]}`)))),
        h('div', { className: 'cw-content' },
          list.data?.subagentsEnabled === false && h('p', { className: 'cw-notice' }, '启用 DSH 的可续聊子代理（spawn）后即可派发流程节点。'),
          creating ? h(CreateChange, { project, submit: create, cancel: () => setCreating(false), busy, error }) :
            selected ? h(Selected, { key: selected, id: selected, api, ctx, refresh, version }) :
              h('div', { className: 'cw-empty' },
                h('h2', null, entries.length ? '选择 Change' : '从一个 Change 开始'))));
    }

    function Selected({ id, api, ctx, refresh, version }) {
      const { data, error } = useQuery(() => api('get', { changeId: id }), [api, id, version], 2500);
      return h(React.Fragment, null, errorMessage(error),
        data ? h(Dashboard, { change: data, api, ctx, refresh }) : !error && h('p', { className: 'cw-empty' }, '正在读取 Change…'));
    }

    function Overview({ sessionId, ctx, api, returnToWorkflow }) {
      const { data, error } = useQuery(() => api('context', { sessionId }), [api, sessionId], 2500);
      if (!data) return h('div', { className: 'cw-overview' }, errorMessage(error), h('p', null, '正在读取 Change…'));
      const { change, project } = data;
      const done = change.tasks.filter(task => task.phase === 'accepted').length;
      return h('div', { className: 'cw-overview' },
        h('p', { className: 'cw-path' }, `${project ? project.title + ' / ' : ''}changes/${change.slug}`),
        h('h2', null, change.title),
        h('p', { className: 'cw-pill' }, phases[change.phase]),
        errorMessage(error),
        change.summary && h('p', { className: 'cw-summary' }, change.summary),
        h('p', null, `${done} / ${change.tasks.length} 个任务已验收`),
        h('progress', { value: done, max: Math.max(change.tasks.length, 1), 'aria-label': '已验收任务' }),
        h('ul', null, change.tasks.map(task => {
          const node = task.nodes[task.phase] ?? task.nodes.review ?? task.nodes.design;
          const progress = task.nodes[task.phase]?.progress;
          return h('li', { key: task.id }, h('div', null, h('strong', null, task.title),
            h('p', null, phases[task.phase] + (typeof progress === 'number' ? ` · ${progress}%` : '')),
            task.summary && h('small', { className: 'cw-summary' }, task.summary)),
            node?.published && button('会话 ↗', () => ctx.uiWorkspace.openSession({
              parentSessionId: change.managerId, childSessionId: node.sessionId, mode: 'continuable',
            })));
        })),
        project && button('打开工作流', () => returnToWorkflow(project.id, change.id), { className: 'cw-primary' }),
        change.phase === 'requirements' && !change.nodes.requirements &&
          h('p', null, '在 Manager 会话中发送「开始推进这个 Change」。'),
      );
    }

    function Icon() {
      return h('svg', { viewBox: '0 0 24 24', width: 20, height: 20, fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, 'aria-hidden': true },
        h('path', { d: 'M6 8v8m3 2h3a5 5 0 0 0 5-5v-2' }),
        h('circle', { cx: 6, cy: 5, r: 3 }), h('circle', { cx: 6, cy: 19, r: 3 }), h('circle', { cx: 17, cy: 8, r: 3 }));
    }

    const CSS = `
      .cw-app,.cw-overview {--cw-ink:#17294a;--cw-soft:#f3f7ff;--cw-line:#d9e5f7;--cw-blue:#2157cb;--cw-muted:#506581;color:var(--cw-ink);background:#fff;font:14px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
      .cw-app *,.cw-overview *{box-sizing:border-box}
      .cw-app {display:grid;grid-template-columns:minmax(168px,23%) minmax(0,1fr);height:100%;min-height:0}
      .cw-app h1,.cw-app h2,.cw-app h3,.cw-overview h2{margin:0;line-height:1.25}
      .cw-app h1{font-size:clamp(22px,3vw,34px);overflow-wrap:anywhere}
      .cw-app h2,.cw-overview h2{font-size:17px}
      .cw-app h3{font-size:14px}
      .cw-nav{background:#f8faff;padding:24px 14px;display:flex;flex-direction:column;gap:12px;border-right:1px solid var(--cw-line);overflow:auto}
      .cw-nav h2{padding:0 6px}
      .cw-app .cw-back{text-align:left;align-self:flex-start;background:transparent}
      .cw-project-title{padding:0 6px;overflow-wrap:anywhere;color:var(--cw-muted)}
      .cw-content{overflow:auto;min-width:0;container-type:inline-size}
      .cw-main{padding:24px clamp(14px,4cqw,38px)}
      .cw-app button,.cw-overview button{font:inherit;font-weight:550;border:1px solid var(--cw-line);border-radius:7px;background:#fff;color:var(--cw-ink);padding:7px 11px;cursor:pointer}
      .cw-app button:hover:not(:disabled),.cw-overview button:hover:not(:disabled){border-color:#628ce8;background:#edf4ff}
      .cw-app button:disabled,.cw-overview button:disabled{cursor:default;opacity:.66}
      .cw-app input,.cw-app textarea,.cw-app select{font:inherit;color:var(--cw-ink);background:#fff;border:1px solid var(--cw-line);border-radius:7px;padding:8px 10px;width:100%;min-width:0}
      .cw-app :focus-visible,.cw-overview :focus-visible{outline:2px solid var(--cw-blue);outline-offset:2px}
      .cw-app .cw-primary,.cw-overview .cw-primary{background:var(--cw-blue);color:#fff;border-color:var(--cw-blue)}
      .cw-app .cw-primary:hover:not(:disabled),.cw-overview .cw-primary:hover:not(:disabled){background:#1744ad;color:#fff}
      .cw-app .cw-item{text-align:left;background:transparent;border-color:transparent;display:grid;gap:3px;overflow-wrap:anywhere}
      .cw-item small,.cw-node small,.cw-path,.cw-return,.cw-task-meta span{color:var(--cw-muted)}
      .cw-app button[aria-pressed=true]{color:#1746aa;background:#e8f0ff;border-color:#adcbff}
      .cw-heading,.cw-row,.cw-buttons,.cw-meta,.cw-doc-links,.cw-task-list{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
      .cw-heading,.cw-row{justify-content:space-between}
      .cw-path{font-family:ui-monospace,monospace;font-size:12px;margin:0 0 6px;overflow-wrap:anywhere}
      .cw-meta,.cw-doc-links{margin:12px 0}
      .cw-pill{display:inline-block;background:#e9f1ff;color:#173f9a;border-radius:5px;padding:3px 8px;margin:0}
      .cw-canvas{border:1px solid var(--cw-line);border-radius:12px;background:#f5f9ff radial-gradient(#c4d8fc .75px,transparent .75px) 0 0/16px 16px;padding:clamp(12px,3cqw,28px)}
      .cw-flow{padding:0;margin:18px 0;display:flex;list-style:none;align-items:stretch;gap:20px}
      .cw-flow li{position:relative;flex:1;min-width:0;display:flex}
      .cw-flow li:not(:first-child)::before{position:absolute;content:'→';color:#446dc0;font-size:17px;left:-17px;align-self:center}
      .cw-app .cw-node{min-height:76px;width:100%;display:flex;flex-direction:column;align-items:flex-start;text-align:left;gap:6px;line-height:1.25;overflow-wrap:anywhere}
      .cw-node strong,.cw-node small{display:block}
      .cw-node small{margin-top:3px;font-size:11px}
      .cw-app .cw-active{background:#e6efff;border:2px solid var(--cw-blue);padding:6px 10px}
      .cw-dot{color:#2a57ac;background:#eaf1ff;border-radius:4px;font-size:10px;padding:2px 4px}
      .cw-dot[data-complete=true]{background:#e2f5ee;color:#0b6551}
      .cw-task-area{border-top:1px solid #cbdcf4;padding-top:18px}
      .cw-task-list{margin:12px 0}
      .cw-return{font-size:12px;margin:0}
      .cw-empty{padding:26px;color:var(--cw-muted)}
      .cw-error,.cw-notice{padding:8px 12px;border-radius:6px}
      .cw-error{color:#8b2730;background:#fff2f3}
      .cw-notice{color:#284984;background:#eaf2ff;margin:12px}
      .cw-card{background:#fff;border:1px solid var(--cw-line);border-radius:9px;padding:14px;margin:12px 0}
      .cw-content>.cw-form{margin:24px auto;width:min(92%,540px)}
      .cw-form label{display:grid;gap:5px;margin:10px 0}
      .cw-document{white-space:pre-wrap;overflow-wrap:anywhere;max-height:280px;overflow:auto;background:var(--cw-soft);padding:12px}
      .cw-summary{white-space:pre-wrap;overflow-wrap:anywhere}
      .cw-overview{height:100%;overflow:auto;padding:18px}
      .cw-overview progress{width:100%;accent-color:var(--cw-blue)}
      .cw-overview ul{list-style:none;padding:0}
      .cw-overview li{display:flex;align-items:center;justify-content:space-between;gap:8px;border-bottom:1px solid var(--cw-line);padding:10px 0}
      .cw-overview li p{margin:3px 0;color:var(--cw-muted)}
      @container (max-width: 580px){.cw-flow{flex-direction:column}.cw-flow li:not(:first-child)::before{content:'↓';left:15px;top:-21px}.cw-app .cw-node{min-height:59px;flex-direction:row;align-items:center}}
      @media (max-width:620px){.cw-app{grid-template-columns:1fr;grid-template-rows:minmax(120px,32%) minmax(0,1fr)}.cw-nav{border-right:0;border-bottom:1px solid var(--cw-line);padding:10px 14px}}
    `;

    return {
      inject: ['slots', 'layout', 'connection', 'sessions', 'uiWorkspace'],
      apply(ctx) {
        let selected = { workspaceId: '', changeId: '' };
        async function api(action, params = {}) {
          const result = await ctx.connection.rpc.call('/api', 'codingWorkflow/owner', { args: { action, params } });
          if (!result?.ok) throw new Error(result?.error?.message || '无法读取工作流。');
          return result.value;
        }
        ctx.effect(() => {
          const style = document.createElement('style');
          style.textContent = CSS;
          document.head.append(style);
          return () => style.remove();
        });
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: ID, order: 21, label: () => 'Coding Workflow',
        }, Icon));
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main', key: ID, inject: () => ({
            ctx, api, getSelection: () => selected, select: id => { selected = id; },
          }),
        }, Workspace));
        ctx.inject(['sidebarRight', 'sidebarRightTabs', 'sessions', 'uiWorkspace'], scope => {
          scope.effect(() => scope.sidebarRightTabs.register({ id: ID, kind: ID, multiple: false, title: () => 'Change 概况' }));
          scope.slots.inject('sidebar.right.pane.tab', () => scope.slots.register({
            name: 'sidebar.right.pane.tab', key: ID,
            inject: () => ({
              ctx: scope, api, returnToWorkflow: (workspaceId, changeId) => {
                selected = { workspaceId, changeId };
                scope.layout.selectPanel(ID);
              },
            }),
          }, Overview));
          scope.effect(() => {
            let active = true;
            let last;
            const show = () => {
              const id = currentSession(scope);
              if (last === id) return;
              last = id;
              if (!id) return;
              void api('context', { sessionId: id }).then(result => {
                if (active && last === id && result?.role === 'manager') scope.sidebarRight.openTab(ID);
              }).catch(() => {});
            };
            const unsubscribe = scope.sessions.list.subscribe(show);
            show();
            return () => { active = false; unsubscribe(); };
          });
        });
      },
    };
  },
});
