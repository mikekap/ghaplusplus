import type { ReactNode } from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { LogLoadPrioritizer } from "./prioritizer";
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
  actions: HTMLElement;
  host: HTMLElement;
  onInitialLogsReady: () => void;
}

export function JobLogApp({
  stepsUrl,
  actions,
  host,
  onInitialLogsReady,
}: JobLogAppProps) {
  const [state, setState] = useState<JobLogState>({ status: "loading" });
  const [initialLoadsComplete, setInitialLoadsComplete] = useState(false);
  const [timestampsShown, setTimestampsShown] = useState(false);
  const [followedStep, setFollowedStep] = useState<string | null>(null);
  const [pageLoadComplete, setPageLoadComplete] = useState(document.readyState === "complete");
  const scrollFloorRemoved = useRef(false);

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
    const prioritizer = new LogLoadPrioritizer(signal, () => {
      if (!signal.aborted) setInitialLoadsComplete(true);
    });
    const logViews = new Map<string, LogViewClient>();
    let refreshing = false;
    let refreshRequested = false;
    let loaded = false;

    async function loadSteps(): Promise<void> {
      const stepsRequest = await fetch(stepsUrl, {
        headers: { Accept: "application/json" },
        signal,
      });
      if (!stepsRequest.ok) throw new Error(`Steps request failed with HTTP ${stepsRequest.status}`);
      const rawSteps = (await stepsRequest.json()) as JobStep[];
      if (signal.aborted) return;
      const stepLogUrl = rawSteps.find((step) => step.log_url)?.log_url;
      let rawLogsUrl: string | null = null;
      if (stepLogUrl) {
        const url = new URL(stepLogUrl, location.origin);
        const rawLogsPath = url.pathname.replace(/\/logs\/\d+\/?$/, "/logs");
        if (rawLogsPath !== url.pathname) {
          url.pathname = rawLogsPath;
          url.search = "";
          url.hash = "";
          rawLogsUrl = url.href;
        }
      }
      const steps = rawSteps.map((step) => {
        const key = step.id ?? step.log_url ?? `step-${step.number}`;
        const existingView = logViews.get(key);
        if (existingView) return { ...step, logView: existingView };
        const live = isLiveStep(step);
        if ((!step.log_url && !(live && step.id)) || stepPresentation(step).kind === "skipped") {
          return step;
        }
        const source = new LogSourceClient(
          step,
          new URL(stepsUrl, location.origin).href,
          live,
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
        return { ...step, logView };
      });
      prioritizer.start();
      setState({ status: "ready", steps, rawLogsUrl });
      loaded = true;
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

    const handleStepsChanged = (event: MessageEvent<LiveBrokerEvent>): void => {
      if (event.source !== window || event.origin !== location.origin) return;
      if (event.data?.type !== "gha-plusplus-steps-changed") return;
      void refreshSteps();
    };
    window.addEventListener("message", handleStepsChanged, { signal });
    setState({ status: "loading" });
    void refreshSteps();
    return () => {
      controller.abort();
    };
  }, [host, stepsUrl]);

  let body: ReactNode;
  if (state.status === "loading") {
    body = <div className="gha-muted">Loading GitHub Actions log data…</div>;
  } else if (state.status === "error") {
    body = <div className="gha-error">{state.message}</div>;
  } else {
    body = (
      <>
        <div className="gha-muted">
          Loaded {state.steps.length} step{state.steps.length === 1 ? "" : "s"}.
        </div>
        <div className="gha-steps">
          {state.steps.map((step, index) => {
            const key = step.id ?? step.log_url ?? `step-${index}`;
            return (
              <StepLogView
                key={key}
                step={step}
                index={index}
                following={followedStep === key}
                onFollow={() => setFollowedStep(key)}
                onStopFollowing={() => setFollowedStep(null)}
              />
            );
          })}
        </div>
      </>
    );
  }

  const rawLogsUrl = state.status === "ready" ? state.rawLogsUrl : null;
  const actionsPortal = createPortal(
    <>
      <button
        className="Button Button--secondary Button--small"
        type="button"
        onClick={() => {
          const nextTimestampsShown = !timestampsShown;
          host.toggleAttribute("data-gha-show-timestamps", nextTimestampsShown);
          setTimestampsShown(nextTimestampsShown);
          LogViewClient.resize(host, true);
        }}
      >
        {timestampsShown ? "Hide timestamps" : "Show timestamps"}
      </button>
      <button
        className="Button Button--secondary Button--small"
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

  return (
    <>
      {actionsPortal}
      <div className="gha-root">
        <div className="gha-title">GHA++</div>
        {body}
      </div>
    </>
  );
}
