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

test("AliveClient subscribes, tracks offsets, and routes channel messages", async () => {
  const { aliveSource } = await bundlesReady;
  const { alive, sockets } = createAliveHarness(aliveSource);
  const topicA = alive.parseAliveTopic(signTopic("actions_results:run1:job1"));
  const topicB = alive.parseAliveTopic(signTopic("check_runs:123"));

  const client = new alive.AliveClient(
    "wss://alive.github.com/_sockets/u/42/ws?session=init",
    "/_alive",
  );
  const ac = new AbortController();
  const receivedA = [];
  const receivedB = [];
  client.subscribe(topicA, (data) => receivedA.push(data), ac.signal);
  client.subscribe(topicB, (data) => receivedB.push(data), ac.signal);

  assert.equal(sockets.length, 1);
  const ws = sockets[0];
  const parsedUrl = new URL(ws.url);
  assert.equal(parsedUrl.searchParams.get("session"), "init");
  assert.equal(parsedUrl.searchParams.get("shared"), "false");
  assert.equal(parsedUrl.searchParams.get("p"), "0_1700000000.0");

  ws.emitOpen();
  assert.equal(ws.sent.length, 1);
  assert.deepEqual(JSON.parse(ws.sent[0]), {
    subscribe: {
      [topicA.signed]: "",
      [topicB.signed]: "",
    },
  });

  ws.emitMessage({ e: "ack", off: "100-0", health: true });
  ws.emitMessage({ e: "msg", ch: topicA.name, off: "101-0", data: { kind: 0, n: 1 } });
  ws.emitMessage({ e: "msg", ch: topicB.name, off: "102-0", data: { status: "in_progress" } });

  assert.deepEqual(receivedA, [{ kind: 0, n: 1 }]);
  assert.deepEqual(receivedB, [{ status: "in_progress" }]);

  ac.abort();
  ws.emitMessage({ e: "msg", ch: topicA.name, off: "103-0", data: { kind: 0, n: 2 } });
  assert.equal(receivedA.length, 1, "aborted listener stops receiving events");

  client.close();
  assert.equal(ws.closedWith.code, 1000);
});

test("AliveClient refreshes URL via POST /_alive on expired token and preserves offsets", async () => {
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
  const topic = alive.parseAliveTopic(signTopic("actions_results:run1:job1"));

  const client = new alive.AliveClient(
    "wss://alive.github.com/_sockets/u/42/ws?session=stale",
    "/_alive",
  );
  client.subscribe(topic, () => {});
  let reconnects = 0;
  client.onReconnect(() => {
    reconnects += 1;
  });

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
  ws2.emitMessage({ e: "msg", ch: topic.name, off: "205-0", data: { kind: 0 } });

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
    subscribe: { [topic.signed]: "205-0" },
  });
  assert.equal(reconnects, 1);

  client.close();
});

test("content script subscribes directly on steps element, routes events, and skips completed/disabled", async () => {
  const { contentScript } = await bundlesReady;

  async function runContentScenario({
    enabled,
    jobStatus,
    socketHref = "wss://alive.github.com/_sockets/u/42/ws?session=abc",
  }) {
    const clock = createFakeClock();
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
    const checkRunTopic = signTopic("check_runs:123");
    const stepsEl = makeFakeElement({
      "data-job-steps-url": "/owner/repo/actions/runs/1/jobs/2/steps",
      "data-job-status": jobStatus,
      "data-channel": `${checkRunTopic} ${actionsTopic}`,
    });
    const searchEl = {};
    const containerEl = {};
    const socketLink = socketHref
      ? {
          href: socketHref,
          getAttribute(name) {
            return name === "data-refresh-url" ? "/_alive" : null;
          },
        }
      : null;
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
    windowObj.setTimeout = clock.setTimeout;
    windowObj.clearTimeout = clock.clearTimeout;

    const context = vm.createContext({
      window: windowObj,
      location,
      URL,
      WebSocket: TrackedWebSocket,
      atob: (v) => Buffer.from(v, "base64").toString("utf8"),
      fetch: async () => {
        throw new Error("unexpected fetch");
      },
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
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
      clock,
      actionsTopic,
      checkRunTopic,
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

  // Completed job or signed-out page: mounts with liveStream = null and opens zero WebSockets
  const completed = await runContentScenario({ enabled: true, jobStatus: "completed" });
  assert.equal(completed.mounts.length, 1);
  assert.equal(completed.mounts[0].liveStream, null);
  assert.equal(completed.sockets.length, 0);

  const signedOut = await runContentScenario({
    enabled: true,
    jobStatus: "in_progress",
    socketHref: null,
  });
  assert.equal(signedOut.mounts.length, 1);
  assert.equal(signedOut.mounts[0].liveStream, null);
  assert.equal(signedOut.sockets.length, 0);

  // Active job: subscribes to actions_results + check_runs, routes logs/step-changes, auto-closes on completion
  const live = await runContentScenario({ enabled: true, jobStatus: "in_progress" });
  assert.equal(live.mounts.length, 1);
  assert.equal(live.sockets.length, 1);
  const stream = live.mounts[0].liveStream;
  const ws = live.sockets[0];
  const ac = new AbortController();
  const logs = [];
  let stepsChanged = 0;
  stream.subscribeStepLog("step-1", (ev) => logs.push(ev), ac.signal);
  stream.subscribeStepsChanged(() => {
    stepsChanged += 1;
  }, ac.signal);

  ws.emitOpen();
  assert.deepEqual(JSON.parse(ws.sent[0]), {
    subscribe: {
      [live.actionsTopic]: "",
      [live.checkRunTopic]: "",
    },
  });

  const logEvent = { stepId: "step-1", startLine: 1, lines: [{ lineID: "1-1", line: "hi" }] };
  ws.emitMessage({
    e: "msg",
    ch: "actions_results:run1:job1",
    off: "10-0",
    data: { kind: 0, data: logEvent },
  });
  ws.emitMessage({
    e: "msg",
    ch: "actions_results:run1:job1",
    off: "11-0",
    data: { kind: 1, data: [] },
  });
  assert.equal(logs.length, 1);
  assert.equal(logs[0].stepId, "step-1");
  assert.equal(stepsChanged, 1);

  ws.emitMessage({
    e: "msg",
    ch: "check_runs:123",
    off: "12-0",
    data: { status: "completed", conclusion: "success" },
  });
  assert.equal(stepsChanged, 2);
  assert.equal(ws.closedWith, null, "grace period allows trailing messages");
  await live.clock.advance(2_000);
  assert.deepEqual(ws.closedWith, { code: 1000, reason: "" });
});
