import { createRoot } from "react-dom/client";
import type { LiveLogStream } from "./alive-client";
import { JobLogApp } from "./JobLogApp";
import appStyles from "./styles.css";
import { LogViewClient } from "./worker-client";

const JOB_PATH = /^\/([^/]+)\/([^/]+)\/actions\/runs\/(\d+)\/job\/\d+\/?$/;
const SCROLL_RESTORATION_MIN_HEIGHT = "10000000px";

const PR_ICON_SVG =
  '<svg aria-hidden="true" height="16" viewBox="0 0 16 16" width="16" fill="currentColor"><path d="M1.5 3.25a2.25 2.25 0 1 1 3 2.122v5.256a2.251 2.251 0 1 1-1.5 0V5.372A2.25 2.25 0 0 1 1.5 3.25Zm5.677-.177L9.573.677A.25.25 0 0 1 10 .854V2.5h1A2.5 2.5 0 0 1 13.5 5v5.628a2.251 2.251 0 1 1-1.5 0V5a1 1 0 0 0-1-1h-1v1.646a.25.25 0 0 1-.427.177L7.177 3.427a.25.25 0 0 1 0-.354ZM3.75 2.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm0 9.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm8.25.75a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0Z"></path></svg>';
const WORKFLOW_ICON_SVG =
  '<svg aria-hidden="true" height="16" viewBox="0 0 16 16" width="16" fill="currentColor"><path d="M8 0a8 8 0 1 1 0 16A8 8 0 0 1 8 0ZM1.5 8a6.5 6.5 0 1 0 13 0 6.5 6.5 0 0 0-13 0Zm4.879-2.773 4.264 2.559a.25.25 0 0 1 0 .428l-4.264 2.559A.25.25 0 0 1 6 10.559V5.442a.25.25 0 0 1 .379-.215Z"></path></svg>';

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
    ".PageLayout-header { position: sticky !important; top: 0 !important; z-index: 25 !important; background-color: var(--bgColor-default, #0d1117) !important; border-bottom: 1px solid var(--borderColor-muted, #21262d) !important; }",
    ".PageLayout-header .PageHeader-actions { display: flex !important; align-items: center !important; gap: 8px !important; }",
    ".PageLayout-header .PageHeader-contextBar { position: relative !important; }",
    ".PageLayout-header .PageHeader-contextBar[data-gha-scrolled] .PageHeader-parentLink { visibility: hidden !important; pointer-events: none !important; }",
    ".gha-plusplus-scroll-top { align-items: center; appearance: none; background: transparent; border: 0; border-radius: 0 0 6px 6px; bottom: 4px; color: var(--fgColor-muted, #8b949e); cursor: pointer; display: flex; font: 12px/1 -apple-system, BlinkMacSystemFont, \"Segoe UI\", sans-serif; justify-content: center; left: 0; opacity: 0; padding: 0 8px; pointer-events: none; position: absolute; right: 0; top: -16px; transition: opacity 120ms ease, background-color 120ms ease, color 120ms ease; }",
    ".PageLayout-header .PageHeader-contextBar[data-gha-scrolled] .gha-plusplus-scroll-top { opacity: 0.7; pointer-events: auto; }",
    ".PageLayout-header .PageHeader-contextBar[data-gha-scrolled] .gha-plusplus-scroll-top:hover { background: var(--bgColor-neutral-muted, rgba(177, 186, 196, 0.12)); color: var(--fgColor-default, #e6edf3); opacity: 1; }",
    ".gha-plusplus-scroll-top:focus:not(:focus-visible) { outline: none; }",
    ".gha-sidebar-links { list-style: none; margin: 8px 0 0; padding: 0; }",
    ".gha-sidebar-links::after { background: var(--borderColor-muted, #21262d); content: \"\"; display: block; height: 1px; margin-top: 7px; }",
    ".gha-sidebar-links-heading { color: var(--fgColor-muted, #8b949e); font-size: 12px; font-weight: 600; line-height: 18px; padding: 6px 16px; }",
    ".gha-sidebar-links-list { list-style: none; margin: 0; padding: 0; }",
    ".gha-sidebar-link { align-items: center; border-radius: 6px; color: var(--control-fgColor-rest, var(--fgColor-default, #e6edf3)); display: flex; font-size: 14px; gap: 8px; line-height: 20px; margin: 0 8px; padding: 6px 8px; text-decoration: none; }",
    ".gha-sidebar-link:hover { background: var(--control-transparent-bgColor-hover, rgba(177, 186, 196, 0.12)); text-decoration: none; }",
    ".gha-sidebar-link-icon { align-items: center; color: var(--fgColor-muted, #8b949e); display: inline-flex; flex: none; height: 20px; justify-content: center; width: 16px; }",
    ".gha-sidebar-link-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }",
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

interface SidebarLink {
  href: string;
  label: string;
  iconSvg: string;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function findInlinePullRequestNumber(owner: string, repo: string): string | null {
  const fromQuery = new URLSearchParams(location.search).get("pr");
  if (fromQuery && /^\d+$/.test(fromQuery)) return fromQuery;

  const partialWithPr = document.querySelector<HTMLElement>('[data-url*="pr="]');
  const partialUrl = partialWithPr?.getAttribute("data-url");
  if (partialUrl) {
    const match = partialUrl.match(/[?&]pr=(\d+)\b/);
    if (match) return match[1];
  }

  const prPrefix = `/${owner}/${repo}/pull/`;
  const existingLink = document.querySelector<HTMLAnchorElement>(
    `main a[href^="${CSS.escape(prPrefix)}"]`,
  );
  const hrefMatch = existingLink?.getAttribute("href")?.match(/\/pull\/(\d+)\b/);
  return hrefMatch ? hrefMatch[1] : null;
}

async function fetchPullRequestNumber(
  owner: string,
  repo: string,
  runId: string,
  signal: AbortSignal,
): Promise<string | null> {
  try {
    const response = await fetch(`/${owner}/${repo}/actions/runs/${runId}/summary_partial`, {
      credentials: "same-origin",
      headers: {
        Accept: "text/html",
        "X-Requested-With": "XMLHttpRequest",
      },
      signal,
    });
    if (!response.ok) return null;
    const html = await response.text();
    if (signal.aborted) return null;
    const pattern = new RegExp(
      `href="/${escapeRegExp(owner)}/${escapeRegExp(repo)}/pull/(\\d+)(?:["#/?])`,
      "i",
    );
    return html.match(pattern)?.[1] ?? null;
  } catch {
    return null;
  }
}

function extractWorkflowLink(root: ParentNode): SidebarLink | null {
  const anchor = root.querySelector<HTMLAnchorElement>(
    '.PageHeader-parentLink a[href*="/actions/workflows/"]',
  );
  const href = anchor?.getAttribute("href");
  if (!anchor || !href) return null;
  const label =
    anchor.querySelector(".PageHeader-parentLink-label")?.textContent?.trim()
    || anchor.textContent?.trim()
    || "Workflow";
  return { href, label, iconSvg: WORKFLOW_ICON_SVG };
}

async function fetchWorkflowLink(
  owner: string,
  repo: string,
  runId: string,
  signal: AbortSignal,
): Promise<SidebarLink | null> {
  try {
    const response = await fetch(`/${owner}/${repo}/actions/runs/${runId}/header_partial`, {
      credentials: "same-origin",
      headers: {
        Accept: "text/html",
        "X-Requested-With": "XMLHttpRequest",
      },
      signal,
    });
    if (!response.ok) return null;
    const html = await response.text();
    if (signal.aborted) return null;
    const doc = new DOMParser().parseFromString(html, "text/html");
    return extractWorkflowLink(doc);
  } catch {
    return null;
  }
}

function createSidebarLinkItem(link: SidebarLink): HTMLLIElement {
  const item = document.createElement("li");
  const anchor = document.createElement("a");
  anchor.className = "gha-sidebar-link";
  anchor.href = link.href;

  const icon = document.createElement("span");
  icon.className = "gha-sidebar-link-icon";
  icon.innerHTML = link.iconSvg;

  const label = document.createElement("span");
  label.className = "gha-sidebar-link-label";
  label.textContent = link.label;

  anchor.append(icon, label);
  item.append(anchor);
  return item;
}

function mountSidebarLinks(): () => void {
  const controller = new AbortController();
  const section = document.createElement("li");
  section.className = "gha-sidebar-links";

  const heading = document.createElement("div");
  heading.className = "gha-sidebar-links-heading";
  heading.textContent = "Links";

  const list = document.createElement("ul");
  list.className = "gha-sidebar-links-list";
  section.append(heading, list);

  const match = location.pathname.match(JOB_PATH);
  const owner = match?.[1] ?? null;
  const repo = match?.[2] ?? null;
  const runId = match?.[3] ?? null;

  let prNumber = owner && repo ? findInlinePullRequestNumber(owner, repo) : null;
  let workflowLink = extractWorkflowLink(document);
  let hasLinks = false;

  const updateLinks = (): void => {
    const links: SidebarLink[] = [];
    if (owner && repo && prNumber) {
      links.push({
        href: `/${owner}/${repo}/pull/${prNumber}`,
        label: `Pull request #${prNumber}`,
        iconSvg: PR_ICON_SVG,
      });
    }
    if (workflowLink) links.push(workflowLink);

    list.replaceChildren(...links.map(createSidebarLinkItem));
    hasLinks = links.length > 0;
  };

  const attach = (): void => {
    if (controller.signal.aborted) return;
    if (!hasLinks) {
      section.remove();
      return;
    }

    const pane = document.querySelector<HTMLElement>(".PageLayout-pane");
    if (!pane) return;

    // Locate the "Run details" group container inside GitHub's sidebar ActionList.
    const runDetailsAnchor = Array.from(pane.querySelectorAll<HTMLAnchorElement>("a[href]")).find(
      (anchor) => /\/(?:usage|workflow|lockfile)$/.test(anchor.pathname),
    );
    const runDetailsGroup = runDetailsAnchor?.closest("ul")?.parentElement;
    const outerList = runDetailsGroup?.parentElement;
    if (runDetailsGroup && outerList) {
      if (section.parentElement !== outerList || section.nextElementSibling !== runDetailsGroup) {
        outerList.insertBefore(section, runDetailsGroup);
      }
    }
  };

  const pane = document.querySelector(".PageLayout-pane");
  const observer = new MutationObserver(attach);
  if (pane) observer.observe(pane, { childList: true, subtree: true });
  updateLinks();
  attach();

  if (owner && repo && runId && !prNumber) {
    void fetchPullRequestNumber(owner, repo, runId, controller.signal).then((found) => {
      if (!found || controller.signal.aborted) return;
      prNumber = found;
      updateLinks();
      attach();
    });
  }

  if (owner && repo && runId && !workflowLink) {
    void fetchWorkflowLink(owner, repo, runId, controller.signal).then((found) => {
      if (!found || controller.signal.aborted) return;
      workflowLink = found;
      updateLinks();
      attach();
    });
  }

  return () => {
    controller.abort();
    observer.disconnect();
    section.remove();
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
  const disposeSidebarLinks = mountSidebarLinks();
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
    disposeSidebarLinks();
    headerActions.dispose();
    disposeStickyHeaders();
    root.unmount();
    host.remove();
  };
}
