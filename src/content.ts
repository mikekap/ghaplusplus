import {
  AliveClient,
  parseAliveTopic,
  type AliveTopic,
  type LiveLogStream,
} from "./app/alive-client";
import { mountJobLogApp, prepareScrollRestoration } from "./app/index";
import { getViewerEnabled, onViewerEnabledChanged } from "./shared/settings";

const JOB_PATH = /^\/[^/]+\/[^/]+\/actions\/runs\/\d+\/job\/\d+\/?$/;
const COMPLETION_CLOSE_DELAY_MS = 2_000;
let disposeActiveJobLog: (() => void) | null = null;
let navigationGeneration = 0;

type NavigationCallback = (url: URL) => Promise<void>;
type WindowWithNavigation = Window & { navigation?: EventTarget };

function currentNavigationHref(): string {
  const hashIndex = location.href.indexOf("#");
  return hashIndex < 0 ? location.href : location.href.slice(0, hashIndex);
}

function waitForElement<T extends Element>(selector: string, timeoutMs = 5000): Promise<T | null> {
  const existing = document.querySelector<T>(selector);
  if (existing) return Promise.resolve(existing);

  return new Promise((resolve) => {
    const observer = new MutationObserver(() => {
      const element = document.querySelector<T>(selector);
      if (!element) return;
      clearTimeout(timeout);
      observer.disconnect();
      resolve(element);
    });
    const timeout = window.setTimeout(() => {
      observer.disconnect();
      resolve(null);
    }, timeoutMs);
    observer.observe(document, { childList: true, subtree: true });
  });
}

function onNavigation(callback: NavigationCallback): void {
  let deliveredUrl: string | null = null;
  let scheduled = false;

  const deliver = (): void => {
    scheduled = false;
    const url = new URL(currentNavigationHref());
    const nextUrl = url.href;
    if (nextUrl === deliveredUrl) return;

    deliveredUrl = nextUrl;
    void callback(url).catch(() => console.error("GHA++ navigation failed"));
  };
  const schedule = (): void => {
    if (scheduled || currentNavigationHref() === deliveredUrl) return;
    scheduled = true;
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", deliver, { once: true });
    } else {
      requestAnimationFrame(deliver);
    }
  };

  const eventNames = ["turbo:load", "turbo:render", "pjax:end", "popstate"];
  eventNames.forEach((eventName) => window.addEventListener(eventName, schedule, true));
  const navigation = (window as WindowWithNavigation).navigation;
  navigation?.addEventListener("navigatesuccess", schedule);
  const observer = new MutationObserver(schedule);
  observer.observe(document, { childList: true, subtree: true });
  schedule();
}

function createJobLiveStream(stepsElement: HTMLElement): LiveLogStream | null {
  if (stepsElement.getAttribute("data-job-status") === "completed") return null;

  const socketLink = document.head?.querySelector<HTMLLinkElement>('link[rel="shared-web-socket"]');
  const socketUrl = socketLink?.href;
  if (!socketUrl || !/^wss?:\/\//i.test(socketUrl)) return null;

  const topics = (stepsElement.getAttribute("data-channel") ?? "")
    .trim()
    .split(/\s+/)
    .map(parseAliveTopic)
    .filter((topic): topic is AliveTopic => topic !== null);
  const actionsTopic = topics.find((topic) => topic.name.startsWith("actions_results:"));
  if (!actionsTopic) return null;
  const checkRunTopic = topics.find((topic) => topic.name.startsWith("check_runs:"));

  const client = new AliveClient(socketUrl, socketLink.getAttribute("data-refresh-url"));
  const stepsChangedListeners = new Set<() => void>();
  const stepLogListeners = new Map<string, Set<(event: GitHubLiveLogEvent) => void>>();
  let completionCloseTimer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;

  const emitStepsChanged = (): void => {
    for (const listener of [...stepsChangedListeners]) listener();
  };

  const stream: LiveLogStream = {
    subscribeStepsChanged(listener, signal) {
      if (closed || signal.aborted) return;
      stepsChangedListeners.add(listener);
      signal.addEventListener("abort", () => stepsChangedListeners.delete(listener), {
        once: true,
      });
    },
    subscribeStepLog(stepId, listener, signal) {
      if (closed || signal.aborted) return;
      let listeners = stepLogListeners.get(stepId);
      if (!listeners) {
        listeners = new Set();
        stepLogListeners.set(stepId, listeners);
      }
      listeners.add(listener);
      signal.addEventListener(
        "abort",
        () => {
          const current = stepLogListeners.get(stepId);
          current?.delete(listener);
          if (current && current.size === 0) stepLogListeners.delete(stepId);
        },
        { once: true },
      );
    },
    close() {
      if (closed) return;
      closed = true;
      if (completionCloseTimer !== null) {
        clearTimeout(completionCloseTimer);
        completionCloseTimer = null;
      }
      client.close();
      stepsChangedListeners.clear();
      stepLogListeners.clear();
    },
  };

  client.onReconnect(emitStepsChanged);
  client.subscribe(actionsTopic, (raw) => {
    const data = raw as { kind?: number; data?: unknown } | null;
    if (data?.kind === 1) {
      emitStepsChanged();
    } else if (data?.kind === 0 && data.data) {
      const log = data.data as GitHubLiveLogEvent;
      for (const listener of [...(stepLogListeners.get(log.stepId) ?? [])]) {
        listener(log);
      }
    }
  });
  if (checkRunTopic) {
    client.subscribe(checkRunTopic, (raw) => {
      const data = raw as { status?: string } | null;
      if (data?.status !== "completed") return;
      emitStepsChanged();
      if (completionCloseTimer === null) {
        completionCloseTimer = setTimeout(() => {
          completionCloseTimer = null;
          stream.close();
        }, COMPLETION_CLOSE_DELAY_MS);
      }
    });
  }

  return stream;
}

async function mountLogForPage(expectedUrl: string, generation: number): Promise<void> {
  const [stepsElement, search, logContainer] = await Promise.all([
    waitForElement<HTMLElement>("[data-job-steps-url]"),
    waitForElement<HTMLElement>(".js-check-run-search"),
    waitForElement<HTMLElement>(".js-full-logs-container"),
  ]);
  const stepsUrl = stepsElement?.getAttribute("data-job-steps-url");
  if (!stepsElement || !stepsUrl) throw new Error("Unable to find GitHub Actions steps URL");
  if (!search) throw new Error("Unable to find GitHub Actions log search");
  if (!logContainer) throw new Error("Unable to find GitHub Actions log container");
  if (generation !== navigationGeneration || currentNavigationHref() !== expectedUrl) return;

  // Subscribe to the steps element's live channels before mounting starts fetches.
  const liveStream = createJobLiveStream(stepsElement);
  disposeActiveJobLog = mountJobLogApp(search, logContainer, stepsUrl, liveStream);
}

async function handleNavigation(url: URL): Promise<void> {
  const generation = ++navigationGeneration;
  disposeActiveJobLog?.();
  disposeActiveJobLog = null;
  if (url.hostname !== "github.com" || !JOB_PATH.test(url.pathname)) return;
  await mountLogForPage(url.href, generation);
}

void getViewerEnabled().then((isEnabled) => {
  if (!isEnabled) return;
  prepareScrollRestoration();
  onNavigation(handleNavigation);
});
onViewerEnabledChanged(() => {
  location.reload();
});
