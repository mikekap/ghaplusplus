import { mountJobLogApp, prepareScrollRestoration } from "./app/index";
import { getViewerEnabled, onViewerEnabledChanged } from "./shared/settings";

const JOB_PATH = /^\/[^/]+\/[^/]+\/actions\/runs\/\d+\/job\/\d+\/?$/;
let disposeActiveJobLog: (() => void) | null = null;
let navigationGeneration = 0;

type NavigationCallback = (url: URL) => Promise<void>;
type WindowWithNavigation = Window & { navigation?: EventTarget };

const enabled = getViewerEnabled();

function sendViewerEnabled(): void {
  void enabled.then((isEnabled) => {
    window.postMessage(
      { type: "gha-plusplus-viewer-enabled", enabled: isEnabled } satisfies ViewerEnabledMessage,
      location.origin,
    );
  });
}

window.addEventListener("message", (event: MessageEvent<RequestViewerEnabledMessage>) => {
  if (event.source !== window || event.origin !== location.origin) return;
  if (event.data?.type === "gha-plusplus-request-viewer-enabled") sendViewerEnabled();
});
sendViewerEnabled();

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

async function mountLogForPage(expectedUrl: string, generation: number): Promise<void> {
  const [stepsElement, search, logContainer] = await Promise.all([
    waitForElement<HTMLElement>("[data-job-steps-url]"),
    waitForElement<HTMLElement>(".js-check-run-search"),
    waitForElement<HTMLElement>(".js-full-logs-container"),
  ]);
  const stepsUrl = stepsElement?.getAttribute("data-job-steps-url");
  if (!stepsUrl) throw new Error("Unable to find GitHub Actions steps URL");
  if (!search) throw new Error("Unable to find GitHub Actions log search");
  if (!logContainer) throw new Error("Unable to find GitHub Actions log container");
  if (generation !== navigationGeneration || currentNavigationHref() !== expectedUrl) return;

  disposeActiveJobLog = mountJobLogApp(search, logContainer, stepsUrl);
}

async function handleNavigation(url: URL): Promise<void> {
  const generation = ++navigationGeneration;
  disposeActiveJobLog?.();
  disposeActiveJobLog = null;
  if (url.hostname !== "github.com" || !JOB_PATH.test(url.pathname)) return;
  await mountLogForPage(url.href, generation);
}

// Capture GitHub's socket topics before mounting replaces its log markup.
const handleBridgeReady = (event: MessageEvent<LiveBridgeReadyMessage>): void => {
  if (event.source !== window || event.origin !== location.origin) return;
  if (event.data?.type !== "gha-plusplus-live-bridge-ready") return;
  window.removeEventListener("message", handleBridgeReady);
  void enabled.then((isEnabled) => {
    if (!isEnabled) return;
    prepareScrollRestoration();
    onNavigation(handleNavigation);
  });
};
window.addEventListener("message", handleBridgeReady);
onViewerEnabledChanged(() => {
  location.reload();
});
