export type LoadPriority = "interactive" | "initial" | "background";

export interface ScheduledLogLoad {
  load: () => Promise<void>;
  priority: LoadPriority;
  countsTowardInitial: boolean;
  started: boolean;
}

/** Bounded queue shared by initial, background, and interactive log work. */
export class LogLoadPrioritizer {
  private readonly queues: Record<LoadPriority, ScheduledLogLoad[]> = {
    interactive: [],
    initial: [],
    background: [],
  };
  private active = 0;
  private pendingInitial = 0;
  private started = false;
  private initialCompletionNotified = false;

  constructor(
    private readonly signal: AbortSignal,
    private readonly onInitialLoadsComplete: () => void,
    private readonly concurrency = 2,
  ) {
    signal.addEventListener("abort", this.handleAbort, { once: true });
  }

  scheduleInitial(load: () => Promise<void>): ScheduledLogLoad {
    this.pendingInitial += 1;
    return this.schedule(load, "initial", true);
  }

  scheduleBackground(load: () => Promise<void>): ScheduledLogLoad {
    return this.schedule(load, "background", false);
  }

  start(): void {
    this.started = true;
    this.notifyInitialCompletion();
    this.drain();
  }

  promote(task: ScheduledLogLoad): void {
    if (!task.started && task.priority === "background") {
      this.remove(task);
      task.priority = "interactive";
      this.queues.interactive.push(task);
    }
    this.drain();
  }

  private readonly handleAbort = (): void => {
    for (const priority of Object.keys(this.queues) as LoadPriority[]) {
      this.queues[priority] = [];
    }
  };

  private schedule(
    load: () => Promise<void>,
    priority: LoadPriority,
    countsTowardInitial: boolean,
  ): ScheduledLogLoad {
    const task: ScheduledLogLoad = {
      load,
      priority,
      countsTowardInitial,
      started: false,
    };
    this.queues[priority].push(task);
    return task;
  }

  private next(): ScheduledLogLoad | undefined {
    return (
      this.queues.interactive.shift() ??
      this.queues.initial.shift() ??
      (this.pendingInitial === 0 ? this.queues.background.shift() : undefined)
    );
  }

  private drain(): void {
    if (!this.started) return;
    while (!this.signal.aborted && this.active < this.concurrency) {
      const task = this.next();
      if (!task) return;

      task.started = true;
      this.active += 1;
      void this.run(task);
    }
  }

  private async run(task: ScheduledLogLoad): Promise<void> {
    try {
      await task.load();
    } catch {
      // The view callback reports load errors to React.
    } finally {
      this.active -= 1;
      if (task.countsTowardInitial) this.pendingInitial -= 1;
      this.notifyInitialCompletion();
      this.drain();
    }
  }

  private remove(task: ScheduledLogLoad): void {
    const queue = this.queues[task.priority];
    const index = queue.indexOf(task);
    if (index >= 0) queue.splice(index, 1);
  }

  private notifyInitialCompletion(): void {
    if (
      this.signal.aborted ||
      !this.started ||
      this.pendingInitial !== 0 ||
      this.initialCompletionNotified
    ) {
      return;
    }
    this.initialCompletionNotified = true;
    this.onInitialLoadsComplete();
  }
}
