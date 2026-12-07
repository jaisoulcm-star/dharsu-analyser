import { test, expect, type Page } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const screenshotsDir = path.resolve(__dirname, "../screenshots");
fs.mkdirSync(screenshotsDir, { recursive: true });

const liveUrl = process.env.SENTINEL_DASHBOARD_URL ?? "http://127.0.0.1:3000";

function attachErrorCollector(page: Page) {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));
  page.on("console", (msg) => {
    if (msg.type() === "error" && /hydration|uncaught/i.test(msg.text())) {
      pageErrors.push(msg.text());
    }
  });
  return pageErrors;
}

async function saveShot(page: Page, project: string, name: string) {
  await page.screenshot({ path: path.join(screenshotsDir, `${project}-${name}.png`), fullPage: false });
}

test.describe.serial("Live Kubernetes Dashboard Suite (TEST 01-12, 15-17, 20, 24-25 + Responsive)", () => {
  test("TEST 01 & 02: Application and dashboard overview load without errors", async ({ page }, testInfo) => {
    const errors = attachErrorCollector(page);
    const response = await page.goto(liveUrl, { waitUntil: "domcontentloaded" });
    expect(response?.status()).toBe(200);
    await expect(page.locator("h1")).toContainText("Autonomous Self-Healing Control Plane");
    await expect(page.locator(".live-pill")).toContainText("Control plane live", { timeout: 15_000 });
    await expect(page.locator(".stats-grid")).toContainText("INCIDENTS (ACTIVE / CRIT)");
    await expect(page.locator(".stats-grid")).toContainText("SERVICES HEALTHY");
    await expect(page.locator(".stats-grid")).toContainText("MTTR & AI STATUS");
    await expect(page.locator(".stats-grid")).toContainText("REQUESTS ANALYZED");
    await saveShot(page, testInfo.project.name, "01-overview");
    expect(errors).toEqual([]);
  });

  test("TEST 03: Navigation links switch across all 9 console views cleanly", async ({ page }) => {
    const errors = attachErrorCollector(page);
    await page.goto(liveUrl, { waitUntil: "domcontentloaded" });
    await expect(page.locator(".live-pill")).toContainText("Control plane live", { timeout: 15_000 });

    const navChecks: Array<[string, string | RegExp]> = [
      ["Incidents", "Incident History"],
      ["Failure Simulation", "Launch Controlled Failure"],
      ["Observability & Map", "Observability Stack Status"],
      ["Agents, Logs & Audit", "Multi-Agent Execution"],
      ["Performance Eval", /Registered Benchmark Cases|Latest Evaluation/],
      ["Reports", "Stored reports"],
      ["Runbooks", "12-Step E2E Demo"],
      ["Config & Security", "Active RBAC Session Role"],
      ["Command Center", "Autonomous Self-Healing Control Plane"]
    ];

    for (const [label, expectedText] of navChecks) {
      await page.locator("aside nav, .nav-bottom").getByRole("button", { name: new RegExp(label, "i") }).first().click();
      await expect(page.locator("section.canvas")).toContainText(expectedText, { timeout: 10_000 });
    }
    expect(errors).toEqual([]);
  });

  test("TEST 04, 05 & 06: Prometheus metrics, Kubernetes cluster, and service statuses render", async ({ page }, testInfo) => {
    await page.goto(`${liveUrl}/#observability`, { waitUntil: "domcontentloaded" });
    await expect(page.locator("section.canvas")).toContainText("Observability Stack Status", { timeout: 15_000 });
    await expect(page.locator("section.canvas")).toContainText("Prometheus: HEALTHY", { timeout: 15_000 });
    await expect(page.locator("section.canvas")).toContainText("Prometheus Live Cluster, Pod & Application Metrics", { timeout: 15_000 });
    await expect(page.locator("section.canvas")).toContainText("CLUSTER CPU", { timeout: 15_000 });
    await expect(page.locator("section.canvas")).toContainText("Live Kubernetes Cluster, Nodes & Workloads", { timeout: 15_000 });
    await expect(page.locator("section.canvas")).toContainText("docker-desktop", { timeout: 15_000 });
    await expect(page.locator("section.canvas")).toContainText("driver-service", { timeout: 15_000 });
    await expect(page.locator("section.canvas")).toContainText("Logs Explorer (Loki + Alloy)", { timeout: 15_000 });
    await expect(page.locator("section.canvas")).toContainText("Distributed Tracing (Tempo + OTel)", { timeout: 15_000 });
    await saveShot(page, testInfo.project.name, "02-observability");
  });

  test("TEST 07, 08, 09, 10, 11, 12, 15, 16, 17: Incidents, RCA, Agents, Recommendations, Verification & Audit", async ({ page }, testInfo) => {
    await page.goto(liveUrl, { waitUntil: "domcontentloaded" });
    await expect(page.locator(".live-pill")).toContainText("Control plane live", { timeout: 15_000 });

    // TEST 10 & 11 & 15 on Command Center + Agents view
    await expect(page.locator(".root-cause")).toContainText("ROOT CAUSE DIAGNOSIS");
    await expect(page.locator(".workflow")).toContainText("Execute stage");

    // TEST 07, 08, 12, 16 on Incidents
    await page.locator("aside nav").getByRole("button", { name: /Incidents/i }).click();
    await expect(page.locator(".list-panel")).toContainText("Incident History");
    const rows = page.locator(".incident-list-row");
    const rowCount = await rows.count();
    if (rowCount > 0) {
      await rows.first().click();
      await expect(page.locator(".detail-panel")).toBeVisible();
      await expect(page.locator(".detail-stats")).toContainText("Provenance");
    }
    await saveShot(page, testInfo.project.name, "03-incidents");

    // TEST 09 Service anomalies panel visible
    await page.locator("aside nav").getByRole("button", { name: /Observability/i }).click();
    await expect(page.locator("section.canvas")).toContainText("Live Service Metrics & Anomalies");

    // TEST 11 & 17 Agents & Audit trail
    await page.locator("aside nav").getByRole("button", { name: /Agents, Logs & Audit/i }).click();
    await expect(page.locator("section.canvas")).toContainText("Multi-Agent Execution");
    await expect(page.locator("section.canvas")).toContainText("Tamper-Evident Audit Trail");
    await expect(page.locator("section.canvas")).toContainText("SHA-256 VALID");
    await saveShot(page, testInfo.project.name, "04-agents-audit");
  });

  test("TEST 20 & 25: Browser refresh preserves state and zero secrets appear in DOM/storage", async ({ page }) => {
    await page.goto(liveUrl, { waitUntil: "domcontentloaded" });
    await expect(page.locator(".live-pill")).toContainText("Control plane live", { timeout: 15_000 });
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.locator(".live-pill")).toContainText("Control plane live", { timeout: 15_000 });

    const html = await page.content();
    expect(html).not.toMatch(/AIza[0-9A-Za-z_-]{20,}/);
    expect(html).not.toMatch(/sk-[0-9A-Za-z]{20,}/);
    const localStorageDump = await page.evaluate(() => JSON.stringify(window.localStorage));
    expect(localStorageDump).toBe("{}");
  });

  test("TEST 24: Failure simulation UI triggers simulated telemetry fault and resets cleanly", async ({ page }, testInfo) => {
    await page.goto(`${liveUrl}/#simulations`, { waitUntil: "domcontentloaded" });
    await expect(page.locator("section.canvas")).toContainText("Launch Controlled Failure", { timeout: 15_000 });
    await page.getByRole("button", { name: /6\. Increased API latency/i }).click();
    await expect(page.locator(".toast")).toContainText(/high_latency|Started simulation/i, { timeout: 10_000 });
    await expect(page.locator("section.canvas")).toContainText("driver-service", { timeout: 10_000 });
    await saveShot(page, testInfo.project.name, "05-simulation-active");
    await page.getByRole("button", { name: /Reset all simulations/i }).click();
    await expect(page.locator(".toast")).toContainText(/reset/i, { timeout: 10_000 });
  });

  test("Phase 5: Responsive viewports (Desktop, Laptop, Tablet, Mobile) have no overflow and mobile drawer works", async ({ page }, testInfo) => {
    const viewports: Array<{ name: string; width: number; height: number; mobile: boolean }> = [
      { name: "desktop", width: 1440, height: 900, mobile: false },
      { name: "laptop", width: 1024, height: 768, mobile: false },
      { name: "tablet", width: 768, height: 1024, mobile: false },
      { name: "mobile", width: 390, height: 844, mobile: true }
    ];

    for (const vp of viewports) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.goto(`${liveUrl}/#observability`, { waitUntil: "domcontentloaded" });
      await expect(page.locator("section.canvas")).toContainText("Observability Stack Status", { timeout: 15_000 });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow, `Viewport ${vp.name} (${vp.width}px) horizontal overflow`).toBeLessThanOrEqual(4);

      if (vp.mobile) {
        const menuBtn = page.getByRole("button", { name: "Toggle navigation menu" });
        await expect(menuBtn).toBeVisible();
        await menuBtn.click();
        await expect(page.locator("aside.sidebar")).toHaveClass(/open/);
        await page.waitForTimeout(260);
        await saveShot(page, testInfo.project.name, "06-mobile-drawer");
        await page.locator("aside.sidebar nav").getByRole("button", { name: /Incidents/i }).click();
        await expect(page.locator("section.canvas")).toContainText("Incident History");
      }
    }
  });

  test("TEST 26: AI Copilot Chat, Privacy Shield, Kill Switch, and Probe Registrar work cleanly", async ({ page }) => {
    const errors = attachErrorCollector(page);
    await page.goto(liveUrl, { waitUntil: "domcontentloaded" });
    await expect(page.locator(".live-pill")).toContainText("Control plane live", { timeout: 15_000 });

    // Kill switch toggle on topbar & restore cleanly
    const ksBtn = page.locator("header .kill-switch-btn");
    await ksBtn.click();
    await expect(ksBtn).toContainText("Kill Switch: ON", { timeout: 10_000 });
    await ksBtn.click();
    await expect(ksBtn).toContainText("Kill Switch: OFF", { timeout: 10_000 });

    // Privacy Shield in Agents & Audit view
    await page.locator("aside nav").getByRole("button", { name: /Agents, Logs & Audit/i }).click();
    await expect(page.locator("section.canvas")).toContainText("Privacy & Prompt-Injection Shield");
    await page.getByRole("button", { name: "Test Safety Shield" }).click();
    await expect(page.locator("section.canvas")).toContainText("[BLOCKED SUSPICIOUS LOG LINE", { timeout: 10_000 });

    // Runtime AI Switcher in Config & Security
    await page.locator("aside nav, .nav-bottom").getByRole("button", { name: /Config & Security/i }).first().click();
    await expect(page.locator("section.canvas")).toContainText("Connect Gemini / OpenAI / Groq Key");

    // Probe Registrar in Observability (and test Probe Now when active probe exists)
    await page.locator("aside nav").getByRole("button", { name: /Observability & Map/i }).click();
    await expect(page.locator("section.canvas")).toContainText("Active HTTP Endpoint Probes");
    const probeNowBtn = page.getByRole("button", { name: "Probe Now" }).first();
    if (await probeNowBtn.isVisible().catch(() => false)) {
      await probeNowBtn.click();
      await expect(page.locator(".toast")).toContainText(/Probed .*: HTTP \d+/, { timeout: 15_000 });
    }

    // AI Copilot Chat open + query + close
    await page.getByRole("button", { name: "Open Sentinel AI Copilot" }).click();
    await expect(page.getByRole("region", { name: "Sentinel AI Copilot" })).toBeVisible();
    await page.getByRole("button", { name: "Show sanitized logs" }).click();
    await expect(page.locator(".copilot-messages")).toContainText(/Latest sanitized logs|No recent logs/i, { timeout: 10_000 });
    await page.getByRole("button", { name: "Close Copilot" }).click();
    expect(errors).toEqual([]);
  });

  test("TEST 27: Render Deploy Hook panel validates safely without exposing query secrets", async ({ page }) => {
    const errors = attachErrorCollector(page);
    await page.goto(`${liveUrl}/#settings`, { waitUntil: "domcontentloaded" });
    await expect(page.locator("header .live-pill")).toContainText("Control plane live", { timeout: 15_000 });
    await expect(page.locator("section.canvas")).toContainText("Render Deploy Hook Integration & Testing", { timeout: 15_000 });

    // Never expose plaintext ?key=<secret> in page HTML
    const initialHtml = await page.locator("section.canvas").innerHTML();
    expect(initialHtml).not.toMatch(/\?key=(?!REDACTED)[A-Za-z0-9_-]{4,}/);

    const validateBtn = page.getByRole("button", { name: "Validate Hook (Dry Run)" });
    const isAlreadyConfigured = await validateBtn.isEnabled();
    if (isAlreadyConfigured) {
      await validateBtn.click();
      await expect(page.locator("section.canvas")).toContainText(/Dry-run validated|dry_run/i, { timeout: 10_000 });
    } else {
      await page.getByPlaceholder("https://api.render.com/deploy/srv-...?key=...").fill("https://api.render.com/deploy/srv-e2esynthetic99?key=e2eMockSecret00");
      await page.getByRole("button", { name: "Save Hook URL" }).click();
      await expect(page.locator("section.canvas")).toContainText("srv-e2esynthetic99", { timeout: 10_000 });
      await expect(page.locator("section.canvas")).toContainText("?key=REDACTED");
      await expect(page.locator("section.canvas")).not.toContainText("e2eMockSecret00");
      await validateBtn.click();
      await expect(page.locator("section.canvas")).toContainText(/Dry-run validated|dry_run/i, { timeout: 10_000 });
      await page.getByRole("button", { name: "Clear Runtime Hook" }).click();
      await expect(page.locator("section.canvas")).toContainText("NOT CONFIGURED", { timeout: 10_000 });
    }
    expect(errors).toEqual([]);
  });
});

test.describe.serial("Hardened Auth, RBAC, Approvals, Empty State & Error Handling (TEST 13, 14, 18, 19, 21, 22, 23)", () => {
  let analyzerProc: ChildProcess | undefined;
  let apiProc: ChildProcess | undefined;
  let webProc: ChildProcess | undefined;
  const authAnalyzerPort = 8199;
  const authApiPort = 4199;
  const authWebPort = 3199;
  const authWebUrl = `http://127.0.0.1:${authWebPort}`;

  test.beforeAll(async () => {
    const { hashPassword } = await import(path.join(repoRoot, "apps/api/dist/security.js"));
    const usersEnv = [
      `admin:${hashPassword("AdminSecret!99")}:admin`,
      `viewer:${hashPassword("ViewerSecret!11")}:viewer`
    ].join(",");

    analyzerProc = spawn(
      path.join(repoRoot, "apps/analyzer/.venv/bin/python"),
      ["-m", "uvicorn", "src.main:app", "--host", "127.0.0.1", "--port", String(authAnalyzerPort)],
      {
        cwd: path.join(repoRoot, "apps/analyzer"),
        env: {
          ...process.env,
          EXECUTION_MODE: "simulate",
          KUBECTL_ENABLED: "false",
          SENTINEL_API_URL: `http://127.0.0.1:${authApiPort}`,
          SENTINEL_API_KEY: "admin-key-999",
          SENTINEL_ANALYZER_API_KEY: "analyzer-key-999",
          SENTINEL_VERIFY_SETTLE_SECONDS: "0",
          OTEL_EXPORTER_OTLP_ENDPOINT: ""
        },
        stdio: "pipe"
      }
    );

    const apiScript = `
      import { buildApp } from ${JSON.stringify(path.join(repoRoot, "apps/api/dist/app.js"))};
      const app = await buildApp();
      await app.listen({ port: ${authApiPort}, host: "127.0.0.1" });
    `;
    apiProc = spawn(process.execPath, ["--input-type=module", "-e", apiScript], {
      cwd: repoRoot,
      env: {
        ...process.env,
        PERSISTENCE_ENABLED: "false",
        SENTINEL_K8S_POLL_DISABLED: "true",
        SENTINEL_AUTH_REQUIRED: "true",
        SENTINEL_API_KEYS: "admin-key-999:admin",
        SENTINEL_ANALYZER_API_KEY: "analyzer-key-999",
        SENTINEL_USERS: usersEnv,
        SENTINEL_SESSION_SECRET: "playwright-test-session-secret-32chars",
        ANALYZER_URL: `http://127.0.0.1:${authAnalyzerPort}`
      },
      stdio: "pipe"
    });

    webProc = spawn(
      path.join(repoRoot, "apps/dashboard/node_modules/.bin/next"),
      ["start", "-p", String(authWebPort), "-H", "127.0.0.1"],
      {
        cwd: path.join(repoRoot, "apps/dashboard"),
        env: {
          ...process.env,
          SENTINEL_API_INTERNAL_URL: `http://127.0.0.1:${authApiPort}`
        },
        stdio: "pipe"
      }
    );

    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline) {
      try {
        const [z, a, w] = await Promise.all([
          fetch(`http://127.0.0.1:${authAnalyzerPort}/health`),
          fetch(`http://127.0.0.1:${authApiPort}/health`),
          fetch(`${authWebUrl}/`)
        ]);
        if (z.ok && a.ok && w.ok) break;
      } catch {
        // wait
      }
      await new Promise((r) => setTimeout(r, 300));
    }
  });

  test.afterAll(async () => {
    webProc?.kill("SIGTERM");
    apiProc?.kill("SIGTERM");
    analyzerProc?.kill("SIGTERM");
  });

  test("TEST 22 & 23 & 13 & 14 & 21: Auth barrier, empty dataset, approval workflow, unauthorized rejection, and logout", async ({ page, request }, testInfo) => {
    // TEST 22: Protected routes reject unauthenticated access
    const unauthDash = await request.get(`${authWebUrl}/api/dashboard`);
    expect(unauthDash.status()).toBe(401);
    const unauthAudit = await request.get(`${authWebUrl}/api/audit`);
    expect(unauthAudit.status()).toBe(401);

    await page.goto(authWebUrl, { waitUntil: "domcontentloaded" });
    await expect(page.getByText("Sentinel Control Plane Sign In")).toBeVisible({ timeout: 10_000 });
    await saveShot(page, testInfo.project.name, "07-auth-login-gate");

    // TEST 23: Sign in as admin into empty dataset control plane
    await page.getByPlaceholder("Optional username").fill("admin");
    await page.getByPlaceholder("Password").fill("AdminSecret!99");
    await page.getByRole("button", { name: "Sign In to Control Plane" }).click();
    await expect(page.locator(".live-pill")).toContainText("Control plane live", { timeout: 10_000 });
    await expect(page.locator(".investigation-card")).toContainText("No active incidents");

    // Switch to approval_required & create an incident awaiting approval
    await page.locator("aside nav, .nav-bottom").getByRole("button", { name: /Config & Security/i }).first().click();
    await page.locator(".mode-switch").click();
    await expect(page.locator(".mode-state")).toContainText("approval_required");

    // Trigger approval-pending incident via Quick Failure Simulator so Analyzer has real telemetry evidence
    await page.locator("aside nav").getByRole("button", { name: /Command Center/i }).click();
    await page.getByRole("button", { name: "Inject Failure" }).click();
    await expect(page.locator(".investigation-card")).toContainText("driver-service", { timeout: 15_000 });
    await expect(page.locator(".approval-card")).toBeVisible({ timeout: 15_000 });

    // TEST 14: Unauthenticated and viewer recovery approvals must be rejected (401 / 403)
    const viewerCtx = await page.context().browser()!.newContext();
    const viewerLogin = await viewerCtx.request.post(`${authWebUrl}/api/auth/login`, {
      data: { username: "viewer", password: "ViewerSecret!11" }
    });
    expect(viewerLogin.status()).toBe(200);
    const viewerMut = await viewerCtx.request.patch(`${authWebUrl}/api/settings/remediation-mode`, {
      data: { remediationMode: "autonomous" }
    });
    expect(viewerMut.status()).toBe(403);
    const viewerApprove = await viewerCtx.request.post(`${authWebUrl}/api/incidents/INC-MISSING/approve`, { data: {} });
    expect(viewerApprove.status()).toBe(403);
    await viewerCtx.close();

    // TEST 13: Verify OPERATOR APPROVAL REQUIRED banner & click Approve safe action in browser
    await expect(page.locator(".approval-card")).toContainText("OPERATOR APPROVAL REQUIRED");
    await page.getByRole("button", { name: /Approve safe action/i }).click();
    await expect(page.locator(".toast")).toContainText(/Plan approved/i, { timeout: 10_000 });
    await expect(page.locator(".approval-card")).toBeHidden({ timeout: 10_000 });
    await page.getByRole("button", { name: "Reset All" }).click();

    // TEST 21: Sign Out revokes server session and renders login screen
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page.getByText("Sentinel Control Plane Sign In")).toBeVisible({ timeout: 10_000 });
    const afterLogoutDash = await page.request.get(`${authWebUrl}/api/dashboard`);
    expect(afterLogoutDash.status()).toBe(401);
  });

  test("TEST 18 & 19: Invalid API JSON and network outages render recovery error banner safely", async ({ page }, testInfo) => {
    await page.goto(authWebUrl, { waitUntil: "domcontentloaded" });
    await expect(page.getByText("Sentinel Control Plane Sign In")).toBeVisible({ timeout: 10_000 });
    await page.getByPlaceholder("Optional username").fill("admin");
    await page.getByPlaceholder("Password").fill("AdminSecret!99");
    await page.getByRole("button", { name: "Sign In to Control Plane" }).click();
    await expect(page.locator(".live-pill")).toContainText("Control plane live", { timeout: 10_000 });

    await page.route("**/api/dashboard", async (route) => {
      await route.fulfill({ status: 500, contentType: "application/json", body: "{invalid-json" });
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.locator("section.canvas")).toContainText("API Error:", { timeout: 10_000 });
    await saveShot(page, testInfo.project.name, "08-api-error-handled");

    await page.unroute("**/api/dashboard");
    await page.route("**/api/dashboard", async (route) => route.abort());
    await page.getByRole("button", { name: /Retry now/i }).click();
    await expect(page.locator(".live-pill")).toContainText("Offline", { timeout: 10_000 });
    await expect(page.locator("section.canvas")).toContainText("API Error:");
  });
});
