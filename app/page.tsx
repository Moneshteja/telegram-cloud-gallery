"use client";

import { useCallback, useEffect, useState } from "react";
import ChatPicker from "@/components/ChatPicker";
import Gallery from "@/components/Gallery";
import Setup from "@/components/Setup";
import Spinner from "@/components/Spinner";
import type { StatusResponse } from "@/lib/types";

export default function Home() {
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const res = await fetch("/api/status", { cache: "no-store" });
      const data = (await res.json()) as StatusResponse & { error?: string };
      if (!res.ok) throw new Error(data?.error || "Could not load the app status.");
      setStatus(data);
      setLoadError(null);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : "Could not load the app status.");
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  if (!status) {
    if (loadError) {
      return (
        <div className="center-screen">
          <div className="card">
            <h1 className="card-title">Cannot reach the app</h1>
            <p className="card-text">{loadError}</p>
            <button type="button" className="btn btn-primary btn-block" onClick={() => void refresh()}>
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
          await fetch("/api/auth/logout", { method: "POST" });
          await refresh();
        }}
      />
    );
  }

  return <Gallery status={status} onRefreshStatus={refresh} />;
}
