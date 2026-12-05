import "dotenv/config";
import { Server } from "socket.io";
import { buildApp } from "./app.js";
import { startTelemetry, stopTelemetry } from "./telemetry.js";

await startTelemetry();
let io: Server;
const app = await buildApp({ onIncidentUpdate: (incident) => io.emit("incident:update", incident) });
io = new Server(app.server, { cors: { origin: true } });
io.on("connection", (socket) => socket.emit("sentinel:connected", { at: new Date().toISOString() }));

const port = Number(process.env.PORT ?? 4000);
await app.listen({ port, host: "0.0.0.0" });
app.log.info(`Sentinel API listening on ${port}`);

const shutdown = async () => {
  await app.close();
  io.close();
  await stopTelemetry();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
