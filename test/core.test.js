const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const projectManager = require('../lib/projectManager');
const orchestrator = require('../lib/orchestrator');
const agentRunner = require('../lib/agentRunner');

agentRunner.simDelayMs = 0;

function useTempBase(t, prefix) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const previousBase = projectManager.baseDir;
  projectManager.baseDir = base;
  t.after(() => {
    projectManager.baseDir = previousBase;
    fs.rmSync(base, { recursive: true, force: true });
  });
  return base;
}

test('file reads stay inside the project', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'duo-files-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const project = path.join(base, 'app');
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'ok.txt'), 'ok');
  fs.writeFileSync(path.join(base, 'secret.txt'), 'secret');

  assert.equal(projectManager.readFileContent(project, 'ok.txt'), 'ok');
  assert.throws(() => projectManager.readFileContent(project, '../secret.txt'), /Path traversal/);
  assert.throws(() => projectManager.readFileContent(project, ''), /Invalid file path/);

  try {
    fs.symlinkSync(path.join(base, 'secret.txt'), path.join(project, 'link.txt'));
    assert.throws(() => projectManager.readFileContent(project, 'link.txt'), /Path traversal/);
  } catch (error) {
    if (error.code !== 'EPERM') throw error;
  }
});

test('a later author repair invalidates a prior approval of the same file', async t => {
  useTempBase(t, 'duo-recheck-');
  const plan = JSON.stringify(['antigravity', 'codex'].map(assignedTo => ({ title: assignedTo, assignedTo, files: ['shared.txt'] })));
  const inspected = [];
  async function run(provider, { prompt, access, projectDir }) {
    const file = path.join(projectDir, 'shared.txt');
    if (access === 'edit') {
      fs.appendFileSync(file, provider + '\n');
      return { output: 'Updated shared.txt' };
    }
    if (!prompt.includes('Conduct a peer code review')) return { output: plan };
    inspected.push(provider);
    return { output: inspected.length === 2 ? 'VERDICT: CHANGES_REQUESTED' : 'VERDICT: APPROVED' };
  }
  t.mock.method(agentRunner, 'runCodex', options => run('codex', options));
  t.mock.method(agentRunner, 'runAntigravity', options => run('antigravity', options));
  await orchestrator.startSprint({ prompt: 'Update shared.txt' });
  assert.equal(orchestrator.currentSession.status, 'completed');
  assert.deepEqual(inspected, ['codex', 'antigravity', 'codex', 'antigravity']);
});

test('one successful format repair preserves scope and can verify an already satisfied request', async t => {
  const base = useTempBase(t, 'duo-no-change-');
  const { folderName, projectPath } = projectManager.createProjectDir('existing');
  fs.writeFileSync(path.join(projectPath, 'README.md'), 'correct');
  const plan = JSON.stringify([{ title: 'Check spelling', assignedTo: 'antigravity', files: ['README.md'] }]);
  const calls = [];
  t.mock.method(agentRunner, 'runAntigravity', async () => ({ output: 'Spelling is correct' }));
  t.mock.method(agentRunner, 'runCodex', async ({ prompt }) => {
    calls.push(prompt);
    if (prompt.includes('Reformat the agreement')) return { output: plan };
    if (prompt.includes('Conduct a peer code review')) return { output: 'VERIFIED_NO_CHANGE task_1: README.md already contains correct\nVERDICT: APPROVED' };
    return { output: 'Check the existing README spelling.' };
  });
  await orchestrator.startSprint({ prompt: 'Check spelling', existingProjectName: folderName });
  assert.equal(orchestrator.currentSession.status, 'completed');
  assert.deepEqual(orchestrator.tasks[0].files, ['README.md']);
  assert.equal(calls.length, 3);
  assert.equal(fs.readdirSync(base).length, 1);
});

test('a successful fallback stays selected until the sprint ends', async t => {
  const previous = process.env.BAZE_API_KEY;
  process.env.BAZE_API_KEY = 'fixture';
  t.after(() => { if (previous === undefined) delete process.env.BAZE_API_KEY; else process.env.BAZE_API_KEY = previous; });
  const calls = [];
  t.mock.method(agentRunner, '_runCodexOnce', async ({ factchat }) => {
    calls.push(Boolean(factchat));
    if (!factchat) throw new Error('usage limit');
    return { output: 'ok' };
  });
  const routing = {};
  await agentRunner.runCodex({ prompt: 'step 1', routing });
  await agentRunner.runCodex({ prompt: 'step 2', routing });
  await agentRunner.runCodex({ prompt: 'new sprint', routing: {} });
  assert.deepEqual(calls, [false, true, true, false, true]);
});

test('an aborted sprint cannot overlap another sprint', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'duo-sprints-'));
  const previousBase = projectManager.baseDir;
  projectManager.baseDir = base;
  t.after(() => {
    projectManager.baseDir = previousBase;
    fs.rmSync(base, { recursive: true, force: true });
  });

  const first = orchestrator.startSprint({ prompt: 'test', runMode: 'sim' });
  assert.equal(await orchestrator.startSprint({ prompt: 'second', runMode: 'sim' }), false);
  orchestrator.abort();
  await first;
  assert.equal(orchestrator.currentSession.status, 'aborted');
  assert.equal(orchestrator.isRunning, false);
});

test('Codex receives stdin EOF and failures report the exit reason', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'duo-cli-'));
  const previousBin = agentRunner.codexBin;
  agentRunner.codexBin = process.execPath;
  fs.writeFileSync(path.join(base, 'mcp'), "console.log('[]')");
  fs.writeFileSync(path.join(base, 'exec'), "let input = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', chunk => input += chunk); process.stdin.on('end', () => { console.error('stdin closed: ' + input + ', arg: ' + process.argv.at(-1)); process.exit(1); });");
  t.after(() => {
    agentRunner.codexBin = previousBin;
    fs.rmSync(base, { recursive: true, force: true });
  });

  await assert.rejects(
    agentRunner.runCodex({ prompt: 'test', projectDir: base, signal: AbortSignal.timeout(3000) }),
    /Codex exited with code 1 after \d+s: stdin closed: test, arg: -/
  );
});

test('Codex usage limit retries once through FactChat in the same directory', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'duo-factchat-'));
  const previousBin = agentRunner.codexBin;
  const previousKey = process.env.BAZE_API_KEY;
  agentRunner.codexBin = process.execPath;
  process.env.BAZE_API_KEY = 'test-key';
  fs.writeFileSync(path.join(base, 'mcp'), "console.log('[]')");
  fs.writeFileSync(path.join(base, 'exec'), "let input = ''; process.stdin.on('data', chunk => input += chunk); process.stdin.on('end', () => { if (!process.argv.includes('model_provider=factchat')) { console.error('You have hit your usage limit'); process.exit(1); } if (!process.argv.includes('model_providers.factchat.env_key=BAZE_API_KEY') || input !== 'continue work') process.exit(2); console.log('codex\\ncontinued in ' + process.cwd()); });");
  t.after(() => {
    agentRunner.codexBin = previousBin;
    if (previousKey === undefined) delete process.env.BAZE_API_KEY;
    else process.env.BAZE_API_KEY = previousKey;
    fs.rmSync(base, { recursive: true, force: true });
  });

  const logs = [];
  const result = await agentRunner.runCodex({ prompt: 'continue work', projectDir: base, onLog: log => logs.push(log), signal: AbortSignal.timeout(5000) });
  assert.match(result.output, /continued in/);
  assert.ok(logs.some(log => log.message?.includes('FactChat')));
  assert.equal(agentRunner.isCodexUsageLimit(new Error('context window limit exceeded')), false);
});

test('Windows Gemini npm installation runs through Node without a shell', { skip: process.platform !== 'win32' }, (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'duo-gemini-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const script = path.join(base, 'node_modules', '@google', 'gemini-cli', 'bundle', 'gemini.js');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, "console.log('gemini fixture');");

  const command = agentRunner.geminiCommand({ PATH: base });
  assert.equal(command.bin, process.execPath);
  assert.deepEqual(command.prefix, [script]);
});

test('Antigravity CLI finds the Windows local installation and respects AGY_BIN', { skip: process.platform !== 'win32' }, (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'duo-agy-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const bin = path.join(base, 'agy', 'bin', 'agy.exe');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, 'fixture');

  assert.equal(agentRunner.agyCommand({ PATH: '', LOCALAPPDATA: base }), bin);
  assert.equal(agentRunner.agyCommand({ PATH: '', LOCALAPPDATA: base, AGY_BIN: 'custom-agy' }), 'custom-agy');
});

test('Windows Codex npm installation runs through Node without a shell', { skip: process.platform !== 'win32' }, (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'duo-codex-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const script = path.join(base, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, "console.log('codex fixture');");

  const command = agentRunner.codexCommand({ PATH: base });
  assert.equal(command.bin, process.execPath);
  assert.deepEqual(command.prefix, [script]);
  assert.deepEqual(agentRunner.codexCommand({ PATH: base, CODEX_BIN: 'custom-codex' }), { bin: 'custom-codex', prefix: [] });
});

test('a saved project reopens and follow-up work uses the same directory', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'duo-followup-'));
  const previousBase = projectManager.baseDir;
  const previousAgy = agentRunner.runAntigravity;
  const previousCodex = agentRunner.runCodex;
  projectManager.baseDir = base;
  const { folderName, projectPath } = projectManager.createProjectDir('existing');
  fs.writeFileSync(path.join(projectPath, 'app.txt'), 'keep this file');
  const prompts = [];
  const plan = JSON.stringify([{ title: 'Add feature', assignedTo: 'antigravity', files: ['feature.txt'] }]);
  agentRunner.runAntigravity = async ({ prompt, access }) => {
    prompts.push(prompt);
    if (access === 'edit') fs.writeFileSync(path.join(projectPath, 'feature.txt'), 'feature');
    return { output: access === 'edit' ? 'Created feature.txt' : plan };
  };
  agentRunner.runCodex = async ({ prompt }) => {
    prompts.push(prompt);
    return { output: prompt.includes('Conduct a peer code review') ? 'Checked feature.txt\nVERDICT: APPROVED' : plan };
  };
  t.after(() => {
    agentRunner.runAntigravity = previousAgy;
    agentRunner.runCodex = previousCodex;
    projectManager.baseDir = previousBase;
    fs.rmSync(base, { recursive: true, force: true });
  });

  assert.throws(() => projectManager.resolveProject('../outside'), /잘못된 프로젝트/);
  const opened = orchestrator.openProject(folderName);
  assert.equal(opened.session.projectPath, projectPath);
  assert.ok(opened.fileTree.some(file => file.name === 'app.txt'));

  await orchestrator.startSprint({ prompt: 'Add a feature', existingProjectName: folderName });
  assert.equal(orchestrator.currentSession.status, 'completed');
  assert.equal(orchestrator.currentSession.projectPath, projectPath);
  assert.equal(fs.readdirSync(base).length, 1);
  assert.equal(fs.readFileSync(path.join(projectPath, 'app.txt'), 'utf8'), 'keep this file');
  assert.equal(prompts.length, 4);
  assert.match(prompts[0], /Read its code and relevant references first/);
  assert.match(prompts[2], /existing project directory/);
  const saved = projectManager.loadSnapshot(projectPath);
  assert.ok(saved.history.some(message => message.text.includes('후속 수정 요청')));
  assert.ok(saved.logs.some(log => log.message?.includes('1단계')));
  assert.equal(saved.session.status, 'completed');

  orchestrator.clearProject();
  assert.equal(orchestrator.openProject(folderName).session.projectPath, projectPath);
  assert.ok(orchestrator.history.some(message => message.text.includes('후속 수정 요청')));
});

test('a full simulated sprint runs every task and the cross-review fix round', async (t) => {
  useTempBase(t, 'duo-full-');

  assert.equal(await orchestrator.startSprint({ prompt: 'todo app', projectName: 'full', runMode: 'sim' }), true);
  const { session, tasks, history } = orchestrator.getCurrentState();
  assert.equal(session.status, 'completed');
  assert.ok(tasks.length > 0);
  assert.ok(tasks.every(task => task.status === 'done'));
  assert.ok(history.some(message => message.meta?.verdict === 'changes_requested'));
  assert.ok(tasks.every(task => task.verdict === 'approved'));
  assert.ok(tasks.filter(task => task.assignedTo === 'codex').every(task => task.verdict === 'approved'));
  // plan + debate + one message per task + 2 reviews + 1 fix + 1 re-review
  const agentMessages = history.filter(m => m.agent !== 'system');
  assert.equal(agentMessages.length, 2 + tasks.length + 4);

  const [saved] = projectManager.listProjects();
  assert.equal(saved.prompt, 'todo app');
  orchestrator.clearProject();
  const reopened = orchestrator.openProject(saved.name);
  assert.equal(reopened.tasks.length, tasks.length);
  assert.equal(reopened.history.length, history.length + 1);
  assert.ok(reopened.tasks.every(task => task.verdict));
  assert.ok(reopened.fileTree.some(file => file.name === 'README.md'));
  assert.ok(!reopened.fileTree.some(file => file.name.startsWith('.duo')));
});

test('agreed tasks come from the last JSON block and verdicts are parsed', () => {
  const text = [
    'old', '```json', '[{"title":"a","assignedTo":"codex"}]', '```',
    'final', '```json', '[{"title":"b","assignedTo":"antigravity","files":["x.js"]}]', '```'
  ].join('\n');
  const tasks = orchestrator._parseTaskJson(text);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].title, 'b');
  assert.equal(tasks[0].assignedTo, 'antigravity');
  assert.deepEqual(tasks[0].files, ['x.js']);
  assert.equal(orchestrator._parseTaskJson('no json here'), null);

  assert.equal(orchestrator._parseVerdict('ok\nVERDICT: CHANGES_REQUESTED'), 'changes_requested');
  assert.equal(orchestrator._parseVerdict('VERDICT: CHANGES_REQUESTED ... VERDICT: APPROVED'), 'unverified');
  assert.equal(orchestrator._parseVerdict('looks fine'), 'unverified');
});

test('a hung agent CLI is stopped by AGENT_TIMEOUT_MS', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'duo-timeout-'));
  const previousBin = agentRunner.codexBin;
  const previousTimeout = agentRunner.timeoutMs;
  agentRunner.codexBin = process.execPath;
  agentRunner.timeoutMs = 300;
  fs.writeFileSync(path.join(base, 'mcp'), "console.log('[]')");
  fs.writeFileSync(path.join(base, 'exec'), 'setInterval(() => {}, 1000);');
  t.after(() => {
    agentRunner.codexBin = previousBin;
    agentRunner.timeoutMs = previousTimeout;
    // Windows keeps the killed child's cwd locked for a moment.
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  await assert.rejects(agentRunner.runCodex({ prompt: 'test', projectDir: base }), /응답 시간 초과/);
});


test('invalid task agreements get one formatting request and never start edits', async t => {
  useTempBase(t, 'duo-format-');
  const calls = [];
  const reply = async args => { calls.push(args); return { output: 'Fix the README spelling.' }; };
  t.mock.method(agentRunner, 'runAntigravity', reply);
  t.mock.method(agentRunner, 'runCodex', reply);
  await orchestrator.startSprint({ prompt: 'Fix one spelling mistake' });
  assert.equal(orchestrator.currentSession.status, 'error');
  assert.deepEqual(calls.map(c => c.access), ['read', 'read', 'read']);
  assert.equal(orchestrator.tasks.length, 0);
  const agreed = JSON.stringify([{ title: 'Check README', assignedTo: 'codex', files: ['README.md'] }]);
  assert.equal(orchestrator._parseTaskJson(agreed)[0].title, 'Check README');
  assert.equal(orchestrator._parseTaskJson('[{"title":"other","assignedTo":"unknown","files":[]}]'), null);
});

test('approval needs file evidence and an explicit independent verdict', async t => {
  useTempBase(t, 'duo-evidence-');
  const plan = JSON.stringify([{ title: 'Fix README', assignedTo: 'antigravity', files: ['README.md'] }]);
  let reviews = [], writes = 0, edit = false;
  t.mock.method(agentRunner, 'runAntigravity', async ({ access, projectDir }) => {
    if (access === 'read') return { output: plan };
    if (edit) fs.writeFileSync(path.join(projectDir, 'README.md'), 'revision ' + (++writes));
    return { output: 'Reported a change' };
  });
  t.mock.method(agentRunner, 'runCodex', async ({ prompt, access }) => {
    assert.equal(access, 'read');
    return { output: prompt.includes('Conduct a peer code review') ? reviews.shift() : plan };
  });
  for (const [performEdit, verdicts, status] of [
    [false, ['VERDICT: APPROVED'], 'error'],
    [true, ['No verdict'], 'error'],
    [true, ['VERDICT: CHANGES_REQUESTED', 'VERDICT: CHANGES_REQUESTED'], 'error'],
    [true, ['VERDICT: CHANGES_REQUESTED', 'VERDICT: APPROVED'], 'completed']
  ]) {
    edit = performEdit;
    reviews = [...verdicts];
    await orchestrator.startSprint({ prompt: 'Fix README' });
    assert.equal(orchestrator.currentSession.status, status);
    assert.equal(orchestrator.tasks[0].status === 'done', status === 'completed');
    assert.equal(reviews.length, 0);
  }
});

test('work phases use native permission modes and FactChat keeps the same sandbox', async t => {
  const calls = [];
  const base = useTempBase(t, 'duo-mcp-policy-');
  fs.writeFileSync(path.join(base, 'mcp'), "console.log(JSON.stringify([{name:'example',enabled:true}]))");
  const originalBin = agentRunner.codexBin, originalPrefix = agentRunner.codexPrefix;
  agentRunner.codexBin = process.execPath;
  agentRunner.codexPrefix = [];
  t.after(() => { agentRunner.codexBin = originalBin; agentRunner.codexPrefix = originalPrefix; });
  t.mock.method(agentRunner, '_spawn', async config => {
    calls.push(config.args);
    return config.bin === 'agy' ? JSON.stringify({ status: 'SUCCESS', response: 'reply' }) : 'reply';
  });
  const old = agentRunner.agyBin;
  t.after(() => { agentRunner.agyBin = old; });
  for (const access of ['read', 'edit']) {
    const mode = access === 'read' ? 'plan' : 'accept-edits';
    agentRunner.agyBin = 'agy';
    await agentRunner.runAntigravity({ prompt: 'test', access });
    const agy = calls.pop();
    assert.ok(agy.includes('--sandbox') && agy.includes(mode));
    assert.ok(!agy.includes('--dangerously-skip-permissions'));
    if (access === 'read') assert.ok(agy.some(arg => arg.includes('write_file(*)')));
    agentRunner.agyBin = null;
    await agentRunner.runAntigravity({ prompt: 'test', access });
    const gemini = calls.pop();
    assert.ok(gemini.includes(access === 'read' ? 'plan' : 'auto_edit'));
    assert.ok(!gemini.includes('yolo'));
    for (const factchat of [false, true]) {
      await agentRunner._runCodexOnce({ prompt: 'test', access, factchat, projectDir: base });
      const args = calls.pop();
      assert.equal(args.includes('mcp_servers.example.enabled=false'), access === 'read');
      assert.equal(args[args.indexOf('--sandbox') + 1], access === 'read' ? 'read-only' : 'workspace-write');
    }
  }
});

test('quota and fallback failures cannot multiply outer retries', async t => {
  useTempBase(t, 'duo-quota-');
  const originalKey = process.env.BAZE_API_KEY;
  process.env.BAZE_API_KEY = 'test-key';
  t.after(() => {
    if (originalKey === undefined) delete process.env.BAZE_API_KEY;
    else process.env.BAZE_API_KEY = originalKey;
  });
  const calls = [];
  t.mock.method(agentRunner, 'runAntigravity', async () => ({ output: 'plan' }));
  t.mock.method(agentRunner, '_runCodexOnce', async options => {
    calls.push(options.factchat ? 'factchat' : 'codex');
    throw new Error(options.factchat ? 'fallback offline' : 'quota exhausted');
  });
  await orchestrator.startSprint({ prompt: 'Test routing' });
  assert.equal(orchestrator.currentSession.status, 'error');
  assert.deepEqual(calls, ['codex', 'factchat']);
  calls.length = 0;
  delete process.env.BAZE_API_KEY;
  await orchestrator.startSprint({ prompt: 'New sprint' });
  assert.deepEqual(calls, ['codex']);
});

test('a stale file response cannot replace the active preview or its copy content', async () => {
  const elements = new Map();
  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, { addEventListener() {}, dataset: {} });
      return elements.get(id);
    },
    addEventListener() {}, querySelectorAll: () => []
  };
  const pending = new Map();
  const ui = { document, window: {}, hljs: { highlightElement() {} },
    EventSource: class { addEventListener() {} },
    fetch: url => new Promise((resolve, reject) => pending.set(url, { resolve, reject }))
  };
  require('node:vm').runInNewContext(fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8'), ui);
  for (const lateError of [false, true]) {
    const first = ui.window.loadFile('a.txt');
    const second = ui.window.loadFile('b.txt');
    assert.equal(elements.get('btn-copy-code').disabled, true);
    pending.get('/api/file?path=b.txt').resolve({ json: async () => ({ content: 'B' }) });
    await second;
    const previous = pending.get('/api/file?path=a.txt');
    if (lateError) previous.reject(new Error('offline'));
    else previous.resolve({ json: async () => ({ content: 'A' }) });
    await first;
    assert.equal(elements.get('current-file-label').textContent, 'b.txt');
    assert.equal(elements.get('code-block').textContent, 'B');
    assert.equal(elements.get('btn-copy-code').disabled, false);
  }
});
