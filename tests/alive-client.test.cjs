const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const esbuild = require("esbuild");

function signTopic(name, timestamp = 1798262172) {
  const payload = Buffer.from(JSON.stringify({ c: name, t: timestamp })).toString("base64");
  return `${payload}--deadbeef0123456789abcdef`;
}

async function buildAliveSource() {
  const result = await esbuild.build({
    entryPoints: [`${__dirname}/../src/app/alive-client.ts`],
    bundle: true,
    format: "cjs",
    target: "es2022",
    write: false,
  });
  return result.outputFiles[0].text;
}

const stubAppPlugin = {
  name: "stub-app",
  setup(build) {
    build.onResolve({ filter: /^\.\/app\/index$/ }, () => ({
      path: "stub-app",
      namespace: "stub-app",
    }));
    build.onLoad({ filter: /.*/, namespace: "stub-app" }, () => ({
      contents: `
        export function prepareScrollRestoration() {
          return globalThis.GHAPlusPlusReactApp.prepareScrollRestoration();
        }
        export function mountJobLogApp(search, logContainer, stepsUrl, liveStream) {
          globalThis.GHAPlusPlusReactApp.mount(search, logContainer, stepsUrl, liveStream);
          return () => {
            liveStream?.close();
            globalThis.GHAPlusPlusReactApp.unmount();
          };
        }
      `,
      loader: "js",
    }));
  },
};

async function buildContentScript() {
  const result = await esbuild.build({
    entryPoints: [`${__dirname}/../src/content.ts`],
    bundle: true,
    format: "iife",
    target: "es2022",
    write: false,
    plugins: [stubAppPlugin],
  });
  return result.outputFiles[0].text;
}

const bundlesReady = Promise.all([buildAliveSource(), buildContentScript()]).then(
  ([aliveSource, contentScript]) => ({ aliveSource, contentScript }),
);

class FakeWebSocket {
  sent = [];
  closedWith = null;
  readyState = 0;
  onopen = null;
  onmessage = null;
  onerror = null;
  onclose = null;

  constructor(url) {
    this.url = url;
  }

  send(data) {
    this.sent.push(data);
  }

  close(code = 1000, reason = "") {
    this.readyState = 3;
    this.closedWith = { code, reason };
  }

  emitOpen() {
    this.readyState = 1;
    this.onopen?.({});
  }

  emitMessage(payload) {
    this.onmessage?.({ data: typeof payload === "string" ? payload : JSON.stringify(payload) });
  }

  emitClose(code = 1006, reason = "") {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

function createFakeClock() {
  let now = 1_700_000_000_000;
  let nextId = 1;
  const timers = new Map();

  return {
    now: () => now,
    setTimeout(fn, ms = 0) {
      const id = nextId++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    async advance(ms) {
      const target = now + ms;
      while (true) {
        let next = null;
        for (const [id, entry] of timers) {
          if (entry.at <= target && (!next || entry.at < next.entry.at)) {
            next = { id, entry };
          }
        }
        if (!next) break;
        now = next.entry.at;
        timers.delete(next.id);
        next.entry.fn();
        await new Promise((resolve) => setImmediate(resolve));
      }
      now = target;
    },
  };
}

function createAliveHarness(aliveSource, { fetch } = {}) {
  const clock = createFakeClock();
  const sockets = [];
  const windowObj = new EventTarget();
  class TrackedWebSocket extends FakeWebSocket {
    constructor(url) {
      super(url);
      sockets.push(this);
    }
  }

  const mod = { exports: {} };
  const fn = new Function(
    "module",
    "exports",
    "window",
    "location",
    "WebSocket",
    "fetch",
    "setTimeout",
    "clearTimeout",
    "Date",
    "Math",
    aliveSource,
  );
  fn(
    mod,
    mod.exports,
    windowObj,
    { origin: "https://github.com" },
    TrackedWebSocket,
    fetch ?? (async () => { throw new Error("unexpected fetch"); }),
    clock.setTimeout,
    clock.clearTimeout,
    { now: clock.now },
    Object.assign(Object.create(Math), { random: () => 0 }),
  );
  return { alive: mod.exports, sockets, clock, window: windowObj };
}

function makeFakeElement(attrs = {}) {
  return {
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null;
    },
  };
}

function makeFakeDocument({
  socketHref = "wss://alive.github.com/_sockets/u/42/ws?session=abc",
  refreshUrl = "/_alive",
  extraElements = [],
} = {}) {
  const link = socketHref
    ? {
        href: socketHref,
        getAttribute(name) {
          return name === "data-refresh-url" ? refreshUrl : null;
        },
      }
    : null;
  return {
    head: {
      querySelector(selector) {
        return selector === 'link[rel="shared-web-socket"]' ? link : null;
      },
    },
    querySelectorAll() {
      return extraElements;
    },
  };
}

test("parseAliveTopic parses valid signed topics and rejects malformed input", async () => {
  const { aliveSource } = await bundlesReady;
  const { alive } = createAliveHarness(aliveSource);
  const signed = signTopic("actions_results:run1:job1");
  assert.deepEqual(alive.parseAliveTopic(signed), {
    name: "actions_results:run1:job1",
    signed,
    offset: "",
  });
  assert.equal(alive.parseAliveTopic("no-separator"), null);
  assert.equal(alive.parseAliveTopic("not-base64--sig"), null);
  assert.equal(alive.parseAliveTopic(`${Buffer.from("{}").toString("base64")}--sig`), null);
});

test("extractJobLiveConfig reads channels on active jobs and skips completed or logged-out pages", async () => {
  const { aliveSource } = await bundlesReady;
  const { alive } = createAliveHarness(aliveSource);
  const actionsTopic = signTopic("actions_results:run1:job1");
  const checkRunTopic = signTopic("check_runs:123");
  const doc = makeFakeDocument();

  const activeSteps = makeFakeElement({
    "data-job-status": "in_progress",
    "data-channel": `${checkRunTopic} ${actionsTopic}`,
  });
  const config = alive.extractJobLiveConfig(doc, activeSteps);
  assert.ok(config);
  assert.equal(config.socketUrl, "wss://alive.github.com/_sockets/u/42/ws?session=abc");
  assert.equal(config.refreshUrl, "/_alive");
  assert.deepEqual(
    config.topics.map((t) => t.name),
    ["check_runs:123", "actions_results:run1:job1"],
  );

  const completedSteps = makeFakeElement({
    "data-job-status": "completed",
    "data-channel": actionsTopic,
  });
  assert.equal(alive.extractJobLiveConfig(doc, completedSteps), null);

  const loggedOutDoc = makeFakeDocument({ socketHref: null });
  assert.equal(alive.extractJobLiveConfig(loggedOutDoc, activeSteps), null);

  const fallbackDoc = makeFakeDocument({
    extraElements: [makeFakeElement({ "data-channel": actionsTopic })],
  });
  const bareSteps = makeFakeElement({ "data-job-status": "queued" });
  const fallbackConfig = alive.extractJobLiveConfig(fallbackDoc, bareSteps);
  assert.ok(fallbackConfig);
  assert.deepEqual(
    fallbackConfig.topics.map((t) => t.name),
    ["actions_results:run1:job1"],
  );
});

test("AliveJobClient subscribes, tracks offsets, routes step logs and step changes", async () => {
  const { aliveSource } = await bundlesReady;
  const { alive, sockets } = createAliveHarness(aliveSource);
  const actionsTopic = signTopic("actions_results:run1:job1");
  const checkRunTopic = signTopic("check_runs:123");

  const client = new alive.AliveJobClient({
    socketUrl: "wss://alive.github.com/_sockets/u/42/ws?session=init",
    refreshUrl: "/_alive",
    topics: [
      { name: "actions_results:run1:job1", signed: actionsTopic, offset: "" },
      { name: "check_runs:123", signed: checkRunTopic, offset: "" },
    ],
  });

  assert.equal(sockets.length, 1);
  const ws = sockets[0];
  const parsedUrl = new URL(ws.url);
  assert.equal(parsedUrl.searchParams.get("session"), "init");
  assert.equal(parsedUrl.searchParams.get("shared"), "false");
  assert.equal(parsedUrl.searchParams.get("p"), "0_1700000000.0");

  const ac = new AbortController();
  const receivedLogs = [];
  let stepsChangedCount = 0;
  client.subscribeStepLog("step-1", (ev) => receivedLogs.push(ev), ac.signal);
  client.subscribeStepsChanged(() => {
    stepsChangedCount += 1;
  }, ac.signal);

  ws.emitOpen();
  assert.equal(ws.sent.length, 1);
  assert.deepEqual(JSON.parse(ws.sent[0]), {
    subscribe: {
      [actionsTopic]: "",
      [checkRunTopic]: "",
    },
  });

  ws.emitMessage({ e: "ack", off: "100-0", health: true });
  const logEvent = {
    stepId: "step-1",
    startLine: 1,
    lines: [{ lineID: "101-1", line: "hello" }],
  };
  ws.emitMessage({
    e: "msg",
    ch: "actions_results:run1:job1",
    off: "101-0",
    data: { kind: 0, data: logEvent },
  });
  ws.emitMessage({
    e: "msg",
    ch: "actions_results:run1:job1",
    off: "102-0",
    data: { kind: 0, data: { stepId: "other-step", startLine: 1, lines: [] } },
  });
  ws.emitMessage({
    e: "msg",
    ch: "actions_results:run1:job1",
    off: "103-0",
    data: { kind: 1, data: [] },
  });

  assert.deepEqual(receivedLogs, [logEvent]);
  assert.equal(stepsChangedCount, 1);

  ac.abort();
  ws.emitMessage({
    e: "msg",
    ch: "actions_results:run1:job1",
    off: "104-0",
    data: { kind: 0, data: logEvent },
  });
  assert.equal(receivedLogs.length, 1, "aborted listener stops receiving events");

  client.close();
  assert.equal(ws.closedWith.code, 1000);
});

test("AliveJobClient refreshes URL via POST /_alive on expired token and preserves offsets", async () => {
  const { aliveSource } = await bundlesReady;
  const refreshCalls = [];
  const { alive, sockets, clock } = createAliveHarness(aliveSource, {
    fetch: async (url, init) => {
      refreshCalls.push({ url, init });
      return {
        ok: true,
        status: 200,
        text: async () => `wss://alive.github.com/_sockets/u/42/ws?session=fresh-${refreshCalls.length}`,
      };
    },
  });
  const actionsTopic = signTopic("actions_results:run1:job1");

  const client = new alive.AliveJobClient({
    socketUrl: "wss://alive.github.com/_sockets/u/42/ws?session=stale",
    refreshUrl: "/_alive",
    topics: [{ name: "actions_results:run1:job1", signed: actionsTopic, offset: "" }],
  });

  let stepsChangedCount = 0;
  client.subscribeStepsChanged(() => {
    stepsChangedCount += 1;
  }, new AbortController().signal);

  // First socket fails before opening (expired <head> session).
  assert.equal(sockets.length, 1);
  sockets[0].emitClose(1006);

  await clock.advance(200);
  assert.equal(refreshCalls.length, 1);
  assert.equal(refreshCalls[0].url, "https://github.com/_alive");
  assert.equal(refreshCalls[0].init.method, "POST");
  assert.equal(refreshCalls[0].init.mode, "same-origin");
  assert.equal(refreshCalls[0].init.headers["GitHub-Verified-Fetch"], "true");

  assert.equal(sockets.length, 2);
  const ws2 = sockets[1];
  assert.equal(new URL(ws2.url).searchParams.get("session"), "fresh-1");
  ws2.emitOpen();
  ws2.emitMessage({ e: "ack", off: "200-0", health: true });
  ws2.emitMessage({
    e: "msg",
    ch: "actions_results:run1:job1",
    off: "205-0",
    data: { kind: 0, data: { stepId: "s", startLine: 1, lines: [] } },
  });

  // Policy violation (1008) forces a refresh and resubscribes with saved offset 205-0.
  ws2.emitClose(1008, "Session expired");
  await clock.advance(200);
  assert.equal(refreshCalls.length, 2);
  assert.equal(sockets.length, 3);
  const ws3 = sockets[2];
  assert.equal(new URL(ws3.url).searchParams.get("session"), "fresh-2");
  assert.equal(new URL(ws3.url).searchParams.get("p"), "0_1700000000.1");
  ws3.emitOpen();
  assert.deepEqual(JSON.parse(ws3.sent[0]), {
    subscribe: { [actionsTopic]: "205-0" },
  });
  assert.equal(stepsChangedCount, 1, "reconnecting triggers a steps refresh");

  client.close();
});

test("AliveJobClient auto-closes shortly after check_runs reports completed", async () => {
  const { aliveSource } = await bundlesReady;
  const { alive, sockets, clock } = createAliveHarness(aliveSource);
  const actionsTopic = signTopic("actions_results:run1:job1");
  const checkRunTopic = signTopic("check_runs:123");

  const client = new alive.AliveJobClient({
    socketUrl: "wss://alive.github.com/_sockets/u/42/ws?session=live",
    refreshUrl: "/_alive",
    topics: [
      { name: "actions_results:run1:job1", signed: actionsTopic, offset: "" },
      { name: "check_runs:123", signed: checkRunTopic, offset: "" },
    ],
  });

  let stepsChangedCount = 0;
  client.subscribeStepsChanged(() => {
    stepsChangedCount += 1;
  }, new AbortController().signal);

  const ws = sockets[0];
  ws.emitOpen();
  ws.emitMessage({
    e: "msg",
    ch: "check_runs:123",
    off: "300-0",
    data: { status: "completed", conclusion: "success" },
  });
  assert.equal(stepsChangedCount, 1);
  assert.equal(ws.closedWith, null, "grace period allows trailing messages");

  await clock.advance(2_000);
  assert.deepEqual(ws.closedWith, { code: 1000, reason: "" });
});

test("content script stays idle when disabled and opens direct Alive socket only on live jobs", async () => {
  const { contentScript } = await bundlesReady;

  async function runContentScenario({ enabled, jobStatus }) {
    const sockets = [];
    class TrackedWebSocket extends FakeWebSocket {
      constructor(url) {
        super(url);
        sockets.push(this);
      }
    }
    const observers = [];
    const mounts = [];
    let unmounts = 0;
    let prepared = 0;
    let reloads = 0;
    let resolveSettings;
    let settingsChanged;
    const settings = new Promise((resolve) => {
      resolveSettings = resolve;
    });
    const queue = [];

    const actionsTopic = signTopic("actions_results:run1:job1");
    const stepsEl = makeFakeElement({
      "data-job-steps-url": "/owner/repo/actions/runs/1/jobs/2/steps",
      "data-job-status": jobStatus,
      "data-channel": actionsTopic,
    });
    const searchEl = {};
    const containerEl = {};
    const socketLink = {
      href: "wss://alive.github.com/_sockets/u/42/ws?session=abc",
      getAttribute(name) {
        return name === "data-refresh-url" ? "/_alive" : null;
      },
    };
    const location = {
      origin: "https://github.com",
      hostname: "github.com",
      pathname: "/owner/repo/actions/runs/1/job/2",
      href: "https://github.com/owner/repo/actions/runs/1/job/2",
      reload() {
        reloads += 1;
      },
    };
    const windowObj = new EventTarget();
    windowObj.setTimeout = setTimeout;
    windowObj.clearTimeout = clearTimeout;

    const context = vm.createContext({
      window: windowObj,
      location,
      URL,
      WebSocket: TrackedWebSocket,
      atob: (v) => Buffer.from(v, "base64").toString("utf8"),
      fetch: async () => {
        throw new Error("unexpected fetch");
      },
      setTimeout,
      clearTimeout,
      requestAnimationFrame: (cb) => queue.push(cb),
      MutationObserver: class {
        observe() {
          observers.push(this);
        }
        disconnect() {}
      },
      document: {
        readyState: "complete",
        head: {
          querySelector(selector) {
            return selector === 'link[rel="shared-web-socket"]' ? socketLink : null;
          },
        },
        querySelector(selector) {
          if (selector === "[data-job-steps-url]") return stepsEl;
          if (selector === ".js-check-run-search") return searchEl;
          if (selector === ".js-full-logs-container") return containerEl;
          return null;
        },
        querySelectorAll() {
          return [];
        },
      },
      chrome: {
        storage: {
          sync: { get: () => settings },
          onChanged: {
            addListener(cb) {
              settingsChanged = cb;
            },
          },
        },
      },
      GHAPlusPlusReactApp: {
        prepareScrollRestoration() {
          prepared += 1;
        },
        mount(search, logContainer, stepsUrl, liveStream) {
          mounts.push({ search, logContainer, stepsUrl, liveStream });
        },
        unmount() {
          unmounts += 1;
        },
      },
      console: {
        error(...args) {
          assert.fail(`Unexpected console.error: ${args.join(" ")}`);
        },
      },
    });

    vm.runInContext(contentScript, context);
    resolveSettings({ viewerEnabled: enabled });
    for (let i = 0; i < 10; i++) {
      await Promise.resolve();
      while (queue.length) queue.shift()();
    }

    return {
      observers,
      mounts,
      get unmounts() {
        return unmounts;
      },
      get prepared() {
        return prepared;
      },
      get reloads() {
        return reloads;
      },
      sockets,
      changeEnabled(value) {
        settingsChanged({ viewerEnabled: { newValue: value } }, "sync");
      },
    };
  }

  // Disabled: zero work, reloads on re-enable
  const disabled = await runContentScenario({ enabled: false, jobStatus: "in_progress" });
  assert.equal(disabled.prepared, 0);
  assert.equal(disabled.observers.length, 0);
  assert.equal(disabled.mounts.length, 0);
  assert.equal(disabled.sockets.length, 0);
  disabled.changeEnabled(true);
  assert.equal(disabled.reloads, 1);

  // Enabled on completed job: mounts with liveStream = null and opens zero WebSockets
  const completed = await runContentScenario({ enabled: true, jobStatus: "completed" });
  assert.equal(completed.prepared, 1);
  assert.equal(completed.mounts.length, 1);
  assert.equal(completed.mounts[0].liveStream, null);
  assert.equal(completed.sockets.length, 0);

  // Enabled on in-progress job: opens direct WebSocket and passes liveStream
  const live = await runContentScenario({ enabled: true, jobStatus: "in_progress" });
  assert.equal(live.prepared, 1);
  assert.equal(live.mounts.length, 1);
  assert.ok(live.mounts[0].liveStream);
  assert.equal(live.sockets.length, 1);
  live.mounts[0].liveStream.close();
  assert.equal(live.sockets[0].closedWith.code, 1000);
});
