const WORKER_URL = new URL("dist/log-worker.js", location.href);
const workers = new Map<string, Worker>();

// Keep one pre-warmed standby worker ready so WASM is already compiled for the next step or job.
let standbyWorker = new Worker(WORKER_URL, { type: "module" });

function acquireWorker(sourceId: string): Worker {
  const existing = workers.get(sourceId);
  if (existing) return existing;
  const worker = standbyWorker;
  standbyWorker = new Worker(WORKER_URL, { type: "module" });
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

  const { sourceId, ...message } = data;
  acquireWorker(sourceId).postMessage(message, [...event.ports]);
}

window.addEventListener("message", handleMessage);
