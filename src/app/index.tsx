import { createRoot } from "react-dom/client";
import type { LiveLogStream } from "./alive-client";
import { JobLogApp } from "./JobLogApp";
import appStyles from "./styles.css";
import { LogViewClient } from "./worker-client";

const JOB_PATH = /^\/[^/]+\/[^/]+\/actions\/runs\/\d+\/job\/\d+\/?$/;
const SCROLL_RESTORATION_MIN_HEIGHT = "10000000px";

function createScrollRestorationFloor(): HTMLStyleElement {
  const floor = document.createElement("style");
  floor.textContent = `html, body { min-height: ${SCROLL_RESTORATION_MIN_HEIGHT} !important; }`;
  document.documentElement.append(floor);
  return floor;
}

let pendingScrollRestorationFloor: HTMLStyleElement | null = null;
window.addEventListener(
  "load",
  () => {
    window.requestAnimationFrame(() => {
      pendingScrollRestorationFloor?.remove();
      pendingScrollRestorationFloor = null;
    });
  },
  { once: true },
);

function keepStepHeadersBelowToolbar(host: HTMLElement): () => void {
  let frame = 0;
  let toolbar: HTMLElement | null = null;
  let toolbarObserver: ResizeObserver | null = null;

  const update = (): void => {
    frame = 0;
    const nextToolbar = document.querySelector<HTMLElement>(".js-checks-log-toolbar");
    if (nextToolbar !== toolbar) {
      toolbarObserver?.disconnect();
      toolbar = nextToolbar;
      if (toolbar) {
        toolbar.style.setProperty("z-index", "2");
        toolbarObserver = new ResizeObserver(schedule);
        toolbarObserver.observe(toolbar);
      } else {
        toolbarObserver = null;
      }
    }
    const offset = toolbar ? Math.max(0, Math.round(toolbar.getBoundingClientRect().bottom)) : 0;
    host.style.setProperty("--gha-step-sticky-top", `${offset}px`);
  };

  const schedule = (): void => {
    if (!frame) frame = window.requestAnimationFrame(update);
  };

  window.addEventListener("scroll", schedule, { passive: true });
  window.addEventListener("resize", schedule);
  schedule();
  return () => {
    window.removeEventListener("scroll", schedule);
    window.removeEventListener("resize", schedule);
    toolbarObserver?.disconnect();
    if (frame) window.cancelAnimationFrame(frame);
  };
}

export function prepareScrollRestoration(): void {
  if (JOB_PATH.test(location.pathname) && document.readyState !== "complete") {
    pendingScrollRestorationFloor = createScrollRestorationFloor();
  }
}

export function mountJobLogApp(
  search: HTMLElement,
  logContainer: HTMLElement,
  stepsUrl: string,
  liveStream: LiveLogStream | null,
): () => void {
  const host = document.createElement("div");
  let scrollRestorationFloor: HTMLStyleElement | null =
    pendingScrollRestorationFloor ?? createScrollRestorationFloor();
  pendingScrollRestorationFloor = null;

  const removeScrollRestorationFloor = (): void => {
    scrollRestorationFloor?.remove();
    scrollRestorationFloor = null;
  };

  search.replaceChildren();
  search.className = "gha-plusplus-log-actions";
  search.style.cssText = "display: flex; gap: 8px; margin: 0 0 12px;";
  logContainer.replaceChildren();
  host.dataset.ghaPlusplusApp = "";

  const shadow = host.attachShadow({ mode: "open" });
  const mountPoint = document.createElement("div");
  const style = document.createElement("style");
  style.textContent = appStyles;
  shadow.append(mountPoint, style);
  logContainer.insertAdjacentElement("afterend", host);

  const disposeStickyToolbar = keepStepHeadersBelowToolbar(host);
  const root = createRoot(mountPoint);
  root.render(
    <JobLogApp
      stepsUrl={stepsUrl}
      liveStream={liveStream}
      actions={search}
      host={host}
      onInitialLogsReady={removeScrollRestorationFloor}
    />,
  );

  const observer = new ResizeObserver(() => LogViewClient.resize(host));
  observer.observe(host);

  return () => {
    liveStream?.close();
    removeScrollRestorationFloor();
    observer.disconnect();
    disposeStickyToolbar();
    root.unmount();
    host.remove();
  };
}
