export interface AliveTopic {
  name: string;
  signed: string;
  offset: string;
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

interface AliveAckFrame {
  e: "ack";
  off?: string;
  health?: boolean;
}

interface AliveMsgFrame {
  e: "msg";
  ch?: string;
  off?: string;
  data?: unknown;
}

type AliveFrame = AliveAckFrame | AliveMsgFrame;

const CONNECT_TIMEOUT_MS = 10_000;
const BASE_RETRY_DELAY_MS = 1_000;
const MAX_RETRY_DELAY_MS = 60_000;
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

/** Direct WebSocket client for GitHub's Alive service. */
export class AliveClient {
  private readonly topics = new Map<string, AliveTopic>();
  private readonly messageListeners = new Map<string, Set<(data: unknown) => void>>();
  private readonly reconnectListeners = new Set<() => void>();
  private readonly presenceId: string;
  private readonly refreshUrl: string | null;

  private socketUrl: string;
  private socket: WebSocket | null = null;
  private socketOpen = false;
  private connectionCount = 0;
  private retryAttempt = 0;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private refreshController: AbortController | null = null;
  private offline = false;
  private closed = false;

  constructor(socketUrl: string, refreshUrl: string | null) {
    this.socketUrl = socketUrl;
    this.refreshUrl = refreshUrl;
    this.presenceId = `${Math.round(0x7fffffff * Math.random())}_${Math.round(Date.now() / 1000)}`;

    window.addEventListener("online", this.handleOnline);
    window.addEventListener("offline", this.handleOffline);
    this.openSocket();
  }

  subscribe(topic: AliveTopic, listener: (data: unknown) => void, signal?: AbortSignal): void {
    if (this.closed || signal?.aborted) return;
    let isNewTopic = false;
    if (!this.topics.has(topic.name)) {
      this.topics.set(topic.name, { ...topic });
      isNewTopic = true;
    }
    let listeners = this.messageListeners.get(topic.name);
    if (!listeners) {
      listeners = new Set();
      this.messageListeners.set(topic.name, listeners);
    }
    listeners.add(listener);

    if (isNewTopic && this.socket && this.socketOpen) {
      this.sendSubscribe(this.socket, [this.topics.get(topic.name)!]);
    }

    signal?.addEventListener(
      "abort",
      () => {
        const current = this.messageListeners.get(topic.name);
        current?.delete(listener);
        if (current && current.size === 0) this.messageListeners.delete(topic.name);
      },
      { once: true },
    );
  }

  onReconnect(listener: () => void, signal?: AbortSignal): void {
    if (this.closed || signal?.aborted) return;
    this.reconnectListeners.add(listener);
    signal?.addEventListener("abort", () => this.reconnectListeners.delete(listener), {
      once: true,
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearTimers();
    this.refreshController?.abort();
    this.refreshController = null;
    window.removeEventListener("online", this.handleOnline);
    window.removeEventListener("offline", this.handleOffline);
    this.detachAndCloseSocket(CLOSE_NORMAL);
    this.messageListeners.clear();
    this.reconnectListeners.clear();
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
    const url = new URL(this.socketUrl, location.origin);
    url.searchParams.set("shared", "false");
    url.searchParams.set("p", `${this.presenceId}.${this.connectionCount}`);
    return url.toString();
  }

  private openSocket(): void {
    if (this.closed || this.offline || this.socket) return;

    let socket: WebSocket;
    try {
      socket = new WebSocket(this.buildSocketUrl());
    } catch {
      this.scheduleReconnect(true);
      return;
    }

    this.socket = socket;
    this.socketOpen = false;
    let opened = false;

    this.clearConnectTimer();
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null;
      if (this.socket !== socket || opened) return;
      this.detachAndCloseSocket();
      this.scheduleReconnect(true);
    }, CONNECT_TIMEOUT_MS);

    socket.onopen = () => {
      if (this.closed || this.socket !== socket) {
        socket.close(CLOSE_NORMAL);
        return;
      }
      opened = true;
      this.socketOpen = true;
      this.clearConnectTimer();
      this.connectionCount += 1;
      this.retryAttempt = 0;
      this.sendSubscribe(socket, this.topics.values());
      if (this.connectionCount > 1) {
        for (const listener of [...this.reconnectListeners]) {
          listener();
        }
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
      this.socketOpen = false;
      this.clearConnectTimer();
      if (this.closed || this.offline) return;
      const needsRefresh =
        !opened
        || event.code === CLOSE_POLICY_VIOLATION
        || event.code === CLOSE_INTERNAL_ERROR;
      this.scheduleReconnect(needsRefresh);
    };
  }

  private sendSubscribe(socket: WebSocket, topics: Iterable<AliveTopic>): void {
    const subscribe: Record<string, string> = {};
    for (const topic of topics) {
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
    const listeners = this.messageListeners.get(frame.ch);
    if (!listeners) return;
    for (const listener of [...listeners]) {
      listener(frame.data);
    }
  }

  private scheduleReconnect(needsRefresh: boolean): void {
    if (this.closed || this.offline || this.retryTimer !== null || this.refreshController) return;
    const attempt = this.retryAttempt;
    this.retryAttempt += 1;
    // Recover immediately from an expired <head> token on the first attempt.
    const delay =
      attempt === 0 && needsRefresh && this.refreshUrl
        ? Math.min(200, BASE_RETRY_DELAY_MS)
        : Math.min(
            MAX_RETRY_DELAY_MS,
            BASE_RETRY_DELAY_MS * Math.pow(2, attempt) * (1 + 0.1 * Math.random()),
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
      const response = await fetch(new URL(this.refreshUrl, location.origin).toString(), {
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
    this.socketOpen = false;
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
  }
}
