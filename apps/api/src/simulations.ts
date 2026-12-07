import { randomUUID } from "node:crypto";
import type { Severity, SimulationScenario, SimulationState } from "./types.js";

export interface SimulationProfile {
  scenario: SimulationScenario;
  label: string;
  severity: Severity;
  description: string;
  latencyMs: number;
  success: boolean;
  status: number;
  cpuPercent: number;
  memoryPercent: number;
  dbErrorRate: number;
  rps: number;
  logMessage: string;
  emitHeartbeat: boolean;
  latencyIncreasePerSampleMs?: number;
  sampleIntervalMs?: number;
}

export const SIMULATION_PROFILES: Record<SimulationScenario, SimulationProfile> = {
  app_crash: {
    scenario: "app_crash",
    label: "Application crash",
    severity: "critical",
    description: "Unhandled exception causing process crash and 503 responses",
    latencyMs: 2800,
    success: false,
    status: 503,
    cpuPercent: 32,
    memoryPercent: 64,
    dbErrorRate: 0,
    rps: 18,
    logMessage: "FATAL: unhandled rejection in application worker — CrashLoopBackOff restarting",
    emitHeartbeat: false
  },
  container_crash: {
    scenario: "container_crash",
    label: "Container crash",
    severity: "critical",
    description: "Container runtime exit code 1 / CrashLoopBackOff on startup",
    latencyMs: 2650,
    success: false,
    status: 503,
    cpuPercent: 28,
    memoryPercent: 58,
    dbErrorRate: 0,
    rps: 16,
    logMessage: "FATAL: intentional startup fault / container exited with code 1 (CrashLoopBackOff)",
    emitHeartbeat: false
  },
  k8s_pod_failure: {
    scenario: "k8s_pod_failure",
    label: "Kubernetes pod failure",
    severity: "critical",
    description: "Pod eviction / readiness failure leaving zero available replicas",
    latencyMs: 3100,
    success: false,
    status: 503,
    cpuPercent: 20,
    memoryPercent: 45,
    dbErrorRate: 0,
    rps: 14,
    logMessage: "WARN kubelet: Readiness probe failed; 0/2 Kubernetes pods available",
    emitHeartbeat: false
  },
  high_cpu: {
    scenario: "high_cpu",
    label: "High CPU utilization",
    severity: "high",
    description: "Sustained CPU saturation (95%) throttling request processing",
    latencyMs: 2850,
    success: false,
    status: 504,
    cpuPercent: 95.5,
    memoryPercent: 52,
    dbErrorRate: 0,
    rps: 64,
    logMessage: "WARN runtime: CPU utilization at 95.5%; event-loop lag exceeded 2400ms",
    emitHeartbeat: true
  },
  high_memory: {
    scenario: "high_memory",
    label: "High memory utilization",
    severity: "high",
    description: "Memory leak pushing RSS to 93% with OOMKilled risk",
    latencyMs: 2150,
    success: false,
    status: 500,
    cpuPercent: 58,
    memoryPercent: 93.4,
    dbErrorRate: 0,
    rps: 30,
    logMessage: "ERROR gc: memory usage 93.4% approaching cgroup limit (OOMKilled risk)",
    emitHeartbeat: true
  },
  high_latency: {
    scenario: "high_latency",
    label: "Increased API latency",
    severity: "high",
    description: "Downstream dependency delay elevating p95 latency above 3200ms",
    latencyMs: 3350,
    success: true,
    status: 200,
    cpuPercent: 48,
    memoryPercent: 49,
    dbErrorRate: 0,
    rps: 34,
    logMessage: "WARN http: upstream dependency response took 3350ms (p95 SLO breached)",
    emitHeartbeat: true
  },
  latency_ramp: {
    scenario: "latency_ramp",
    label: "ML prediction: rising latency",
    severity: "medium",
    description: "Gradually rising API latency forecast before it reaches the SLO limit",
    latencyMs: 1500,
    success: true,
    status: 200,
    cpuPercent: 42,
    memoryPercent: 48,
    dbErrorRate: 0,
    rps: 28,
    logMessage: "INFO http: API latency rising gradually; requests remain successful",
    emitHeartbeat: true,
    latencyIncreasePerSampleMs: 50,
    sampleIntervalMs: 10_000
  },
  http_5xx: {
    scenario: "http_5xx",
    label: "High HTTP 5xx error rate",
    severity: "critical",
    description: "Burst of 500/502 gateway errors breaching 5% error SLO",
    latencyMs: 1450,
    success: false,
    status: 502,
    cpuPercent: 44,
    memoryPercent: 46,
    dbErrorRate: 0,
    rps: 40,
    logMessage: "ERROR gateway: upstream returned HTTP 502 Bad Gateway",
    emitHeartbeat: true
  },
  db_connection_failure: {
    scenario: "db_connection_failure",
    label: "Database connection failure",
    severity: "critical",
    description: "Postgres connection pool exhaustion and ECONNREFUSED errors",
    latencyMs: 2400,
    success: false,
    status: 503,
    cpuPercent: 34,
    memoryPercent: 48,
    dbErrorRate: 48.0,
    rps: 24,
    logMessage: "ERROR pg-pool: ECONNREFUSED postgres-db:5432 — too many clients already",
    emitHeartbeat: true
  },
  heartbeat_loss: {
    scenario: "heartbeat_loss",
    label: "Service heartbeat loss",
    severity: "critical",
    description: "Service stops reporting periodic health heartbeats",
    latencyMs: 0,
    success: false,
    status: 503,
    cpuPercent: 0,
    memoryPercent: 0,
    dbErrorRate: 0,
    rps: 0,
    logMessage: "ERROR watchdog: service stopped sending periodic heartbeats",
    emitHeartbeat: false
  },
  traffic_overload: {
    scenario: "traffic_overload",
    label: "Traffic overload",
    severity: "critical",
    description: "Sudden 10x RPS surge saturating CPU and request queues",
    latencyMs: 3150,
    success: false,
    status: 503,
    cpuPercent: 92.0,
    memoryPercent: 78.0,
    dbErrorRate: 6.0,
    rps: 480,
    logMessage: "WARN ingress: traffic overload 480 req/s; worker pool saturated",
    emitHeartbeat: true
  }
};

export interface SimulationEmitterCallbacks {
  onEmitSample: (sample: {
    service: string;
    namespace: string;
    latencyMs: number;
    success: boolean;
    status: number;
    kind: "request" | "heartbeat";
    cpuPercent: number;
    memoryPercent: number;
    dbErrorRate: number;
    rps: number;
    logLine: string;
  }) => Promise<void> | void;
  onMarkHeartbeatStale: (service: string, namespace: string) => void;
  onResetWindow?: (service: string) => void;
}

export class SimulationManager {
  private readonly active = new Map<string, SimulationState>();
  private readonly timers = new Map<string, NodeJS.Timeout>();

  constructor(private readonly callbacks: SimulationEmitterCallbacks) {}

  list(): SimulationState[] {
    return [...this.active.values()];
  }

  isActive(service: string): SimulationState | undefined {
    const state = this.active.get(service);
    return state?.active ? state : undefined;
  }

  async start(input: { scenario: SimulationScenario; service: string; namespace: string }): Promise<SimulationState> {
    this.stop(input.service);
    const profile = SIMULATION_PROFILES[input.scenario];
    const state: SimulationState = {
      id: `SIM-${randomUUID().slice(0, 8).toUpperCase()}`,
      scenario: input.scenario,
      service: input.service,
      namespace: input.namespace,
      startedAt: new Date().toISOString(),
      active: true,
      severity: profile.severity,
      description: profile.description,
      samplesEmitted: 0
    };
    this.active.set(input.service, state);

    if (input.scenario === "heartbeat_loss") {
      // Seed baseline first if unseen, then mark stale so heartbeat monitor catches it immediately
      this.callbacks.onMarkHeartbeatStale(input.service, input.namespace);
      state.samplesEmitted = 1;
      return state;
    }

    // Emit an initial realistic burst (14 samples) so rolling SLO / anomaly detection evaluates immediately
    for (let i = 0; i < 14; i += 1) {
      const jitter = Math.round((Math.random() - 0.5) * 220);
      await this.callbacks.onEmitSample({
        service: input.service,
        namespace: input.namespace,
        latencyMs: Math.max(20, profile.latencyMs + (profile.latencyIncreasePerSampleMs ?? 0) * i + jitter),
        success: profile.success,
        status: profile.status,
        kind: "request",
        cpuPercent: profile.cpuPercent,
        memoryPercent: profile.memoryPercent,
        dbErrorRate: profile.dbErrorRate,
        rps: profile.rps,
        logLine: profile.logMessage
      });
      state.samplesEmitted += 1;
    }

    const interval = setInterval(() => {
      if (!state.active) return;
      const jitter = Math.round((Math.random() - 0.5) * 220);
      const sampleIndex = state.samplesEmitted;
      void this.callbacks.onEmitSample({
        service: input.service,
        namespace: input.namespace,
        latencyMs: Math.max(20, profile.latencyMs + (profile.latencyIncreasePerSampleMs ?? 0) * sampleIndex + jitter),
        success: profile.success,
        status: profile.status,
        kind: profile.emitHeartbeat ? "request" : "request",
        cpuPercent: profile.cpuPercent,
        memoryPercent: profile.memoryPercent,
        dbErrorRate: profile.dbErrorRate,
        rps: profile.rps,
        logLine: profile.logMessage
      });
      state.samplesEmitted += 1;
    }, profile.sampleIntervalMs ?? 2_000);
    interval.unref();
    this.timers.set(input.service, interval);
    return state;
  }

  stop(service: string): boolean {
    const timer = this.timers.get(service);
    if (timer) {
      clearInterval(timer);
      this.timers.delete(service);
    }
    const current = this.active.get(service);
    if (!current) return false;
    current.active = false;
    this.active.delete(service);
    return true;
  }

  async heal(service: string): Promise<boolean> {
    const current = this.active.get(service);
    const namespace = current?.namespace ?? "demo";
    const existed = this.stop(service);
    this.callbacks.onResetWindow?.(service);
    // Emit fresh healthy post-recovery telemetry samples so verification checks observe real recovery
    for (let i = 0; i < 14; i += 1) {
      await this.callbacks.onEmitSample({
        service,
        namespace,
        latencyMs: 95 + Math.round(Math.random() * 45),
        success: true,
        status: 200,
        kind: "request",
        cpuPercent: 21.5,
        memoryPercent: 38.0,
        dbErrorRate: 0,
        rps: 28,
        logLine: `INFO recovery: ${service} serving healthy HTTP 200 responses after bounded remediation`
      });
    }
    return existed;
  }

  stopAll(): void {
    for (const service of [...this.active.keys()]) {
      this.stop(service);
    }
  }
}

