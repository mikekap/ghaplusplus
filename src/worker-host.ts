const WORKER_URL = new URL("dist/log-worker.js", location.href);
const workers = new Map<string, Worker>();

// Pre-warm one worker on iframe load so WASM compiles while the GitHub page HTML streams in.
let standbyWorker: Worker | null = new Worker(WORKER_URL, { type: "module" });

function acquireWorker(sourceId: string): Worker {
  const existing = workers.get(sourceId);
  if (existing) return existing;
  const worker = standbyWorker ?? new Worker(WORKER_URL, { type: "module" });
  standbyWorker = null;
  workers.set(sourceId, worker);
  return worker;
}

function handleMessage(event: MessageEvent<WorkerHostMessage>): void {
  if (event.source !== parent || event.origin !== "https://github.com") return;
  const data = event.data;
  if (!data || typeof data.sourceId !== "string") return;

  if (data.type === "dispose-source") {
    const worker = workers.get(data.sourceId);
    if (worker) {
      workers.delete(data.sourceId);
      worker.terminate();
    }
    return;
  }

  const worker = acquireWorker(data.sourceId);
  if (data.type === "initialize-source") {
    worker.postMessage({
      type: "initialize-source",
      step: data.step,
      stepsUrl: data.stepsUrl,
    } satisfies InitializeLogSourceMessage);
  } else if (data.type === "create-view") {
    worker.postMessage(
      {
        type: "create-view",
        wrapColumns: data.wrapColumns,
      } satisfies CreateLogViewMessage,
      [...event.ports],
    );
  } else if (data.type === "append-live") {
    worker.postMessage({
      type: "append-live",
      event: data.event,
    } satisfies AppendLiveLogMessage);
  }
}

window.addEventListener("message", handleMessage);
