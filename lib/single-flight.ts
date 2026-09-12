/**
 * One run at a time, and one more if anyone asked during it.
 *
 * For work that is slow, idempotent, and asked for from several directions at once — the shape of
 * reconciling a device's capability list, where every `addCapability` is an awaited round trip and
 * nothing a caller can see reflects the run until it finishes. Callers that arrive mid-run therefore
 * compute the same "nothing has been installed yet" answer the running pass is already acting on,
 * and each starts a duplicate of it.
 *
 * So an arriving caller JOINS the run in flight instead of starting another. What it does not do is
 * assume that run covers it: a pass reads its inputs when it starts, so a caller whose reason for
 * asking appeared afterwards would be answered by a decision taken before it existed. Hence the one
 * extra pass at the end — asked for at most once however many callers joined, because a second pass
 * over unchanged inputs is a no-op and the point is to bound the work, not to count it.
 *
 * The task is trusted to be idempotent; this decides only how often it runs. A rejection reaches
 * every caller joined to that run, and leaves nothing behind: the next call starts a fresh run.
 */
export class SingleFlight {
  private running?: Promise<void>;
  private again = false;

  constructor(private readonly task: () => Promise<void>) {}

  /** Whether a run is in flight — for a caller deciding if there is anything to ask for. */
  get busy(): boolean {
    return this.running !== undefined;
  }

  /** Run the task, or join the run already going and see it through to the end. */
  run(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      try {
        do {
          this.again = false;
          await this.task();
        } while (this.again);
      } finally {
        this.running = undefined;
        this.again = false;
      }
    })();
    return this.running;
  }
}
