"use client";

import { useCallback, useEffect, useState } from "react";
import Spinner from "../../../components/Spinner";
import { backend } from "../backend";
import { formatSize } from "../../../lib/format";
import { readSizeTotals, type SizeTotals } from "../sizeTotals";
import type { StatusResponse, YearCount } from "../types";

export default function Charts({ onSiteLogout }: { onSiteLogout: () => Promise<void> | void }) {
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [sizes, setSizes] = useState<SizeTotals | null>(null);
  const [years, setYears] = useState<YearCount[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const s = await backend.getStatus();
      setStatus(s);
      setSizes(await readSizeTotals());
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
  const sizeText = (bytes: number | undefined) => (bytes && bytes > 0 ? formatSize(bytes) : "0 B");
  const totalRows = totals
    ? [
        { label: "Photos", count: totals.photos, size: sizes?.photos },
        { label: "Videos", count: totals.videos, size: sizes?.videos },
        { label: "Audio", count: totals.audios || 0, size: sizes?.audios },
        { label: "Documents", count: totals.documents || 0, size: sizes?.documents },
        { label: "APK", count: totals.apks || 0, size: sizes?.apks },
        { label: "Other", count: totals.others || 0, size: sizes?.others },
      ]
    : [];
  const maxYearCount = Math.max(1, ...years.map((y) => y.count));

  return (
    <div className="app">
      <header className="app-header">
        <div className="brand">
          <div className="brand-text">
            <div className="brand-title">Charts</div>
            <div className="brand-sub">Media counts and sizes by type and year</div>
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
            <>
              <table className="totals-table">
                <thead>
                  <tr>
                    <th>Type</th>
                    <th className="num">Files</th>
                    <th className="num">Size</th>
                  </tr>
                </thead>
                <tbody>
                  {totalRows.map((row) => (
                    <tr key={row.label}>
                      <td>{row.label}</td>
                      <td className="num">{row.count.toLocaleString()}</td>
                      <td className="num">{sizeText(row.size)}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr>
                    <th>Total</th>
                    <td className="num">{totals.total.toLocaleString()}</td>
                    <td className="num">{sizeText(sizes?.total)}</td>
                  </tr>
                </tfoot>
              </table>
              <p className="totals-note">Sizes come from the Telegram file info. A file without a size counts as 0 B.</p>
            </>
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