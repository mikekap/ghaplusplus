import {
  AliveClient,
  isAllowedAliveSocketUrl,
  parseAliveTopic,
  type AliveTopic,
  type LiveLogStream,
} from "./app/alive-client";
import { mountJobLogApp, prepareScrollRestoration } from "./app/index";
import { getViewerEnabled, onViewerEnabledChanged } from "./shared/settings";

const JOB_PATH = /^\/[^/]+\/[^/]+\/actions\/runs\/\d+\/job\/\d+\/?$/;
const STEPS_URL_PATH = /^\/[^/]+\/[^/]+\/actions\/runs\/\d+\/jobs\/\d+\/steps\/?$/;
const ACTIONS_RESULTS_STEP_LOG = 0;
const ACTIONS_RESULTS_STEPS_CHANGED = 1;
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

function hasFollowingSibling(element: Element): boolean {
  for (
    let node: Element | null = element;
    node && node !== document.body && node !== document.documentElement;
    node = node.parentElement
  ) {
    if (node.nextElementSibling) return true;
  }
  return false;
}

function waitForSubtreeParsed(element: Element): Promise<void> {
  if (document.readyState !== "loading" || hasFollowingSibling(element)) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const finish = (): void => {
      observer.disconnect();
      document.removeEventListener("DOMContentLoaded", finish);
      resolve();
    };
    const observer = new MutationObserver(() => {
      if (document.readyState !== "loading" || hasFollowingSibling(element)) {
        finish();
      }
    });
    document.addEventListener("DOMContentLoaded", finish, { once: true });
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
    requestAnimationFrame(deliver);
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
  const refreshUrl = socketLink?.getAttribute("data-refresh-url");
  if (!socketUrl || !isAllowedAliveSocketUrl(socketUrl) || !refreshUrl) return null;
  let parsedRefresh: URL;
  try {
    parsedRefresh = new URL(refreshUrl, location.origin);
  } catch {
    return null;
  }
  if (
    parsedRefresh.origin !== location.origin
    || (!parsedRefresh.pathname.startsWith("/_sockets") && !parsedRefresh.pathname.startsWith("/_alive"))
  ) {
    return null;
  }

  const topics = (stepsElement.getAttribute("data-channel") ?? "")
    .trim()
    .split(/\s+/)
    .map(parseAliveTopic)
    .filter((topic): topic is AliveTopic => topic !== null);
  const actionsTopic = topics.find((topic) => topic.name.startsWith("actions_results:"));
  const checkRunTopic = topics.find((topic) => topic.name.startsWith("check_runs:"));
  if (!actionsTopic || !checkRunTopic) return null;

  let stepsChangedListener: (() => void) | null = null;
  const stepLogListeners = new Map<string, (event: GitHubLiveLogEvent) => void>();
  let closed = false;

  const emitStepsChanged = (): void => {
    stepsChangedListener?.();
  };

  const client = new AliveClient(socketUrl, refreshUrl, emitStepsChanged);

  const stream: LiveLogStream = {
    subscribeStepsChanged(listener, signal) {
      if (closed || signal.aborted) return;
      stepsChangedListener = listener;
      signal.addEventListener(
        "abort",
        () => {
          if (stepsChangedListener === listener) stepsChangedListener = null;
        },
        { once: true },
      );
    },
    subscribeStepLog(stepId, listener, signal) {
      if (closed || signal.aborted) return;
      stepLogListeners.set(stepId, listener);
      signal.addEventListener("abort", () => stepLogListeners.delete(stepId), { once: true });
    },
    close() {
      if (closed) return;
      closed = true;
      client.close();
      stepsChangedListener = null;
      stepLogListeners.clear();
    },
  };

  client.subscribe(actionsTopic, (raw) => {
    const data = raw as { kind?: number; data?: unknown } | null;
    if (data?.kind === ACTIONS_RESULTS_STEPS_CHANGED) {
      emitStepsChanged();
    } else if (data?.kind === ACTIONS_RESULTS_STEP_LOG && data.data) {
      const log = data.data as GitHubLiveLogEvent;
      stepLogListeners.get(log.stepId)?.(log);
    }
  });
  client.subscribe(checkRunTopic, (raw) => {
    if ((raw as { status?: string } | null)?.status !== "completed") return;
    emitStepsChanged();
    stream.close();
  });

  return stream;
}

async function mountLogForPage(expectedUrl: string, generation: number): Promise<void> {
  const [stepsElement, logContainer] = await Promise.all([
    waitForElement<HTMLElement>("[data-job-steps-url]"),
    waitForElement<HTMLElement>(".js-full-logs-container"),
  ]);
  const stepsUrl = stepsElement?.getAttribute("data-job-steps-url");
  if (!stepsElement || !stepsUrl) throw new Error("Unable to find GitHub Actions steps URL");
  const parsedStepsUrl = new URL(stepsUrl, location.origin);
  if (parsedStepsUrl.origin !== location.origin || !STEPS_URL_PATH.test(parsedStepsUrl.pathname)) {
    throw new Error("Invalid GitHub Actions steps URL");
  }
  if (!logContainer) throw new Error("Unable to find GitHub Actions log container");
  await waitForSubtreeParsed(logContainer);
  if (generation !== navigationGeneration || currentNavigationHref() !== expectedUrl) return;

  // Subscribe to the steps element's live channels before mounting starts fetches.
  const liveStream = createJobLiveStream(stepsElement);
  disposeActiveJobLog = mountJobLogApp(logContainer, stepsUrl, liveStream);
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
