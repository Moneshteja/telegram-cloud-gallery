#!/usr/bin/env python3
"""One-time source fix: add cross-device sync of Telegram accounts to web/src/account.ts.

Safe to run more than once. Each change is checked: the old text must be present
exactly once, or the new text must already be there. Any other state is an error.
"""
from pathlib import Path
import sys

path = Path(__file__).resolve().parents[1] / "src" / "account.ts"
text = path.read_text(encoding="utf-8")
changed = False

CHANGES = [
    (
        '''import { AppError } from "./errors";
import * as localBot from "./localBot";''',
        '''import { getAuthToken, loadTgAccounts, saveTgAccounts, type TgAccountPayload } from "./api";
import { AppError } from "./errors";
import * as localBot from "./localBot";''',
    ),
    (
        '''function saveAccountsToStorage(): void {
  try {
    const arr: SavedAccount[] = accountOrder
      .map((id) => accounts.get(id))
      .filter((a): a is Account => Boolean(a))
      .map((a) => ({ id: a.id, session: a.session, user: a.user, selectedChatIds: a.selectedChatIds, serverSync: a.serverSync }));
    localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(arr));
  } catch {
    /* ignore */
  }
}

loadAccountsFromStorage();''',
        '''function saveAccountsToStorage(pushToServer = true): void {
  try {
    const arr: SavedAccount[] = accountOrder
      .map((id) => accounts.get(id))
      .filter((a): a is Account => Boolean(a))
      .map((a) => ({ id: a.id, session: a.session, user: a.user, selectedChatIds: a.selectedChatIds, serverSync: a.serverSync }));
    localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(arr));
  } catch {
    /* ignore */
  }
  if (pushToServer) scheduleServerPush();
}

/* ------------------------------ server sync ------------------------------ */
// Telegram accounts are saved on the server for the signed-in site account, so the
// same Telegram accounts show up on every device. Bots stay in this browser only.
let serverSyncActive = false;
let serverPushTimer: ReturnType<typeof setTimeout> | null = null;
let serverPushRunning = false;
let serverPushAgain = false;

function isSyncableAccount(acc: Account | undefined): acc is Account {
  return Boolean(acc && acc.session && !String(acc.id).startsWith("pending:") && !acc.loginClient);
}

function serverAccountsPayload(): TgAccountPayload[] {
  return accountOrder
    .map((id) => accounts.get(id))
    .filter(isSyncableAccount)
    .map((a) => ({ id: a.id, session: a.session, user: a.user, selectedChatIds: a.selectedChatIds }));
}

function scheduleServerPush(delay = 800): void {
  if (!serverSyncActive || !getAuthToken()) return;
  if (serverPushTimer !== null) clearTimeout(serverPushTimer);
  serverPushTimer = setTimeout(() => {
    serverPushTimer = null;
    void pushAccountsToServer();
  }, delay);
}

async function pushAccountsToServer(): Promise<void> {
  if (!serverSyncActive || !getAuthToken()) return;
  if (serverPushRunning) { serverPushAgain = true; return; }
  serverPushRunning = true;
  try {
    const payload = serverAccountsPayload();
    await saveTgAccounts(payload);
    for (const a of accounts.values()) {
      if (isSyncableAccount(a)) a.serverSync = true;
    }
    // Store the synced flag locally without starting another push.
    saveAccountsToStorage(false);
  } catch {
    /* Offline or signed out: the next change or the next page load tries again. */
  } finally {
    serverPushRunning = false;
    if (serverPushAgain) {
      serverPushAgain = false;
      scheduleServerPush(300);
    }
  }
}

// Load the Telegram accounts saved for this site account and merge them with the
// accounts in this browser. Must be called after sign-in, before the first status load.
async function loadAccountsFromServer(): Promise<void> {
  serverSyncActive = false;
  let remote: TgAccountPayload[];
  try {
    remote = await loadTgAccounts();
  } catch {
    // Server not reachable (or an older server): keep working with local accounts.
    return;
  }
  serverSyncActive = true;
  let changed = false;
  const kept = new Set<string>();
  for (const r of remote) {
    if (!r || !r.id || !r.session) continue;
    kept.add(String(r.id));
    const existing = accounts.get(String(r.id));
    if (existing) {
      if (existing.session !== r.session) {
        if (existing.client) { try { existing.client.disconnect(); } catch { /* ignore */ } existing.client = null; }
        existing.session = r.session;
        existing.me = null;
        changed = true;
      }
      existing.user = r.user || existing.user;
      const merged = Array.from(new Set([...(existing.selectedChatIds || []), ...(Array.isArray(r.selectedChatIds) ? r.selectedChatIds : [])]));
      if (merged.length !== existing.selectedChatIds.length) {
        existing.selectedChatIds = merged;
        changed = true;
      }
      existing.serverSync = true;
    } else {
      accounts.set(r.id, {
        id: r.id,
        session: r.session,
        user: r.user || null,
        selectedChatIds: Array.isArray(r.selectedChatIds) ? r.selectedChatIds : [],
        serverSync: true,
        client: null,
        me: null,
        loginClient: null,
        loginPhone: "",
        loginHash: "",
        needsPassword: false,
        passwordHint: "",
      });
      if (!accountOrder.includes(r.id)) accountOrder.push(r.id);
      changed = true;
    }
  }
  // Accounts that were never uploaded (added before sync worked, or while offline)
  // stay here and go up to the server. Accounts already known to the server and now
  // missing from it were removed on another device, so remove them here too.
  for (const id of [...accountOrder]) {
    if (kept.has(id)) continue;
    const acc = accounts.get(id);
    if (!acc) continue;
    if (acc.loginClient || String(id).startsWith("pending:")) continue;
    if (isSyncableAccount(acc) && !acc.serverSync) {
      kept.add(id);
      continue;
    }
    accounts.delete(id);
    const idx = accountOrder.indexOf(id);
    if (idx >= 0) accountOrder.splice(idx, 1);
    void clearAccountData(id);
    changed = true;
  }
  if (changed) saveAccountsToStorage(false);
  const payload = serverAccountsPayload();
  if (payload.length > 0 && payload.some((p) => { const a = accounts.get(p.id); return a && !a.serverSync; })) {
    // First migration from this device: upload the local accounts.
    await pushAccountsToServer();
  } else if (payload.length === 0 && remote.length > 0) {
    // Every account was removed here (or on another device); tell the server.
    await pushAccountsToServer();
  } else if (payload.length > 0 && remote.length === 0) {
    await pushAccountsToServer();
  }
}

loadAccountsFromStorage();''',
    ),
    (
        '''connectedAccounts.push({ id: acc.id, name: acc.user?.name || "Telegram user", username: acc.user?.username || null, serverSync: false });''',
        '''connectedAccounts.push({ id: acc.id, name: acc.user?.name || "Telegram user", username: acc.user?.username || null, serverSync: !!acc.serverSync });''',
    ),
    (
        '''async function resetLocalAccountData(): Promise<void> {
  for (const id of [...accountOrder]) {''',
        '''async function resetLocalAccountData(): Promise<void> {
  serverSyncActive = false;
  if (serverPushTimer !== null) { clearTimeout(serverPushTimer); serverPushTimer = null; }
  for (const id of [...accountOrder]) {''',
    ),
    (
        '''  async logout(): Promise<void> {
    for (const id of [...accountOrder]) removeAccountInternal(id);
    localBot.clearLocalBots();''',
        '''  async logout(): Promise<void> {
    // Logging out of this device must not remove the accounts saved on the server.
    serverSyncActive = false;
    if (serverPushTimer !== null) { clearTimeout(serverPushTimer); serverPushTimer = null; }
    for (const id of [...accountOrder]) removeAccountInternal(id);
    localBot.clearLocalBots();''',
    ),
    (
        '''  setAccountServerSync(id: string, enabled: boolean): Promise<void>;
  syncAccountToServer(id: string): Promise<void>;''',
        '''  setAccountServerSync(id: string, enabled: boolean): Promise<void>;
  syncAccountToServer(id: string): Promise<void>;
  syncFromServer(): Promise<void>;''',
    ),
    (
        '''  async setAccountServerSync(id: string, _enabled: boolean): Promise<void> {
    const acc = accounts.get(id);
    if (!acc) return;
    acc.serverSync = false;
    saveAccountsToStorage();
  },

  async syncAccountToServer(_id: string): Promise<void> {
    /* Accounts and sessions never go to the server. */
  },''',
        '''  // Accounts are always saved to the signed-in site account when possible.
  async setAccountServerSync(id: string, enabled: boolean): Promise<void> {
    const acc = accounts.get(id);
    if (!acc) return;
    acc.serverSync = enabled;
    saveAccountsToStorage();
  },

  async syncAccountToServer(_id: string): Promise<void> {
    await pushAccountsToServer();
  },

  async syncFromServer(): Promise<void> {
    await loadAccountsFromServer();
  },''',
    ),
]


def apply(old, new):
    global text, changed
    if new in text:
        return  # already applied
    count = text.count(old)
    if count != 1:
        print(f"ERROR: expected the old text once, found {count}: {old.splitlines()[0][:70]!r}", file=sys.stderr)
        sys.exit(1)
    text = text.replace(old, new, 1)
    changed = True


for old, new in CHANGES:
    apply(old, new)

if changed:
    path.write_text(text, encoding="utf-8")
print("changed:", changed)
