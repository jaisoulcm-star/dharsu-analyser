import { Queue, Worker } from "bullmq";
import type { Incident } from "./types.js";

/**
 * BullMQ is the durable hand-off point in production. The API deliberately has a
 * direct fallback so the hackathon demo remains runnable before Redis is started.
 */
export class WorkflowQueue {
  private readonly queue?: Queue<{ incident: Incident }>;
  private readonly worker?: Worker<{ incident: Incident }>;

  constructor(private readonly onFallback: (incident: Incident) => Promise<void>) {
    const redisUrl = process.env.REDIS_URL;
    if (redisUrl) {
      const parsed = new URL(redisUrl);
      const connection = { host: parsed.hostname, port: Number(parsed.port || 6379), maxRetriesPerRequest: null };
      this.queue = new Queue("sentinel-investigations", { connection });
      this.worker = new Worker(
        "sentinel-investigations",
        async (job) => this.onFallback(job.data.incident),
        { connection, concurrency: 2 }
      );
    }
  }

  async dispatch(incident: Incident): Promise<"queued" | "direct"> {
    if (this.queue) {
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
    await this.worker?.close();
    await this.queue?.close();
  }
}
