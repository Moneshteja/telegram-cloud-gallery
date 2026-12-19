"use client";

import { useCallback, useEffect, useState } from "react";
import Spinner from "../../../components/Spinner";
import { ChevronLeftIcon, ChevronRightIcon, CloseIcon, DownloadIcon } from "../../../components/icons";
import { formatDuration, formatFullDate, formatSize, formatTime } from "../../../lib/format";
import { backend } from "../backend";
import type { MediaItem } from "../types";

type Props = {
  items: MediaItem[];
  index: number;
  onClose: () => void;
  onNavigate: (nextIndex: number) => void;
  onNeedMore?: () => void;
};

export default function Viewer({ items, index, onClose, onNavigate, onNeedMore }: Props) {
  const item = items[index];
  const [loaded, setLoaded] = useState(false);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [fileUrl, setFileUrl] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const go = useCallback(
    (delta: number) => {
      const next = index + delta;
      if (next >= 0 && next < items.length) onNavigate(next);
    },
    [index, items.length, onNavigate],
  );

  // Load the full photo or video from Telegram only when it is opened.
  useEffect(() => {
    setLoaded(false);
    setMediaError(null);
    setFileUrl(null);
    setSaving(false);
    setNotice(null);
    if (!item) return;
    let cancelled = false;
    backend
      .fileUrl(item)
      .then((url) => {
        if (!cancelled) setFileUrl(url);
      })
      .catch((e) => {
        if (!cancelled) setMediaError(e instanceof Error ? e.message : "The file is not available.");
      });
    return () => {
      cancelled = true;
    };
  }, [item]);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
      else if (e.key === "ArrowLeft") go(-1);
      else if (e.key === "ArrowRight") go(1);
    }
    window.addEventListener("keydown", onKey);
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = previous;
    };
  }, [go, onClose]);

  useEffect(() => {
    if (item && index >= items.length - 3) onNeedMore?.();
  }, [index, items.length, item, onNeedMore]);

  if (!item) return null;

  async function download() {
    if (!item || saving) return;
    setSaving(true);
    setNotice(null);
    try {
      await backend.saveFile(item);
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "Could not download this file.");
    } finally {
      setSaving(false);
    }
  }

  const date = new Date(item.date * 1000);
  const metaParts = [
    item.width && item.height ? `${item.width} × ${item.height}` : null,
    item.kind === "video" && item.duration ? formatDuration(item.duration) : null,
    item.size ? formatSize(item.size) : null,
    `Message #${item.messageId}`,
  ].filter(Boolean);

  return (
    <div className="viewer" role="dialog" aria-modal="true" aria-label="Media viewer">
      <div className="viewer-inner">
        <div className="viewer-top">
          <div className="viewer-title">
            <strong>{formatFullDate(date)}</strong>
            <span>{formatTime(date)}</span>
          </div>
          <div className="viewer-actions">
            <button
              type="button"
              className="viewer-btn"
              onClick={() => void download()}
              disabled={saving}
              title="Download"
              aria-label="Download file"
            >
              {saving ? <Spinner small /> : <DownloadIcon width={20} height={20} />}
            </button>
            <button type="button" className="viewer-btn" onClick={onClose} title="Close (Esc)" aria-label="Close viewer">
              <CloseIcon width={20} height={20} />
            </button>
          </div>
        </div>

        <div className="viewer-stage">
          {!loaded && !mediaError ? (
            <div className="viewer-loading">
              <Spinner />
            </div>
          ) : null}

          {mediaError ? (
            <div className="viewer-error">
              Could not load this file from Telegram.
              <span>{mediaError}</span>
            </div>
          ) : fileUrl ? (
            item.kind === "photo" ? (
              <img
                key={item.id}
                className={loaded ? "viewer-media show" : "viewer-media"}
                src={fileUrl}
                alt={item.caption || "Photo"}
                draggable={false}
                onLoad={() => setLoaded(true)}
                onError={() => setMediaError("The file is not available.")}
              />
            ) : (
              <video
                key={item.id}
                className={loaded ? "viewer-media show" : "viewer-media"}
                src={fileUrl}
                controls
                playsInline
                preload="auto"
                onLoadedMetadata={() => setLoaded(true)}
                onLoadedData={() => setLoaded(true)}
                onError={() => setMediaError("The video could not be loaded.")}
              />
            )
          ) : null}
        </div>

        {index > 0 ? (
          <button type="button" className="viewer-nav prev" onClick={() => go(-1)} aria-label="Previous item">
            <ChevronLeftIcon width={24} height={24} />
          </button>
        ) : null}
        {index < items.length - 1 ? (
          <button type="button" className="viewer-nav next" onClick={() => go(1)} aria-label="Next item">
            <ChevronRightIcon width={24} height={24} />
          </button>
        ) : null}

        <div className="viewer-foot">
          {item.caption ? <div className="viewer-caption">{item.caption}</div> : null}
          <div className="viewer-meta">{metaParts.join(" · ")}</div>
          {notice ? <div className="viewer-notice">{notice}</div> : null}
        </div>
      </div>
    </div>
  );
}
