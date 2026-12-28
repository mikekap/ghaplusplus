import { useEffect, useState } from "react";
import { createPortal } from "react-dom";

const JOB_PATH = /^\/([^/]+)\/([^/]+)\/actions\/runs\/(\d+)\/job\/\d+\/?$/;

interface WorkflowLink {
  href: string;
  label: string;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function findInlinePullRequestNumber(owner: string, repo: string): string | null {
  const fromQuery = new URLSearchParams(location.search).get("pr");
  if (fromQuery && /^\d+$/.test(fromQuery)) return fromQuery;

  const partialUrl = document.querySelector<HTMLElement>('[data-url*="pr="]')?.getAttribute("data-url");
  const partialMatch = partialUrl?.match(/[?&]pr=(\d+)\b/);
  if (partialMatch) return partialMatch[1];

  const prPrefix = `/${owner}/${repo}/pull/`;
  const existingLink = document.querySelector<HTMLAnchorElement>(
    `main a[href^="${CSS.escape(prPrefix)}"]`,
  );
  return existingLink?.getAttribute("href")?.match(/\/pull\/(\d+)\b/)?.[1] ?? null;
}

function extractWorkflowLink(
  root: ParentNode,
  owner: string,
  repo: string,
): WorkflowLink | null {
  const anchor = root.querySelector<HTMLAnchorElement>(
    '.PageHeader-parentLink a[href*="/actions/workflows/"]',
  );
  const rawHref = anchor?.getAttribute("href");
  if (!anchor || !rawHref) return null;
  let url: URL;
  try {
    url = new URL(rawHref, location.origin);
  } catch {
    return null;
  }
  const workflowPrefix = `/${owner}/${repo}/actions/workflows/`;
  if (
    url.origin !== location.origin
    || !url.pathname.toLowerCase().startsWith(workflowPrefix.toLowerCase())
  ) {
    return null;
  }
  const label =
    anchor.querySelector(".PageHeader-parentLink-label")?.textContent?.trim()
    || anchor.textContent?.trim()
    || "Workflow";
  return { href: url.pathname, label };
}

async function fetchHtmlPartial(url: string, signal: AbortSignal): Promise<string | null> {
  try {
    const response = await fetch(url, {
      credentials: "same-origin",
      headers: {
        Accept: "text/html",
        "X-Requested-With": "XMLHttpRequest",
      },
      signal,
    });
    if (!response.ok) return null;
    const html = await response.text();
    return signal.aborted ? null : html;
  } catch {
    return null;
  }
}

function PullRequestIcon() {
  return (
    <svg aria-hidden="true" height="16" viewBox="0 0 16 16" width="16" fill="currentColor">
      <path d="M1.5 3.25a2.25 2.25 0 1 1 3 2.122v5.256a2.251 2.251 0 1 1-1.5 0V5.372A2.25 2.25 0 0 1 1.5 3.25Zm5.677-.177L9.573.677A.25.25 0 0 1 10 .854V2.5h1A2.5 2.5 0 0 1 13.5 5v5.628a2.251 2.251 0 1 1-1.5 0V5a1 1 0 0 0-1-1h-1v1.646a.25.25 0 0 1-.427.177L7.177 3.427a.25.25 0 0 1 0-.354ZM3.75 2.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm0 9.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm8.25.75a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0Z" />
    </svg>
  );
}

function WorkflowIcon() {
  return (
    <svg aria-hidden="true" height="16" viewBox="0 0 16 16" width="16" fill="currentColor">
      <path d="M8 0a8 8 0 1 1 0 16A8 8 0 0 1 8 0ZM1.5 8a6.5 6.5 0 1 0 13 0 6.5 6.5 0 0 0-13 0Zm4.879-2.773 4.264 2.559a.25.25 0 0 1 0 .428l-4.264 2.559A2.25 2.25 0 0 1 6 10.559V5.442a.25.25 0 0 1 .379-.215Z" />
    </svg>
  );
}

export function SidebarLinks({ container }: { container: HTMLElement }) {
  const match = location.pathname.match(JOB_PATH);
  const owner = match?.[1] ?? null;
  const repo = match?.[2] ?? null;
  const runId = match?.[3] ?? null;

  const [prNumber, setPrNumber] = useState<string | null>(() =>
    owner && repo ? findInlinePullRequestNumber(owner, repo) : null,
  );
  const [workflowLink, setWorkflowLink] = useState<WorkflowLink | null>(() =>
    owner && repo ? extractWorkflowLink(document, owner, repo) : null,
  );

  useEffect(() => {
    if (!owner || !repo || !runId) return undefined;
    const controller = new AbortController();

    if (!prNumber) {
      void fetchHtmlPartial(
        `/${owner}/${repo}/actions/runs/${runId}/summary_partial`,
        controller.signal,
      ).then((html) => {
        if (!html) return;
        const pattern = new RegExp(
          `href="/${escapeRegExp(owner)}/${escapeRegExp(repo)}/pull/(\\d+)(?:["#/?])`,
          "i",
        );
        const found = html.match(pattern)?.[1];
        if (found) setPrNumber(found);
      });
    }

    if (!workflowLink) {
      void fetchHtmlPartial(
        `/${owner}/${repo}/actions/runs/${runId}/header_partial`,
        controller.signal,
      ).then((html) => {
        if (!html) return;
        const doc = new DOMParser().parseFromString(html, "text/html");
        const found = extractWorkflowLink(doc, owner, repo);
        if (found) setWorkflowLink(found);
      });
    }

    return () => controller.abort();
  }, [owner, repo, runId]);

  const hasPrLink = Boolean(owner && repo && prNumber);
  if (!hasPrLink && !workflowLink) return null;

  return createPortal(
    <>
      <div className="gha-sidebar-links-heading">Links</div>
      <ul className="gha-sidebar-links-list">
        {hasPrLink && (
          <li>
            <a className="gha-sidebar-link" href={`/${owner}/${repo}/pull/${prNumber}`}>
              <span className="gha-sidebar-link-icon">
                <PullRequestIcon />
              </span>
              <span className="gha-sidebar-link-label">Pull request #{prNumber}</span>
            </a>
          </li>
        )}
        {workflowLink && (
          <li>
            <a className="gha-sidebar-link" href={workflowLink.href}>
              <span className="gha-sidebar-link-icon">
                <WorkflowIcon />
              </span>
              <span className="gha-sidebar-link-label">{workflowLink.label}</span>
            </a>
          </li>
        )}
      </ul>
    </>,
    container,
  );
}
