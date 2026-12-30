import type { LiveLogStream } from "./alive-client";
import type { LogLoadPrioritizer, ScheduledLogLoad } from "./prioritizer";

const WORKER_HOST_URL = chrome.runtime.getURL("worker-host.html");
const WORKER_HOST_ORIGIN = new URL(WORKER_HOST_URL).origin;
const DEFAULT_WRAP_COLUMNS = 120;
const MIN_WRAP_COLUMNS = 40;
const GUTTER_COLUMNS = 10;
const TIMESTAMP_COLUMNS = 12;
const HORIZONTAL_PADDING_PX = 22;
const INITIAL_SYNC_CHUNKS = 2;
const DEFERRED_CHUNKS_PER_FRAME = 16;

/** The message-port handle for one worker LogView. */
export class WorkerLogViewClient {
  private closed = false;
  private failed = false;
  private revision = 0;
  private pendingLoad: Promise<void> | null = null;
  private resolveLoad: (() => void) | null = null;

  constructor(
    private readonly port: MessagePort,
    private readonly listener: (event: LogViewEvent) => void,
  ) {
    port.onmessage = this.handleMessage;
    port.addEventListener("close", this.handleClose);
    port.start();
  }

  load(): Promise<void> {
    if (this.pendingLoad) return this.pendingLoad;
    this.pendingLoad = new Promise((resolve) => {
      this.resolveLoad = resolve;
    });
    this.post({ type: "load" });
    return this.pendingLoad;
  }

  fetchPrevious(): void {
    this.post({ type: "fetch-previous" });
  }

  setWrapColumns(wrapColumns: number): void {
    this.post({ type: "set-wrap-columns", wrapColumns });
  }

  toggleGroup(groupId: number): void {
    this.post({ type: "toggle-group", groupId });
  }

  private reportError(error: unknown): void {
    this.failed = true;
    const event = {
      type: "error",
      message: error instanceof Error ? error.message : String(error),
    } as const;
    this.listener(event);
    this.finishLoad();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.port.onmessage = null;
    this.port.removeEventListener("close", this.handleClose);
    this.port.close();
    this.finishLoad();
  }

  private post(command: LogViewCommand): void {
    if (this.closed) throw new Error("Log view was closed");
    this.port.postMessage(command);
  }

  private readonly handleMessage = (event: MessageEvent<LogViewEvent>): void => {
    const message = event.data;
    if (message.type === "render") {
      const expected = this.revision + 1;
      if (message.revision !== expected) {
        this.reportError(
          new Error(`Log view expected render revision ${expected}, received ${message.revision}`),
        );
        return;
      }
      this.failed = false;
      this.revision = message.revision;
      this.listener(message);
      this.finishLoad();
      return;
    }
    this.reportError(message.message);
  };

  private readonly handleClose = (): void => {
    if (this.closed) return;
    this.closed = true;
    this.port.onmessage = null;
    this.port.removeEventListener("close", this.handleClose);
    if (!this.failed) {
      const event = { type: "error", message: "Log view channel was closed" } as const;
      this.listener(event);
    }
    this.finishLoad();
  };

  private finishLoad(): void {
    const resolve = this.resolveLoad;
    this.resolveLoad = null;
    this.pendingLoad = null;
    resolve?.();
  }
}

let sharedHostReady: Promise<Window> | null = null;
let nextSourceId = 0;

function ensureWorkerHost(): Promise<Window> {
  if (sharedHostReady) return sharedHostReady;
  const host = document.createElement("iframe");
  host.hidden = true;
  host.src = WORKER_HOST_URL;
  sharedHostReady = new Promise<Window>((resolve, reject) => {
    const cleanup = (): void => {
      host.removeEventListener("load", handleLoad);
      host.removeEventListener("error", handleError);
    };
    const handleLoad = (): void => {
      cleanup();
      const hostWindow = host.contentWindow;
      if (hostWindow) {
        resolve(hostWindow);
      } else {
        sharedHostReady = null;
        host.remove();
        reject(new Error("Log source host has no content window"));
      }
    };
    const handleError = (): void => {
      cleanup();
      sharedHostReady = null;
      host.remove();
      reject(new Error("Unable to load the log source host"));
    };
    host.addEventListener("load", handleLoad);
    host.addEventListener("error", handleError);
  });
  document.documentElement.append(host);
  void sharedHostReady.catch(() => {});
  return sharedHostReady;
}

/** Pre-warms the shared worker-host iframe and one standby WASM worker at document_start. */
export function prewarmWorkerHost(): void {
  void ensureWorkerHost();
}

/** An extension worker that owns one shared fetched log source. */
export class LogSourceClient {
  private readonly sourceId = `source-${++nextSourceId}`;
  private readonly hostReady: Promise<Window>;
  readonly isLive: boolean;

  constructor(
    private readonly step: GitHubJobStep,
    private readonly stepsUrl: string,
    private readonly liveStream: LiveLogStream | null,
    private readonly signal: AbortSignal,
  ) {
    this.isLive = liveStream !== null;
    this.hostReady = this.initialize();
    void this.hostReady.catch(() => {});
  }

  private async initialize(): Promise<Window> {
    const { signal, sourceId } = this;
    const hostWindow = await ensureWorkerHost();
    if (signal.aborted) throw signal.reason;

    hostWindow.postMessage(
      {
        sourceId,
        type: "initialize-source",
        step: this.step,
        stepsUrl: this.stepsUrl,
      } satisfies WorkerHostMessage,
      WORKER_HOST_ORIGIN,
    );

    if (this.liveStream && this.step.id) {
      this.liveStream.subscribeStepLog(
        this.step.id,
        (event) => {
          hostWindow.postMessage(
            {
              sourceId,
              type: "append-live",
              event,
            } satisfies WorkerHostMessage,
            WORKER_HOST_ORIGIN,
          );
        },
        signal,
      );
    }

    signal.addEventListener(
      "abort",
      () => {
        hostWindow.postMessage(
          {
            sourceId,
            type: "dispose-source",
          } satisfies WorkerHostMessage,
          WORKER_HOST_ORIGIN,
        );
      },
      { once: true },
    );

    return hostWindow;
  }

  async createView(
    wrapColumns: number,
    listener: (event: LogViewEvent) => void,
  ): Promise<WorkerLogViewClient> {
    const channel = new MessageChannel();
    const view = new WorkerLogViewClient(channel.port2, listener);
    try {
      const hostWindow = await this.hostReady;
      if (this.signal.aborted) {
        view.close();
        throw this.signal.reason;
      }
      hostWindow.postMessage(
        {
          sourceId: this.sourceId,
          type: "create-view",
          wrapColumns,
        } satisfies WorkerHostMessage,
        WORKER_HOST_ORIGIN,
        [channel.port1],
      );
      return view;
    } catch (error) {
      view.close();
      throw error;
    }
  }
}

function createChunkElement(chunk: RenderedChunk): HTMLDivElement {
  const chunkElement = document.createElement("div");
  chunkElement.className = "gha-log-chunk";
  chunkElement.style.containIntrinsicBlockSize = `auto ${chunk.estimatedHeight}px`;
  chunkElement.innerHTML = chunk.html;
  return chunkElement;
}

function applyRenderSplice(
  element: HTMLElement,
  render: Extract<LogViewEvent, { type: "render" }>,
): void {
  const { splice } = render;
  if (
    splice.index > element.childElementCount ||
    splice.index + splice.deleteCount > element.childElementCount
  ) {
    throw new Error(`Log view received an invalid chunk splice at revision ${render.revision}`);
  }
  const fragment = document.createDocumentFragment();
  for (let deleted = 0; deleted < splice.deleteCount; deleted += 1) {
    element.children.item(splice.index)?.remove();
  }
  splice.chunks.forEach((chunk) => {
    fragment.append(createChunkElement(chunk));
  });
  element.insertBefore(fragment, element.children.item(splice.index));
  element.className = "gha-log";
}

function measureWrapColumns(container: HTMLElement, host: HTMLElement): number {
  if (container.clientWidth === 0) return DEFAULT_WRAP_COLUMNS;
  const probe = document.createElement("span");
  probe.textContent = "0000000000";
  probe.style.cssText =
    "font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; position: absolute; visibility: hidden; white-space: pre;";
  host.shadowRoot?.append(probe);
  const characterWidth = probe.getBoundingClientRect().width / 10;
  probe.remove();
  if (!Number.isFinite(characterWidth) || characterWidth <= 0) return DEFAULT_WRAP_COLUMNS;
  const showTimestamps = host.hasAttribute("data-gha-show-timestamps");
  const reservedColumns = GUTTER_COLUMNS + (showTimestamps ? TIMESTAMP_COLUMNS : 0);
  return Math.max(
    MIN_WRAP_COLUMNS,
    Math.floor(
      (container.clientWidth - characterWidth * reservedColumns - HORIZONTAL_PADDING_PX) /
        characterWidth,
    ),
  );
}

function bindGroupToggle(
  element: HTMLElement,
  shadowRoot: ShadowRoot | null,
  toggleGroup: (groupId: number) => void,
  signal: AbortSignal,
): void {
  element.addEventListener(
    "click",
    (event: MouseEvent) => {
      const toggle = (event.target as Element | null)?.closest<HTMLElement>("[data-gha-group]");
      if (!toggle) return;
      const selection = (
        shadowRoot as { getSelection?: () => Selection | null } | null
      )?.getSelection?.();
      if (selection && !selection.isCollapsed) return;
      const groupId = Number(toggle.dataset.ghaGroup);
      if (Number.isFinite(groupId)) toggleGroup(groupId);
    },
    { signal },
  );
  element.addEventListener(
    "keydown",
    (event: KeyboardEvent) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      const toggle = (event.target as Element | null)?.closest<HTMLElement>("[data-gha-group]");
      if (!toggle) return;
      event.preventDefault();
      const groupId = Number(toggle.dataset.ghaGroup);
      if (Number.isFinite(groupId)) toggleGroup(groupId);
    },
    { signal },
  );
}

/** A standalone worker-backed LogView bound to a fullscreen dialog scroller. */
export class FullscreenLogView {
  readonly element = document.createElement("div");

  private readonly controller = new AbortController();
  private readonly resizeObserver: ResizeObserver;
  private workerView: WorkerLogViewClient | null = null;
  private rendered = false;
  private wrapColumns: number;

  constructor(
    private readonly source: LogSourceClient,
    private readonly scroller: HTMLElement,
    private readonly host: HTMLElement,
    private readonly onEvent: (event: LogViewEvent) => void,
  ) {
    this.wrapColumns = measureWrapColumns(scroller, host);
    bindGroupToggle(
      this.element,
      host.shadowRoot,
      (groupId) => this.workerView?.toggleGroup(groupId),
      this.controller.signal,
    );
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(scroller);
  }

  async load(): Promise<void> {
    try {
      const view = await this.source.createView(this.wrapColumns, this.handleWorkerEvent);
      if (this.controller.signal.aborted) {
        view.close();
        return;
      }
      this.workerView = view;
      await view.load();
    } catch (error) {
      if (!this.controller.signal.aborted) {
        this.onEvent({
          type: "error",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  fetchPrevious(): void {
    this.workerView?.fetchPrevious();
  }

  resize(force = false): void {
    if (this.controller.signal.aborted) return;
    const columns = measureWrapColumns(this.scroller, this.host);
    if (!force && Math.abs(columns - this.wrapColumns) < 2) return;
    if (columns === this.wrapColumns) return;
    this.wrapColumns = columns;
    if (this.rendered) this.workerView?.setWrapColumns(columns);
  }

  close(): void {
    this.controller.abort();
    this.resizeObserver.disconnect();
    this.workerView?.close();
    this.workerView = null;
    this.element.remove();
  }

  private readonly handleWorkerEvent = (event: LogViewEvent): void => {
    if (this.controller.signal.aborted) return;
    if (event.type === "error") {
      this.onEvent(event);
      return;
    }
    try {
      const isPrepend =
        this.rendered
        && event.splice.index === 0
        && event.splice.chunks.length > event.splice.deleteCount;
      const prevScrollHeight = isPrepend ? this.scroller.scrollHeight : 0;
      const prevScrollTop = isPrepend ? this.scroller.scrollTop : 0;

      applyRenderSplice(this.element, event);

      if (isPrepend) {
        const delta = this.scroller.scrollHeight - prevScrollHeight;
        if (delta > 0) this.scroller.scrollTop = prevScrollTop + delta;
      }

      this.rendered = true;
      this.onEvent(event);
      if (event.wrapColumns !== this.wrapColumns) {
        this.workerView?.setWrapColumns(this.wrapColumns);
      }
    } catch (error) {
      this.onEvent({
        type: "error",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  };
}

/** Owns a step's detached log DOM and its prioritized worker load. */
export class LogViewClient {
  private static readonly hostGroups = new WeakMap<
    HTMLElement,
    {
      columns: number;
      views: Set<LogViewClient>;
    }
  >();

  static resize(host: HTMLElement, force = false): void {
    const group = this.hostGroups.get(host);
    const view = group?.views.values().next().value;
    if (!group || !view) return;
    const columns = measureWrapColumns(host, host);
    if (!force && Math.abs(columns - group.columns) < 2) return;
    if (columns === group.columns) return;
    group.columns = columns;
    group.views.forEach((logView) => logView.updateWrapColumns(columns));
  }

  readonly element = document.createElement("div");

  private listener: ((event: LogViewEvent) => void) | null = null;
  private workerView: WorkerLogViewClient | null = null;
  private rendered = false;
  private wrapColumns: number;
  private readonly task: ScheduledLogLoad;
  private pendingChunks: RenderedChunk[] = [];
  private pendingFrame = 0;

  constructor(
    private readonly source: LogSourceClient,
    private readonly prioritizer: LogLoadPrioritizer,
    initial: boolean,
    private readonly signal: AbortSignal,
    private readonly host: HTMLElement,
  ) {
    let group = LogViewClient.hostGroups.get(host);
    if (!group) {
      group = { columns: measureWrapColumns(host, host), views: new Set() };
      LogViewClient.hostGroups.set(host, group);
    }
    this.wrapColumns = group.columns;
    group.views.add(this);
    signal.addEventListener(
      "abort",
      () => {
        group.views.delete(this);
        this.cancelPendingChunks();
      },
      { once: true },
    );
    bindGroupToggle(
      this.element,
      host.shadowRoot,
      (groupId) => this.workerView?.toggleGroup(groupId),
      signal,
    );
    this.task = initial
      ? prioritizer.scheduleInitial(() => this.load())
      : prioritizer.scheduleBackground(() => this.load());
  }

  attach(host: HTMLElement, listener: (event: LogViewEvent) => void): void {
    this.listener = listener;
    host.replaceChildren(this.element);
  }

  detach(host: HTMLElement): void {
    if (this.element.parentElement === host) this.element.remove();
    this.listener = null;
  }

  prioritize(): void {
    this.prioritizer.promote(this.task);
  }

  flushPendingChunks(): void {
    if (this.pendingFrame) {
      window.cancelAnimationFrame(this.pendingFrame);
      this.pendingFrame = 0;
    }
    if (this.pendingChunks.length === 0) return;
    const fragment = document.createDocumentFragment();
    for (const chunk of this.pendingChunks) {
      fragment.append(createChunkElement(chunk));
    }
    this.pendingChunks = [];
    this.element.append(fragment);
  }

  createFullscreenView(
    scroller: HTMLElement,
    onEvent: (event: LogViewEvent) => void,
  ): FullscreenLogView {
    return new FullscreenLogView(this.source, scroller, this.host, onEvent);
  }

  private cancelPendingChunks(): void {
    if (this.pendingFrame) {
      window.cancelAnimationFrame(this.pendingFrame);
      this.pendingFrame = 0;
    }
    this.pendingChunks = [];
  }

  private readonly drainPendingChunks = (): void => {
    this.pendingFrame = 0;
    if (this.signal.aborted || this.pendingChunks.length === 0) return;
    const batch = this.pendingChunks.splice(0, DEFERRED_CHUNKS_PER_FRAME);
    const fragment = document.createDocumentFragment();
    for (const chunk of batch) {
      fragment.append(createChunkElement(chunk));
    }
    this.element.append(fragment);
    if (this.pendingChunks.length > 0) {
      this.pendingFrame = window.requestAnimationFrame(this.drainPendingChunks);
    }
  };

  private async load(): Promise<void> {
    try {
      this.workerView = await this.source.createView(this.wrapColumns, this.handleWorkerEvent);
      await this.workerView.load();
    } catch (error) {
      if (!this.signal.aborted) this.reportError(error);
      throw error;
    }
  }

  private readonly handleWorkerEvent = (event: LogViewEvent): void => {
    if (this.signal.aborted) return;
    if (event.type === "error") {
      this.listener?.(event);
      return;
    }
    try {
      this.flushPendingChunks();
      if (
        !this.rendered
        && !this.source.isLive
        && event.splice.index === 0
        && event.splice.deleteCount === 0
        && event.splice.chunks.length > INITIAL_SYNC_CHUNKS
      ) {
        applyRenderSplice(this.element, {
          ...event,
          splice: {
            index: 0,
            deleteCount: 0,
            chunks: event.splice.chunks.slice(0, INITIAL_SYNC_CHUNKS),
          },
        });
        this.pendingChunks = event.splice.chunks.slice(INITIAL_SYNC_CHUNKS);
        this.pendingFrame = window.requestAnimationFrame(this.drainPendingChunks);
      } else {
        applyRenderSplice(this.element, event);
      }
      this.listener?.(event);
      this.rendered = true;
      if (event.wrapColumns !== this.wrapColumns) {
        this.workerView?.setWrapColumns(this.wrapColumns);
      }
    } catch (error) {
      this.reportError(error);
    }
  };

  private updateWrapColumns(wrapColumns: number): void {
    this.wrapColumns = wrapColumns;
    if (this.rendered) this.workerView?.setWrapColumns(wrapColumns);
  }

  private reportError(error: unknown): void {
    this.listener?.({
      type: "error",
      message: error instanceof Error ? error.message : String(error),
    });
  }
}
