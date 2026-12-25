"use client";

import {
  audioTitle,
  fmtAudioTime,
  seekAudio,
  stopAudio,
  toggleAudioPlay,
  useAudioPlayerState,
} from "../audioPlayer";

// Small bar at the bottom of the page. It shows while an audio file is loaded
// in the shared player, so the sound can be controlled after the viewer closes.
export default function AudioMiniPlayer() {
  const audio = useAudioPlayerState();
  const item = audio.item;
  if (!item) return null;
  const duration = audio.duration > 0 ? audio.duration : Number(item.duration) || 0;
  const value = duration > 0 ? Math.min(audio.currentTime, duration) : audio.currentTime;
  return (
    <div className="audio-mini" role="region" aria-label="Audio player">
      <button
        type="button"
        className="audio-mini-play"
        onClick={toggleAudioPlay}
        aria-label={audio.playing ? "Pause audio" : "Play audio"}
      >
        {audio.playing ? "Pause" : "Play"}
      </button>
      <div className="audio-mini-info">
        <div className="audio-mini-title">{audioTitle(item)}</div>
        <input
          type="range"
          className="audio-mini-seek"
          min={0}
          max={duration}
          step={0.1}
          value={value}
          onChange={(e) => seekAudio(Number(e.target.value))}
          aria-label="Seek audio"
        />
        <div className="audio-mini-time">
          {fmtAudioTime(audio.currentTime)} / {fmtAudioTime(duration)}
        </div>
      </div>
      <button
        type="button"
        className="audio-mini-close"
        onClick={stopAudio}
        aria-label="Stop audio"
        title="Stop audio"
      >
        ×
      </button>
    </div>
  );
}
