"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Spinner from "@/components/Spinner";
import Viewer from "@/components/Viewer";
import {
  LogoIcon,
  MoreIcon,
  PhotoIcon,
  PlayIcon,
  SearchIcon,
  SyncIcon,
  VideoIcon,
} from "@/components/icons";
import { formatDayLabel, formatDuration } from "@/lib/format";
import type { IndexStatus, MediaItem, StatusResponse, YearCount } from "@/lib/types";

type KindFilter = "all" | "photo" | "video";
type MediaPage = { items?: MediaItem[]; nextCursor?: string | null; error?: string };

declare global {
  interface Window {
    // Exposed by the Android app (android/java/.../MainActivity.java).
    AndroidGallery?: { openSetup?: () => void };
  }
}

function toDateInput(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function localDayKey(sec: number): string {
  const d = new Date(sec * 1000);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

export default function Gallery({
  status,
  onRefreshStatus,
}: {
  status: StatusResponse;
  onRefreshStatus: () => Promise<void> | void;
}) {
  const chat = status.chat!;

  const [kind, setKind] = useState<KindFilter>("all");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [searchInput, setSearchInput] = useState("");
  const [q, setQ] = useState("");
  const [items, setItems] = useState<MediaItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [years, setYears] = useState<YearCount[]>([]);
  const [index, setIndex] = useState<IndexStatus>(status.index);
  const [refreshKey, setRefreshKey] = useState(0);
  const [viewerId, setViewerId] = useState<number | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [syncBusy, setSyncBusy] = useState(false);
  const [accountBusy, setAccountBusy] = useState(false);

  const loadingRef = useRef(loading);
  loadingRef.current = loading;
  const loadingMoreRef = useRef(false);

  // Debounce the caption search.
  useEffect(() => {
    const timer = setTimeout(() => setQ(searchInput.trim()), 350);
    return () => clearTimeout(timer);
  }, [searchInput]);

  const buildParams = useCallback(
    (cursor?: string | null) => {
      const p = new URLSearchParams();
      if (kind !== "all") p.set("kind", kind);
      if (fromDate) {
        const t = new Date(`${fromDate}T00:00:00`).getTime();
        if (Number.isFinite(t)) p.set("from", String(Math.floor(t / 1000)));
      }
      if (toDate) {
        const t = new Date(`${toDate}T23:59:59`).getTime();
        if (Number.isFinite(t)) p.set("to", String(Math.floor(t / 1000)));
      }
      if (q) p.set("q", q);
      if (cursor) p.set("cursor", cursor);
      return p;
    },
    [kind, fromDate, toDate, q],
  );

  // Load the first page when filters or refresh key change.
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    (async () => {
      try {
        const res = await fetch(`/api/media?${buildParams(null).toString()}`, { cache: "no-store" });
        const data = (await res.json().catch(() => ({}))) as MediaPage;
        if (!res.ok) throw new Error(data.error || "Could not load media.");
        if (cancelled) return;
        setItems(data.items ?? []);
        setNextCursor(data.nextCursor ?? null);
      } catch (e) {
        if (cancelled) return;
        setItems([]);
        setNextCursor(null);
        setError(e instanceof Error ? e.message : "Could not load media.");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [buildParams, refreshKey]);

  const loadMore = useCallback(async () => {
    if (!nextCursor || loadingMoreRef.current || loadingRef.current) return;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    try {
      const res = await fetch(`/api/media?${buildParams(nextCursor).toString()}`, { cache: "no-store" });
      const data = (await res.json().catch(() => ({}))) as MediaPage;
      if (!res.ok) throw new Error(data.error || "Could not load more items.");
      setItems((prev) => [...prev, ...(data.items ?? [])]);
      setNextCursor(data.nextCursor ?? null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load more items.");
    } finally {
      loadingMoreRef.current = false;
      setLoadingMore(false);
    }
  }, [nextCursor, buildParams]);

  // Infinite scroll.
  useEffect(() => {
    const el = document.getElementById("gallery-sentinel");
    if (!el) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting && !loadingRef.current) void loadMore();
      },
      { rootMargin: "700px 0px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [loadMore, loading, items.length]);

  const loadTimeline = useCallback(async () => {
    try {
      const res = await fetch(`/api/timeline?tz=${new Date().getTimezoneOffset()}`, { cache: "no-store" });
      if (!res.ok) return;
      const data = (await res.json()) as { years?: YearCount[] };
      setYears(data.years ?? []);
    } catch {
      /* ignore timeline errors */
    }
  }, []);

  useEffect(() => {
    void loadTimeline();
  }, [loadTimeline, refreshKey]);

  // Poll the index status: fast while a scan runs, slow when idle.
  const runningRef = useRef(status.index.running);
  runningRef.current = index.running;
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      try {
        const res = await fetch("/api/index", { cache: "no-store" });
        if (res.ok) {
          const next = (await res.json()) as IndexStatus;
          if (!stopped) {
            setIndex((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
          }
        }
      } catch {
        /* keep polling */
      }
      if (!stopped) timer = setTimeout(tick, runningRef.current ? 1200 : 5000);
    };
    timer = setTimeout(tick, 1200);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, []);

  // When a scan finishes, reload the gallery and the status. The refresh key also reloads the timeline.
  const lastFinishedRef = useRef<number | null>(status.index.finishedAt);
  useEffect(() => {
    if (index.finishedAt === null || index.finishedAt === lastFinishedRef.current) return;
    lastFinishedRef.current = index.finishedAt;
    setRefreshKey((k) => k + 1);
    void onRefreshStatus();
  }, [index.finishedAt, onRefreshStatus]);

  const startSync = useCallback(async (mode: "sync" | "full") => {
    setSyncBusy(true);
    setActionError(null);
    try {
      const res = await fetch("/api/index", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode }),
      });
      const data = (await res.json().catch(() => ({}))) as IndexStatus & { error?: string };
      if (!res.ok) throw new Error(data.error || "Could not start the sync.");
      setIndex(data);
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Could not start the sync.");
    } finally {
      setSyncBusy(false);
    }
  }, []);

  // First visit to a chat: start scanning automatically.
  const autoStartedRef = useRef(false);
  useEffect(() => {
    if (autoStartedRef.current) return;
    if (status.indexed || status.index.running) return;
    autoStartedRef.current = true;
    void startSync("sync");
  }, [status.indexed, status.index.running, startSync]);

  async function changeChat() {
    setMenuOpen(false);
    setAccountBusy(true);
    try {
      await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chatId: null }),
      });
      await onRefreshStatus();
    } finally {
      setAccountBusy(false);
    }
  }

  async function disconnect() {
    setMenuOpen(false);
    setAccountBusy(true);
    try {
      await fetch("/api/auth/logout", { method: "POST" });
      await onRefreshStatus();
    } finally {
      setAccountBusy(false);
    }
  }

  function scrollTop() {
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function applyAll() {
    setFromDate("");
    setToDate("");
  }

  function applyYear(year: string) {
    setFromDate(`${year}-01-01`);
    setToDate(`${year}-12-31`);
    scrollTop();
  }

  function applyLastDays(days: number) {
    const end = new Date();
    const start = new Date();
    start.setDate(start.getDate() - (days - 1));
    setFromDate(toDateInput(start));
    setToDate(toDateInput(end));
    scrollTop();
  }

  function clearFilters() {
    setKind("all");
    setFromDate("");
    setToDate("");
    setSearchInput("");
    setQ("");
  }

  const hasFilters = Boolean(kind !== "all" || fromDate || toDate || q);
  const activeYear = years.find((y) => fromDate === `${y.year}-01-01` && toDate === `${y.year}-12-31`)?.year ?? null;

  const groups = useMemo(() => {
    const out: Array<{ key: string; label: string; items: MediaItem[] }> = [];
    let lastKey = "";
    for (const item of items) {
      const key = localDayKey(item.date);
      if (key !== lastKey) {
        out.push({ key, label: formatDayLabel(new Date(item.date * 1000)), items: [] });
        lastKey = key;
      }
      out[out.length - 1].items.push(item);
    }
    return out;
  }, [items]);

  const viewerIndex = viewerId === null ? -1 : items.findIndex((i) => i.id === viewerId);
  const currentYear = String(new Date().getFullYear());
  const missingYear = !years.some((y) => y.year === currentYear);

  return (
    <div className="app">
      <header className="app-header">
        <div className="brand">
          <div className="brand-mark">
            <LogoIcon width={22} height={22} />
          </div>
          <div className="brand-text">
            <div className="brand-title">Cloud Gallery</div>
            <div className="brand-sub" title={chat.title}>
              {chat.title}
            </div>
          </div>
        </div>

        <div className="search-wrap">
          <SearchIcon className="search-icon" />
          <input
            className="search-input"
            type="search"
            placeholder="Search captions…"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            aria-label="Search captions"
          />
          {searchInput ? (
            <button type="button" className="search-clear" onClick={() => setSearchInput("")} aria-label="Clear search">
              ×
            </button>
          ) : null}
        </div>

        <div className="header-actions">
          <button
            type="button"
            className="btn-sync"
            onClick={() => void startSync("sync")}
            disabled={index.running || syncBusy}
            aria-label={index.running ? "Syncing" : "Sync new messages"}
            title="Check Telegram for new photos and videos"
          >
            {index.running ? <Spinner small /> : <SyncIcon width={16} height={16} />}
            <span className="sync-label">{index.running ? "Syncing…" : "Sync new"}</span>
          </button>

          <div className="menu-wrap">
            <button
              type="button"
              className="icon-btn"
              aria-label="Menu"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((v) => !v)}
              disabled={accountBusy}
            >
              {accountBusy ? <Spinner small /> : <MoreIcon width={20} height={20} />}
            </button>
            {menuOpen ? (
              <>
                <div className="menu-backdrop" onClick={() => setMenuOpen(false)} />
                <div className="menu" role="menu">
                  <button
                    type="button"
                    role="menuitem"
                    disabled={index.running || syncBusy}
                    onClick={() => {
                      setMenuOpen(false);
                      void startSync("full");
                    }}
                  >
                    Rescan all messages
                  </button>
                  <button type="button" role="menuitem" onClick={() => void changeChat()}>
                    Change chat
                  </button>
                  {typeof window !== "undefined" && window.AndroidGallery?.openSetup ? (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMenuOpen(false);
                        window.AndroidGallery?.openSetup?.();
                      }}
                    >
                      Change server
                    </button>
                  ) : null}
                  <button type="button" role="menuitem" className="danger" onClick={() => void disconnect()}>
                    Disconnect account
                  </button>
                </div>
              </>
            ) : null}
          </div>
        </div>
      </header>

      <div className="toolbar">
        <div className="chips" role="group" aria-label="Media type">
          <button type="button" className={kind === "all" ? "chip active" : "chip"} onClick={() => setKind("all")}>
            All <span className="chip-count">{status.totals.total.toLocaleString()}</span>
          </button>
          <button type="button" className={kind === "photo" ? "chip active" : "chip"} onClick={() => setKind("photo")}>
            <PhotoIcon /> Photos <span className="chip-count">{status.totals.photos.toLocaleString()}</span>
          </button>
          <button type="button" className={kind === "video" ? "chip active" : "chip"} onClick={() => setKind("video")}>
            <VideoIcon /> Videos <span className="chip-count">{status.totals.videos.toLocaleString()}</span>
          </button>
        </div>

        <div className="date-bar">
          <span className="presets">
            <button type="button" className="mini-chip" onClick={applyAll}>
              All time
            </button>
            <button type="button" className="mini-chip" onClick={() => applyYear(currentYear)}>
              This year
            </button>
            <button type="button" className="mini-chip" onClick={() => applyLastDays(30)}>
              Last 30 days
            </button>
            <button type="button" className="mini-chip" onClick={() => applyLastDays(7)}>
              Last 7 days
            </button>
          </span>
          <label className="date-field">
            From
            <input
              type="date"
              value={fromDate}
              max={toDate || undefined}
              onChange={(e) => setFromDate(e.target.value)}
              aria-label="From date"
            />
          </label>
          <label className="date-field">
            To
            <input
              type="date"
              value={toDate}
              min={fromDate || undefined}
              onChange={(e) => setToDate(e.target.value)}
              aria-label="To date"
            />
          </label>
        </div>
      </div>

      <main className="content">
        {index.running ? (
          <div className="sync-banner">
            <Spinner small />
            <div>
              <strong>{index.mode === "full" ? "Full scan in progress" : "Checking Telegram for new messages"}</strong>{" "}
              <span>
                {index.scanned.toLocaleString()} messages checked · {index.added.toLocaleString()} new items found
              </span>
            </div>
          </div>
        ) : null}

        {index.error && !index.running ? (
          <div className="sync-banner error">
            <span>Sync stopped: {index.error}</span>
            <button type="button" className="btn-link" onClick={() => void startSync("sync")}>
              Try again
            </button>
          </div>
        ) : null}

        {actionError ? <div className="error-box">{actionError}</div> : null}
        {fromDate && toDate && fromDate > toDate ? (
          <div className="error-box">The start date is after the end date. Change one of the dates.</div>
        ) : null}

        {loading ? (
          <div className="skeleton-grid" aria-label="Loading media">
            {Array.from({ length: 18 }).map((_, i) => (
              <div key={i} className="skeleton" />
            ))}
          </div>
        ) : error ? (
          <div className="empty-state">
            <div className="empty-icon">
              <PhotoIcon width={28} height={28} />
            </div>
            <h3>Could not load your media</h3>
            <p>{error}</p>
            <button type="button" className="btn btn-primary" onClick={() => setRefreshKey((k) => k + 1)}>
              Try again
            </button>
          </div>
        ) : items.length === 0 ? (
          <div className="empty-state">
            {index.running ? (
              <>
                <Spinner />
                <h3>Scanning your chat…</h3>
                <p>Photos and videos will show up here as soon as the scan is done.</p>
              </>
            ) : hasFilters ? (
              <>
                <div className="empty-icon">
                  <SearchIcon width={28} height={28} />
                </div>
                <h3>No media matches these filters</h3>
                <p>Try a wider date range, another media type, or clear the search.</p>
                <button type="button" className="btn btn-primary" onClick={clearFilters}>
                  Clear filters
                </button>
              </>
            ) : (
              <>
                <div className="empty-icon">
                  <PhotoIcon width={28} height={28} />
                </div>
                <h3>No photos or videos here yet</h3>
                <p>
                  Send photos or videos to <strong>{chat.title}</strong> in Telegram, then press Sync new.
                </p>
                <button type="button" className="btn btn-primary" onClick={() => void startSync("sync")}>
                  Sync now
                </button>
              </>
            )}
          </div>
        ) : (
          <>
            {groups.map((group) => (
              <section key={group.key} className="day-group">
                <h2 className="day-title">{group.label}</h2>
                <div className="grid">
                  {group.items.map((item) => (
                    <Tile key={item.id} item={item} onOpen={() => setViewerId(item.id)} />
                  ))}
                </div>
              </section>
            ))}
            <div id="gallery-sentinel" className="sentinel" />
            {loadingMore ? (
              <div className="more-loading">
                <Spinner small /> Loading more…
              </div>
            ) : null}
            {!nextCursor ? <div className="end-note">That is all {items.length.toLocaleString()} items.</div> : null}
          </>
        )}
      </main>

      <aside className="year-rail" aria-label="Jump to year">
        <button type="button" className={!fromDate && !toDate ? "year-btn active" : "year-btn"} onClick={applyAll}>
          All
        </button>
        {missingYear && years.length > 0 && Number(currentYear) > Number(years[0].year) ? (
          <button
            type="button"
            className={activeYear === currentYear ? "year-btn active" : "year-btn"}
            onClick={() => applyYear(currentYear)}
          >
            {currentYear}
          </button>
        ) : null}
        {years.map((y) => (
          <button
            key={y.year}
            type="button"
            className={activeYear === y.year ? "year-btn active" : "year-btn"}
            onClick={() => applyYear(y.year)}
            title={`${y.count.toLocaleString()} items`}
          >
            {y.year}
          </button>
        ))}
      </aside>

      {viewerIndex >= 0 ? (
        <Viewer
          items={items}
          index={viewerIndex}
          onClose={() => setViewerId(null)}
          onNavigate={(i) => setViewerId(items[i]?.id ?? null)}
          onNeedMore={loadMore}
        />
      ) : null}
    </div>
  );
}

function Tile({ item, onOpen }: { item: MediaItem; onOpen: () => void }) {
  const [failed, setFailed] = useState(false);
  return (
    <button
      type="button"
      className="tile"
      onClick={onOpen}
      title={item.caption || undefined}
      aria-label={item.kind === "video" ? "Open video" : "Open photo"}
    >
      {failed ? (
        <span className="tile-fallback">{item.kind === "video" ? <VideoIcon width={28} height={28} /> : <PhotoIcon width={28} height={28} />}</span>
      ) : (
        <img
          src={`/api/thumb/${item.id}`}
          alt={item.caption || (item.kind === "video" ? "Video preview" : "Photo preview")}
          loading="lazy"
          decoding="async"
          draggable={false}
          onError={() => setFailed(true)}
        />
      )}
      {item.kind === "video" ? (
        <>
          <span className="tile-play">
            <PlayIcon width={12} height={12} />
          </span>
          {item.duration ? <span className="tile-duration">{formatDuration(item.duration)}</span> : null}
        </>
      ) : null}
    </button>
  );
}
