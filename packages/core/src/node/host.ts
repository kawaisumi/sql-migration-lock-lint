import { Worker } from 'node:worker_threads';
import type { LintOptions, LintResult } from '../types.js';
import type { SourceFile } from '../run.js';

export interface LintRequest {
  /** Checked in order. Earlier files tell the later ones what the schema looks like. */
  files: SourceFile[];
  options: Omit<LintOptions, 'history'>;
}

export type WorkerReply = { ready: true } | { id: number; done: number } | { id: number; results: LintResult[] } | { id: number; error: string };

interface Pending {
  progress(done: number): void;
  resolve(results: LintResult[]): void;
  reject(error: Error): void;
}

/** A message that is safe to show. It never quotes the SQL. */
export class LintFailure extends Error {
  /** Index of the file that could not be checked, when it is known. */
  fileIndex?: number;
}

export interface HostLimits {
  /** For one file. */
  fileMs: number;
  /** For all files of a request. */
  totalMs?: number;
  memoryMb: number;
}

/**
 * Runs the parsers in a worker thread. SQL from a model or a repository is
 * untrusted, and a pathological statement must neither block nor crash the
 * process: a job that exceeds the time or memory limit only costs its worker.
 */
export class EngineHost {
  private worker: Worker | undefined;
  private starting: Promise<Worker> | undefined;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly workerUrl: URL,
    private readonly limits: HostLimits = { fileMs: 10_000, totalMs: 60_000, memoryMb: 512 },
  ) {}

  async warmUp(): Promise<void> {
    await this.start();
  }

  lint(request: LintRequest): Promise<LintResult[]> {
    // One job at a time, so a timeout never kills an innocent neighbour.
    const job = this.queue.then(() => this.run(request));
    this.queue = job.catch(() => undefined);
    return job;
  }

  async close(): Promise<void> {
    await this.worker?.terminate();
  }

  private async run(request: LintRequest): Promise<LintResult[]> {
    const worker = await this.start();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const { fileMs, totalMs } = this.limits;
      let done = 0;
      const giveUp = (ms: number) => (): void => {
        stop();
        this.pending.delete(id);
        this.discard(worker);
        reject(failure(`The SQL could not be analyzed within ${ms / 1000} seconds. It was not checked.`));
      };
      const failure = (message: string): LintFailure => Object.assign(new LintFailure(message), { fileIndex: done });
      let fileTimer = setTimeout(giveUp(fileMs), fileMs);
      const totalTimer = totalMs === undefined ? undefined : setTimeout(giveUp(totalMs), totalMs);
      const stop = (): void => {
        clearTimeout(fileTimer);
        clearTimeout(totalTimer);
      };
      this.pending.set(id, {
        progress: (n) => {
          done = n;
          clearTimeout(fileTimer);
          fileTimer = setTimeout(giveUp(fileMs), fileMs);
        },
        resolve: (r) => {
          stop();
          resolve(r);
        },
        reject: (e) => {
          stop();
          reject(failure(e.message));
        },
      });
      worker.postMessage({ id, ...request });
    });
  }

  private start(): Promise<Worker> {
    if (this.starting) return this.starting;
    this.starting = new Promise((resolve, reject) => {
      const worker = new Worker(this.workerUrl, {
        resourceLimits: { maxOldGenerationSizeMb: this.limits.memoryMb },
        // The worker needs no environment, and must not be able to leak it.
        env: {},
      });
      this.worker = worker;
      worker.on('message', (reply: WorkerReply) => {
        if ('ready' in reply) return resolve(worker);
        const job = this.pending.get(reply.id);
        if ('done' in reply) return job?.progress(reply.done);
        this.pending.delete(reply.id);
        if ('results' in reply) job?.resolve(reply.results);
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
