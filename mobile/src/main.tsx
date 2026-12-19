"use client";

import { useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "../../app/globals.css";
import "./mobile.css";
import ChatPicker from "./components/ChatPicker";
import Gallery from "./components/Gallery";
import Setup from "./components/Setup";
import Spinner from "../../components/Spinner";
import { backend } from "./backend";
import type { StatusResponse } from "./types";

function Home() {
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const data = await backend.getStatus();
      setStatus(data);
      setLoadError(null);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : "Could not load the app status.");
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function retry() {
    setBusy(true);
    setLoadError(null);
    try {
      await refresh();
    } finally {
      setBusy(false);
    }
  }

  if (!status) {
    if (loadError) {
      return (
        <div className="center-screen">
          <div className="card">
            <h1 className="card-title">Cannot reach Telegram</h1>
            <p className="card-text">{loadError}</p>
            <button type="button" className="btn btn-primary btn-block" onClick={() => void retry()} disabled={busy}>
              {busy ? <Spinner small /> : null}
              Try again
            </button>
          </div>
        </div>
      );
    }
    return (
      <div className="splash">
        <div className="brand-mark brand-mark-lg">
          <Spinner />
        </div>
        <p className="splash-text">Loading Cloud Gallery…</p>
      </div>
    );
  }

  if (!status.connected) {
    return <Setup initialError={status.error} onDone={refresh} />;
  }

  if (!status.chat) {
    return (
      <ChatPicker
        user={status.user}
        onSelected={refresh}
        onLogout={async () => {
          await backend.logout();
          await refresh();
        }}
      />
    );
  }

  return <Gallery status={status} onRefreshStatus={refresh} />;
}

const rootEl = document.getElementById("root");
if (rootEl) createRoot(rootEl).render(<Home />);
