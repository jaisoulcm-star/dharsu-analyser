import type { Pool, PoolClient } from "pg";
import type { AuditEntry, Incident, PostIncidentReport, SentinelSettings } from "./types.js";

export type PersistedTelemetry = {
  service: string;
  namespace: string;
  at: number;
  latencyMs: number;
  success: boolean;
  status: number;
};

export type PersistenceSnapshot = {
  incidents: Incident[];
  reports: PostIncidentReport[];
  settings: SentinelSettings;
  telemetry: PersistedTelemetry[];
  auditLogs: AuditEntry[];
};

const defaultSettings = (): SentinelSettings => ({
  remediationMode: "autonomous",
  allowedActions: ["scale", "restart", "rollback"],
  allowedNamespaces: (process.env.SENTINEL_ALLOWED_NAMESPACES ?? "demo").split(",").map((value) => value.trim()).filter(Boolean),
  verificationRequired: true,
  escalationOnFailure: true,
  updatedAt: new Date().toISOString()
});

/**
 * Durable local history. Postgres is intentionally optional: the dashboard
 * continues to work in memory when a developer has not started infra yet.
 */
export class PostgresPersistence {
  private pool?: Pool;
  private writes = Promise.resolve();
  private closed = false;
  private readonly lastTelemetryPersistedAt = new Map<string, number>();
  private readonly telemetryPersistIntervalMs = Math.max(0, Number(process.env.TELEMETRY_PERSIST_INTERVAL_MS ?? 250));

  async start(): Promise<boolean> {
    if (process.env.PERSISTENCE_ENABLED === "false") return false;
    const configuredDb = Boolean(process.env.DATABASE_URL || process.env.POSTGRES_HOST);
    if (!configuredDb && process.env.PERSISTENCE_ENABLED !== "true") return false;
    const connectionString = process.env.DATABASE_URL ?? this.connectionStringFromParts() ?? "postgresql://sentinel:sentinel@localhost:5432/sentinel";
    const maxAttempts = Math.max(1, Number(process.env.SENTINEL_PG_CONNECT_RETRIES ?? (configuredDb ? 12 : 1)));
    const { Pool } = await import("pg");
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const candidate = new Pool({ connectionString, max: 3, connectionTimeoutMillis: 1200 });
      try {
        await candidate.query("select 1");
        this.pool = candidate;
        await this.schema();
        return true;
      } catch (error) {
        await candidate.end().catch(() => undefined);
        if (attempt === maxAttempts) {
          console.warn("Postgres persistence unavailable; using in-memory fallback", error instanceof Error ? error.message : error);
          return false;
        }
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
    }
    return false;
  }

  async load(historyWindowMs: number): Promise<PersistenceSnapshot> {
    if (!this.pool) return { incidents: [], reports: [], settings: defaultSettings(), telemetry: [], auditLogs: [] };
    const [incidents, reports, settings, telemetry, auditRows] = await Promise.all([
      this.pool.query<{ payload: Incident }>("select payload from sentinel_incidents order by created_at desc"),
      this.pool.query<{ payload: PostIncidentReport }>("select payload from sentinel_reports order by created_at desc"),
      this.pool.query<{ payload: SentinelSettings }>("select payload from sentinel_settings where id = 1"),
      this.pool.query<{ service: string; namespace: string; at: string; latency_ms: number; success: boolean; status: number }>(
        "select service, namespace, occurred_at as at, latency_ms, success, status from sentinel_telemetry_samples where occurred_at >= now() - ($1 * interval '1 millisecond') order by occurred_at asc",
        [historyWindowMs]
      ),
      this.pool.query<{ payload: AuditEntry }>("select payload from sentinel_audit_logs order by seq desc limit 200")
    ]);
    return {
      incidents: incidents.rows.map((row) => row.payload),
      reports: reports.rows.map((row) => row.payload),
      settings: settings.rows[0]?.payload ?? defaultSettings(),
      telemetry: telemetry.rows.map((row) => ({ service: row.service, namespace: row.namespace, at: new Date(row.at).getTime(), latencyMs: Number(row.latency_ms), success: row.success, status: row.status })),
      auditLogs: auditRows.rows.map((row) => row.payload)
    };
  }

  saveIncident(incident: Incident): void {
    this.enqueue(async (client) => {
      await client.query(
        "insert into sentinel_incidents (incident_id, created_at, updated_at, status, payload) values ($1, $2, $3, $4, $5::jsonb) on conflict (incident_id) do update set updated_at = excluded.updated_at, status = excluded.status, payload = excluded.payload",
        [incident.id, incident.createdAt, incident.updatedAt, incident.status, JSON.stringify(incident)]
      );
      await client.query("delete from sentinel_incident_events where incident_id = $1", [incident.id]);
      for (const event of incident.timeline) {
        await client.query(
          "insert into sentinel_incident_events (incident_id, occurred_at, stage, state, message) values ($1, $2, $3, $4, $5)",
          [incident.id, event.at, event.stage, event.state, event.message]
        );
      }
    });
  }

  saveReport(report: PostIncidentReport): void {
    this.enqueue((client) => client.query(
      "insert into sentinel_reports (report_id, incident_id, created_at, outcome, payload) values ($1, $2, $3, $4, $5::jsonb) on conflict (incident_id) do update set created_at = excluded.created_at, outcome = excluded.outcome, payload = excluded.payload",
      [report.id, report.incidentId, report.createdAt, report.outcome, JSON.stringify(report)]
    ));
  }

  saveSettings(settings: SentinelSettings): void {
    this.enqueue((client) => client.query(
      "insert into sentinel_settings (id, updated_at, payload) values (1, $1, $2::jsonb) on conflict (id) do update set updated_at = excluded.updated_at, payload = excluded.payload",
      [settings.updatedAt, JSON.stringify(settings)]
    ));
  }

  saveTelemetry(sample: PersistedTelemetry): void {
    // The in-memory store receives every request for accurate SLO detection.
    // Postgres backs historical charts, where retaining each 250ms sample is
    // sufficient and prevents a load test from starving API health probes with
    // a large serialized write queue. Failed requests are always retained.
    const key = `${sample.namespace}/${sample.service}`;
    const previous = this.lastTelemetryPersistedAt.get(key) ?? 0;
    if (sample.success && sample.at - previous < this.telemetryPersistIntervalMs) return;
    this.lastTelemetryPersistedAt.set(key, sample.at);
    this.enqueue((client) => client.query(
      "insert into sentinel_telemetry_samples (service, namespace, occurred_at, latency_ms, success, status) values ($1, $2, $3, $4, $5, $6)",
      [sample.service, sample.namespace, new Date(sample.at), sample.latencyMs, sample.success, sample.status]
    ));
  }

  saveAuditEntry(entry: AuditEntry): void {
    this.enqueue((client) => client.query(
      "insert into sentinel_audit_logs (audit_id, occurred_at, actor, action, outcome, payload) values ($1, $2, $3, $4, $5, $6::jsonb) on conflict (audit_id) do nothing",
      [entry.id, entry.timestamp, entry.actor, entry.action, entry.outcome, JSON.stringify(entry)]
    ));
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.writes.catch(() => undefined);
    await this.pool?.end();
  }

  private enqueue(task: (client: PoolClient) => Promise<unknown>): void {
    if (!this.pool || this.closed) return;
    this.writes = this.writes
      .catch(() => undefined)
      .then(async () => {
        if (this.closed || !this.pool) return;
        const client = await this.pool!.connect();
        try {
          await task(client);
        } finally {
          client.release();
        }
      })
      .catch((error: unknown) => console.warn("Postgres persistence write failed", error));
  }

  private async schema(): Promise<void> {
    if (!this.pool) return;
    await this.pool.query(`
      create table if not exists sentinel_incidents (
        incident_id text primary key,
        created_at timestamptz not null,
        updated_at timestamptz not null,
        status text not null,
        payload jsonb not null
      );
      create table if not exists sentinel_incident_events (
        id bigserial primary key,
        incident_id text not null references sentinel_incidents(incident_id) on delete cascade,
        occurred_at timestamptz not null,
        stage text not null,
        state text not null,
        message text not null
      );
      create table if not exists sentinel_reports (
        report_id text primary key,
        incident_id text not null unique references sentinel_incidents(incident_id) on delete cascade,
        created_at timestamptz not null,
        outcome text not null,
        payload jsonb not null
      );
      create table if not exists sentinel_settings (
        id smallint primary key check (id = 1),
        updated_at timestamptz not null,
        payload jsonb not null
      );
      create table if not exists sentinel_telemetry_samples (
        id bigserial primary key,
        service text not null,
        namespace text not null default 'demo',
        occurred_at timestamptz not null,
        latency_ms double precision not null,
        success boolean not null,
        status integer not null
      );
      alter table sentinel_telemetry_samples add column if not exists namespace text not null default 'demo';
      create index if not exists sentinel_telemetry_samples_occurred_at_idx on sentinel_telemetry_samples (occurred_at);
      create table if not exists sentinel_audit_logs (
        seq bigserial primary key,
        audit_id text not null unique,
        occurred_at timestamptz not null,
        actor text not null,
        action text not null,
        outcome text not null,
        payload jsonb not null
      );
    `);
  }

  private connectionStringFromParts(): string | undefined {
    const host = process.env.POSTGRES_HOST;
    if (!host) return undefined;
    const user = encodeURIComponent(process.env.POSTGRES_USER ?? "sentinel");
    const password = encodeURIComponent(process.env.POSTGRES_PASSWORD ?? "");
    const database = encodeURIComponent(process.env.POSTGRES_DATABASE ?? "sentinel");
    const port = process.env.POSTGRES_PORT ?? "5432";
    return `postgresql://${user}:${password}@${host}:${port}/${database}`;
  }
}
