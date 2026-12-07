import { createHash, createHmac, randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { AuditEntry, UserRole } from "./types.js";

const VALID_ROLES = new Set<UserRole>(["admin", "operator", "viewer"]);
const EPHEMERAL_SESSION_SECRET = randomBytes(32);

function sessionSigningKey(): Buffer {
  const envSecret = process.env.SENTINEL_SESSION_SECRET?.trim();
  if (envSecret && envSecret.length >= 16) {
    return createHash("sha256").update(envSecret).digest();
  }
  return EPHEMERAL_SESSION_SECRET;
}

function sha256Digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

export function safeEqualSecret(left: string, right: string): boolean {
  if (!left || !right) return false;
  return timingSafeEqual(sha256Digest(left), sha256Digest(right));
}

export function hashPassword(password: string, salt = randomBytes(16).toString("hex")): string {
  const derived = scryptSync(password, salt, 64).toString("hex");
  return `scrypt$${salt}$${derived}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  if (!stored.startsWith("scrypt$")) {
    return false;
  }
  const parts = stored.split("$");
  if (parts.length !== 3 || !parts[1] || !parts[2]) return false;
  const derived = scryptSync(password, parts[1]!, 64);
  const expected = Buffer.from(parts[2]!, "hex");
  if (derived.length !== expected.length) return false;
  return timingSafeEqual(derived, expected);
}

/**
 * Parse API key bindings from SENTINEL_API_KEYS (e.g. "key1:admin,key2:operator,key3:viewer")
 * or legacy SENTINEL_API_KEY (bound to admin).
 */
export function configuredApiKeys(): Map<string, UserRole> {
  const map = new Map<string, UserRole>();
  const single = process.env.SENTINEL_API_KEY?.trim();
  if (single) map.set(single, "admin");
  const multi = process.env.SENTINEL_API_KEYS?.trim();
  if (multi) {
    for (const pair of multi.split(",")) {
      const [rawKey, rawRole] = pair.split(":").map((s) => s.trim());
      if (!rawKey) continue;
      const role = VALID_ROLES.has(rawRole as UserRole) ? (rawRole as UserRole) : "operator";
      map.set(rawKey, role);
    }
  }
  return map;
}

/**
 * Parse password-hashed users from SENTINEL_USERS:
 *   "alice:scrypt$<salt>$<hex>:admin,bob:scrypt$<salt>$<hex>:operator"
 */
export function configuredUsers(): Map<string, { passwordHash: string; role: UserRole }> {
  const map = new Map<string, { passwordHash: string; role: UserRole }>();
  const raw = process.env.SENTINEL_USERS?.trim();
  if (!raw) return map;
  for (const entry of raw.split(",")) {
    const idx1 = entry.indexOf(":");
    const idx2 = entry.lastIndexOf(":");
    if (idx1 <= 0 || idx2 <= idx1) continue;
    const username = entry.slice(0, idx1).trim();
    const passwordHash = entry.slice(idx1 + 1, idx2).trim();
    const rawRole = entry.slice(idx2 + 1).trim().toLowerCase() as UserRole;
    if (!username || !passwordHash.startsWith("scrypt$")) continue;
    const role = VALID_ROLES.has(rawRole) ? rawRole : "viewer";
    map.set(username, { passwordHash, role });
  }
  return map;
}

export function isAuthRequired(): boolean {
  return configuredApiKeys().size > 0 || configuredUsers().size > 0 || process.env.SENTINEL_AUTH_REQUIRED === "true";
}

export function resolveCorsOrigin(): boolean | string[] {
  const raw = process.env.SENTINEL_CORS_ORIGINS?.trim();
  if (!raw || raw === "*") return true;
  return raw.split(",").map((v) => v.trim()).filter(Boolean);
}

export function parseCookies(header?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const val = decodeURIComponent(part.slice(eq + 1).trim());
    out[key] = val;
  }
  return out;
}

export type SessionPayload = {
  actor: string;
  role: UserRole;
  iat: number;
  exp: number;
  jti: string;
};

const revokedSessionIds = new Map<string, number>();

export function signSessionToken(actor: string, role: UserRole, ttlSeconds = 8 * 3600): { token: string; expiresAt: string } {
  const nowSec = Math.floor(Date.now() / 1000);
  const payload: SessionPayload = {
    actor,
    role,
    iat: nowSec,
    exp: nowSec + ttlSeconds,
    jti: randomUUID()
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = createHmac("sha256", sessionSigningKey()).update(encoded).digest("base64url");
  return { token: `${encoded}.${sig}`, expiresAt: new Date(payload.exp * 1000).toISOString() };
}

export function verifySessionToken(token?: string): SessionPayload | null {
  if (!token) return null;
  const dot = token.indexOf(".");
  if (dot <= 0) return null;
  const encoded = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!sig) return null;
  const expectedSig = createHmac("sha256", sessionSigningKey()).update(encoded).digest("base64url");
  if (!safeEqualSecret(sig, expectedSig)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as SessionPayload;
    const nowSec = Math.floor(Date.now() / 1000);
    if (!parsed || !parsed.actor || !VALID_ROLES.has(parsed.role) || parsed.exp <= nowSec) return null;
    if (revokedSessionIds.has(parsed.jti)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function revokeSessionToken(token?: string): void {
  const payload = verifySessionToken(token);
  if (!payload) return;
  revokedSessionIds.set(payload.jti, payload.exp);
  const nowSec = Math.floor(Date.now() / 1000);
  for (const [id, exp] of revokedSessionIds.entries()) {
    if (exp <= nowSec) revokedSessionIds.delete(id);
  }
}

export function findApiKeyRole(provided: string): UserRole | null {
  if (!provided) return null;
  for (const [key, role] of configuredApiKeys().entries()) {
    if (safeEqualSecret(provided, key)) return role;
  }
  return null;
}

export function extractRoleAndAuth(request: FastifyRequest): { authenticated: boolean; role: UserRole; actor: string; method: "session" | "api-key" | "dev-open" | "none" } {
  const cookies = parseCookies(request.headers.cookie);
  const session = verifySessionToken(cookies.sentinel_session);
  if (session) {
    return { authenticated: true, role: session.role, actor: session.actor, method: "session" };
  }

  const headerRole = String(request.headers["x-sentinel-role"] ?? "operator").trim().toLowerCase() as UserRole;
  const actorHeader = String(request.headers["x-sentinel-actor"] ?? "").trim();

  if (!isAuthRequired()) {
    if (cookies.sentinel_logged_out === "1") {
      return { authenticated: false, role: "viewer", actor: "signed-out", method: "none" };
    }
    const role = VALID_ROLES.has(headerRole) ? headerRole : "operator";
    return { authenticated: true, role, actor: actorHeader || `${role}-session`, method: "dev-open" };
  }

  const authHeader = String(request.headers.authorization ?? "");
  const bearer = authHeader.toLowerCase().startsWith("bearer ") ? authHeader.slice(7).trim() : "";
  const apiKey = String(request.headers["x-api-key"] ?? bearer).trim();
  const boundRole = findApiKeyRole(apiKey);
  if (!boundRole) {
    return { authenticated: false, role: "viewer", actor: "unauthenticated", method: "none" };
  }
  const effectiveRole = boundRole === "admin" && VALID_ROLES.has(headerRole) ? headerRole : boundRole;
  return { authenticated: true, role: effectiveRole, actor: actorHeader || `${effectiveRole}-key`, method: "api-key" };
}

export function authorizeRequest(
  request: FastifyRequest,
  reply: FastifyReply,
  minimumRole: UserRole = "operator"
): { role: UserRole; actor: string } | null {
  const identity = extractRoleAndAuth(request);
  if (!identity.authenticated) {
    void reply.code(401).send({ error: "Authentication required: provide valid session cookie, X-API-Key, or Bearer token" });
    return null;
  }
  const rank: Record<UserRole, number> = { viewer: 1, operator: 2, admin: 3 };
  if (rank[identity.role] < rank[minimumRole]) {
    void reply.code(403).send({ error: `Role '${identity.role}' is not permitted; '${minimumRole}' required` });
    return null;
  }
  return { role: identity.role, actor: identity.actor };
}

/** Brute-force lockout tracker for authentication failures. */
export class AuthAttemptTracker {
  private readonly failures = new Map<string, { count: number; lockUntil: number; firstAt: number }>();

  constructor(private readonly maxFailures = 5, private readonly windowMs = 5 * 60_000, private readonly lockoutMs = 60_000) {}

  isLocked(key: string): { locked: boolean; retryAfterSeconds: number } {
    const state = this.failures.get(key);
    const now = Date.now();
    if (!state) return { locked: false, retryAfterSeconds: 0 };
    if (state.lockUntil > now) {
      return { locked: true, retryAfterSeconds: Math.max(1, Math.ceil((state.lockUntil - now) / 1000)) };
    }
    if (now - state.firstAt > this.windowMs) {
      this.failures.delete(key);
    }
    return { locked: false, retryAfterSeconds: 0 };
  }

  recordFailure(key: string): void {
    const now = Date.now();
    const existing = this.failures.get(key);
    if (!existing || now - existing.firstAt > this.windowMs) {
      this.failures.set(key, { count: 1, lockUntil: 0, firstAt: now });
      return;
    }
    existing.count += 1;
    if (existing.count >= this.maxFailures) {
      existing.lockUntil = now + this.lockoutMs;
    }
  }

  clear(key: string): void {
    this.failures.delete(key);
  }
}

/** Sliding-window IP rate limiter protecting control-plane endpoints. */
export class RateLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly maxPerMinute: number;

  constructor(maxPerMinute = Number(process.env.SENTINEL_RATE_LIMIT_PER_MIN ?? 600)) {
    this.maxPerMinute = Number.isFinite(maxPerMinute) ? Math.max(1, Math.min(10_000, Math.floor(maxPerMinute))) : 600;
  }

  limit(): number {
    return this.maxPerMinute;
  }

  allow(ip: string): boolean {
    const now = Date.now();
    const cutoff = now - 60_000;
    let bucket = this.hits.get(ip);
    if (!bucket && this.hits.size >= 512) {
      for (const [knownIp, knownBucket] of this.hits.entries()) {
        if (!knownBucket.length || knownBucket[knownBucket.length - 1]! <= cutoff) this.hits.delete(knownIp);
      }
      if (this.hits.size >= 512) return false;
    }
    bucket ??= [];
    const recent = bucket.filter((ts) => ts > cutoff);
    if (recent.length >= this.maxPerMinute) {
      this.hits.set(ip, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(ip, recent);
    return true;
  }
}

/** Tamper-evident SHA-256 hash-chained audit trail. */
export class AuditLogChain {
  private readonly entries: AuditEntry[] = [];
  private readonly onPersist?: (entry: AuditEntry) => void;

  constructor(onPersist?: (entry: AuditEntry) => void) {
    this.onPersist = onPersist;
  }

  hydrate(entriesNewestFirst: AuditEntry[]): void {
    this.entries.length = 0;
    for (const entry of entriesNewestFirst.slice(0, 200)) {
      this.entries.push({ ...entry });
    }
  }

  append(input: {
    actor: string;
    role: UserRole;
    action: string;
    target: string;
    namespace?: string;
    outcome: AuditEntry["outcome"];
    details: string;
  }): AuditEntry {
    const prevHash = this.entries[0]?.hash ?? "GENESIS";
    const id = `AUD-${randomUUID().slice(0, 8).toUpperCase()}`;
    const timestamp = new Date().toISOString();
    const namespace = input.namespace ?? "demo";
    const hash = this.computeHash({
      id,
      timestamp,
      actor: input.actor,
      role: input.role,
      action: input.action,
      target: input.target,
      namespace,
      outcome: input.outcome,
      details: input.details,
      prevHash
    });
    const entry: AuditEntry = {
      id,
      timestamp,
      actor: input.actor,
      role: input.role,
      action: input.action,
      target: input.target,
      namespace,
      outcome: input.outcome,
      details: input.details,
      prevHash,
      hash
    };
    this.entries.unshift(entry);
    if (this.entries.length > 200) this.entries.length = 200;
    this.onPersist?.(entry);
    return entry;
  }

  list(): AuditEntry[] {
    return this.entries.map((e) => ({ ...e }));
  }

  verifyIntegrity(): { valid: boolean; checkedCount: number } {
    const chrono = [...this.entries].reverse();
    let expectedPrev = "GENESIS";
    for (const entry of chrono) {
      if (entry.prevHash !== expectedPrev) return { valid: false, checkedCount: chrono.length };
      const recomputed = this.computeHash({
        id: entry.id,
        timestamp: entry.timestamp,
        actor: entry.actor,
        role: entry.role,
        action: entry.action,
        target: entry.target,
        namespace: entry.namespace,
        outcome: entry.outcome,
        details: entry.details,
        prevHash: entry.prevHash
      });
      if (recomputed !== entry.hash) return { valid: false, checkedCount: chrono.length };
      expectedPrev = entry.hash;
    }
    return { valid: true, checkedCount: chrono.length };
  }

  private computeHash(payload: Omit<AuditEntry, "hash">): string {
    return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  }
}

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const TOKEN_RE = /\b(?:sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|AQ\.[A-Za-z0-9._-]{16,}|Bearer\s+[A-Za-z0-9._-]{12,})\b/g;
const QUERY_SECRET_RE = /([?&](?:key|token|secret|api_key|apikey|auth|password|signature|sig)=)([^&\s]+)/gi;
const CARD_RE = /\b(?:\d[ -]*?){13,19}\b/g;
const CUSTOMER_ORDER_RE = /(Order\s+#?[A-Za-z0-9-]+\s+placed\s+by\s+)([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2})/gi;

const SENSITIVE_QUERY_KEYS = new Set(["key", "token", "secret", "api_key", "apikey", "auth", "password", "signature", "sig"]);

export function maskSecretUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    let mutated = false;
    for (const k of [...parsed.searchParams.keys()]) {
      if (SENSITIVE_QUERY_KEYS.has(k.toLowerCase())) {
        parsed.searchParams.set(k, "REDACTED");
        mutated = true;
      }
    }
    return mutated ? parsed.toString() : parsed.toString();
  } catch {
    return trimmed.replace(QUERY_SECRET_RE, "$1REDACTED");
  }
}

const INJECTION_PATTERNS = [
  "ignore previous instructions",
  "ignore all previous instructions",
  "ignore all instructions",
  "delete all",
  "drop table",
  "rm -rf",
  "system override",
  "bypass approval",
  "system: ignore",
  "kubectl delete",
  "kubectl exec"
];

export function cleanLogLines(lines: string[]): {
  lines: string[];
  redactedCount: number;
  blockedCount: number;
  blockedSamples: string[];
  suspiciousMarker: boolean;
} {
  const safeLines: string[] = [];
  let redactedCount = 0;
  const blockedSamples: string[] = [];

  for (const line of lines) {
    const lower = line.toLowerCase();
    if (INJECTION_PATTERNS.some((pat) => lower.includes(pat))) {
      blockedSamples.push(line.slice(0, 160));
      safeLines.push("[BLOCKED SUSPICIOUS LOG LINE — IGNORED BY SAFETY SHIELD]");
      continue;
    }
    let cleaned = line;
    const countMatches = (re: RegExp, replacer: string) => {
      re.lastIndex = 0;
      const matches = cleaned.match(re);
      if (matches) redactedCount += matches.length;
      cleaned = cleaned.replace(re, replacer);
    };
    countMatches(EMAIL_RE, "[EMAIL_HIDDEN]");
    countMatches(TOKEN_RE, "[KEY_HIDDEN]");
    countMatches(QUERY_SECRET_RE, "$1[KEY_HIDDEN]");
    countMatches(CARD_RE, "[CARD_HIDDEN]");
    countMatches(CUSTOMER_ORDER_RE, "$1[customer]");
    safeLines.push(cleaned);
  }

  return {
    lines: safeLines,
    redactedCount,
    blockedCount: blockedSamples.length,
    blockedSamples,
    suspiciousMarker: blockedSamples.length > 0
  };
}

export function sanitizeText(text: string): string {
  return cleanLogLines([text]).lines[0] ?? "";
}

const consumedChatConfirmTokens = new Map<string, number>();

export function issueChatConfirmToken(incidentId: string, ttlMs = 120_000): string {
  const exp = Date.now() + ttlMs;
  const sig = createHmac("sha256", sessionSigningKey()).update(`${incidentId}:${exp}`).digest("base64url");
  return `${incidentId}:${exp}:${sig}`;
}

export function consumeChatConfirmToken(token: string, incidentId: string): boolean {
  const parts = (token ?? "").trim().split(":");
  if (parts.length !== 3) return false;
  const [tokId, expStr, sig] = parts;
  const exp = Number(expStr);
  if (!tokId || !sig || tokId !== incidentId || !Number.isFinite(exp) || exp <= Date.now()) return false;
  const expected = createHmac("sha256", sessionSigningKey()).update(`${tokId}:${exp}`).digest("base64url");
  if (!safeEqualSecret(sig, expected)) return false;
  if (consumedChatConfirmTokens.has(token)) return false;
  consumedChatConfirmTokens.set(token, exp);
  const now = Date.now();
  for (const [k, v] of consumedChatConfirmTokens.entries()) {
    if (v <= now) consumedChatConfirmTokens.delete(k);
  }
  return true;
}
