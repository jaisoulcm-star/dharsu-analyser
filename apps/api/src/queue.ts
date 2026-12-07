import type { Queue, Worker } from "bullmq";
import type { Incident } from "./types.js";

/**
 * BullMQ is the durable hand-off point in production. The API deliberately has a
 * direct fallback so the hackathon demo remains runnable before Redis is started.
 */
export class WorkflowQueue {
  private readonly queue?: Queue<{ incident: Incident }>;
  private readonly worker?: Worker<{ incident: Incident }>;
  private initialization?: Promise<boolean>;
  private readonly redisUrl = process.env.REDIS_URL?.trim();

  constructor(private readonly onFallback: (incident: Incident) => Promise<void>) {}

  async dispatch(incident: Incident): Promise<"queued" | "direct"> {
    if (await this.ensureQueue() && this.queue) {
      try {
        await this.queue.add("investigate", { incident }, {
          jobId: `${incident.id}-${incident.status}-${incident.approval?.status ?? "init"}-${Date.now()}`,
          removeOnComplete: 100,
          removeOnFail: 500
        });
        return "queued";
      } catch {
        // A local demo should not fail just because Redis is not running yet.
      }
    }
    void this.onFallback(incident);
    return "direct";
  }

  async close(): Promise<void> {
    await this.initialization;
    await this.worker?.close();
    await this.queue?.close();
  }

  private async ensureQueue(): Promise<boolean> {
    if (this.queue) return true;
    if (!this.redisUrl) return false;
    const redisUrl = this.redisUrl;
    this.initialization ??= (async () => {
      try {
        const { Queue, Worker } = await import("bullmq");
        const parsed = new URL(redisUrl);
        const connection = { host: parsed.hostname, port: Number(parsed.port || 6379), maxRetriesPerRequest: null };
        const queue = new Queue<{ incident: Incident }>("sentinel-investigations", { connection });
        const worker = new Worker<{ incident: Incident }>(
          "sentinel-investigations",
          async (job) => this.onFallback(job.data.incident),
          { connection, concurrency: 2 }
        );
        Object.assign(this, { queue, worker });
        return true;
      } catch {
        return false;
      }
    })();
    return this.initialization;
  }
}
