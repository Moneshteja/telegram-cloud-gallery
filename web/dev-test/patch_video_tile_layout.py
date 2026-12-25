#!/usr/bin/env python3
"""One-time source fix: make video tiles a little smaller and show the file
name at the bottom of every video tile. Photos and other tiles stay the same."""
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def write_if_changed(path: Path, text: str) -> bool:
    if path.read_text(encoding="utf-8") == text:
        return False
    path.write_text(text, encoding="utf-8")
    return True


gallery_path = ROOT / "web/src/components/Gallery.tsx"
gallery = gallery_path.read_text(encoding="utf-8")

GALLERY_OLD = """  const fallbackName = item.kind === "video" ? (item.fileName || item.caption || "Video") : "";

  return (
    <button
      ref={ref}
      type="button"
      className="tile"
      onClick={onOpen}
      title={item.caption || item.fileName || undefined}
      aria-label={item.kind === "video" ? "Open video" : "Open photo"}
    >
      {failed ? (
        <span className={fallbackName ? "tile-fallback tile-fallback-named" : "tile-fallback"}>
          {item.kind === "video" ? (
            <VideoIcon width={28} height={28} />
          ) : item.kind === "audio" ? (
            <AudioIcon width={28} height={28} />
          ) : item.kind === "apk" ? (
            <PackageIcon width={28} height={28} />
          ) : item.kind === "photo" ? (
            <PhotoIcon width={28} height={28} />
          ) : (
            <FileIcon width={28} height={28} />
          )}
          {fallbackName ? <span className="tile-fallback-name">{fallbackName}</span> : null}
        </span>
      ) : src ? (
        <img
          src={src}
          alt={item.caption || (item.kind === "video" ? "Video preview" : "Photo preview")}
          loading="lazy"
          decoding="async"
          draggable={false}
          onError={() => setFailed(true)}
        />
      ) : null}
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
"""

GALLERY_NEW = """  const isVideo = item.kind === "video";
  const videoName = isVideo ? (item.fileName || item.caption || "Video") : "";

  const preview = failed ? (
    <span className="tile-fallback">
      {isVideo ? (
        <VideoIcon width={28} height={28} />
      ) : item.kind === "audio" ? (
        <AudioIcon width={28} height={28} />
      ) : item.kind === "apk" ? (
        <PackageIcon width={28} height={28} />
      ) : item.kind === "photo" ? (
        <PhotoIcon width={28} height={28} />
      ) : (
        <FileIcon width={28} height={28} />
      )}
    </span>
  ) : src ? (
    <img
      src={src}
      alt={item.caption || (isVideo ? "Video preview" : "Photo preview")}
      loading="lazy"
      decoding="async"
      draggable={false}
      onError={() => setFailed(true)}
    />
  ) : null;

  return (
    <button
      ref={ref}
      type="button"
      className={isVideo ? "tile tile-video" : "tile"}
      onClick={onOpen}
      title={item.caption || item.fileName || undefined}
      aria-label={isVideo ? "Open video" : "Open photo"}
    >
      {isVideo ? (
        <>
          <span className="tile-video-media">
            {preview}
            <span className="tile-play">
              <PlayIcon width={12} height={12} />
            </span>
            {item.duration ? <span className="tile-duration">{formatDuration(item.duration)}</span> : null}
          </span>
          <span className="tile-video-name">{videoName}</span>
        </>
      ) : (
        preview
      )}
    </button>
  );
}
"""

if 'className="tile-video-name"' not in gallery:
    if GALLERY_OLD not in gallery:
        raise SystemExit("Patch target not found: gallery video tile layout")
    gallery = gallery.replace(GALLERY_OLD, GALLERY_NEW, 1)
    write_if_changed(gallery_path, gallery)

css_path = ROOT / "web/src/web.css"
css = css_path.read_text(encoding="utf-8")

CSS_OLD = """/* Video tiles with no preview show the file name in place of the image. */
.tile-fallback-named {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 8px 30px;
  text-align: center;
}

.tile-fallback-name {
  color: #475467;
  font-size: 11.5px;
  font-weight: 600;
  line-height: 1.3;
  max-width: 100%;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
  overflow-wrap: anywhere;
}
"""

CSS_NEW = """/* Video tiles: a smaller preview with the file name at the bottom. */
.tile-video {
  display: flex;
  flex-direction: column;
  background: #ffffff;
}

.tile-video-media {
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  width: 100%;
  overflow: hidden;
  background: #eceef2;
}

.tile-video-name {
  flex: 0 0 auto;
  display: block;
  width: 100%;
  box-sizing: border-box;
  padding: 4px 6px;
  border-top: 1px solid #eaecf0;
  background: #ffffff;
  color: #344054;
  font-size: 11px;
  font-weight: 600;
  line-height: 1.3;
  text-align: left;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
"""

if ".tile-video-name" not in css:
    if CSS_OLD not in css:
        raise SystemExit("Patch target not found: web.css video tile layout")
    css = css.replace(CSS_OLD, CSS_NEW, 1)
    write_if_changed(css_path, css)

index_path = ROOT / "web/index.html"
index = index_path.read_text(encoding="utf-8")
if "v=20261225d" not in index:
    index = index.replace("v=20261225c", "v=20261225d")
    write_if_changed(index_path, index)
