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

interface AliveFrame {
  e?: string;
  ch?: string;
  off?: string;
  data?: unknown;
}

const RECONNECT_DELAY_MS = 1_000;

export function isAllowedAliveSocketUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return (
      url.protocol === "wss:"
      && (url.hostname === "github.com" || url.hostname.endsWith(".github.com"))
    );
  } catch {
    return false;
  }
}

export function parseAliveTopic(signed: string): AliveTopic | null {
  const separator = signed.indexOf("--");
  if (separator <= 0 || separator >= signed.length - 2) return null;
  try {
    const { c } = JSON.parse(atob(signed.slice(0, separator))) as { c?: unknown };
    return typeof c === "string" && c ? { name: c, signed, offset: "" } : null;
  } catch {
    return null;
  }
}

/** Direct WebSocket client for GitHub's Alive service. */
export class AliveClient {
  private readonly topics = new Map<string, AliveTopic>();
  private readonly listeners = new Map<string, (data: unknown) => void>();
  private readonly presenceId = `${Math.round(0x7fffffff * Math.random())}_${Math.round(Date.now() / 1000)}`;

  private socket: WebSocket | null = null;
  private connectionCount = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  constructor(
    private socketUrl: string,
    private readonly refreshUrl: string,
    private readonly onReconnect: () => void,
  ) {
    this.connect();
  }

  subscribe(topic: AliveTopic, listener: (data: unknown) => void): void {
    if (this.closed) return;
    const entry = { ...topic };
    this.topics.set(topic.name, entry);
    this.listeners.set(topic.name, listener);
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify({ subscribe: { [entry.signed]: entry.offset } }));
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.onopen = socket.onmessage = socket.onclose = null;
      socket.close(1000);
    }
    this.listeners.clear();
  }

  private connect(): void {
    if (this.closed) return;
    const url = new URL(this.socketUrl, location.origin);
    url.searchParams.set("shared", "false");
    url.searchParams.set("p", `${this.presenceId}.${this.connectionCount}`);

    const socket = new WebSocket(url.toString());
    this.socket = socket;
    let opened = false;

    socket.onopen = () => {
      if (this.closed || this.socket !== socket) {
        socket.close(1000);
        return;
      }
      opened = true;
      this.connectionCount += 1;
      const subscribe: Record<string, string> = {};
      for (const topic of this.topics.values()) subscribe[topic.signed] = topic.offset;
      if (Object.keys(subscribe).length > 0) socket.send(JSON.stringify({ subscribe }));
      if (this.connectionCount > 1) this.onReconnect();
    };

    socket.onmessage = (event: MessageEvent) => {
      if (typeof event.data !== "string") return;
      let frame: AliveFrame;
      try {
        frame = JSON.parse(event.data) as AliveFrame;
      } catch {
        return;
      }
      if (frame.e === "ack" && typeof frame.off === "string") {
        for (const topic of this.topics.values()) topic.offset = frame.off;
        return;
      }
      if (frame.e !== "msg" || typeof frame.ch !== "string") return;
      const topic = this.topics.get(frame.ch);
      if (topic && typeof frame.off === "string") topic.offset = frame.off;
      this.listeners.get(frame.ch)?.(frame.data);
    };

    socket.onclose = (event: CloseEvent) => {
      if (this.socket !== socket || this.closed) return;
      this.socket = null;
      const needsRefresh = !opened || event.code === 1008 || event.code === 1011;
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        void this.reconnect(needsRefresh);
      }, RECONNECT_DELAY_MS);
    };
  }

  private async reconnect(needsRefresh: boolean): Promise<void> {
    if (this.closed) return;
    if (needsRefresh) {
      try {
        const res = await fetch(new URL(this.refreshUrl, location.origin).toString(), {
          method: "POST",
          mode: "same-origin",
          headers: { "GitHub-Verified-Fetch": "true" },
        });
        const nextUrl = res.ok ? (await res.text()).trim() : "";
        if (isAllowedAliveSocketUrl(nextUrl)) this.socketUrl = nextUrl;
      } catch {
        // Retry on the next close.
      }
    }
    this.connect();
  }
}
