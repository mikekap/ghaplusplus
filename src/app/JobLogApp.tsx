import type { ReactNode } from "react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { LiveLogStream } from "./alive-client";
import { LogLoadPrioritizer } from "./prioritizer";
import { SidebarLinks } from "./SidebarLinks";
import { StepLogDialog } from "./StepLogDialog";
import {
  isCollapsedByDefault,
  isLiveStep,
  StepLogView,
  stepPresentation,
  type JobStep,
} from "./StepLogView";
import { LogSourceClient, LogViewClient } from "./worker-client";

type JobLogState =
  | { status: "loading" }
  | { status: "ready"; steps: JobStep[]; rawLogsUrl: string | null }
  | { status: "error"; message: string };

export interface JobLogAppProps {
  stepsUrl: string;
  initialSteps: GitHubJobStep[];
  liveStream: LiveLogStream | null;
  actions: HTMLElement;
  sidebar: HTMLElement;
  host: HTMLElement;
  onInitialLogsReady: () => void;
}

function stepKey(step: JobStep, index: number): string {
  return step.id ?? step.log_url ?? `step-${step.number ?? index}`;
}

export function JobLogApp({
  stepsUrl,
  initialSteps,
  liveStream,
  actions,
  sidebar,
  host,
  onInitialLogsReady,
}: JobLogAppProps) {
  const [state, setState] = useState<JobLogState>({ status: "loading" });
  const [initialLoadsComplete, setInitialLoadsComplete] = useState(false);
  const [timestampsShown, setTimestampsShown] = useState(false);
  const [following, setFollowing] = useState(() => liveStream !== null);
  const [fullscreenStepKey, setFullscreenStepKey] = useState<string | null>(null);
  const [pageLoadComplete, setPageLoadComplete] = useState(document.readyState === "complete");
  const scrollFloorRemoved = useRef(false);

  const handleFollow = useCallback(() => setFollowing(true), []);
  const handleStopFollowing = useCallback(() => setFollowing(false), []);
  const handleToggleTimestamps = useCallback(() => {
    setTimestampsShown((shown) => {
      const next = !shown;
      host.toggleAttribute("data-gha-show-timestamps", next);
      LogViewClient.resize(host, true);
      return next;
    });
  }, [host]);
  const handleCloseFullscreen = useCallback(() => setFullscreenStepKey(null), []);

  const activeLiveStepKey =
    state.status === "ready"
      ? (() => {
          const inProgressIndex = state.steps.findIndex((step) => step.status === "in_progress");
          if (inProgressIndex >= 0) return stepKey(state.steps[inProgressIndex], inProgressIndex);
          const liveIndex = state.steps.findIndex((step) => isLiveStep(step));
          return liveIndex >= 0 ? stepKey(state.steps[liveIndex], liveIndex) : null;
        })()
      : null;

  const isJobLive =
    liveStream !== null
    && (state.status !== "ready" || activeLiveStepKey !== null || state.steps.length === 0);

  useEffect(() => {
    if (!isJobLive && following) setFollowing(false);
  }, [following, isJobLive]);

  useEffect(() => {
    if (pageLoadComplete) return undefined;
    if (document.readyState === "complete") {
      setTimeout(() => setPageLoadComplete(true), 0);
      return () => undefined;
    }
    const handleLoad = (): void => setPageLoadComplete(true);
    window.addEventListener("load", handleLoad, { once: true });
    return () => window.removeEventListener("load", handleLoad);
  }, [pageLoadComplete]);

  useLayoutEffect(() => {
    const ready =
      state.status === "error" || (state.status === "ready" && initialLoadsComplete);
    if (!pageLoadComplete || !ready || scrollFloorRemoved.current) return undefined;
    const frame = window.requestAnimationFrame(() => {
      if (scrollFloorRemoved.current) return;
      scrollFloorRemoved.current = true;
      onInitialLogsReady();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [initialLoadsComplete, onInitialLogsReady, pageLoadComplete, state]);

  useEffect(() => {
    if (state.status !== "ready") return;
    try {
      setTimeout(() => {
        document
          .querySelector("*[data-active]")
          ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
      }, 1000);
    } catch {
      console.warn("GHA++ failed to scroll active step into view");
    }
  }, [state.status]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setInitialLoadsComplete(false);
    setFollowing(liveStream !== null);
    const prioritizer = new LogLoadPrioritizer(signal, () => {
      if (!signal.aborted) setInitialLoadsComplete(true);
    });
    const logViews = new Map<string, LogViewClient>();
    let refreshing = false;
    let refreshRequested = false;
    let loaded = false;

    function applySteps(rawSteps: JobStep[]): void {
      if (signal.aborted) return;
      const stepLogUrl = rawSteps.find((step) => step.log_url)?.log_url;
      let rawLogsUrl: string | null = null;
      if (stepLogUrl) {
        const url = new URL(stepLogUrl, location.origin);
        const rawLogsPath = url.pathname.replace(/\/logs\/\d+\/?$/, "/logs");
        if (url.origin === location.origin && rawLogsPath !== url.pathname) {
          url.pathname = rawLogsPath;
          url.search = "";
          url.hash = "";
          rawLogsUrl = url.href;
        }
      }
      const ensureLogView = (step: JobStep): LogViewClient | undefined => {
        const key = step.id ?? step.log_url ?? `step-${step.number}`;
        const existingView = logViews.get(key);
        if (existingView) return existingView;
        const live = isLiveStep(step);
        if ((!step.log_url && !(live && step.id)) || stepPresentation(step).kind === "skipped") {
          return undefined;
        }
        const source = new LogSourceClient(
          step,
          new URL(stepsUrl, location.origin).href,
          live ? liveStream : null,
          signal,
        );
        const logView = new LogViewClient(
          source,
          prioritizer,
          !isCollapsedByDefault(step),
          signal,
          host,
        );
        logViews.set(key, logView);
        return logView;
      };
      // Initialize expanded steps first so they claim the pre-warmed standby worker.
      rawSteps.forEach((step) => {
        if (!isCollapsedByDefault(step)) ensureLogView(step);
      });
      const steps = rawSteps.map((step) => {
        const logView = ensureLogView(step);
        return logView ? { ...step, logView } : step;
      });
      prioritizer.start();
      setState({ status: "ready", steps, rawLogsUrl });
      loaded = true;
    }

    async function loadSteps(): Promise<void> {
      const stepsRequest = await fetch(stepsUrl, {
        headers: { Accept: "application/json" },
        signal,
      });
      if (!stepsRequest.ok) throw new Error(`Steps request failed with HTTP ${stepsRequest.status}`);
      const rawSteps = (await stepsRequest.json()) as JobStep[];
      applySteps(rawSteps);
    }

    async function refreshSteps(): Promise<void> {
      refreshRequested = true;
      if (refreshing) return;
      refreshing = true;
      try {
        do {
          refreshRequested = false;
          await loadSteps();
        } while (refreshRequested && !signal.aborted);
      } catch (error) {
        if (signal.aborted) return;
        console.error("GHA++ step metadata refresh failed");
        if (!loaded) {
          setState({
            status: "error",
            message: error instanceof Error ? error.message : String(error),
          });
        }
      } finally {
        refreshing = false;
      }
    }

    liveStream?.subscribeStepsChanged(() => {
      void refreshSteps();
    }, signal);

    if (initialSteps.length > 0) {
      applySteps(initialSteps);
      if (liveStream !== null) void refreshSteps();
    } else {
      setState({ status: "loading" });
      void refreshSteps();
    }
    return () => {
      controller.abort();
    };
  }, [host, initialSteps, liveStream, stepsUrl]);

  let body: ReactNode = null;
  if (state.status === "loading") {
    body = <div className="gha-muted">Loading GitHub Actions log data…</div>;
  } else if (state.status === "error") {
    body = <div className="gha-error">{state.message}</div>;
  } else {
    body = (
      <div className="gha-steps">
        {state.steps.map((step, index) => {
          const key = stepKey(step, index);
          return (
            <StepLogView
              key={key}
              step={step}
              index={index}
              isActiveLiveStep={key === activeLiveStepKey}
              following={following && key === activeLiveStepKey}
              onFollow={handleFollow}
              onStopFollowing={handleStopFollowing}
              onOpenFullscreen={() => setFullscreenStepKey(key)}
            />
          );
        })}
      </div>
    );
  }

  const rawLogsUrl = state.status === "ready" ? state.rawLogsUrl : null;
  const actionsPortal = createPortal(
    <>
      {isJobLive && (
        <button
          className={`Button Button--medium ${following ? "Button--primary" : "Button--secondary"}`}
          type="button"
          aria-pressed={following}
          title={following ? "Stop following live output" : "Jump to and follow live output"}
          onClick={() => setFollowing((value) => !value)}
        >
          {following ? "Following" : "Follow"}
        </button>
      )}
      <button
        className="Button Button--secondary Button--medium"
        type="button"
        onClick={handleToggleTimestamps}
      >
        {timestampsShown ? "Hide timestamps" : "Show timestamps"}
      </button>
      <button
        className="Button Button--secondary Button--medium"
        type="button"
        disabled={!rawLogsUrl}
        onClick={() => {
          if (rawLogsUrl) window.open(rawLogsUrl, "_blank", "noopener,noreferrer");
        }}
      >
        View raw logs
      </button>
    </>,
    actions,
  );

  const fullscreenStepEntry =
    state.status === "ready" && fullscreenStepKey !== null
      ? (() => {
          const index = state.steps.findIndex((step, i) => stepKey(step, i) === fullscreenStepKey);
          return index >= 0 && state.steps[index].logView
            ? { step: state.steps[index], index }
            : null;
        })()
      : null;

  return (
    <>
      {actionsPortal}
      <SidebarLinks container={sidebar} />
      <div className="gha-root">{body}</div>
      {fullscreenStepEntry && (
        <StepLogDialog
          step={fullscreenStepEntry.step}
          index={fullscreenStepEntry.index}
          timestampsShown={timestampsShown}
          onToggleTimestamps={handleToggleTimestamps}
          onClose={handleCloseFullscreen}
        />
      )}
    </>
  );
}
