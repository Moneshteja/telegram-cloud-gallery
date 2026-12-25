#!/usr/bin/env python3
"""One-time source fix: built-in audio player with background playback.

Patches:
  web/src/components/Viewer.tsx  audio items use the shared audio player panel
  web/src/main.tsx               mini player bar, stop audio on logout/user change

Safe to run more than once. Each change is checked: the old text must be present
exactly once, or the new text must already be there. Any other state is an error.
"""
from pathlib import Path
import sys

root = Path(__file__).resolve().parents[1]
changed = False


def apply(text, old, new):
    global changed
    if new in text:
        return text  # already applied
    count = text.count(old)
    if count != 1:
        print(f"ERROR: expected the old text once, found {count}: {old.splitlines()[0][:70]!r}", file=sys.stderr)
        sys.exit(1)
    changed = True
    return text.replace(old, new, 1)


# ------------------------------ Viewer ------------------------------
viewer_path = root / "src" / "components" / "Viewer.tsx"
viewer = viewer_path.read_text(encoding="utf-8")

viewer = apply(
    viewer,
    '''import { loadVideoPosition, saveVideoPosition } from "../positions";
import type { MediaItem } from "../types";''',
    '''import { loadVideoPosition, saveVideoPosition } from "../positions";
import {
  audioTitle,
  fmtAudioTime,
  openAudio,
  seekAudio,
  toggleAudioPlay,
  useAudioPlayerState,
} from "../audioPlayer";
import type { MediaItem } from "../types";''',
)

# Audio items are shown as soon as the file is fetched; their player panel waits
# for the audio itself.
viewer = apply(
    viewer,
    'if (item.kind !== "photo" && item.kind !== "video" && item.kind !== "audio") setLoaded(true);',
    'if (item.kind !== "photo" && item.kind !== "video") setLoaded(true);',
)

AUDIO_PANEL = '''function AudioPanel({ item }: { item: MediaItem }) {
  const audio = useAudioPlayerState();
  const active =
    !!audio.item &&
    audio.item.messageId === item.messageId &&
    (audio.item.accountId || "") === (item.accountId || "") &&
    (audio.item.chatId || "") === (item.chatId || "");
  const playing = active && audio.playing;
  const currentTime = active ? audio.currentTime : 0;
  const duration = active && audio.duration > 0 ? audio.duration : Number(item.duration) || 0;
  const error = active ? audio.error : null;
  const blocked = active ? audio.blocked : false;
  const value = duration > 0 ? Math.min(currentTime, duration) : currentTime;
  let note = "Keeps playing when you close this window or switch apps.";
  if (error) note = error;
  else if (blocked) note = "Tap Play to start the audio.";
  return (
    <div className="audio-player">
      <div className="audio-player-badge" aria-hidden="true">♪</div>
      <div className="audio-player-title">{audioTitle(item)}</div>
      <input
        type="range"
        className="audio-player-seek"
        min={0}
        max={duration}
        step={0.1}
        value={value}
        onChange={(e) => seekAudio(Number(e.target.value))}
        disabled={!active}
        aria-label="Seek audio"
      />
      <div className="audio-player-times">
        <span>{fmtAudioTime(currentTime)}</span>
        <span>{fmtAudioTime(duration)}</span>
      </div>
      <div className="audio-player-row">
        <button type="button" className="audio-player-btn" onClick={() => seekAudio(currentTime - 10)} disabled={!active} title="Back 10 seconds">-10</button>
        <button type="button" className="audio-player-btn main" onClick={toggleAudioPlay} disabled={!active} title={playing ? "Pause" : "Play"}>{playing ? "Pause" : "Play"}</button>
        <button type="button" className="audio-player-btn" onClick={() => seekAudio(currentTime + 10)} disabled={!active} title="Forward 10 seconds">+10</button>
      </div>
      <p className="audio-player-note">{note}</p>
    </div>
  );
}

'''

viewer = apply(
    viewer,
    "export default function Viewer({ items, index, onClose, onNavigate, onNeedMore }: Props) {",
    AUDIO_PANEL + "export default function Viewer({ items, index, onClose, onNavigate, onNeedMore }: Props) {",
)

viewer = apply(
    viewer,
    '''            ) : item.kind === "audio" ? (
              <audio
                key={item.id}
                className="viewer-media show"
                src={fileUrl}
                controls
                preload="auto"
                onLoadedMetadata={() => setLoaded(true)}
                onError={() => setMediaError("The audio could not be loaded.")}
              />''',
    '''            ) : item.kind === "audio" ? (
              <AudioPanel item={item} />''',
)

viewer = apply(
    viewer,
    "  // Close menus when clicking outside them.\n",
    '''  // Load the opened audio file into the shared audio player. Closing the viewer
  // does not stop it, so the audio keeps playing in the background.
  useEffect(() => {
    if (!item || item.kind !== "audio" || !fileUrl) return;
    openAudio(item, fileUrl);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item?.id, item?.kind, fileUrl]);

  // Close menus when clicking outside them.
''',
)

# ------------------------------ main.tsx ------------------------------
main_path = root / "src" / "main.tsx"
main = main_path.read_text(encoding="utf-8")

main = apply(
    main,
    '''import Gallery from "./components/Gallery";
import Login from "./components/Login";''',
    '''import AudioMiniPlayer from "./components/AudioMiniPlayer";
import Gallery from "./components/Gallery";
import Login from "./components/Login";''',
)

main = apply(
    main,
    '''import { clearLocalPositions, syncPositionsFromServer } from "./positions";''',
    '''import { clearLocalPositions, syncPositionsFromServer } from "./positions";
import { stopAudio } from "./audioPlayer";
import "./audio.css";''',
)

main = apply(
    main,
    '''          if (last !== null && last !== key) {
            await accountBackend.resetLocalData();
            clearLocalPositions();
          }''',
    '''          if (last !== null && last !== key) {
            await accountBackend.resetLocalData();
            clearLocalPositions();
            stopAudio();
          }''',
)

main = apply(
    main,
    '''                if (last !== null && last !== key) {
                  await accountBackend.resetLocalData();
                  clearLocalPositions();
                }''',
    '''                if (last !== null && last !== key) {
                  await accountBackend.resetLocalData();
                  clearLocalPositions();
                  stopAudio();
                }''',
)

main = apply(
    main,
    '''    function onUnauthorized() {
      setAuthed(false);''',
    '''    function onUnauthorized() {
      stopAudio();
      setAuthed(false);''',
)

main = apply(
    main,
    '''    if (prevUserRef.current !== null && prevUserRef.current !== key && key !== null) {
      void accountBackend.resetLocalData();
      clearLocalPositions();
    }''',
    '''    if (prevUserRef.current !== null && prevUserRef.current !== key && key !== null) {
      void accountBackend.resetLocalData();
      clearLocalPositions();
      stopAudio();
    }''',
)

main = apply(
    main,
    '''      void accountBackend.resetLocalData();
      clearLocalPositions();
      localStorage.removeItem("cg_last_user");''',
    '''      void accountBackend.resetLocalData();
      clearLocalPositions();
      stopAudio();
      localStorage.removeItem("cg_last_user");''',
)

main = apply(
    main,
    "if (rootEl) createRoot(rootEl).render(<Home />);",
    '''if (rootEl) {
  createRoot(rootEl).render(
    <>
      <Home />
      <AudioMiniPlayer />
    </>,
  );
}''',
)

if changed:
    viewer_path.write_text(viewer, encoding="utf-8")
    main_path.write_text(main, encoding="utf-8")
print("changed:", changed)
