import { Worker } from 'node:worker_threads';
import type { LintOptions, LintResult } from 'sql-migration-lock-lint-core';

export interface LintRequest {
  sql: string;
  options: Omit<LintOptions, 'history'>;
}

export type WorkerReply = { ready: true } | { id: number; result: LintResult } | { id: number; error: string };

interface Pending {
  resolve(result: LintResult): void;
  reject(error: Error): void;
}

/** A message that is safe to show to the client. */
export class LintFailure extends Error {}

/**
 * Runs the parsers in a worker thread. SQL from a model or a repository is
 * untrusted, and a pathological statement must neither block nor crash the
 * server: a job that exceeds the time or memory limit only costs its worker.
 */
export class EngineHost {
  private worker: Worker | undefined;
  private starting: Promise<Worker> | undefined;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly workerUrl: URL,
    private readonly timeoutMs = 10_000,
  ) {}

  async warmUp(): Promise<void> {
    await this.start();
  }

  lint(request: LintRequest): Promise<LintResult> {
    // One job at a time, so a timeout never kills an innocent neighbour.
    const job = this.queue.then(() => this.run(request));
    this.queue = job.catch(() => undefined);
    return job;
  }

  async close(): Promise<void> {
    await this.worker?.terminate();
  }

  private async run(request: LintRequest): Promise<LintResult> {
    const worker = await this.start();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.discard(worker);
        reject(new LintFailure(`The SQL could not be analyzed within ${this.timeoutMs / 1000} seconds. It was not checked.`));
      }, this.timeoutMs);
      this.pending.set(id, {
        resolve: (r) => {
          clearTimeout(timer);
          resolve(r);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      worker.postMessage({ id, ...request });
    });
  }

  private start(): Promise<Worker> {
    if (this.starting) return this.starting;
    this.starting = new Promise((resolve, reject) => {
      const worker = new Worker(this.workerUrl, {
        resourceLimits: { maxOldGenerationSizeMb: 512 },
        // The worker needs no environment, and must not be able to leak it.
        env: {},
      });
      this.worker = worker;
      worker.on('message', (reply: WorkerReply) => {
        if ('ready' in reply) return resolve(worker);
        const job = this.pending.get(reply.id);
        this.pending.delete(reply.id);
        if ('result' in reply) job?.resolve(reply.result);
        else job?.reject(new LintFailure(reply.error));
      });
      const died = (): void => {
        reject(new LintFailure('The analyzer could not start.'));
        if (this.worker !== worker) return;
        this.discard(worker);
        for (const job of this.pending.values()) {
          job.reject(new LintFailure('The analyzer ran out of resources on this SQL. It was not checked.'));
        }
        this.pending.clear();
      };
      worker.on('error', died);
      worker.on('exit', died);
    });
    // A failed start is retried by the next call.
    this.starting.catch(() => (this.starting = undefined));
    return this.starting;
  }

  private discard(worker: Worker): void {
    if (this.worker !== worker) return;
    this.worker = undefined;
    this.starting = undefined;
    void worker.terminate();
  }
}
