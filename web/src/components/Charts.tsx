"use client";

import { useCallback, useEffect, useState } from "react";
import Spinner from "../../../components/Spinner";
import { backend } from "../backend";
import type { StatusResponse, YearCount } from "../types";

export default function Charts({ onSiteLogout }: { onSiteLogout: () => Promise<void> | void }) {
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [years, setYears] = useState<YearCount[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const s = await backend.getStatus();
      setStatus(s);
      if (s.chat) setYears(await backend.getTimeline());
      else setYears([]);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load charts.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  if (loading) {
    return (
      <div className="center-screen">
        <Spinner />
      </div>
    );
  }

  const totals = status?.totals;
  const maxYearCount = Math.max(1, ...years.map((y) => y.count));

  return (
    <div className="app">
      <header className="app-header">
        <div className="brand">
          <div className="brand-text">
            <div className="brand-title">Charts</div>
            <div className="brand-sub">Media counts by type and year</div>
          </div>
        </div>
        <div className="header-actions">
          <button type="button" className="btn btn-secondary" onClick={() => void onSiteLogout()}>
            Log out
          </button>
        </div>
      </header>

      <main className="content">
        {error ? <div className="error-box">{error}</div> : null}

        <section className="card" style={{ margin: 16, padding: 16 }}>
          <h3>Totals</h3>
          {totals ? (
            <ul style={{ paddingLeft: 18 }}>
              <li>Total: {totals.total.toLocaleString()}</li>
              <li>Photos: {totals.photos.toLocaleString()}</li>
              <li>Videos: {totals.videos.toLocaleString()}</li>
              <li>Audio: {(totals.audios || 0).toLocaleString()}</li>
              <li>Documents: {(totals.documents || 0).toLocaleString()}</li>
              <li>APK: {(totals.apks || 0).toLocaleString()}</li>
              <li>Other: {(totals.others || 0).toLocaleString()}</li>
            </ul>
          ) : (
            <p>No data yet.</p>
          )}
        </section>

        <section className="card" style={{ margin: 16, padding: 16 }}>
          <h3>By year</h3>
          {years.length ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {years.map((y) => (
                <div key={y.year} style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <span style={{ width: 48 }}>{y.year}</span>
                  <div style={{ flex: 1, background: "#eee", borderRadius: 4, overflow: "hidden", height: 18 }}>
                    <div
                      style={{
                        width: `${Math.round((y.count / maxYearCount) * 100)}%`,
                        height: "100%",
                        background: "#2563eb",
                      }}
                    />
                  </div>
                  <span style={{ width: 64, textAlign: "right" }}>{y.count.toLocaleString()}</span>
                </div>
              ))}
            </div>
          ) : (
            <p>No data yet.</p>
          )}
        </section>
      </main>
    </div>
  );
}