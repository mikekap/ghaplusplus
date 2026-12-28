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
    ".PageLayout-header { position: sticky !important; top: 0 !important; z-index: 25 !important; background-color: var(--bgColor-default, #0d1117) !important; border-bottom: 1px solid var(--borderColor-muted, #21262d) !important; padding-top: 8px !important; padding-bottom: 8px !important; }",
    ".PageLayout-header .PageHeader-actions { display: flex !important; align-items: center !important; gap: 8px !important; }",
    ".PageLayout-header .PageHeader-contextBar { position: relative !important; }",
    ".PageLayout-header .PageHeader-contextBar[data-gha-scrolled] .PageHeader-parentLink { visibility: hidden !important; pointer-events: none !important; }",
    ".gha-plusplus-scroll-top { align-items: center; appearance: none; background: transparent; border: 0; border-radius: 0 0 6px 6px; bottom: 4px; color: var(--fgColor-muted, #8b949e); cursor: pointer; display: flex; font: 12px/1 -apple-system, BlinkMacSystemFont, \"Segoe UI\", sans-serif; justify-content: center; left: 0; opacity: 0; padding: 0 8px; pointer-events: none; position: absolute; right: 0; top: -8px; transition: opacity 120ms ease, background-color 120ms ease, color 120ms ease; }",
    ".PageLayout-header .PageHeader-contextBar[data-gha-scrolled] .gha-plusplus-scroll-top { opacity: 0.7; pointer-events: auto; }",
    ".PageLayout-header .PageHeader-contextBar[data-gha-scrolled] .gha-plusplus-scroll-top:hover { background: var(--bgColor-neutral-muted, rgba(177, 186, 196, 0.12)); color: var(--fgColor-default, #e6edf3); opacity: 1; }",
    ".gha-plusplus-scroll-top:focus:not(:focus-visible) { outline: none; }",
    ".PageLayout .PageLayout-pane--sticky { top: var(--gha-page-header-bottom, 0px) !important; max-height: calc(100dvh - var(--gha-page-header-bottom, 0px)) !important; }",
    ".PageLayout-content { padding-top: 0 !important; }",
    ".js-selected-check-run { background: transparent !important; }",
    "#logs { border: 0 !important; border-radius: 0 !important; background: transparent !important; }",
    ".js-checks-log-toolbar { display: none !important; }",
  ].join("\n");
  document.head.append(style);

  let frame = 0;
  let observedPageHeader: Element | null = null;

  const update = (): void => {
    frame = 0;
    const pageHeader = document.querySelector<HTMLElement>(".PageLayout-header");
    if (pageHeader && pageHeader !== observedPageHeader) {
      if (observedPageHeader) resizeObserver.unobserve(observedPageHeader);
      resizeObserver.observe(pageHeader);
      observedPageHeader = pageHeader;
    }

    const pageHeaderHeight = pageHeader
      ? Math.max(0, Math.floor(pageHeader.getBoundingClientRect().height))
      : 0;

    document.documentElement.style.setProperty(
      "--gha-page-header-bottom",
      `${pageHeaderHeight}px`,
    );
    host.style.setProperty("--gha-step-sticky-top", `${pageHeaderHeight}px`);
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
    observedPageHeader = null;
    if (frame) window.cancelAnimationFrame(frame);
    document.documentElement.style.removeProperty("--gha-page-header-bottom");
    style.remove();
  };
}

function mountHeaderActions(): { container: HTMLElement; dispose: () => void } {
  const container = document.createElement("div");
  container.className = "gha-plusplus-log-actions";
  container.style.cssText = "display: flex; gap: 8px; align-items: center;";

  const scrollTopButton = document.createElement("button");
  scrollTopButton.type = "button";
  scrollTopButton.className = "gha-plusplus-scroll-top";
  scrollTopButton.textContent = "↑ Scroll to top";
  scrollTopButton.title = "Scroll to top of page";
  scrollTopButton.addEventListener("click", () => {
    window.scrollTo({ top: 0, behavior: "instant" });
  });

  const updateScrollTopVisibility = (): void => {
    const contextBar = scrollTopButton.parentElement;
    const header = contextBar?.closest(".PageLayout-header");
    const stuck =
      window.scrollY > 0
      && header !== null
      && header !== undefined
      && Math.floor(header.getBoundingClientRect().top) <= 0;
    contextBar?.toggleAttribute("data-gha-scrolled", stuck);
  };

  const attach = (): void => {
    const headerActions = document.querySelector<HTMLElement>(
      ".PageLayout-header .PageHeader-actions",
    );
    if (headerActions && container.parentElement !== headerActions) {
      headerActions.prepend(container);
    }
    const contextBar = document.querySelector<HTMLElement>(
      ".PageLayout-header .PageHeader-contextBar",
    );
    if (contextBar && scrollTopButton.parentElement !== contextBar) {
      contextBar.append(scrollTopButton);
    }
    updateScrollTopVisibility();
  };

  const pageHeader = document.querySelector(".PageLayout-header");
  const observer = new MutationObserver(attach);
  if (pageHeader) observer.observe(pageHeader, { childList: true, subtree: true });
  window.addEventListener("scroll", updateScrollTopVisibility, { passive: true });
  attach();

  return {
    container,
    dispose: () => {
      window.removeEventListener("scroll", updateScrollTopVisibility);
      observer.disconnect();
      scrollTopButton.parentElement?.removeAttribute("data-gha-scrolled");
      scrollTopButton.remove();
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
