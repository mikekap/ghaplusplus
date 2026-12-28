import type { LiveLogStream } from "./alive-client";
import type { LogLoadPrioritizer, ScheduledLogLoad } from "./prioritizer";

const WORKER_HOST_URL = chrome.runtime.getURL("worker-host.html");
const WORKER_HOST_ORIGIN = new URL(WORKER_HOST_URL).origin;
const DEFAULT_WRAP_COLUMNS = 120;
const MIN_WRAP_COLUMNS = 40;
const GUTTER_COLUMNS = 12;
const TIMESTAMP_COLUMNS = 25;
const HORIZONTAL_PADDING_PX = 24;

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

/** An extension worker that owns one shared fetched log source. */
export class LogSourceClient {
  private readonly hostReady: Promise<Window>;

  constructor(
    private readonly step: GitHubJobStep,
    private readonly stepsUrl: string,
    private readonly liveStream: LiveLogStream | null,
    private readonly signal: AbortSignal,
  ) {
    this.hostReady = this.createHost();
    void this.hostReady.catch(() => {});
  }

  private createHost(): Promise<Window> {
    const { signal } = this;
    const host = document.createElement("iframe");
    host.hidden = true;
    host.src = WORKER_HOST_URL;
    const ready = new Promise<Window>((resolve, reject) => {
      const cleanupLoad = (): void => {
        host.removeEventListener("load", handleLoad);
        host.removeEventListener("error", handleError);
      };
      const handleLoad = (): void => {
        cleanupLoad();
        const hostWindow = host.contentWindow;
        if (hostWindow) {
          hostWindow.postMessage(
            {
              type: "initialize-source",
              step: this.step,
              stepsUrl: this.stepsUrl,
            } satisfies InitializeLogSourceMessage,
            WORKER_HOST_ORIGIN,
          );
          if (this.liveStream && this.step.id) {
            this.liveStream.subscribeStepLog(
              this.step.id,
              (event) => {
                hostWindow.postMessage(
                  {
                    type: "append-live",
                    event,
                  } satisfies AppendLiveLogMessage,
                  WORKER_HOST_ORIGIN,
                );
              },
              signal,
            );
          }
          resolve(hostWindow);
        } else {
          signal.removeEventListener("abort", handleAbort);
          host.remove();
          reject(new Error("Log source host has no content window"));
        }
      };
      const handleError = (): void => {
        cleanupLoad();
        signal.removeEventListener("abort", handleAbort);
        host.remove();
        reject(new Error("Unable to load the log source host"));
      };
      const handleAbort = (): void => {
        cleanupLoad();
        host.remove();
        reject(signal.reason);
      };
      host.addEventListener("load", handleLoad);
      host.addEventListener("error", handleError);
      signal.addEventListener("abort", handleAbort, { once: true });
    });
    document.documentElement.append(host);
    return ready;
  }

  async createView(
    wrapColumns: number,
    listener: (event: LogViewEvent) => void,
  ): Promise<WorkerLogViewClient> {
    const channel = new MessageChannel();
    const view = new WorkerLogViewClient(channel.port2, listener);
    try {
      const hostWindow = await this.hostReady;
      hostWindow.postMessage(
        {
          type: "create-view",
          wrapColumns,
        } satisfies CreateLogViewMessage,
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
    const columns = view.measureWrapColumns();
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

  constructor(
    private readonly source: LogSourceClient,
    private readonly prioritizer: LogLoadPrioritizer,
    initial: boolean,
    private readonly signal: AbortSignal,
    private readonly host: HTMLElement,
  ) {
    let group = LogViewClient.hostGroups.get(host);
    if (!group) {
      group = { columns: this.measureWrapColumns(), views: new Set() };
      LogViewClient.hostGroups.set(host, group);
    }
    this.wrapColumns = group.columns;
    group.views.add(this);
    signal.addEventListener("abort", () => group.views.delete(this), { once: true });
    this.element.addEventListener("click", this.handleGroupClick, { signal });
    this.element.addEventListener("keydown", this.handleGroupKeydown, { signal });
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

  fetchPrevious(): void {
    this.workerView?.fetchPrevious();
  }

  private async load(): Promise<void> {
    try {
      this.workerView = await this.source.createView(this.wrapColumns, this.handleWorkerEvent);
      await this.workerView.load();
    } catch (error) {
      if (!this.signal.aborted) this.reportError(error);
      throw error;
    }
  }

  private readonly handleGroupClick = (event: MouseEvent): void => {
    const toggle = (event.target as Element | null)?.closest<HTMLElement>("[data-gha-group]");
    if (!toggle) return;
    const selection = (
      this.host.shadowRoot as { getSelection?: () => Selection | null } | null
    )?.getSelection?.();
    if (selection && !selection.isCollapsed) return;
    const groupId = Number(toggle.dataset.ghaGroup);
    if (Number.isFinite(groupId)) this.workerView?.toggleGroup(groupId);
  };

  private readonly handleGroupKeydown = (event: KeyboardEvent): void => {
    if (event.key !== "Enter" && event.key !== " ") return;
    const toggle = (event.target as Element | null)?.closest<HTMLElement>("[data-gha-group]");
    if (!toggle) return;
    event.preventDefault();
    const groupId = Number(toggle.dataset.ghaGroup);
    if (Number.isFinite(groupId)) this.workerView?.toggleGroup(groupId);
  };

  private readonly handleWorkerEvent = (event: LogViewEvent): void => {
    if (this.signal.aborted) return;
    if (event.type === "error") {
      this.listener?.(event);
      return;
    }
    try {
      this.applyRender(event);
      this.listener?.(event);
      this.rendered = true;
      if (event.wrapColumns !== this.wrapColumns) {
        this.workerView?.setWrapColumns(this.wrapColumns);
      }
    } catch (error) {
      this.reportError(error);
    }
  };

  private measureWrapColumns(): number {
    if (this.host.clientWidth === 0) return DEFAULT_WRAP_COLUMNS;
    const probe = document.createElement("span");
    probe.textContent = "0000000000";
    probe.style.cssText =
      "font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; position: absolute; visibility: hidden; white-space: pre;";
    this.host.shadowRoot?.append(probe);
    const characterWidth = probe.getBoundingClientRect().width / 10;
    probe.remove();
    if (!Number.isFinite(characterWidth) || characterWidth <= 0) return DEFAULT_WRAP_COLUMNS;
    const showTimestamps = this.host.hasAttribute("data-gha-show-timestamps");
    const reservedColumns = GUTTER_COLUMNS + (showTimestamps ? TIMESTAMP_COLUMNS : 0);
    return Math.max(
      MIN_WRAP_COLUMNS,
      Math.floor(
        (this.host.clientWidth - characterWidth * reservedColumns - HORIZONTAL_PADDING_PX) /
          characterWidth,
      ),
    );
  }

  private updateWrapColumns(wrapColumns: number): void {
    this.wrapColumns = wrapColumns;
    if (this.rendered) this.workerView?.setWrapColumns(wrapColumns);
  }

  private applyRender(render: Extract<LogViewEvent, { type: "render" }>): void {
    const { splice } = render;
    if (
      splice.index > this.element.childElementCount ||
      splice.index + splice.deleteCount > this.element.childElementCount
    ) {
      throw new Error(`Log view received an invalid chunk splice at revision ${render.revision}`);
    }
    const fragment = document.createDocumentFragment();
    for (let deleted = 0; deleted < splice.deleteCount; deleted += 1) {
      this.element.children.item(splice.index)?.remove();
    }
    splice.chunks.forEach((chunk) => {
      const element = document.createElement("div");
      element.className = "gha-log-chunk";
      element.style.containIntrinsicSize = `auto ${chunk.estimatedHeight}px`;
      element.innerHTML = chunk.html;
      fragment.append(element);
    });
    this.element.insertBefore(fragment, this.element.children.item(splice.index));
    this.element.className = "gha-log";
  }

  private reportError(error: unknown): void {
    this.listener?.({
      type: "error",
      message: error instanceof Error ? error.message : String(error),
    });
  }
}
