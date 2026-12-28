import type { MouseEvent, ReactNode } from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { LogViewClient } from "./worker-client";

const QUEUED_STEP_STATUSES = ["queued", "requested", "pending", "waiting"];
const FOLLOW_BOTTOM_MARGIN_RATIO = 0.1;
const FOLLOW_REENGAGE_ABOVE_ANCHOR_PX = 80;
const FOLLOW_REENGAGE_BELOW_VIEWPORT_PX = 32;

export interface JobStep extends GitHubJobStep {
  logView?: LogViewClient;
}

export interface StepPresentation {
  icon: string;
  label: string;
  message?: string;
  kind:
    | "success"
    | "failure"
    | "cancelled"
    | "queued"
    | "in-progress"
    | "skipped"
    | "not-run"
    | "neutral";
}

export function isQueuedStep(step: GitHubJobStep): boolean {
  return QUEUED_STEP_STATUSES.includes(step.status ?? "");
}

export function isLiveStep(step: GitHubJobStep): boolean {
  return step.status === "in_progress" || isQueuedStep(step);
}

export function isCollapsedByDefault(step: JobStep): boolean {
  return step.status === "completed" && step.conclusion === "success";
}

export function stepDuration(step: JobStep): string | null {
  if (!step.started_at || !step.completed_at) return null;
  const startedAt = Date.parse(step.started_at);
  const completedAt = Date.parse(step.completed_at);
  if (!Number.isFinite(startedAt) || !Number.isFinite(completedAt) || completedAt < startedAt) {
    return null;
  }
  let seconds = Math.round((completedAt - startedAt) / 1_000);
  const hours = Math.floor(seconds / 3_600);
  seconds %= 3_600;
  const minutes = Math.floor(seconds / 60);
  seconds %= 60;
  const parts: string[] = [];
  if (hours) parts.push(`${hours}h`);
  if (minutes || hours) parts.push(`${minutes}m`);
  parts.push(`${seconds}s`);
  return parts.join(" ");
}

export function stepPresentation(step: JobStep): StepPresentation {
  if (isQueuedStep(step)) {
    return {
      icon: "◌",
      label: "Queued",
      message: "Queued — GitHub has not created a log for this step yet.",
      kind: "queued",
    };
  }
  if (step.status === "in_progress") {
    return {
      icon: "◐",
      label: "In progress",
      message: "In progress — waiting for log output.",
      kind: "in-progress",
    };
  }
  switch (step.conclusion) {
    case "success":
      return { icon: "✅", label: "Succeeded", kind: "success" };
    case "failure":
    case "startup_failure":
      return { icon: "❌", label: "Failed", kind: "failure" };
    case "cancelled":
    case "timed_out":
      return { icon: "🛑", label: "Cancelled", kind: "cancelled" };
    case "skipped":
      return {
        icon: "⏭️",
        label: "Skipped",
        message: "Skipped — GitHub did not provide a log for this step.",
        kind: "skipped",
      };
    case "neutral":
      return { icon: "⚪", label: "Neutral", kind: "neutral" };
  }
  return {
    icon: "⊘",
    label: "Not run",
    message: "Not run — GitHub did not provide a log for this step.",
    kind: "not-run",
  };
}

type StepLogState =
  | { status: "loading" }
  | { status: "ready"; complete: boolean }
  | { status: "error"; message: string };

export interface StepLogViewProps {
  step: JobStep;
  index: number;
  isActiveLiveStep: boolean;
  following: boolean;
  onFollow: () => void;
  onStopFollowing: () => void;
}

export function StepLogView({
  step,
  index,
  isActiveLiveStep,
  following,
  onFollow,
  onStopFollowing,
}: StepLogViewProps) {
  const [state, setState] = useState<StepLogState>({ status: "loading" });
  const [collapsed, setCollapsed] = useState(() => isCollapsedByDefault(step));
  const [fetchingPrevious, setFetchingPrevious] = useState(false);
  const logContainer = useRef<HTMLDivElement>(null);
  const section = useRef<HTMLElement>(null);
  const lastScrollY = useRef(window.scrollY);
  const syncFollow = useRef<(() => void) | null>(null);
  const live = isLiveStep(step);

  useLayoutEffect(() => {
    const view = step.logView;
    const container = logContainer.current;
    if (!view || !container) return undefined;
    view.attach(container, (event) => {
      setFetchingPrevious(false);
      if (event.type === "error") {
        setState({ status: "error", message: event.message });
        return;
      }
      syncFollow.current?.();
      setState({
        status: "ready",
        complete: event.complete,
      });
    });
    return () => view.detach(container);
  }, [step.logView]);

  useEffect(() => {
    if (!collapsed) step.logView?.prioritize();
  }, [collapsed, step.logView]);

  // Auto-expand the active live step whenever following is active (including step handoffs).
  useEffect(() => {
    if (following && isActiveLiveStep && collapsed) {
      setCollapsed(false);
    }
  }, [collapsed, following, isActiveLiveStep]);

  // Track active live step: pin bottom edge synchronously before paint while following,
  // cancel immediately on any upward scroll, and re-engage when scrolling back to the bottom edge.
  useLayoutEffect(() => {
    const target = section.current;
    if (!isActiveLiveStep || !live || collapsed || !target) return undefined;

    lastScrollY.current = window.scrollY;

    const anchorY = (): number =>
      window.innerHeight - Math.round(window.innerHeight * FOLLOW_BOTTOM_MARGIN_RATIO);

    const targetScrollY = (): number =>
      Math.max(0, Math.round(target.getBoundingClientRect().bottom + window.scrollY - anchorY()));

    const scrollToBottom = (allowUpward: boolean): void => {
      if (!following) return;
      const nextY = targetScrollY();
      if (allowUpward || nextY > window.scrollY) {
        window.scrollTo({ top: nextY, behavior: "instant" });
        lastScrollY.current = window.scrollY;
      }
    };

    const followDown = (): void => scrollToBottom(false);
    const stopFollowing = (): void => {
      syncFollow.current = null;
      onStopFollowing();
    };

    syncFollow.current = following ? followDown : null;

    const handleWheel = (event: WheelEvent): void => {
      if (following && event.deltaY < 0) stopFollowing();
    };

    const handleKeydown = (event: KeyboardEvent): void => {
      if (
        following
        && (event.key === "ArrowUp"
          || event.key === "PageUp"
          || event.key === "Home"
          || (event.key === " " && event.shiftKey))
      ) {
        stopFollowing();
      }
    };

    const handleScroll = (): void => {
      const currentY = window.scrollY;
      const deltaY = currentY - lastScrollY.current;
      lastScrollY.current = currentY;
      if (deltaY === 0) return;

      if (following) {
        const maxScrollY = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
        // Ignore macOS bottom rubber-band overscroll returning to maxScrollY.
        if (deltaY < 0 && currentY < maxScrollY - 2) stopFollowing();
        return;
      }

      if (deltaY > 0 && targetScrollY() > 0) {
        const bottom = target.getBoundingClientRect().bottom;
        if (
          bottom >= anchorY() - FOLLOW_REENGAGE_ABOVE_ANCHOR_PX
          && bottom <= window.innerHeight + FOLLOW_REENGAGE_BELOW_VIEWPORT_PX
        ) {
          onFollow();
        }
      }
    };

    const observer = new ResizeObserver(followDown);
    if (following) {
      observer.observe(target);
      if (target.parentElement) observer.observe(target.parentElement);
      const bottom = target.getBoundingClientRect().bottom;
      if (bottom < 0 || bottom > window.innerHeight) scrollToBottom(true);
    }

    window.addEventListener("wheel", handleWheel, { passive: true });
    window.addEventListener("keydown", handleKeydown);
    window.addEventListener("scroll", handleScroll, { passive: true });
    window.addEventListener("resize", followDown);

    return () => {
      syncFollow.current = null;
      observer.disconnect();
      window.removeEventListener("wheel", handleWheel);
      window.removeEventListener("keydown", handleKeydown);
      window.removeEventListener("scroll", handleScroll);
      window.removeEventListener("resize", followDown);
    };
  }, [collapsed, following, isActiveLiveStep, live, onFollow, onStopFollowing]);

  const title = step.name || `Step ${step.number ?? index + 1}`;
  const duration = stepDuration(step);
  const presentation = stepPresentation(step);
  const skipped = presentation.kind === "skipped";
  const logless = step.logView ? null : presentation;

  const scrollToStep = (position: "start" | "end"): void => {
    onStopFollowing();
    section.current?.scrollIntoView({
      block: position,
      inline: "nearest",
      behavior: "instant" as ScrollBehavior,
    });
  };

  const handleScrollClick =
    (position: "start" | "end") =>
    (event: MouseEvent<HTMLAnchorElement>): void => {
      event.preventDefault();
      scrollToStep(position);
    };

  const fetchPrevious = (): void => {
    const view = step.logView;
    if (fetchingPrevious || state.status !== "ready" || state.complete || !view) return;
    onStopFollowing();
    setFetchingPrevious(true);
    view.fetchPrevious();
  };

  let content: ReactNode = null;
  if (!skipped) {
    if (logless) {
      if (!collapsed) {
        content = <div className="gha-log-status gha-muted">{logless.message}</div>;
      }
    } else {
      content = (
        <div hidden={collapsed}>
          <div className="gha-log-status gha-muted" hidden={state.status !== "loading"}>
            {step.logView ? "Loading log…" : "Preparing log…"}
          </div>
          <div className="gha-log-status gha-error" hidden={state.status !== "error"}>
            {state.status === "error" ? state.message : ""}
          </div>
          <div ref={logContainer} hidden={state.status !== "ready"} />
        </div>
      );
    }
  }

  return (
    <section
      ref={section}
      className={`gha-step gha-step--${presentation.kind}${logless ? " gha-step--no-log" : ""}`}
    >
      <div className="gha-step-title">
        {skipped ? (
          <div className="gha-step-static">
            <span className="gha-step-icon" role="img" aria-label={presentation.label}>
              {presentation.icon}
            </span>
            {title}
            {duration && <span className="gha-step-duration">{duration}</span>}
          </div>
        ) : (
          <button
            className="gha-step-toggle"
            type="button"
            aria-expanded={!collapsed}
            onClick={() => {
              if (!collapsed && following) onStopFollowing();
              setCollapsed((value) => !value);
            }}
          >
            <span className="gha-step-chevron" aria-hidden="true">
              {collapsed ? "▸" : "▾"}
            </span>
            <span className="gha-step-icon" role="img" aria-label={presentation.label}>
              {presentation.icon}
            </span>
            {title}
            {duration && <span className="gha-step-duration">{duration}</span>}
          </button>
        )}

        {!skipped && (
          <span className="gha-step-navigation">
            {state.status === "ready" && !state.complete && step.logView && (
              <button
                className="gha-step-navigation-link gha-step-navigation-button"
                type="button"
                disabled={fetchingPrevious}
                title="Fetch the previous 2 MiB of this log"
                onClick={fetchPrevious}
              >
                {fetchingPrevious ? "Loading…" : "↑ Prev"}
              </button>
            )}
            <a className="gha-step-navigation-link" href="#" onClick={handleScrollClick("start")}>
              ↑ Top
            </a>
            <a className="gha-step-navigation-link" href="#" onClick={handleScrollClick("end")}>
              ↓ End
            </a>
          </span>
        )}
      </div>
      {content}
    </section>
  );
}
