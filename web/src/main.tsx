"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import "../../app/globals.css";
import "./web.css";
import Backup from "./components/Backup";
import Charts from "./components/Charts";
import Connections from "./components/Connections";

import AudioMiniPlayer from "./components/AudioMiniPlayer";
import Gallery from "./components/Gallery";
import Login from "./components/Login";
import Setup from "./components/Setup";
import Users from "./components/Users";
import Spinner from "../../components/Spinner";
import { getSessionInfo, logoutRequest } from "./api";
import type { SessionUser } from "./api";
import { prepareVideoStream } from "./account";
import { clearLocalPositions, syncPositionsFromServer } from "./positions";
import { stopAudio } from "./audioPlayer";
import "./audio.css";
import { backend, accountBackend } from "./backend";
import { AppError } from "./errors";
import type { StatusResponse } from "./types";

function Home() {
  const prevUserRef = useRef<string | null>(null);
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [currentUser, setCurrentUser] = useState<SessionUser | null>(null);
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [view, setView] = useState<"gallery" | "charts" | "backup" | "connections" | "users">(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      const v = params.get("view");
      if (v === "backup" || v === "charts" || v === "connections" || v === "users" || v === "gallery") return v;
    } catch {
      /* ignore */
    }
    return "gallery";
  });

  useEffect(() => {
    let stopped = false;
    getSessionInfo()
      .then(async (info) => {
        if (stopped) return;
        if (info && info.authenticated) {
          const last = localStorage.getItem("cg_last_user");
          const key = `${info.user.username}:${info.user.role}`;
          if (last !== null && last !== key) {
            await accountBackend.resetLocalData();
            clearLocalPositions();
            stopAudio();
          }
          localStorage.setItem("cg_last_user", key);
          // Load the Telegram accounts saved for this site account, so they show on every device.
          await accountBackend.syncFromServer();
          // Load the video resume positions saved for this site account too.
          await syncPositionsFromServer();
          setAuthed(true);
          setCurrentUser(info.user);
        } else {
          setAuthed(false);
          setCurrentUser(null);
        }
      })
      .catch(() => {
        if (!stopped) {
          setAuthed(false);
          setCurrentUser(null);
        }
      });
    return () => {
      stopped = true;
    };
  }, []);

  useEffect(() => {
    function onUnauthorized() {
      stopAudio();
      setAuthed(false);
      setCurrentUser(null);
      setStatus(null);
      setLoadError(null);
    }
    window.addEventListener("cg:unauthorized", onUnauthorized);
    return () => window.removeEventListener("cg:unauthorized", onUnauthorized);
  }, []);

  const refresh = useCallback(async () => {
    try {
      const data = await backend.getStatus();
      setStatus(data);
      setLoadError(null);
    } catch (e) {
      if (e instanceof AppError && e.code === "UNAUTHENTICATED") {
        setAuthed(false);
        return;
      }
      const message = e instanceof Error ? e.message : "Could not load the app status.";
      if (status === null) setLoadError(message);
      else setLoadError(message);
    }
    // status is read only to decide how to show the error; adding it here would refetch on every update.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (authed) void refresh();
  }, [authed, refresh]);

  useEffect(() => {
    const key = currentUser ? `${currentUser.username}:${currentUser.role}` : null;
    if (prevUserRef.current !== null && prevUserRef.current !== key && key !== null) {
      void accountBackend.resetLocalData();
      clearLocalPositions();
      stopAudio();
    }
    prevUserRef.current = key;
  }, [currentUser]);

  const siteLogout = useCallback(async () => {
    try {
      await logoutRequest();
    } catch {
      /* The login screen shows again either way. */
    } finally {
      void accountBackend.resetLocalData();
      clearLocalPositions();
      stopAudio();
      localStorage.removeItem("cg_last_user");
      setAuthed(false);
      setCurrentUser(null);
      setStatus(null);
      setLoadError(null);
    }
  }, []);

  async function retry() {
    setBusy(true);
    setLoadError(null);
    try {
      await refresh();
    } finally {
      setBusy(false);
    }
  }

  if (authed === null) {
    return (
      <div className="splash">
        <div className="brand-mark brand-mark-lg">
          <Spinner />
        </div>
        <p className="splash-text">Loading Telegram Cloud Gallery…</p>
      </div>
    );
  }

  if (!authed) {
    return (
      <Login
        onDone={() => {
          setStatus(null);
          setLoadError(null);
          getSessionInfo()
            .then(async (info) => {
              if (info && info.authenticated) {
                const last = localStorage.getItem("cg_last_user");
                const key = `${info.user.username}:${info.user.role}`;
                if (last !== null && last !== key) {
                  await accountBackend.resetLocalData();
                  clearLocalPositions();
                  stopAudio();
                }
                localStorage.setItem("cg_last_user", key);
                await accountBackend.syncFromServer();
                await syncPositionsFromServer();
                setAuthed(true);
                setCurrentUser(info.user);
              } else {
                setAuthed(false);
                setCurrentUser(null);
              }
            })
            .catch(() => {
              setAuthed(false);
              setCurrentUser(null);
            });
        }}
      />
    );
  }

  if (!status) {
    if (loadError) {
      return (
        <div className="center-screen">
          <div className="card">
            <h1 className="card-title">Cannot reach Telegram Cloud Gallery</h1>
            <p className="card-text">{loadError}</p>
            <button type="button" className="btn btn-primary btn-block" onClick={() => void retry()} disabled={busy}>
              {busy ? <Spinner small /> : null}
              Try again
            </button>
            <button type="button" className="btn-link btn-block" onClick={() => void siteLogout()}>
              Log out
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
        <p className="splash-text">Loading Telegram Cloud Gallery…</p>
      </div>
    );
  }

  const nav = (
    <div style={{ display: "flex", gap: 8, padding: "8px 16px", flexWrap: "wrap" }}>
      <button type="button" className="btn btn-secondary" onClick={() => setView("gallery")}>
        Gallery
      </button>
      <button type="button" className="btn btn-secondary" onClick={() => setView("charts")}>
        Charts
      </button>
      <button type="button" className="btn btn-secondary" onClick={() => setView("backup")}>
        Backup
      </button>
      <button type="button" className="btn btn-secondary" onClick={() => setView("connections")}>
        Connections
      </button>
      {(currentUser?.role === "owner" || currentUser?.role === "admin") ? (
        <button type="button" className="btn btn-secondary" onClick={() => setView("users")}>
          Users
        </button>
      ) : null}
    </div>
  );

  if (view === "backup") {
    return (
      <>
        {nav}
        <Backup onSiteLogout={siteLogout} />
      </>
    );
  }

  if (view === "charts") {
    return (
      <>
        {nav}
        <Charts onSiteLogout={siteLogout} />
      </>
    );
  }

  if (view === "connections") {
    return (
      <>
        {nav}
        <Connections onRefreshStatus={refresh} onSiteLogout={siteLogout} />
      </>
    );
  }

  if (view === "users") {
    return (
      <>
        {nav}
        <Users currentUser={currentUser} onSiteLogout={siteLogout} />
      </>
    );
  }

  if (!status.connected) {
    return (
      <>
        {nav}
        <Setup initialError={status.error} onDone={refresh} onSiteLogout={siteLogout} />
      </>
    );
  }

  return (
    <>
      {nav}
      <Gallery status={status} onRefreshStatus={refresh} onSiteLogout={siteLogout} />
    </>
  );
}

// Start the video stream worker early, so account videos can play as soon as one is opened.
void prepareVideoStream();

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <>
      <Home />
      <AudioMiniPlayer />
    </>,
  );
}
