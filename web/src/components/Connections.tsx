"use client";

import { useCallback, useEffect, useState } from "react";
import Spinner from "../../../components/Spinner";
import { backend } from "../backend";
import * as localBot from "../localBot";
import type { ChatInfo, StatusResponse, UserInfo } from "../types";

export default function Connections({ onRefreshStatus, onSiteLogout }: { onRefreshStatus: () => Promise<void> | void; onSiteLogout: () => Promise<void> | void }) {
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  // Add-account flow
  const [adding, setAdding] = useState(false);
  const [phone, setPhone] = useState("");
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [codeSent, setCodeSent] = useState(false);
  const [needsPassword, setNeedsPassword] = useState(false);
  const [passwordHint, setPasswordHint] = useState("");
  const [isCodeViaApp, setIsCodeViaApp] = useState(false);
  const [busy, setBusy] = useState(false);

  // Chat selection per account
  const [activeAccountId, setActiveAccountId] = useState<string | null>(null);
  const [chats, setChats] = useState<ChatInfo[]>([]);
  const [loadingChats, setLoadingChats] = useState(false);
  const [chatFilter, setChatFilter] = useState("");

  // Bots
  const [bots, setBots] = useState<any[]>([]);
  const [activeBotId, setActiveBotIdState] = useState<string | null>(null);
  const [botTokenInput, setBotTokenInput] = useState("");
  const [botConnecting, setBotConnecting] = useState(false);
  const [botError, setBotError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const data = await backend.getStatus();
      setStatus(data);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load connections.");
    } finally {
      setLoading(false);
    }
  }, []);

  const loadBots = useCallback(async () => {
    try {
      setBots(localBot.listBots());
      setActiveBotIdState(localBot.activeBotId());
    } catch { /* ignore */ }
  }, []);

  useEffect(() => { void refresh(); void loadBots(); }, [refresh, loadBots]);

  async function startAdd() {
    setAdding(true);
    setPhone(""); setCode(""); setPassword(""); setCodeSent(false); setNeedsPassword(false); setPasswordHint(""); setError(null); setMessage(null);
  }

  async function sendCode(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      const result = await (backend as any).beginLogin(phone);
      setCodeSent(true);
      setIsCodeViaApp(result.isCodeViaApp);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not send code.");
    } finally { setBusy(false); }
  }

  async function verifyCode(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      const result = await (backend as any).submitCode(code);
      if (result.needsPassword) { setNeedsPassword(true); setPasswordHint(result.hint || ""); return; }
      setCode(""); setPassword(""); setCodeSent(false); setNeedsPassword(false);
      setAdding(false);
      setMessage("Account connected.");
      await refresh();
      await onRefreshStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not verify code.");
    } finally { setBusy(false); }
  }

  async function verifyPassword(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      await (backend as any).submitPassword(password);
      setPassword(""); setCode(""); setCodeSent(false); setNeedsPassword(false);
      setAdding(false);
      setMessage("Account connected.");
      await refresh();
      await onRefreshStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not sign in.");
    } finally { setBusy(false); }
  }

  function cancelAdd() {
    (backend as any).cancelLogin();
    setAdding(false);
  }

  async function removeAccount(id: string) {
    if (!window.confirm("Disconnect this account and delete its cached media?")) return;
    (backend as any).removeAccount(id);
    await refresh();
    await onRefreshStatus();
    setMessage("Account removed.");
  }

  async function loadChatsFor(accountId: string) {
    setActiveAccountId(accountId);
    setLoadingChats(true);
    setChats([]);
    try {
      const list = await backend.listChats();
      setChats(list.filter((c) => c.accountId === accountId));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load chats.");
    } finally {
      setLoadingChats(false);
    }
  }

  async function chooseChat(chat: ChatInfo) {
    try {
      await backend.selectChat(chat.id, chat.title);
      setMessage(`Selected chat: ${chat.title}`);
      await refresh();
      await onRefreshStatus();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not select chat.");
    }
  }

  async function connectBot() {
    const token = botTokenInput.trim();
    if (!token) { setBotError("Enter the bot token from @BotFather."); return; }
    setBotConnecting(true); setBotError(null);
    try {
      await localBot.connectBot(token);
      setBotTokenInput("");
      setMessage("Bot connected in this browser.");
      await loadBots();
      await refresh();
      await onRefreshStatus();
    } catch (e) {
      setBotError(e instanceof Error ? e.message : "Could not connect the bot.");
    }
    finally { setBotConnecting(false); }
  }

  async function setActiveBot(id: string) {
    try {
      localBot.setActiveBot(id);
      await loadBots();
      await refresh();
      await onRefreshStatus();
      setMessage("Active bot changed.");
    } catch { /* ignore */ }
  }

  async function removeBot(id: string) {
    if (!window.confirm("Disconnect this bot?")) return;
    try {
      localBot.disconnectBot(id);
      await loadBots();
      await refresh();
      await onRefreshStatus();
      setMessage("Bot disconnected.");
    } catch { /* ignore */ }
  }

  const filteredChats = chats.filter((c) => {
    const f = chatFilter.trim().toLowerCase();
    if (!f) return true;
    return c.title.toLowerCase().includes(f) || (c.username || "").toLowerCase().includes(f);
  });

  if (loading) return <div className="center-screen"><Spinner /></div>;

  // Bots are listed separately above; keep them out of the account list so a bot
  // is not treated as a local account.
  const accounts = (status?.accounts || []).filter((a) => !String(a?.id || "").startsWith("bot:"));

  return (
    <div className="app">
      <header className="app-header">
        <div className="brand">
          <div className="brand-text">
            <div className="brand-title">Connections</div>
            <div className="brand-sub">Manage Telegram accounts</div>
          </div>
        </div>
        <div className="header-actions">
          <button type="button" className="btn btn-secondary" onClick={() => void onSiteLogout()}>Log out</button>
        </div>
      </header>
      <main className="content">
        {error ? <div className="error-box">{error}</div> : null}
        {message ? <div className="empty-state" style={{ padding: 12 }}>{message}</div> : null}

        <section className="card" style={{ margin: 16, padding: 16 }}>
          <h3>Connected bots</h3>
          <p className="card-text" style={{ fontSize: 13 }}>The bot token and its gallery stay in this browser. Nothing about the bot is saved on our server.</p>
          {bots.length === 0 ? <p>No bots connected yet.</p> : (
            <ul style={{ listStyle: "none", padding: 0 }}>
              {bots.map((b) => (
                <li key={b.id} style={{ marginBottom: 8, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <strong>{b.user?.name || "bot"}</strong>
                  {b.user?.username ? <span>(@{b.user.username})</span> : null}
                  <span style={{ color: "#999", fontSize: 12 }}>● Stored in this browser</span>
                  {b.id === activeBotId ? <span style={{ color: "green" }}>active</span> : (
                    <button type="button" className="btn btn-secondary" onClick={() => void setActiveBot(b.id)}>Make active</button>
                  )}
                  <button type="button" className="btn btn-secondary" onClick={() => void removeBot(b.id)}>Disconnect</button>
                </li>
              ))}
            </ul>
          )}
          <div style={{ display: "flex", gap: 8, marginTop: 8, flexWrap: "wrap" }}>
            <input className="input" type="password" placeholder="Bot token from @BotFather" value={botTokenInput} onChange={(e) => setBotTokenInput(e.target.value)} style={{ flex: 1, minWidth: 200 }} />
            <button type="button" className="btn btn-primary" onClick={() => void connectBot()} disabled={botConnecting}>{botConnecting ? <Spinner small /> : null} Connect bot</button>
          </div>
          {botError ? <div className="error-box" style={{ marginTop: 8 }}>{botError}</div> : null}
        </section>

        <section className="card" style={{ margin: 16, padding: 16 }}>
          <h3>Connected accounts</h3>
          <p className="card-text" style={{ fontSize: 13 }}>
            Telegram accounts and chosen chats are saved to your sign-in account, so they show on every device where you sign in. Bot tokens and media data stay in this browser.
          </p>
          {accounts.length === 0 ? <p>No accounts connected yet.</p> : (
            <ul style={{ listStyle: "none", padding: 0 }}>
              {accounts.map((a) => (
                <li key={a.id} style={{ marginBottom: 8, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <strong>{a.name}</strong>
                  {a.username ? <span>(@{a.username})</span> : null}
                  <span style={{ color: "#999", fontSize: 12 }}>{a.serverSync ? "● Synced with your sign-in account" : "● Local only (this browser)"}</span>
                  <button type="button" className="btn btn-secondary" onClick={() => void loadChatsFor(a.id)}>Choose chats</button>
                  <button type="button" className="btn btn-secondary" onClick={() => void removeAccount(a.id)}>Disconnect</button>
                </li>
              ))}
            </ul>
          )}
          {!adding ? (
            <button type="button" className="btn btn-primary" onClick={() => void startAdd()}>Add account</button>
          ) : null}
        </section>

        {adding ? (
          <section className="card" style={{ margin: 16, padding: 16 }}>
            <h3>Add Telegram account</h3>
            {!codeSent ? (
              <form onSubmit={sendCode}>
                <label className="label" htmlFor="phone">Phone number</label>
                <input id="phone" className="input" autoComplete="tel" inputMode="tel" placeholder="+1 555 0100" value={phone} onChange={(e) => setPhone(e.target.value)} required />
                {error ? <div className="error-box">{error}</div> : null}
                <button type="submit" className="btn btn-primary btn-block" disabled={busy}>{busy ? <Spinner small /> : null} Send login code</button>
                <button type="button" className="btn-link btn-block" onClick={cancelAdd}>Cancel</button>
              </form>
            ) : needsPassword ? (
              <form onSubmit={verifyPassword}>
                <h3>Two-step password</h3>
                {passwordHint ? <div className="hint-box">Hint: {passwordHint}</div> : null}
                <label className="label" htmlFor="password">Password</label>
                <input id="password" type="password" className="input" value={password} onChange={(e) => setPassword(e.target.value)} required />
                {error ? <div className="error-box">{error}</div> : null}
                <button type="submit" className="btn btn-primary btn-block" disabled={busy}>{busy ? <Spinner small /> : null} Sign in</button>
              </form>
            ) : (
              <form onSubmit={verifyCode}>
                <h3>Enter the login code</h3>
                <p className="card-text">{isCodeViaApp ? "Telegram sent the code to the Telegram app on another device." : "Telegram sent the code by SMS."}</p>
                <label className="label" htmlFor="code">Login code</label>
                <input id="code" className="input" inputMode="numeric" autoComplete="one-time-code" placeholder="12345" value={code} onChange={(e) => setCode(e.target.value)} required />
                {error ? <div className="error-box">{error}</div> : null}
                <button type="submit" className="btn btn-primary btn-block" disabled={busy}>{busy ? <Spinner small /> : null} Verify code</button>
              </form>
            )}
          </section>
        ) : null}

        {activeAccountId ? (
          <section className="card" style={{ margin: 16, padding: 16 }}>
            <h3>Choose chats for account</h3>
            <input className="input" placeholder="Filter chats…" value={chatFilter} onChange={(e) => setChatFilter(e.target.value)} style={{ marginBottom: 8 }} />
            {loadingChats ? <div style={{ display: "flex", alignItems: "center", gap: 8 }}><Spinner small /> Loading chats…</div> : (
              <ul className="chat-list" style={{ maxHeight: 240, overflow: "auto", paddingLeft: 0 }}>
                {filteredChats.map((chat) => (
                  <li key={chat.id} style={{ listStyle: "none", marginBottom: 4 }}>
                    <button type="button" className="btn btn-secondary" style={{ width: "100%", textAlign: "left" }} onClick={() => void chooseChat(chat)} disabled={busy}>
                      {chat.title}{chat.username ? ` (@${chat.username})` : ""}
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <button type="button" className="btn-link" onClick={() => setActiveAccountId(null)} style={{ marginTop: 8 }}>Close</button>
          </section>
        ) : null}
      </main>
    </div>
  );
}
