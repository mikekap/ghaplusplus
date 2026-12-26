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

function keepHeadersSticky(host: HTMLElement): () => void {
  const style = document.createElement("style");
  style.textContent = [
    ".js-header-wrapper { position: sticky !important; top: 0 !important; z-index: 32 !important; }",
    ".PageLayout-header { position: sticky !important; top: var(--gha-global-header-height, 0px) !important; z-index: 25 !important; background-color: var(--bgColor-default, #0d1117) !important; }",
    ".PageLayout-header .PageHeader-actions { display: flex !important; align-items: center !important; gap: 8px !important; }",
    ".PageLayout .PageLayout-pane--sticky { top: var(--gha-page-header-bottom, 0px) !important; max-height: calc(100dvh - var(--gha-page-header-bottom, 0px)) !important; }",
    ".PageLayout-content { padding-top: 0 !important; }",
    "#logs { border-top: 0 !important; border-top-left-radius: 0 !important; border-top-right-radius: 0 !important; }",
    ".js-checks-log-toolbar { display: none !important; }",
  ].join("\n");
  document.head.append(style);

  let frame = 0;
  const observed = new Set<Element>();

  const update = (): void => {
    frame = 0;
    const globalHeader = document.querySelector<HTMLElement>(".js-header-wrapper");
    const pageHeader = document.querySelector<HTMLElement>(".PageLayout-header");

    for (const element of [globalHeader, pageHeader]) {
      if (element && !observed.has(element)) {
        resizeObserver.observe(element);
        observed.add(element);
      }
    }

    const globalHeaderHeight = globalHeader
      ? Math.max(0, Math.floor(globalHeader.getBoundingClientRect().height))
      : 0;
    const pageHeaderHeight = pageHeader
      ? Math.max(0, Math.floor(pageHeader.getBoundingClientRect().height))
      : 0;
    const pageHeaderBottom = globalHeaderHeight + pageHeaderHeight;

    document.documentElement.style.setProperty(
      "--gha-global-header-height",
      `${globalHeaderHeight}px`,
    );
    document.documentElement.style.setProperty(
      "--gha-page-header-bottom",
      `${pageHeaderBottom}px`,
    );
    host.style.setProperty("--gha-step-sticky-top", `${pageHeaderBottom}px`);
  };

  const schedule = (): void => {
    if (!frame) frame = window.requestAnimationFrame(update);
  };

  const resizeObserver = new ResizeObserver(schedule);
  window.addEventListener("resize", schedule);
  schedule();

  return () => {
    window.removeEventListener("resize", schedule);
    resizeObserver.disconnect();
    observed.clear();
    if (frame) window.cancelAnimationFrame(frame);
    document.documentElement.style.removeProperty("--gha-global-header-height");
    document.documentElement.style.removeProperty("--gha-page-header-bottom");
    style.remove();
  };
}

function mountHeaderActions(): { container: HTMLElement; dispose: () => void } {
  const container = document.createElement("div");
  container.className = "gha-plusplus-log-actions";
  container.style.cssText = "display: flex; gap: 8px; align-items: center;";

  const attach = (): void => {
    const headerActions = document.querySelector<HTMLElement>(
      ".PageLayout-header .PageHeader-actions",
    );
    if (!headerActions) return;
    if (container.parentElement !== headerActions) {
      headerActions.prepend(container);
    }
  };

  const pageHeader = document.querySelector(".PageLayout-header");
  const observer = new MutationObserver(attach);
  if (pageHeader) observer.observe(pageHeader, { childList: true, subtree: true });
  attach();

  return {
    container,
    dispose: () => {
      observer.disconnect();
      container.remove();
    },
  };
}

export function prepareScrollRestoration(): void {
  if (JOB_PATH.test(location.pathname) && document.readyState !== "complete") {
    pendingScrollRestorationFloor = createScrollRestorationFloor();
  }
}

export function mountJobLogApp(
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

  logContainer.replaceChildren();
  host.dataset.ghaPlusplusApp = "";

  const shadow = host.attachShadow({ mode: "open" });
  const mountPoint = document.createElement("div");
  const style = document.createElement("style");
  style.textContent = appStyles;
  shadow.append(mountPoint, style);
  logContainer.insertAdjacentElement("afterend", host);

  const disposeStickyHeaders = keepHeadersSticky(host);
  const headerActions = mountHeaderActions();
  const root = createRoot(mountPoint);
  root.render(
    <JobLogApp
      stepsUrl={stepsUrl}
      liveStream={liveStream}
      actions={headerActions.container}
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
    headerActions.dispose();
    disposeStickyHeaders();
    root.unmount();
    host.remove();
  };
}
