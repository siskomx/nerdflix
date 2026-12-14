import { execFile } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";

/**
 * Derived files (trickplay sheets, offline-download transcodes) built lazily by ffmpeg the first time they are asked for and cached in `dir`.
 * One ffmpeg at a time (they read whole files); concurrent requests share the same job.
 */
export class FileBuilder<P> {
  private jobs = new Map<number, Promise<void>>();
  private failed = new Set<number>();
  private chain: Promise<void> = Promise.resolve();
  constructor(private dir: string, private ext: string, private args: (input: string, plan: P, out: string) => string[], private timeoutMs = 15 * 60_000, private ffmpeg = process.env.FFMPEG ?? "ffmpeg") { mkdirSync(dir, { recursive: true }); }

  file = (id: number) => join(this.dir, `${id}.${this.ext}`);
  ready = (id: number) => existsSync(this.file(id));

  status(id: number): "ready" | "pending" | "failed" {
    if (this.ready(id)) return "ready";
    return this.failed.has(id) ? "failed" : "pending";
  }

  /** Starts a build if needed. Returns "ready", "pending" or "failed" (reported once; the next call retries). */
  request(id: number, path: string, p: P): "ready" | "pending" | "failed" {
    const status = this.status(id);
    if (status === "ready") return status;
    if (status === "failed") {
      this.failed.delete(id);
      return status;
    }
    if (!this.jobs.has(id)) {
      const tmp = join(this.dir, `${id}.tmp.${this.ext}`);
      const job = this.chain.then(() => new Promise<void>((done) => {
        execFile(this.ffmpeg, this.args(path, p, tmp), { timeout: this.timeoutMs }, (err) => {
          if (!err && existsSync(tmp)) renameSync(tmp, this.file(id)); else { rmSync(tmp, { force: true }); this.failed.add(id); }
          this.jobs.delete(id);
          done();
        });
      }));
      this.chain = job;
      this.jobs.set(id, job);
    }
    return "pending";
  }
}
