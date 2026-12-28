import type { KeyboardEvent } from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { isLiveStep, stepDuration, stepPresentation, type JobStep } from "./StepLogView";
import type { FullscreenLogView } from "./worker-client";

const FETCH_PREVIOUS_THRESHOLD_PX = 600;
const FOLLOW_BOTTOM_THRESHOLD_PX = 40;

type DialogLogState =
  | { status: "loading" }
  | { status: "ready"; complete: boolean }
  | { status: "error"; message: string };

export interface StepLogDialogProps {
  step: JobStep;
  index: number;
  timestampsShown: boolean;
  onToggleTimestamps: () => void;
  onClose: () => void;
}

export function StepLogDialog({
  step,
  index,
  timestampsShown,
  onToggleTimestamps,
  onClose,
}: StepLogDialogProps) {
  const live = isLiveStep(step);
  const [state, setState] = useState<DialogLogState>({ status: "loading" });
  const [fetchingPrevious, setFetchingPrevious] = useState(false);
  const [following, setFollowing] = useState(live);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const logSlotRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<FullscreenLogView | null>(null);
  const fetchingPreviousRef = useRef(false);
  const completeRef = useRef(false);
  const followingRef = useRef(following);
  const liveRef = useRef(live);
  const initializedRef = useRef(false);

  followingRef.current = following;
  liveRef.current = live;

  useEffect(() => {
    if (!live && following) setFollowing(false);
  }, [following, live]);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return undefined;
    const previousOverflow = document.documentElement.style.overflow;
    document.documentElement.style.overflow = "hidden";
    if (!dialog.open) dialog.showModal();
    scrollerRef.current?.focus({ preventScroll: true });
    return () => {
      document.documentElement.style.overflow = previousOverflow;
      if (dialog.open) dialog.close();
    };
  }, []);

  useEffect(() => {
    viewRef.current?.resize(true);
  }, [timestampsShown]);

  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    const logSlot = logSlotRef.current;
    const baseView = step.logView;
    if (!scroller || !logSlot || !baseView) return undefined;

    initializedRef.current = false;
    fetchingPreviousRef.current = false;
    completeRef.current = false;
    setFetchingPrevious(false);
    setState({ status: "loading" });

    const triggerFetchPrevious = (): void => {
      if (fetchingPreviousRef.current || completeRef.current) return;
      fetchingPreviousRef.current = true;
      setFetchingPrevious(true);
      view.fetchPrevious();
    };

    const view = baseView.createFullscreenView(scroller, (event) => {
      fetchingPreviousRef.current = false;
      setFetchingPrevious(false);
      if (event.type === "error") {
        setState({ status: "error", message: event.message });
        return;
      }
      completeRef.current = event.complete;
      setState({ status: "ready", complete: event.complete });

      if (!initializedRef.current) {
        initializedRef.current = true;
        if (followingRef.current) {
          scroller.scrollTop = scroller.scrollHeight;
        } else if (!event.complete) {
          // Prefetch one chunk immediately so scrolling upward starts seamlessly.
          triggerFetchPrevious();
        }
      } else if (followingRef.current) {
        scroller.scrollTop = scroller.scrollHeight;
      }
    });

    viewRef.current = view;
    logSlot.replaceChildren(view.element);
    void view.load();

    const handleScroll = (): void => {
      if (!completeRef.current && scroller.scrollTop < FETCH_PREVIOUS_THRESHOLD_PX) {
        triggerFetchPrevious();
      }
      if (liveRef.current) {
        const distanceFromBottom =
          scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
        if (followingRef.current && distanceFromBottom > FOLLOW_BOTTOM_THRESHOLD_PX) {
          setFollowing(false);
        } else if (!followingRef.current && distanceFromBottom <= FOLLOW_BOTTOM_THRESHOLD_PX) {
          setFollowing(true);
        }
      }
    };

    scroller.addEventListener("scroll", handleScroll, { passive: true });
    return () => {
      scroller.removeEventListener("scroll", handleScroll);
      viewRef.current = null;
      view.close();
    };
  }, [step.logView]);

  const title = step.name || `Step ${step.number ?? index + 1}`;
  const duration = stepDuration(step);
  const presentation = stepPresentation(step);

  const handleLoadEarlier = (): void => {
    if (fetchingPreviousRef.current || completeRef.current) return;
    fetchingPreviousRef.current = true;
    setFetchingPrevious(true);
    viewRef.current?.fetchPrevious();
  };

  const scrollToTop = (): void => {
    if (liveRef.current && followingRef.current) setFollowing(false);
    const scroller = scrollerRef.current;
    if (!scroller) return;
    scroller.scrollTop = 0;
    if (!completeRef.current) handleLoadEarlier();
  };

  const scrollToBottom = (): void => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    scroller.scrollTop = scroller.scrollHeight;
    if (liveRef.current && !followingRef.current) setFollowing(true);
  };

  const handleToggleFollow = (): void => {
    const next = !following;
    setFollowing(next);
    if (next && scrollerRef.current) {
      scrollerRef.current.scrollTop = scrollerRef.current.scrollHeight;
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDialogElement>): void => {
    if (event.altKey || event.shiftKey) return;
    if (
      (!event.ctrlKey && !event.metaKey && event.key === "Home")
      || (event.metaKey && !event.ctrlKey && event.key === "ArrowUp")
    ) {
      event.preventDefault();
      scrollToTop();
    } else if (
      (!event.ctrlKey && !event.metaKey && event.key === "End")
      || (event.metaKey && !event.ctrlKey && event.key === "ArrowDown")
    ) {
      event.preventDefault();
      scrollToBottom();
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="gha-dialog"
      aria-label={title}
      onClose={onClose}
      onKeyDown={handleKeyDown}
      onClick={(event) => {
        if (event.target === dialogRef.current) dialogRef.current?.close();
      }}
    >
      <div className="gha-dialog-shell">
        <div className={`gha-dialog-header gha-step--${presentation.kind}`}>
          <div className="gha-dialog-title">
            <span className="gha-step-icon" role="img" aria-label={presentation.label}>
              {presentation.icon}
            </span>
            <span className="gha-dialog-title-text">{title}</span>
            {duration && <span className="gha-step-duration">{duration}</span>}
          </div>
          <div className="gha-dialog-actions">
            <button
              className="gha-dialog-button"
              type="button"
              title="Scroll to top (Home)"
              onClick={scrollToTop}
            >
              ↑ Top
            </button>
            <button
              className="gha-dialog-button"
              type="button"
              title="Scroll to bottom (End)"
              onClick={scrollToBottom}
            >
              ↓ End
            </button>
            {live && (
              <button
                className={`gha-dialog-button${following ? " gha-dialog-button--primary" : ""}`}
                type="button"
                aria-pressed={following}
                onClick={handleToggleFollow}
              >
                {following ? "Following" : "Follow"}
              </button>
            )}
            <button
              className="gha-dialog-button"
              type="button"
              onClick={onToggleTimestamps}
            >
              {timestampsShown ? "Hide timestamps" : "Show timestamps"}
            </button>
            <button
              className="gha-dialog-button"
              type="button"
              aria-label="Close fullscreen log"
              title="Close (Esc)"
              onClick={() => dialogRef.current?.close()}
            >
              ✕
            </button>
          </div>
        </div>
        <div ref={scrollerRef} className="gha-dialog-body" tabIndex={-1}>
          {state.status === "ready" && !state.complete && (
            <div className="gha-dialog-top-status">
              {fetchingPrevious ? (
                <span className="gha-muted">Loading earlier logs…</span>
              ) : (
                <button
                  className="gha-dialog-load-earlier"
                  type="button"
                  onClick={handleLoadEarlier}
                >
                  Scroll up or click to load earlier logs
                </button>
              )}
            </div>
          )}
          <div className="gha-log-status gha-muted" hidden={state.status !== "loading"}>
            Loading log…
          </div>
          <div className="gha-log-status gha-error" hidden={state.status !== "error"}>
            {state.status === "error" ? state.message : ""}
          </div>
          <div ref={logSlotRef} hidden={state.status !== "ready"} />
        </div>
      </div>
    </dialog>
  );
}
