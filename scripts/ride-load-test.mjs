const baseUrl = process.env.RIDE_API_URL ?? "http://localhost:30081";
const concurrency = Number(process.env.CONCURRENCY ?? "20");
const durationSeconds = Number(process.env.DURATION_SECONDS ?? "45");
// Without pacing, each worker starts its next request immediately and can generate
// hundreds of requests per second.  That makes a local demo look like an API outage.
const requestIntervalMs = Math.max(0, Number(process.env.REQUEST_INTERVAL_MS ?? "250"));
const deadline = Date.now() + durationSeconds * 1_000;
let success = 0;
let failed = 0;
const durations = [];

async function rider(workerId) {
  while (Date.now() < deadline) {
    const started = performance.now();
    try {
      const response = await fetch(`${baseUrl}/rides/request?rider=${workerId}`, { signal: AbortSignal.timeout(4_000) });
      if (response.ok) success += 1;
      else failed += 1;
    } catch {
      failed += 1;
    }
    durations.push(performance.now() - started);
    if (requestIntervalMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, requestIntervalMs));
    }
  }
}

const report = setInterval(() => {
  const sorted = [...durations].sort((a, b) => a - b);
  const p95 = sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] : 0;
  console.log(`requests=${success + failed} success=${success} failed=${failed} p95=${Math.round(p95)}ms`);
}, 2_000);

console.log(`Generating ${concurrency} concurrent ride requests against ${baseUrl} for ${durationSeconds}s (${requestIntervalMs}ms pacing per worker)`);
await Promise.all(Array.from({ length: concurrency }, (_, index) => rider(index + 1)));
clearInterval(report);
console.log(JSON.stringify({ requests: success + failed, success, failed }));
