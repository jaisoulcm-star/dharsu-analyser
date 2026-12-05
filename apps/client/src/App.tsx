import { useEffect, useState } from "react";

type Dashboard = {
  generatedAt?: string;
  services?: unknown[];
  incidents?: unknown[];
  settings?: Record<string, unknown>;
};

export function App() {
  const [data, setData] = useState<Dashboard | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetch("/api/dashboard")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then(setData)
      .catch((e: Error) => setError(e.message));
  }, []);

  return (
    <main className="container">
      <h1>Sentinel AI</h1>
      <p className="subtitle">Observe. Investigate. Decide. Heal. Verify.</p>
      {error && <p className="error">Control-plane API unreachable: {error}</p>}
      {data && (
        <pre className="card">{JSON.stringify(data, null, 2)}</pre>
      )}
      {!data && !error && <p>Connecting to control plane…</p>}
    </main>
  );
}