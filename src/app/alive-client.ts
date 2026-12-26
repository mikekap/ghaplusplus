export interface AliveTopic {
  name: string;
  signed: string;
  offset: string;
}

export interface JobLiveConfig {
  socketUrl: string;
  refreshUrl: string | null;
  topics: AliveTopic[];
}

export interface LiveLogStream {
  subscribeStepsChanged(listener: () => void, signal: AbortSignal): void;
  subscribeStepLog(
    stepId: string,
    listener: (event: GitHubLiveLogEvent) => void,
    signal: AbortSignal,
  ): void;
  close(): void;
}

export interface AliveClientOptions {
  WebSocket?: typeof WebSocket;
  fetch?: typeof fetch;
  origin?: string;
  connectTimeoutMs?: number;
  baseRetryDelayMs?: number;
  maxRetryDelayMs?: number;
  completionCloseDelayMs?: number;
  random?: () => number;
  now?: () => number;
  networkEvents?: Pick<EventTarget, "addEventListener" | "removeEventListener">;
}

interface AliveAckFrame {
  e: "ack";
  off?: string;
  health?: boolean;
}

interface AliveMsgFrame {
  e: "msg";
  ch?: string;
  off?: string;
  data?: {
    kind?: number;
    data?: unknown;
    status?: string;
  };
}

type AliveFrame = AliveAckFrame | AliveMsgFrame;

const SOCKET_LINK_SELECTOR = 'link[rel="shared-web-socket"]';
const SOCKET_CHANNEL_SELECTOR = "check-steps[data-channel], .js-socket-channel[data-channel]";
const CONNECT_TIMEOUT_MS = 10_000;
const BASE_RETRY_DELAY_MS = 1_000;
const MAX_RETRY_DELAY_MS = 60_000;
const COMPLETION_CLOSE_DELAY_MS = 2_000;
const CLOSE_NORMAL = 1000;
const CLOSE_POLICY_VIOLATION = 1008;
const CLOSE_INTERNAL_ERROR = 1011;

export function parseAliveTopic(signed: string): AliveTopic | null {
  const separator = signed.indexOf("--");
  if (separator <= 0 || separator >= signed.length - 2) return null;
  try {
    const decoded = JSON.parse(atob(signed.slice(0, separator))) as { c?: unknown };
    if (typeof decoded.c !== "string" || !decoded.c) return null;
    return { name: decoded.c, signed, offset: "" };
  } catch {
    return null;
  }
}

function collectTopicsFromElement(element: Element, out: Map<string, AliveTopic>): void {
  const raw = element.getAttribute("data-channel");
  if (!raw) return;
  for (const token of raw.trim().split(/\s+/)) {
    const topic = parseAliveTopic(token);
    if (!topic) continue;
    if (
      (topic.name.startsWith("actions_results:") || topic.name.startsWith("check_runs:"))
      && !out.has(topic.name)
    ) {
      out.set(topic.name, topic);
    }
  }
}

export function extractJobLiveConfig(
  doc: Document,
  stepsElement: Element,
): JobLiveConfig | null {
  if (stepsElement.getAttribute("data-job-status") === "completed") return null;

  const socketLink = doc.head?.querySelector<HTMLLinkElement>(SOCKET_LINK_SELECTOR);
  const socketUrl = socketLink?.href;
  if (!socketUrl || !/^wss?:\/\//i.test(socketUrl)) return null;

  const topics = new Map<string, AliveTopic>();
  collectTopicsFromElement(stepsElement, topics);
  if (![...topics.keys()].some((name) => name.startsWith("actions_results:"))) {
    doc.querySelectorAll(SOCKET_CHANNEL_SELECTOR).forEach((el) => {
      collectTopicsFromElement(el, topics);
    });
  }

  const topicList = [...topics.values()];
  if (!topicList.some((topic) => topic.name.startsWith("actions_results:"))) {
    return null;
  }

  return {
    socketUrl,
    refreshUrl: socketLink.getAttribute("data-refresh-url"),
    topics: topicList,
  };
}

/** Direct WebSocket client for GitHub's Alive service, scoped to one live job. */
export class AliveJobClient implements LiveLogStream {
  private readonly WebSocketCtor: typeof WebSocket;
  private readonly fetchFn: typeof fetch;
  private readonly origin: string;
  private readonly connectTimeoutMs: number;
  private readonly baseRetryDelayMs: number;
  private readonly maxRetryDelayMs: number;
  private readonly completionCloseDelayMs: number;
  private readonly random: () => number;
  private readonly now: () => number;
  private readonly networkEvents: Pick<EventTarget, "addEventListener" | "removeEventListener"> | null;

  private readonly topics = new Map<string, AliveTopic>();
  private readonly stepsChangedListeners = new Set<() => void>();
  private readonly stepLogListeners = new Map<string, Set<(event: GitHubLiveLogEvent) => void>>();
  private readonly presenceId: string;
  private readonly refreshUrl: string | null;

  private socketUrl: string;
  private socket: WebSocket | null = null;
  private connectionCount = 0;
  private retryAttempt = 0;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private completionCloseTimer: ReturnType<typeof setTimeout> | null = null;
  private refreshController: AbortController | null = null;
  private offline = false;
  private closed = false;

  constructor(config: JobLiveConfig, options: AliveClientOptions = {}) {
    this.WebSocketCtor = options.WebSocket ?? WebSocket;
    this.fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.origin = options.origin ?? location.origin;
    this.connectTimeoutMs = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
    this.baseRetryDelayMs = options.baseRetryDelayMs ?? BASE_RETRY_DELAY_MS;
    this.maxRetryDelayMs = options.maxRetryDelayMs ?? MAX_RETRY_DELAY_MS;
    this.completionCloseDelayMs = options.completionCloseDelayMs ?? COMPLETION_CLOSE_DELAY_MS;
    this.random = options.random ?? Math.random;
    this.now = options.now ?? Date.now;
    this.networkEvents = options.networkEvents ?? (typeof window !== "undefined" ? window : null);

    this.socketUrl = config.socketUrl;
    this.refreshUrl = config.refreshUrl;
    this.presenceId = `${Math.round(0x7fffffff * this.random())}_${Math.round(this.now() / 1000)}`;
    for (const topic of config.topics) {
      this.topics.set(topic.name, { ...topic });
    }

    this.networkEvents?.addEventListener("online", this.handleOnline);
    this.networkEvents?.addEventListener("offline", this.handleOffline);
    this.openSocket();
  }

  subscribeStepsChanged(listener: () => void, signal: AbortSignal): void {
    if (this.closed || signal.aborted) return;
    this.stepsChangedListeners.add(listener);
    signal.addEventListener("abort", () => this.stepsChangedListeners.delete(listener), {
      once: true,
    });
  }

  subscribeStepLog(
    stepId: string,
    listener: (event: GitHubLiveLogEvent) => void,
    signal: AbortSignal,
  ): void {
    if (this.closed || signal.aborted) return;
    let listeners = this.stepLogListeners.get(stepId);
    if (!listeners) {
      listeners = new Set();
      this.stepLogListeners.set(stepId, listeners);
    }
    listeners.add(listener);
    signal.addEventListener(
      "abort",
      () => {
        const current = this.stepLogListeners.get(stepId);
        current?.delete(listener);
        if (current && current.size === 0) this.stepLogListeners.delete(stepId);
      },
      { once: true },
    );
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearTimers();
    this.refreshController?.abort();
    this.refreshController = null;
    this.networkEvents?.removeEventListener("online", this.handleOnline);
    this.networkEvents?.removeEventListener("offline", this.handleOffline);
    this.detachAndCloseSocket(CLOSE_NORMAL);
    this.stepsChangedListeners.clear();
    this.stepLogListeners.clear();
  }

  private readonly handleOnline = (): void => {
    if (this.closed) return;
    this.offline = false;
    this.retryAttempt = 0;
    this.clearRetryTimer();
    if (!this.socket && !this.refreshController) {
      this.openSocket();
    }
  };

  private readonly handleOffline = (): void => {
    if (this.closed) return;
    this.offline = true;
    this.clearRetryTimer();
    this.refreshController?.abort();
    this.refreshController = null;
    this.detachAndCloseSocket(CLOSE_NORMAL);
  };

  private buildSocketUrl(): string {
    const url = new URL(this.socketUrl, this.origin);
    url.searchParams.set("shared", "false");
    url.searchParams.set("p", `${this.presenceId}.${this.connectionCount}`);
    return url.toString();
  }

  private openSocket(): void {
    if (this.closed || this.offline || this.socket) return;

    let socket: WebSocket;
    try {
      socket = new this.WebSocketCtor(this.buildSocketUrl());
    } catch {
      this.scheduleReconnect(true);
      return;
    }

    this.socket = socket;
    let opened = false;

    this.clearConnectTimer();
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null;
      if (this.socket !== socket || opened) return;
      this.detachAndCloseSocket();
      this.scheduleReconnect(true);
    }, this.connectTimeoutMs);

    socket.onopen = () => {
      if (this.closed || this.socket !== socket) {
        socket.close(CLOSE_NORMAL);
        return;
      }
      opened = true;
      this.clearConnectTimer();
      this.connectionCount += 1;
      this.retryAttempt = 0;
      this.sendSubscribe(socket);
      if (this.connectionCount > 1) {
        this.emitStepsChanged();
      }
    };

    socket.onmessage = (event: MessageEvent) => {
      if (this.closed || this.socket !== socket) return;
      this.handleMessage(event.data);
    };

    socket.onerror = () => {
      // onclose handles retry/refresh; keeping handler avoids unhandled error noise.
    };

    socket.onclose = (event: CloseEvent) => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.clearConnectTimer();
      if (this.closed || this.offline) return;
      const needsRefresh =
        !opened
        || event.code === CLOSE_POLICY_VIOLATION
        || event.code === CLOSE_INTERNAL_ERROR;
      this.scheduleReconnect(needsRefresh);
    };
  }

  private sendSubscribe(socket: WebSocket): void {
    const subscribe: Record<string, string> = {};
    for (const topic of this.topics.values()) {
      subscribe[topic.signed] = topic.offset;
    }
    if (Object.keys(subscribe).length === 0) return;
    socket.send(JSON.stringify({ subscribe }));
  }

  private handleMessage(rawData: unknown): void {
    if (typeof rawData !== "string") return;
    let frame: AliveFrame;
    try {
      frame = JSON.parse(rawData) as AliveFrame;
    } catch {
      return;
    }
    if (!frame || typeof frame !== "object") return;

    if (frame.e === "ack") {
      if (typeof frame.off === "string") {
        for (const topic of this.topics.values()) {
          topic.offset = frame.off;
        }
      }
      return;
    }

    if (frame.e !== "msg" || typeof frame.ch !== "string") return;
    const topic = this.topics.get(frame.ch);
    if (topic && typeof frame.off === "string") {
      topic.offset = frame.off;
    }

    if (frame.ch.startsWith("actions_results:")) {
      if (frame.data?.kind === 1) {
        this.emitStepsChanged();
      } else if (frame.data?.kind === 0 && frame.data.data) {
        this.emitStepLog(frame.data.data as GitHubLiveLogEvent);
      }
      return;
    }

    if (frame.ch.startsWith("check_runs:") && frame.data?.status === "completed") {
      this.emitStepsChanged();
      this.scheduleCompletionClose();
    }
  }

  private emitStepsChanged(): void {
    for (const listener of [...this.stepsChangedListeners]) {
      listener();
    }
  }

  private emitStepLog(log: GitHubLiveLogEvent): void {
    const listeners = this.stepLogListeners.get(log.stepId);
    if (!listeners) return;
    for (const listener of [...listeners]) {
      listener(log);
    }
  }

  private scheduleCompletionClose(): void {
    if (this.closed || this.completionCloseTimer !== null) return;
    this.completionCloseTimer = setTimeout(() => {
      this.completionCloseTimer = null;
      this.close();
    }, this.completionCloseDelayMs);
  }

  private scheduleReconnect(needsRefresh: boolean): void {
    if (this.closed || this.offline || this.retryTimer !== null || this.refreshController) return;
    const attempt = this.retryAttempt;
    this.retryAttempt += 1;
    // Recover immediately from an expired <head> token on the first attempt.
    const delay =
      attempt === 0 && needsRefresh && this.refreshUrl
        ? Math.min(200, this.baseRetryDelayMs)
        : Math.min(
            this.maxRetryDelayMs,
            this.baseRetryDelayMs * Math.pow(2, attempt) * (1 + 0.1 * this.random()),
          );

    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.closed || this.offline) return;
      if (needsRefresh && this.refreshUrl) {
        void this.refreshAndConnect();
      } else {
        this.openSocket();
      }
    }, delay);
  }

  private async refreshAndConnect(): Promise<void> {
    if (this.closed || this.offline || !this.refreshUrl) return;
    const controller = new AbortController();
    this.refreshController = controller;
    try {
      const response = await this.fetchFn(new URL(this.refreshUrl, this.origin).toString(), {
        method: "POST",
        mode: "same-origin",
        headers: { "GitHub-Verified-Fetch": "true" },
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`Alive refresh failed with HTTP ${response.status}`);
      const nextUrl = (await response.text()).trim();
      if (!/^wss?:\/\//i.test(nextUrl)) {
        throw new Error("Alive refresh returned a non-WebSocket URL");
      }
      if (this.closed || this.offline || controller.signal.aborted) return;
      this.socketUrl = nextUrl;
      this.refreshController = null;
      this.openSocket();
    } catch {
      if (this.refreshController === controller) {
        this.refreshController = null;
      }
      if (!this.closed && !this.offline && !controller.signal.aborted) {
        this.scheduleReconnect(true);
      }
    }
  }

  private detachAndCloseSocket(code?: number): void {
    const socket = this.socket;
    this.socket = null;
    this.clearConnectTimer();
    if (!socket) return;
    socket.onopen = null;
    socket.onmessage = null;
    socket.onerror = null;
    socket.onclose = null;
    try {
      socket.close(code);
    } catch {
      // Ignore close errors on already-closed sockets.
    }
  }

  private clearConnectTimer(): void {
    if (this.connectTimer !== null) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearConnectTimer();
    this.clearRetryTimer();
    if (this.completionCloseTimer !== null) {
      clearTimeout(this.completionCloseTimer);
      this.completionCloseTimer = null;
    }
  }
}
