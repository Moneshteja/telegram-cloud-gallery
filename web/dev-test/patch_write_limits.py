#!/usr/bin/env python3
"""Cut server database writes so the daily hosting limit is not reached.

Patches web/src/account.ts, web/src/components/Viewer.tsx and web/worker/index.mjs.
Safe to run more than once.
"""
from pathlib import Path


def patch(path, pairs):
    p = Path(path)
    text = p.read_text(encoding="utf-8")
    changed = False
    for old, new in pairs:
        if new in text:
            continue
        if old not in text:
            raise SystemExit(f"patch target not found in {path}")
        text = text.replace(old, new, 1)
        changed = True
    if changed:
        p.write_text(text, encoding="utf-8")
        print("patched", path)


# Telegram accounts: do not send the same account list to the server again.
patch("web/src/account.ts", [
    ("""let serverPushTimer: ReturnType<typeof setTimeout> | null = null;
let serverPushRunning = false;
let serverPushAgain = false;
""",
     """let serverPushTimer: ReturnType<typeof setTimeout> | null = null;
let serverPushRunning = false;
let serverPushAgain = false;
// Last payload sent to the server. The same payload is not sent again, so a
// reconnect or a page load with no changes does not write a database row.
let lastPushedAccountsJson: string | null = null;
"""),
    ("""    const payload = serverAccountsPayload();
    await saveTgAccounts(payload);
""",
     """    const payload = serverAccountsPayload();
    const payloadJson = JSON.stringify(payload);
    if (payloadJson !== lastPushedAccountsJson) {
      await saveTgAccounts(payload);
      lastPushedAccountsJson = payloadJson;
    }
"""),
    ("""async function resetLocalAccountData(): Promise<void> {
  serverSyncActive = false;
  if (serverPushTimer !== null)""",
     """async function resetLocalAccountData(): Promise<void> {
  serverSyncActive = false;
  lastPushedAccountsJson = null;
  if (serverPushTimer !== null)"""),
    ("""    // Logging out of this device must not remove the accounts saved on the server.
    serverSyncActive = false;
    if (serverPushTimer !== null)""",
     """    // Logging out of this device must not remove the accounts saved on the server.
    serverSyncActive = false;
    lastPushedAccountsJson = null;
    if (serverPushTimer !== null)"""),
])

# Viewer: save to the server right away when the user pauses, seeks, closes or ends.
patch("web/src/components/Viewer.tsx", [
    ("""function savePosition(item: MediaItem, seconds: number | null): void {
  saveVideoPosition(positionKey(item), seconds);
}""",
     """function savePosition(item: MediaItem, seconds: number | null, flush = false): void {
  saveVideoPosition(positionKey(item), seconds, flush);
}"""),
    ("""        if (v && !v.ended && v.currentTime > 0.5) savePosition(currentItem, v.currentTime);""",
     """        if (v && !v.ended && v.currentTime > 0.5) savePosition(currentItem, v.currentTime, true);"""),
    ("""    const onHide = () => {
      const v = videoRef.current;
      if (v && !v.ended && v.currentTime > 0.5) savePosition(item, v.currentTime);
    };""",
     """    const onHide = () => {
      const v = videoRef.current;
      if (v && !v.ended && v.currentTime > 0.5) savePosition(item, v.currentTime, true);
    };"""),
    ("""                    onPause={() => {
                      setPlaying(false);
                      setShowControls(true);
                      const v = videoRef.current;
                      if (v && !v.ended && v.currentTime > 0.5) savePosition(item, v.currentTime);
                      syncPlayhead();
                    }}""",
     """                    onPause={() => {
                      setPlaying(false);
                      setShowControls(true);
                      const v = videoRef.current;
                      if (v && !v.ended && v.currentTime > 0.5) savePosition(item, v.currentTime, true);
                      syncPlayhead();
                    }}"""),
    ("""                    onSeeking={syncPlayhead}
                    onSeeked={syncPlayhead}
                    onEnded={() => { savePosition(item, null); setPlaying(false); setShowControls(true); }}""",
     """                    onSeeking={syncPlayhead}
                    onSeeked={() => {
                      syncPlayhead();
                      const v = videoRef.current;
                      if (v && !v.ended && v.currentTime > 0.5) savePosition(item, v.currentTime, true);
                    }}
                    onEnded={() => { savePosition(item, null, true); setPlaying(false); setShowControls(true); }}"""),
])

# Server: skip the database write when the saved data did not change.
patch("web/worker/index.mjs", [
    ("""  const accounts = cleanTgAccounts(body.accounts);
  const payload = { accounts, updatedAt: Date.now() };
  await setSetting(env, tgSettingKey(session), await encryptTg(env, payload));
  return json({ ok: true, updatedAt: payload.updatedAt, count: accounts.length });""",
     """  const accounts = cleanTgAccounts(body.accounts);
  // Skip the database write when the saved accounts did not change.
  const raw = await getSetting(env, tgSettingKey(session));
  const prev = raw ? await decryptTg(env, raw) : null;
  if (prev && JSON.stringify(cleanTgAccounts(prev.accounts)) === JSON.stringify(accounts)) {
    return json({ ok: true, updatedAt: prev.updatedAt || Date.now(), count: accounts.length });
  }
  const payload = { accounts, updatedAt: Date.now() };
  await setSetting(env, tgSettingKey(session), await encryptTg(env, payload));
  return json({ ok: true, updatedAt: payload.updatedAt, count: accounts.length });"""),
    ("""  const merged = mergePositions(cleanPositions(prev?.positions), incoming);
  const payload = { positions: merged, updatedAt: Date.now() };
  await setSetting(env, posSettingKey(session), await encryptPos(env, payload));
  return json({ ok: true, updatedAt: payload.updatedAt, count: Object.keys(merged).length, positions: merged });""",
     """  const merged = mergePositions(cleanPositions(prev?.positions), incoming);
  // Skip the database write when nothing changed: an older or repeated position
  // must not cost a row write.
  if (prev && JSON.stringify(cleanPositions(prev.positions)) === JSON.stringify(merged)) {
    return json({ ok: true, updatedAt: prev.updatedAt || Date.now(), count: Object.keys(merged).length, positions: merged });
  }
  const payload = { positions: merged, updatedAt: Date.now() };
  await setSetting(env, posSettingKey(session), await encryptPos(env, payload));
  return json({ ok: true, updatedAt: payload.updatedAt, count: Object.keys(merged).length, positions: merged });"""),
])
