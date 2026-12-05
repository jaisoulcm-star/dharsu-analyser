import { useEffect, useState } from "react";

type Health = {
  status?: string;
  service?: string;
  analyzer?: string;
  persistence?: string;
};

export function App() {
  const [health, setHealth] = useState<Health | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetch("/api/health")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then(setHealth)
      .catch((e: Error) => setError(e.message));
  }, []);

  return (
    <main className="container">
      <h1>Sentinel AI</h1>
      <p className="subtitle">Observe. Investigate. Decide. Heal. Verify.</p>
      {error && <p className="error">Control-plane API unreachable: {error}</p>}
      {health && (
        <pre className="card">{JSON.stringify(health, null, 2)}</pre>
      )}
      {!health && !error && <p>Connecting to control plane…</p>}
    </main>
  );
}