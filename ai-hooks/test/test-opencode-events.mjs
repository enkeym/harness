import "./env-isolate.mjs"
import assert from "node:assert/strict"
import { test } from "node:test"
import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { setTimeout } from "node:timers/promises"
import {
  indexedProject,
  runNodeModule,
  sandbox
} from "./opencode-support.mjs"

function executionSandbox(t) {
  const directory = sandbox(t)
  const harnessRoot = path.join(directory, "harness clone #1")
  fs.mkdirSync(path.join(harnessRoot, "opencode"), { recursive: true })
  for (const file of [
    "harness.js",
    "brief.mjs",
    "brief-edits.mjs",
    "guidance.mjs",
    "evidence-cache.mjs",
    "loop-guard.mjs",
    "question-guard.mjs",
    "empty-response.mjs",
    "first-response.mjs",
    "output-bounds.mjs",
    "handoff.mjs",
    "handoff-rpc.mjs",
    "plan-store.mjs",
    "session-compaction.mjs",
    "task-checkpoint.mjs",
    "model-routing.mjs",
    "subagent-routing.mjs",
    "subagent-profiles.mjs",
    "setup-offers.mjs",
    "setup-offers-rpc.mjs",
    "observations.mjs",
    "lifecycle-metrics.mjs",
    "cost-policy.mjs",
    "cost-report.mjs",
    "endpoints.mjs",
    "local-state.mjs",
    "instructions.mjs",
    "cache-policy.mjs",
    "context-cache.mjs",
    "retrieval-routing.mjs",
    "state-retention.mjs",
    "dsml.mjs",
    "read-results.mjs",
    "code-arguments.mjs",
    "AGENTS.md",
    "package.json"
  ]) {
    fs.copyFileSync(
      path.resolve(import.meta.dirname, "../../opencode", file),
      path.join(harnessRoot, "opencode", file)
    )
  }
  for (const folder of ["ai-hooks", "bin", "rules", "opencode/node_modules"]) {
    fs.symlinkSync(
      path.resolve(import.meta.dirname, "../..", folder),
      path.join(harnessRoot, folder)
    )
  }
  const project = indexedProject(directory, "other project $(literal)")
  const calls = path.join(directory, "calls")
  return {
    directory,
    harnessRoot,
    project,
    calls,
    env: {
      FAKE_INDEXER_CALLS: calls,
      AI_HOOKS_TOKENSAVE_CMD: path.resolve(
        import.meta.dirname,
        "fixtures/fake-indexer.mjs"
      ),
      AI_HOOKS_RAGSAVE_CMD: path.resolve(
        import.meta.dirname,
        "fixtures/fake-indexer.mjs"
      )
    }
  }
}

for (const type of [
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted"
]) {
  test(`OpenCode ${type} syncs indexes in the session project`, async (t) => {
    const { directory, harnessRoot, project, calls, env } = executionSandbox(t)
    const moved = indexedProject(directory, "moved project")
    const runner = `
      import fs from 'node:fs';
      import { verifyFreshness } from ${JSON.stringify(pathToFileURL(path.join(harnessRoot, "ai-hooks/bin/index-freshness.mjs")).href)};
      const check = () => verifyFreshness([{root:process.env.TEST_PROJECT,kind:'tokensave',fingerprint:()=>['db']}], {realBackend:true});
      import { setTimeout } from 'node:timers/promises';
      import plugin from ${JSON.stringify(pathToFileURL(path.join(harnessRoot, "opencode/harness.js")).href)};
      const calls = () => fs.existsSync(process.env.FAKE_INDEXER_CALLS) ? fs.readFileSync(process.env.FAKE_INDEXER_CALLS, 'utf8').trim().split('\\n') : [];
      const wait = async (count) => {
        const deadline = performance.now() + 5000;
        while (calls().length < count && performance.now() < deadline) await setTimeout(25);
        if (calls().length < count) throw new Error('Sync did not complete');
      };
      const prompts = [];
      await plugin.setup({
        location: { directory: process.cwd() },
        app: { version: "2.2.5" },
        command: { transform: async () => {} },
        tool: { transform: async () => {}, hook: async () => {} },
        rpc: { register: async () => ({}) },
        storage: { scan: async () => ({ entries: [] }), get: async () => undefined },
        model: { transform: async callback => callback({ list: () => [] }) },
        event: { subscribe: async () => (async function* () {
          for (const sessionID of ["ses_research", "ses_initial", "ses_initial"])
            for (const hook of prompts) await hook({ sessionID, prompt: { text: "hello" } });
          await wait(3);
          if ((await check()).confirmed) throw new Error('Pending index reported fresh');
          fs.writeFileSync(process.env.FAKE_INDEXER_CALLS + ".returned", "");
          const type = process.env.TEST_EVENT;
          if (type === "session.execution.succeeded") {
            yield { type, data: { sessionID: "ses_research" } };
            yield { type, data: { sessionID: "ses_research_alias" } };
            yield { type, data: { sessionID: "ses_fixture" } };
          }
          yield { type, data: { sessionID: "ses_fixture" } };
        })() },
        session: { update: async () => {}, hook: async (name, fn) => { if (name === "prompt") prompts.push(fn) }, get: async ({ sessionID }) =>
          sessionID === "ses_initial"
            ? { location: { directory: process.env.TEST_PROJECT } }
            : sessionID === "ses_fixture"
            ? { location: { directory: process.env.TEST_MOVED } }
            : {
                agent: sessionID === "ses_research" ? "explore" : "harness-explore-high",
                parentID: "ses_fixture",
                location: { directory: process.env.TEST_PROJECT }
              }
        }
      });
      await wait(5);
      const deadline = performance.now() + 4000;
      while (!(await check()).confirmed) {
        if (performance.now() > deadline) throw new Error('Successful sync not observed');
        await setTimeout(25);
      }
      const database = process.env.TEST_PROJECT + '/.tokensave/tokensave.db';
      fs.writeFileSync(database + '.replacement', 'older database');
      fs.renameSync(database + '.replacement', database);
      if ((await check()).confirmed) throw new Error('Replaced database reported fresh');
      await setTimeout(100);
    `
    const result = runNodeModule(runner, {
      cwd: directory,
      env: {
        ...process.env,
        ...env,
        TEST_PROJECT: project,
        FAKE_INDEXER_BARRIER: "1",
        TEST_MOVED: moved,
        TEST_EVENT: type
      }
    })
    assert.equal(result.status, 0, result.stderr + result.stdout)
    assert.ok(!fs.existsSync(`${calls}.timeout`))
    const commands = fs
      .readFileSync(calls, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    assert.equal(commands.filter((args) => args[0] === "warm").length, 1)
    assert.equal(
      commands.filter((args) => args[0] === "sync" && args[1] === project)
        .length,
      2
    )
    assert.equal(
      commands.filter((args) => args[0] === "sync" && args[1] === moved).length,
      2
    )
    assert.ok(fs.existsSync(path.join(project, ".tokensave/sync.log")))
    assert.ok(fs.existsSync(path.join(project, ".ragsave/sync.log")))
    assert.ok(fs.existsSync(path.join(moved, ".tokensave/sync.log")))
    assert.ok(fs.existsSync(path.join(moved, ".ragsave/sync.log")))
    await setTimeout(25)
  })
}

for (const automatic of [false, true]) {
  test(
    automatic
      ? "OpenCode refreshes the cost report when opted-in observation times out"
      : "OpenCode skips automatic observations by default",
    async (t) => {
      const { directory, harnessRoot, project, env } = executionSandbox(t)
      const state = path.join(directory, "state")
      const runner = `
    import { setTimeout } from 'node:timers/promises';
    import plugin from ${JSON.stringify(pathToFileURL(path.join(harnessRoot, "opencode/harness.js")).href)};
    await plugin.setup({
      location: { directory: process.env.TEST_PROJECT },
      app: { version: "2.2.5" },
      command: { transform: async () => {} },
      tool: { transform: async () => {}, hook: async () => {} },
      rpc: { register: async () => ({}) },
      storage: { scan: async () => ({ entries: [] }), get: async () => undefined },
      model: { transform: async callback => callback({ list: () => [] }) },
      event: { subscribe: async () => (async function* () {
        await setTimeout(50);
        yield { type: "session.execution.succeeded", data: { sessionID: "ses_hang" } };
      })() },
      session: {
        hook: async () => {},
        get: async () => ({ parentID: "ses_parent", location: { directory: process.env.TEST_PROJECT } }),
        context: () => new Promise(() => {})
      }
    });
    await setTimeout(400);
  `
      const result = runNodeModule(runner, {
        cwd: directory,
        timeout: 15000,
        env: {
          ...process.env,
          ...env,
          TEST_PROJECT: project,
          XDG_STATE_HOME: state,
          XDG_CONFIG_HOME: path.join(directory, "config"),
          HARNESS_AUTO_OBSERVATIONS: automatic ? "1" : "0",
          HARNESS_OBSERVATION_TIMEOUT_MS: "1",
          HARNESS_OBSERVATION_WAIT_MS: "5000"
        }
      })
      assert.equal(result.status, 0, result.stderr + result.stdout)
      if (!automatic) {
        assert.doesNotMatch(result.stderr, /exceeded its time limit/)
        assert.equal(
          fs.existsSync(path.join(state, "harness/optimize/opencode/reports")),
          false
        )
        return
      }
      assert.match(result.stderr, /exceeded its time limit/)
      const reports = fs.readdirSync(
        path.join(state, "harness/optimize/opencode/reports")
      )
      assert.ok(
        reports.some((name) => /^\d{4}-\d{2}-\d{2}\.json$/.test(name)),
        "the budget report is written even when evidence collection times out"
      )
    }
  )
}

test("OpenCode falls back to the setup directory when the session API fails", async (t) => {
  const { directory, harnessRoot, project, calls, env } = executionSandbox(t)
  const runner = `
      import fs from 'node:fs';
      import { setTimeout } from 'node:timers/promises';
      import plugin from ${JSON.stringify(pathToFileURL(path.join(harnessRoot, "opencode/harness.js")).href)};
      const calls = () => fs.existsSync(process.env.FAKE_INDEXER_CALLS) ? fs.readFileSync(process.env.FAKE_INDEXER_CALLS, 'utf8').trim().split('\\n') : [];
      const wait = async (count) => {
        const deadline = Date.now() + 5000;
        while (calls().length < count && Date.now() < deadline) await setTimeout(25);
        if (calls().length < count) throw new Error('Sync did not complete');
      };
      await plugin.setup({
        location: { directory: process.env.TEST_PROJECT },
        app: { version: "2.2.5" },
        command: { transform: async () => {} },
        tool: { transform: async () => {}, hook: async () => {} },
        rpc: { register: async () => ({}) },
        storage: { scan: async () => ({ entries: [] }), get: async () => undefined },
        model: { transform: async callback => callback({ list: () => [] }) },
        event: { subscribe: async () => (async function* () { await wait(3); yield { type: process.env.TEST_EVENT, data: { sessionID: "ses_fixture" } }; })() },
        session: { hook: async () => {}, get: async () => { throw new Error("session api unavailable") } }
      });
      await wait(5);
      await setTimeout(100);
    `
  const result = runNodeModule(runner, {
    cwd: directory,
    env: {
      ...process.env,
      ...env,
      TEST_PROJECT: project,
      TEST_EVENT: "session.execution.succeeded"
    }
  })
  assert.equal(result.status, 0, result.stderr + result.stdout)
  const commands = fs
    .readFileSync(calls, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
  assert.equal(commands.filter((args) => args[0] === "warm").length, 1)
  assert.equal(
    commands.filter((args) => args[0] === "sync" && args[1] === project).length,
    4
  )
  await setTimeout(25)
})

test("OpenCode never injects a handoff instruction into model messages", async (t) => {
  const { directory, harnessRoot, project, env } = executionSandbox(t)
  const runner = `
    import assert from 'node:assert/strict';
    import plugin from ${JSON.stringify(pathToFileURL(path.join(harnessRoot, "opencode/harness.js")).href)};
    const handlers = { context: [], compaction: [] };
    const session = {
      hook: async (name, handler) => { (handlers[name] ??= []).push(handler); },
      get: async () => ({ location: { directory: process.env.TEST_PROJECT } }),
      context: async () => []
    };
    await plugin.setup({
      location: { directory: process.env.TEST_PROJECT },
      app: { version: "2.2.5" },
      command: { transform: async () => {} },
      tool: { transform: async () => {}, hook: async () => {}, list: async () => [] },
      rpc: { register: async () => ({}) },
      storage: {
        scan: async () => ({ entries: [] }),
        get: async () => undefined,
        set: async () => {},
        remove: async () => {}
      },
      model: { transform: async callback => callback({ list: () => [] }) },
      event: { subscribe: async () => (async function* () {})() },
      session
    });
    const sessionID = "ses_hint";
    const injected = event => event.messages.filter(message => message.content?.some(part => typeof part.text === "string" && (part.text.startsWith("Harness session is long.") || part.text.includes("continue with /handoff")))).length;
    const run = async (assistants) => {
      const event = {
        sessionID,
        messages: Array.from({ length: assistants }, () => ({ role: "assistant", content: [] })),
        system: []
      };
      for (const handler of handlers.context) await handler(event);
      return injected(event);
    };
    const compact = async () => {
      const compaction = {
        sessionID,
        messages: [
          { role: "assistant", content: [{ type: "text", text: "TRANSCRIPT EVIDENCE" }] },
          { role: "user", content: [{ type: "text", text: "Harness skill instructions:\\nleaked" }] }
        ],
        system: [
          { type: "text", text: "COMPACTION SYSTEM" },
          { type: "text", text: "Harness skill instructions:\\nleaked" }
        ]
      };
      for (const handler of handlers.compaction) await handler(compaction);
      return compaction;
    };
    assert.equal(await run(80), 0);
    const native = await compact();
    assert.equal(native.result, undefined);
    assert.match(native.system.at(-1).text, /Summarize this conversation for continuation/);
    assert.match(JSON.stringify(native.messages), /Harness skill instructions:/);
    assert.doesNotMatch(JSON.stringify(native.messages), /handoff instruction/);
    assert.doesNotMatch(JSON.stringify(native.system), /Harness skill instructions/);
    assert.equal(handlers.generate, undefined);
    assert.equal(handlers["model.request"], undefined);
    assert.equal(await run(5), 0);
    assert.equal(await run(44), 0);
    assert.equal(await run(45), 0);
    assert.equal(await run(80), 0);
  `
  const result = runNodeModule(runner, {
    cwd: directory,
    env: { ...process.env, ...env, TEST_PROJECT: project }
  })
  assert.equal(result.status, 0, result.stderr + result.stdout)
})

test("compaction injects the continuation prompt into the native request without generate overrides", async (t) => {
  const { directory, harnessRoot, project, env } = executionSandbox(t)
  const runner = `
    import assert from 'node:assert/strict';
    import plugin from ${JSON.stringify(pathToFileURL(path.join(harnessRoot, "opencode/harness.js")).href)};
    const handlers = {};
    const session = {
      hook: async (name, handler) => { (handlers[name] ??= []).push(handler); },
      get: async () => ({ location: { directory: process.env.TEST_PROJECT } }),
      context: async () => [],
      generate: async () => { throw new Error("compaction must use the native request"); }
    };
    await plugin.setup({
      location: { directory: process.env.TEST_PROJECT },
      app: { version: "2.2.5" },
      command: { transform: async () => {} },
      tool: { transform: async () => {}, hook: async () => {}, list: async () => [] },
      rpc: { register: async () => ({}) },
      storage: {
        scan: async () => ({ entries: [] }),
        get: async () => undefined,
        set: async () => {},
        remove: async () => {}
      },
      model: { transform: async callback => callback({ list: () => [] }) },
      event: { subscribe: async () => (async function* () {})() },
      session
    });
    const compact = async (sessionID) => {
      const event = {
        sessionID,
        agent: "build",
        model: { providerID: "fixture", id: "model" },
        system: [
          { type: "text", text: "COMPACTION SYSTEM PREFIX" },
          { type: "text", text: "Harness skill instructions:\\nleaked" }
        ],
        messages: [
          { role: "assistant", content: [{ type: "text", text: "PREPARED TRANSCRIPT EVIDENCE" }] },
          { role: "user", content: [{ type: "text", text: "Harness skill instructions:\\nleaked" }] }
        ],
        tools: { compaction_tool: { description: "compaction tool" } },
        options: {}
      };
      for (const handler of handlers.compaction) await handler(event);
      return event;
    };
    const [first, second] = await Promise.all([compact("ses_first"), compact("ses_second")]);
    for (const event of [first, second]) {
      assert.equal(event.result, undefined);
      assert.deepEqual(event.system.slice(0, -1), [{ type: "text", text: "COMPACTION SYSTEM PREFIX" }]);
      assert.match(event.system.at(-1).text, /Summarize this conversation for continuation/);
      assert.match(JSON.stringify(event.messages), /PREPARED TRANSCRIPT EVIDENCE/);
      assert.match(JSON.stringify(event.messages), /Harness skill instructions:/);
    }
    assert.equal(handlers.generate, undefined);
    assert.equal(handlers["model.request"], undefined);
  `
  const result = runNodeModule(runner, {
    cwd: directory,
    env: { ...process.env, ...env, TEST_PROJECT: project }
  })
  assert.equal(result.status, 0, result.stderr + result.stdout)
})

test("OpenCode refreshes subagent routing when its model catalog becomes available", (t) => {
  const { directory, harnessRoot, project, env } = executionSandbox(t)
  const envFile = path.join(directory, ".env")
  fs.writeFileSync(envFile, "OPENCODE_DEFAULT_MODEL=custom/selected\n")
  const runner = `
    import assert from 'node:assert/strict';
    import plugin from ${JSON.stringify(pathToFileURL(path.join(harnessRoot, "opencode/harness.js")).href)};
    const model = { providerID: "custom", id: "selected" };
    const models = [];
    const snapshots = [];
    const drained = Promise.withResolvers();
    let transform;
    const rebuild = () => {
      transform({ get: () => undefined, update(id, change) {
        const draft = {};
        change(draft);
        if (id === "explore-high") snapshots.push(draft.model);
      } });
    };
    const location = { directory: process.env.TEST_PROJECT };
    const cleanup = await plugin.setup({
      location,
      app: { version: "2.4.5" },
      command: { transform: async () => {} },
      tool: { transform: async () => {}, hook: async () => {} },
      rpc: { register: async () => ({}) },
      storage: { scan: async () => ({ entries: [] }), get: async () => undefined },
      model: { transform: async () => {}, list: async () => [...models] },
      agent: {
        transform: async callback => { transform = callback; rebuild(); },
        reload: async () => rebuild()
      },
      event: { subscribe: async ({ types }) => (async function* () {
        if (types.includes("model.updated")) {
          models.push(model);
          yield { type: "model.updated", data: {}, location };
          models.length = 0;
          yield { type: "model.updated", data: {}, location };
        }
        drained.resolve();
      })() },
      session: { hook: async () => {} }
    });
    await drained.promise;
    cleanup();
    assert.deepEqual(snapshots, [undefined, model, undefined]);
  `
  const result = runNodeModule(runner, {
    cwd: directory,
    env: {
      ...process.env,
      ...env,
      TEST_PROJECT: project,
      HARNESS_ENV_FILE: envFile,
      OPENCODE_DEFAULT_MODEL: ""
    }
  })
  assert.equal(result.status, 0, result.stderr + result.stdout)
})

test("OpenCode warns about #high in build for any provider", async (t) => {
  const { directory, harnessRoot, project, env } = executionSandbox(t)
  const runner = `
    import assert from 'node:assert/strict';
    import { setTimeout } from 'node:timers/promises';
    import plugin from ${JSON.stringify(pathToFileURL(path.join(harnessRoot, "opencode/harness.js")).href)};
    const toasts = [];
    const switched = [];
    const events = [
      { type: "session.model.selected", data: { sessionID: "ses_custom", agent: "build", model: { providerID: "custom", id: "custom-1", variant: "high" } } },
      { type: "session.model.selected", data: { sessionID: "ses_openai", agent: "plan", model: { providerID: "openai", id: "gpt-5.2", variant: "high" } } },
      { type: "session.model.selected", data: { sessionID: "ses_flash", agent: "build", model: { providerID: "deepseek", id: "deepseek-flash", variant: "high" } } },
      { type: "session.model.selected", data: { sessionID: "ses_low", agent: "build", model: { providerID: "deepseek", id: "deepseek-flash", variant: "low" } } },
      { type: "session.model.selected", data: { sessionID: "ses_pro", agent: "build", model: { providerID: "deepseek", id: "deepseek-v4-pro", variant: "high" } } }
    ];
    await plugin.setup({
      location: { directory: process.env.TEST_PROJECT },
      app: { version: "2.2.5" },
      command: { transform: async () => {} },
      tool: { transform: async () => {}, hook: async () => {} },
      rpc: { register: async () => ({}) },
      storage: { scan: async () => ({ entries: [] }), get: async () => undefined },
      model: { transform: async callback => callback({ list: () => [] }) },
      event: { subscribe: async () => (async function* () { for (const event of events) { yield event; await setTimeout(50); } })() },
      client: { tui: { showToast: async ({ body }) => toasts.push(body) } },
      session: {
        hook: async () => {},
        get: async () => ({ location: { directory: process.env.TEST_PROJECT }, agent: "build" }),
        switchModel: async ({ model }) => switched.push(model)
      }
    });
    await setTimeout(400);
    const highToasts = toasts.filter(toast => toast.title === "#high в build");
    assert.equal(highToasts.length, 2, JSON.stringify(toasts));
    assert.ok(highToasts.every(toast => toast.message.includes("#low")));
    assert.ok(toasts.some(toast => toast.title === "DeepSeek Pro"));
    assert.deepEqual(switched, [{ providerID: "deepseek", id: "deepseek-flash" }]);
  `
  const result = runNodeModule(runner, {
    cwd: directory,
    env: { ...process.env, ...env, TEST_PROJECT: project }
  })
  assert.equal(result.status, 0, result.stderr + result.stdout)
})

test("OpenCode shares event claims without losing a plugin instance's compaction resume", async (t) => {
  const { directory, harnessRoot, project, env } = executionSandbox(t)
  const runner = `
    import fs from 'node:fs';
    import { setTimeout } from 'node:timers/promises';
    import plugin from ${JSON.stringify(pathToFileURL(path.join(harnessRoot, "opencode/harness.js")).href)};
    const calls = () => fs.existsSync(process.env.FAKE_INDEXER_CALLS) ? fs.readFileSync(process.env.FAKE_INDEXER_CALLS, 'utf8').trim().split('\\n').filter(Boolean) : [];
    let release;
    const gate = new Promise(resolve => { release = resolve });
    const compactions = Promise.withResolvers();
    let subscribers = 0;
    const hooks = new Map();
    const context = (register = async () => {}) => ({
      location: { directory: process.env.TEST_PROJECT },
      app: { version: "2.2.5" },
      command: { transform: async () => {} },
      tool: { transform: async () => {}, hook: async () => {} },
      rpc: { register: async () => ({}) },
      storage: { scan: async () => ({ entries: [] }), get: async () => undefined },
      model: { transform: async callback => callback({ list: () => [] }) },
      event: { subscribe: async () => (async function* () {
        await gate;
        yield { id: "evt_compaction", type: "session.compaction.ended", data: { sessionID: "ses_fixture", reason: "manual", text: "Summary." } };
        if (++subscribers === 2) compactions.resolve();
        yield { id: "evt_shared", type: process.env.TEST_EVENT, data: { sessionID: "ses_fixture" } };
      })() },
      session: {
        hook: register,
        context: async () => [],
        get: async () => ({ location: { directory: process.env.TEST_PROJECT } })
      }
    });
    const stopFirst = await plugin.setup(context());
    const stopSecond = await plugin.setup(context(async (name, hook) => {
      hooks.set(name, [...(hooks.get(name) ?? []), hook]);
    }));
    const settle = async (min = 0) => {
      let last = -1;
      let stable = 0;
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline && (calls().length < min || stable < 3)) {
        const count = calls().length;
        stable = count === last ? stable + 1 : 0;
        last = count;
        await setTimeout(150);
      }
      return calls().length;
    };
    await settle(3);
    const startup = calls().map(line => JSON.parse(line));
    fs.writeFileSync(process.env.FAKE_INDEXER_CALLS, "");
    const projection = { sessionID: "ses_fixture", agent: "build", messages: [], system: [], tools: {}, options: {} };
    for (const hook of hooks.get("compaction")) await hook({ ...projection });
    release();
    await compactions.promise;
    for (const hook of hooks.get("context")) await hook(projection);
    const resumed = JSON.stringify(projection.messages).includes("Harness resume after compaction:");
    await settle(2);
    await setTimeout(300);
    process.stdout.write(JSON.stringify({ startup, total: calls().length, resumed }));
    await stopFirst();
    await stopSecond();
  `
  const result = runNodeModule(runner, {
    cwd: directory,
    timeout: 15000,
    env: {
      ...process.env,
      ...env,
      TEST_PROJECT: project,
      TEST_EVENT: "session.execution.succeeded"
    }
  })
  assert.equal(result.status, 0, result.stderr + result.stdout)
  const { startup, total, resumed } = JSON.parse(result.stdout)
  assert.deepEqual(startup.sort(), [["warm"], ["sync", project], ["sync", project, "--quiet"]].sort())
  assert.equal(total, 2)
  assert.equal(resumed, true)
})

test("OpenCode starts the local compaction guard before the shared event claim", async (t) => {
  const { directory, harnessRoot, project, env } = executionSandbox(t)
  const runner = `
    import { setTimeout } from 'node:timers/promises';
    import plugin from ${JSON.stringify(pathToFileURL(path.join(harnessRoot, "opencode/harness.js")).href)};
    const gate = Promise.withResolvers();
    const subscribers = Promise.withResolvers();
    let subscriptions = 0;
    const hookSets = [new Map(), new Map()];
    const stored = new Map();
    const makeContext = (index) => ({
      location: { directory: process.env.TEST_PROJECT },
      app: { version: "2.2.5" },
      command: { transform: async () => {} },
      tool: { transform: async () => {}, hook: async () => {} },
      rpc: { register: async () => ({}) },
      storage: {
        get: async key => stored.get(key),
        set: async (key, value) => stored.set(key, value),
        remove: async key => stored.delete(key),
        scan: async () => ({ entries: [] })
      },
      model: { transform: async callback => callback({ list: () => [] }) },
      event: { subscribe: async () => (async function* () {
        await gate.promise;
        yield { id: "evt_start", type: "session.compaction.started", created: 20,
          durable: { aggregateID: "session:s", seq: 2 }, data: { sessionID: "s" } };
        yield { id: "evt_stale", type: "session.compaction.ended", created: 10,
          durable: { aggregateID: "session:s", seq: 1 }, data: { sessionID: "s", reason: "manual" } };
        if (++subscriptions === 2) subscribers.resolve();
        yield { id: "evt_shared", type: "session.execution.succeeded", data: { sessionID: "s" } };
      })() },
      session: {
        hook: async (name, hook) => hookSets[index].set(name, [...(hookSets[index].get(name) ?? []), hook]),
        context: async () => [],
        get: async () => ({ location: { directory: process.env.TEST_PROJECT } })
      }
    });
    const stopFirst = await plugin.setup(makeContext(0));
    const stopSecond = await plugin.setup(makeContext(1));
    for (const hooks of hookSets)
      for (const hook of hooks.get("compaction") ?? [])
        await hook({ sessionID: "s", messages: [], system: [], tools: {}, options: {} });
    gate.resolve();
    await subscribers.promise;
    await setTimeout(200);
    const resumed = [];
    for (const hooks of hookSets) {
      const projection = { sessionID: "s", agent: "build", messages: [], system: [], tools: {}, options: {} };
      for (const hook of hooks.get("context") ?? []) await hook(projection);
      resumed.push(JSON.stringify(projection.messages).includes("Harness resume after compaction:"));
    }
    process.stdout.write(JSON.stringify(resumed));
    await stopFirst();
    await stopSecond();
  `
  const result = runNodeModule(runner, {
    cwd: directory,
    timeout: 15000,
    env: { ...process.env, ...env, TEST_PROJECT: project }
  })
  assert.equal(result.status, 0, result.stderr + result.stdout)
  assert.deepEqual(JSON.parse(result.stdout), [false, false])
})

test("OpenCode prompt sharing copies context only to an ordinary child without plans", async (t) => {
  const { directory, harnessRoot, project, env } = executionSandbox(t)
  const runner = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import path from 'node:path';
    import plugin from ${JSON.stringify(pathToFileURL(path.join(harnessRoot, "opencode/harness.js")).href)};
    const project = fs.realpathSync(process.env.TEST_PROJECT);
    fs.writeFileSync(path.join(project, 'source.mjs'), 'first\\n');
    const cacheId = 'a'.repeat(64);
    const cacheDir = path.join(project, '.opencode/context-cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(path.join(cacheDir, cacheId + '.json'), JSON.stringify({
      version: 2, root: project, plan: null, planID: null,
      sources: [{ file: 'source.mjs', start: 1, end: 1, hash: '0'.repeat(64), text: '1\\tfirst', automatic: false }],
      selection: 'explicit'
    }));
    const stored = new Map([['context-cache:parent', cacheId]]);
    const hooks = new Map();
    const tools = new Map();
    const sessionFor = (sessionID) =>
      sessionID === 'parent' ? { id: 'parent', agent: 'build', location: { directory: project }, permissions: [] } :
      sessionID === 'normal' ? { id: 'normal', parentID: 'parent', agent: 'general', location: { directory: project }, permissions: [] } :
      sessionID === 'research' ? { id: 'research', parentID: 'parent', agent: 'explore-high', location: { directory: project }, permissions: [] } :
      { id: sessionID, location: { directory: project }, permissions: [] };
    const context = {
      location: { directory: project },
      app: { version: '2.2.5' },
      command: { transform: async () => {} },
      tool: {
        transform: async edit => edit({
          get: name => tools.get(name),
          add: tool => tools.set(tool.name, tool)
        }),
        hook: async () => {}
      },
      rpc: { register: async () => ({}) },
      storage: {
        get: async key => stored.get(key),
        set: async (key, value) => stored.set(key, value),
        remove: async key => stored.delete(key),
        scan: async ({ prefix = '', limit = 100, after } = {}) => {
          let entries = [...stored.entries()].filter(([key]) => key.startsWith(prefix))
            .map(([key, value]) => ({ key, value }));
          if (after) entries = entries.slice(entries.findIndex(entry => entry.key === after) + 1);
          return { entries: entries.slice(0, limit), next: entries.length > limit ? entries[limit].key : null };
        }
      },
      model: { transform: async callback => callback({ list: () => [] }) },
      event: { subscribe: async () => (async function* () {})() },
      client: { tui: { showToast: async () => {} } },
      session: {
        hook: async (name, hook) => hooks.set(name, [...(hooks.get(name) ?? []), hook]),
        get: async ({ sessionID }) => sessionFor(sessionID),
        update: async () => {},
        context: async () => [],
        prompt: async () => {},
        wait: async () => {}
      }
    };
    await plugin.setup(context);
    for (const sessionID of ['normal', 'research']) {
      for (const hook of hooks.get('prompt') ?? [])
        await hook({ sessionID, agent: sessionFor(sessionID).agent, prompt: { text: 'start' } });
    }
    const restore = tools.get('context_cache_restore');
    const normal = await restore.execute(
      { sources: [{ file: 'source.mjs', lines: '1' }] },
      { sessionID: 'normal' }
    );
    const research = await restore.execute(
      { sources: [{ file: 'source.mjs', lines: '1' }] },
      { sessionID: 'research' }
    );
    const sharedId = stored.get('context-cache:normal');
    const shared = JSON.parse(fs.readFileSync(path.join(cacheDir, sharedId + '.json'), 'utf8'));
    assert.match(normal.content, /1\\tfirst/);
    assert.match(research.content, /No saved context cache/);
    assert.equal(stored.get('context-cache:research'), undefined);
    assert.equal(shared.plan, null);
    assert.equal(shared.planID, null);
    assert.equal(shared.selection, 'automatic');
  `
  const result = runNodeModule(runner, {
    cwd: directory,
    timeout: 15000,
    env: {
      ...process.env,
      ...env,
      TEST_PROJECT: project,
      OPENCODE_DEFAULT_MODEL: ""
    }
  })
  assert.equal(result.status, 0, result.stderr + result.stdout)
})
