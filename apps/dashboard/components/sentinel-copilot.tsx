"use client";

import { useEffect, useRef, useState } from "react";

export type ChatMessage = {
  id: string;
  role: "user" | "assistant";
  text: string;
  mode?: "llm" | "local-ops";
  model?: string;
  needsApproval?: boolean;
  confirmToken?: string | null;
  suggestedAction?: string | null;
  incidentId?: string | null;
};

export function SentinelChat({
  llmEnabled,
  llmModel,
  authHeaders,
  onOpenIncident,
  onRefreshDashboard
}: {
  llmEnabled: boolean;
  llmModel?: string;
  authHeaders: () => Record<string, string>;
  onOpenIncident: (incidentId: string) => void;
  onRefreshDashboard: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([
    {
      id: "welcome",
      role: "assistant",
      mode: llmEnabled ? "llm" : "local-ops",
      text: "Sentinel AI Copilot online. Ask why a service degraded, inspect sanitized logs, or initiate two-step verified incident recovery."
    }
  ]);
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
  }, [messages, open]);

  const sendMessage = async (overrideText?: string, confirmPayload?: { confirmToken: string }) => {
    const text = (overrideText ?? input).trim();
    if (!text || busy) return;
    if (!overrideText) setInput("");
    setMessages((prev) => [...prev, { id: `u-${Date.now()}`, role: "user", text }]);
    setBusy(true);
    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({
          message: text,
          confirm: Boolean(confirmPayload),
          confirmToken: confirmPayload?.confirmToken
        })
      });
      const payload = await res.json() as Partial<ChatMessage> & { reply?: string; error?: string };
      if (!res.ok) {
        setMessages((prev) => [
          ...prev,
          { id: `e-${Date.now()}`, role: "assistant", text: payload.error ?? `Copilot error HTTP ${res.status}` }
        ]);
        return;
      }
      setMessages((prev) => [
        ...prev,
        {
          id: `a-${Date.now()}`,
          role: "assistant",
          text: payload.reply ?? "Ready.",
          mode: payload.mode,
          model: payload.model,
          needsApproval: payload.needsApproval,
          confirmToken: payload.confirmToken ?? null,
          suggestedAction: payload.suggestedAction ?? null,
          incidentId: payload.incidentId ?? null
        }
      ]);
      if (confirmPayload) await onRefreshDashboard();
    } catch {
      setMessages((prev) => [
        ...prev,
        { id: `e-${Date.now()}`, role: "assistant", text: "Sentinel API unreachable right now." }
      ]);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="copilot-dock">
      {!open ? (
        <button
          type="button"
          className="copilot-fab"
          onClick={() => setOpen(true)}
          aria-label="Open Sentinel AI Copilot"
        >
          <span className="copilot-dot" />
          <span>Ask Sentinel AI</span>
          <span className="copilot-tag">{llmEnabled ? (llmModel || "LLM") : "Copilot"}</span>
        </button>
      ) : (
        <section className="copilot-window" aria-label="Sentinel AI Copilot">
          <div className="copilot-head">
            <div>
              <strong>Sentinel AI Copilot</strong>
              <small>{llmEnabled ? `LLM Connected (${llmModel || "active"})` : "Deterministic SRE Mode"}</small>
            </div>
            <button type="button" className="plain-button" onClick={() => setOpen(false)} aria-label="Close Copilot">
              Close ✕
            </button>
          </div>
          <div className="copilot-chips">
            {["Why is a service degraded?", "Show sanitized logs", "Fix active incident"].map((q) => (
              <button key={q} type="button" onClick={() => void sendMessage(q)} disabled={busy}>
                {q}
              </button>
            ))}
          </div>
          <div className="copilot-messages" ref={scrollRef}>
            {messages.map((m) => (
              <div key={m.id} className={`copilot-msg ${m.role}`}>
                <div className="copilot-bubble">{m.text}</div>
                {m.role === "assistant" && m.needsApproval && m.confirmToken && (
                  <button
                    type="button"
                    className="launch-button"
                    style={{ marginTop: 6, width: "auto", padding: "0 12px" }}
                    disabled={busy}
                    onClick={() => void sendMessage("confirm fix", { confirmToken: m.confirmToken! })}
                  >
                    Approve &amp; Execute Fix
                  </button>
                )}
                {m.role === "assistant" && m.incidentId && m.suggestedAction === "open_rca" && (
                  <button
                    type="button"
                    className="plain-button"
                    style={{ marginTop: 4 }}
                    onClick={() => onOpenIncident(m.incidentId!)}
                  >
                    Inspect {m.incidentId} →
                  </button>
                )}
              </div>
            ))}
            {busy && <small className="muted">Analyzing live cluster state...</small>}
          </div>
          <form
            className="copilot-input"
            onSubmit={(e) => {
              e.preventDefault();
              void sendMessage();
            }}
          >
            <input
              type="text"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="Ask about incidents, logs, or recovery..."
            />
            <button type="submit" className="launch-button" style={{ width: "auto", margin: 0, padding: "0 12px" }} disabled={busy || !input.trim()}>
              Send
            </button>
          </form>
        </section>
      )}
    </div>
  );
}

export function OutageAlertToast({
  activeIncident,
  predictiveWarning,
  onInspect,
  onReanalyze,
  reanalyzing
}: {
  activeIncident: {
    id: string;
    title: string;
    service: string;
    severity: string;
    status: string;
    summary?: string;
    rootCause?: string;
  } | null;
  predictiveWarning: { service: string; detail: string; severity: string } | null;
  onInspect: (id: string) => void;
  onReanalyze: (id: string) => Promise<void>;
  reanalyzing: boolean;
}) {
  const [minimizedKey, setMinimizedKey] = useState<string | null>(null);
  const [soundEnabled, setSoundEnabled] = useState(false);

  const issue = activeIncident && activeIncident.status !== "resolved"
    ? {
        key: `inc:${activeIncident.id}:${activeIncident.status}`,
        isPredictive: false,
        title: activeIncident.title,
        service: activeIncident.service,
        severity: activeIncident.severity,
        detail: activeIncident.rootCause ?? activeIncident.summary ?? "Active fault under investigation",
        incidentId: activeIncident.id
      }
    : predictiveWarning
      ? {
          key: `pred:${predictiveWarning.service}:${predictiveWarning.detail}`,
          isPredictive: true,
          title: `${predictiveWarning.service} Pre-Crash Warning`,
          service: predictiveWarning.service,
          severity: predictiveWarning.severity,
          detail: predictiveWarning.detail,
          incidentId: null as string | null
        }
      : null;

  useEffect(() => {
    if (!issue || !soundEnabled) return;
    try {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = issue.isPredictive ? "sine" : "triangle";
      osc.frequency.value = issue.isPredictive ? 660 : 880;
      gain.gain.value = 0.04;
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.16);
    } catch {
      // Ignore browser autoplay restrictions
    }
  }, [issue?.key, soundEnabled]);

  if (!issue || minimizedKey === issue.key) return null;

  return (
    <aside
      className={`outage-alert-card ${issue.isPredictive ? "predictive" : "critical"}`}
      role="status"
      aria-label="Live outage alert"
    >
      <div className="outage-alert-head">
        <div>
          <span className="eyebrow">{issue.isPredictive ? "PRE-CRASH TREND WARNING" : `ACTIVE ${issue.severity.toUpperCase()} ALERT`}</span>
          <strong>{issue.title}</strong>
        </div>
        <div style={{ display: "flex", gap: 6 }}>
          <button type="button" className="plain-button" onClick={() => setSoundEnabled((s) => !s)} title="Toggle audible chime">
            {soundEnabled ? "Chime ON" : "Mute"}
          </button>
          <button type="button" className="plain-button" onClick={() => setMinimizedKey(issue.key)}>
            Minimize
          </button>
        </div>
      </div>
      <p>{issue.detail}</p>
      {issue.incidentId && (
        <div className="outage-alert-actions">
          <button type="button" className="plain-button" onClick={() => onInspect(issue.incidentId!)}>
            Inspect RCA →
          </button>
          <button type="button" className="plain-button" disabled={reanalyzing} onClick={() => void onReanalyze(issue.incidentId!)}>
            {reanalyzing ? "Analyzing..." : "Re-Analyze"}
          </button>
        </div>
      )}
    </aside>
  );
}

