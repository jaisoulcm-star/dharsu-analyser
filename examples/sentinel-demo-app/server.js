const http = require("node:http");

const port = Number(process.env.PORT || 8080);
const faultMode = process.env.FAULT_MODE || "none";

// This is intentional test code. Build a v2 image with FAULT_MODE=crash to
// simulate a bad application deployment and exercise Sentinel's rollback path.
if (faultMode === "crash") {
  console.error("FATAL: intentional startup fault injected for Sentinel recovery test");
  process.exit(1);
}

const server = http.createServer((request, response) => {
  if (request.url === "/health") {
    const healthy = faultMode !== "unhealthy";
    response.writeHead(healthy ? 200 : 503, { "content-type": "application/json" });
    response.end(JSON.stringify({ status: healthy ? "ok" : "unhealthy", version: process.env.APP_VERSION || "v1", faultMode }));
    return;
  }
  if (request.url === "/error") {
    console.error("ERROR: intentional application request failure for Sentinel log test");
    response.writeHead(500, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "intentional test failure" }));
    return;
  }
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({ service: "sentinel-demo-app", version: process.env.APP_VERSION || "v1", faultMode }));
});

server.listen(port, "0.0.0.0", () => {
  console.log(`sentinel-demo-app ${process.env.APP_VERSION || "v1"} listening on ${port}; faultMode=${faultMode}`);
});
