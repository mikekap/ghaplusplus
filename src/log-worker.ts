import init, { LogSource, LogView } from "./wasm/ghaplusplus_wasm.js";

const wasmReady = init({
  module_or_path: new URL("./wasm/ghaplusplus_wasm_bg.wasm", import.meta.url),
});

let sourceReady: Promise<LogSource> | null = null;
let initialFetch: Promise<void> | null = null;
let previousFetch: Promise<void> | null = null;
let waitingForLiveOutput = false;
const activeViews = new Set<{
  renderLive: () => void;
  reportError: (error: unknown) => void;
}>();

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sameChunk(left: RenderedChunk, right: RenderedChunk): boolean {
  return left.html === right.html
    && left.rows === right.rows
    && left.estimatedHeight === right.estimatedHeight;
}

function changedChunks(previous: RenderedChunk[], next: RenderedChunk[]): RenderSplice {
  let prefix = 0;
  while (prefix < previous.length && prefix < next.length && sameChunk(previous[prefix], next[prefix])) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < previous.length - prefix
    && suffix < next.length - prefix
    && sameChunk(previous[previous.length - suffix - 1], next[next.length - suffix - 1])
  ) suffix += 1;

  return {
    index: prefix,
    deleteCount: previous.length - prefix - suffix,
    chunks: next.slice(prefix, next.length - suffix),
  };
}

const GITHUB_ORIGIN = "https://github.com";
const STEPS_URL_PATH = /^\/[^/]+\/[^/]+\/actions\/runs\/\d+\/jobs\/\d+\/steps\/?$/;

function resolveSource(step: GitHubJobStep, stepsUrl: string): { url: string; backscroll: boolean } {
  const parsedStepsUrl = new URL(stepsUrl);
  if (parsedStepsUrl.origin !== GITHUB_ORIGIN || !STEPS_URL_PATH.test(parsedStepsUrl.pathname)) {
    throw new Error("Invalid GitHub Actions steps URL");
  }
  if (["queued", "requested", "pending", "waiting", "in_progress"].includes(step.status ?? "")) {
    if (!step.id) throw new Error("Live log step has no ID");
    parsedStepsUrl.pathname = `${parsedStepsUrl.pathname.replace(/\/$/, "")}/${encodeURIComponent(step.id)}/backscroll`;
    parsedStepsUrl.search = "";
    parsedStepsUrl.hash = "";
    return { url: parsedStepsUrl.href, backscroll: true };
  }
  if (!step.log_url) throw new Error("Completed log step has no log URL");
  const logUrl = new URL(step.log_url, GITHUB_ORIGIN);
  const isGitHubLog = logUrl.origin === GITHUB_ORIGIN && /\/logs\/\d+\/?$/.test(logUrl.pathname);
  const isAzureBlob =
    logUrl.protocol === "https:" && logUrl.hostname.endsWith(".blob.core.windows.net");
  if (!isGitHubLog && !isAzureBlob) {
    throw new Error("Disallowed log source URL");
  }
  return { url: logUrl.href, backscroll: false };
}

function initializeSource(step: GitHubJobStep, stepsUrl: string): void {
  waitingForLiveOutput = ["queued", "requested", "pending", "waiting"].includes(step.status ?? "");
  sourceReady ??= wasmReady.then(() => {
    const source = resolveSource(step, stepsUrl);
    const parsedStart = step.started_at ? Date.parse(step.started_at) : Number.NaN;
    const startedAtMs = Number.isFinite(parsedStart) ? parsedStart : undefined;
    return new LogSource(source.url, source.backscroll, startedAtMs);
  });
}

function appendLive(event: GitHubLiveLogEvent): void {
  const ready = sourceReady ?? Promise.reject(new Error("Log worker source was not initialized"));
  void ready.then(async (source) => {
    await loadSource(source);
    const changed = source.append_live(event);
    if (changed) {
      activeViews.forEach((view) => view.renderLive());
    }
  })
    .catch((error: unknown) => {
      activeViews.forEach((view) => view.reportError(error));
    });
}

function loadSource(source: LogSource): Promise<void> {
  initialFetch ??= waitingForLiveOutput ? Promise.resolve() : source.fetch();
  return initialFetch;
}

function fetchPreviousSource(source: LogSource): Promise<void> {
  if (previousFetch) return previousFetch;
  previousFetch = loadSource(source)
    .then(() => source.fetch_previous())
    .finally(() => { previousFetch = null; });
  return previousFetch;
}

function createView(source: LogSource, port: MessagePort, wrapColumns: number): void {
  const view: LogView = source.create_view(wrapColumns);
  let closed = false;
  let loaded = false;
  let renderTimer: number | undefined;
  let pendingRender: RenderedLog | null = null;
  let renderedChunks: RenderedChunk[] = [];
  let revision = 0;

  const postError = (error: unknown): void => {
    console.error("GHA++ log worker error:", error);
    if (!closed) port.postMessage({ type: "error", message: errorMessage(error) } satisfies LogViewEvent);
  };
  const render = (log: unknown): void => {
    pendingRender = log as RenderedLog;
    if (renderTimer !== undefined) clearTimeout(renderTimer);
    renderTimer = setTimeout(() => {
      renderTimer = undefined;
      if (closed || !pendingRender) return;
      const log = pendingRender;
      pendingRender = null;
      const splice = changedChunks(renderedChunks, log.chunks);
      renderedChunks = log.chunks;
      revision += 1;
      port.postMessage({
        type: "render",
        revision,
        splice,
        complete: log.complete,
        wrapColumns: log.wrapColumns,
      } satisfies LogViewEvent);
    }, 8);
  };
  const close = (): void => {
    if (closed) return;
    closed = true;
    if (renderTimer !== undefined) clearTimeout(renderTimer);
    port.onmessage = null;
    port.removeEventListener("close", close);
    activeViews.delete(activeView);
    view.free();
  };

  const activeView = {
    renderLive: (): void => {
      if (loaded) render(view.render_current());
    },
    reportError: postError,
  };
  activeViews.add(activeView);

  port.onmessage = (event: MessageEvent<LogViewCommand>): void => {
    const command = event.data;
    if (command.type === "load") {
      void loadSource(source).then(() => {
        loaded = true;
        return view.initialize_window();
      }).then(render, postError);
    } else if (command.type === "fetch-previous") {
      void fetchPreviousSource(source).then(() => view.expand_to_source_start()).then(render, postError);
    } else if (command.type === "set-wrap-columns") {
      try {
        render(view.set_wrap_columns(command.wrapColumns));
      } catch (error) {
        postError(error);
      }
    } else if (command.type === "toggle-group") {
      try {
        render(view.toggle_group(command.groupId));
      } catch (error) {
        postError(error);
      }
    }
  };
  port.addEventListener("close", close);
  port.start();
}

self.addEventListener("message", (event: MessageEvent<LogWorkerMessage>) => {
  const message = event.data;
  if (message.type === "initialize-source") {
    initializeSource(message.step, message.stepsUrl);
    return;
  }
  if (message.type === "append-live") {
    appendLive(message.event);
    return;
  }
  const port = event.ports[0];
  if (!port) return;
  const source = sourceReady ?? Promise.reject(new Error("Log worker source was not initialized"));
  void source.then(
    (source) => createView(source, port, message.wrapColumns),
    (error: unknown) => {
      port.postMessage({ type: "error", message: errorMessage(error) } satisfies LogViewEvent);
      port.close();
    },
  );
});
