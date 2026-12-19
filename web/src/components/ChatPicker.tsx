"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Spinner from "../../../components/Spinner";
import { LogoIcon, LogoutIcon } from "../../../components/icons";
import { backend } from "../backend";
import type { ChatInfo, UserInfo } from "../types";

type Props = {
  user: UserInfo | null;
  onSelected: () => Promise<void> | void;
  onLogout: () => Promise<void> | void;
  onSiteLogout?: () => Promise<void> | void;
};

export default function ChatPicker({ user, onSelected, onLogout, onSiteLogout }: Props) {
  const [chats, setChats] = useState<ChatInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [selecting, setSelecting] = useState<string | null>(null);
  const [loggingOut, setLoggingOut] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await backend.listChats();
      setChats(list);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load your chats.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const filtered = useMemo(() => {
    const f = filter.trim().toLowerCase();
    if (!f) return chats;
    return chats.filter((c) => c.title.toLowerCase().includes(f) || (c.username || "").toLowerCase().includes(f));
  }, [chats, filter]);

  async function choose(chat: ChatInfo) {
    setSelecting(chat.id);
    setError(null);
    try {
      await backend.selectChat(chat.id, chat.title);
      await onSelected();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not select this chat.");
      setSelecting(null);
    }
  }

  async function handleLogout() {
    setLoggingOut(true);
    try {
      await onLogout();
    } finally {
      setLoggingOut(false);
    }
  }

  async function handleSiteLogout() {
    if (!onSiteLogout) return;
    setLoggingOut(true);
    try {
      await onSiteLogout();
    } finally {
      setLoggingOut(false);
    }
  }

  return (
    <div className="center-screen">
      <div className="auth-wrap auth-wrap-wide">
        <div className="auth-brand">
          <div className="brand-mark brand-mark-lg">
            <LogoIcon width={30} height={30} />
          </div>
          <div>
            <div className="auth-brand-title">Choose a chat your account can see</div>
            <div className="auth-brand-sub">Pick the channel or group that holds your photos and videos</div>
          </div>
        </div>

        <div className="card card-list">
          <div className="chat-list-top">
            <input
              className="input"
              placeholder="Filter chats…"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              aria-label="Filter chats"
            />
            <button type="button" className="btn btn-secondary" onClick={() => void load()} disabled={loading}>
              Refresh
            </button>
          </div>

          {error && <div className="error-box">{error}</div>}

          {loading ? (
            <div className="chat-loading">
              <Spinner />
              <span>Loading your chats…</span>
            </div>
          ) : filtered.length === 0 ? (
            <div className="chat-empty">
              {chats.length === 0
                ? "No chats found yet. A bot only sees messages that people send to it. It cannot see messages that the bot itself sent. Forward a post from your group to your bot in a private chat, or post from your own account, then press Refresh."
                : "No chat matches this filter."}
            </div>
          ) : (
            <ul className="chat-list">
              {filtered.map((chat) => (
                <li key={chat.id}>
                  <button
                    type="button"
                    className="chat-row"
                    onClick={() => void choose(chat)}
                    disabled={selecting !== null}
                  >
                    <span className="avatar" aria-hidden>
                      {chat.title.trim().charAt(0).toUpperCase() || "?"}
                    </span>
                    <span className="chat-info">
                      <span className="chat-title">{chat.title}</span>
                      <span className="chat-meta">
                        {chat.kind === "channel" ? "Channel" : "Group"}
                        {chat.username ? ` · @${chat.username}` : ""}
                        {chat.members ? ` · ${chat.members.toLocaleString()} members` : ""}
                      </span>
                    </span>
                    {selecting === chat.id ? <Spinner small /> : <span className="chat-open">Open</span>}
                  </button>
                </li>
              ))}
            </ul>
          )}

          <div className="card-footer">
            <span className="signed-in">
              {user ? (
                <>
                  Connected account: <strong>{user.name}</strong>
                  {user.username ? ` (@${user.username})` : ""}
                </>
              ) : (
                "Bot connected"
              )}
            </span>
            <div className="chat-footer-actions">
              {onSiteLogout ? (
                <button type="button" className="btn-link" onClick={() => void handleSiteLogout()} disabled={loggingOut}>
                  Log out
                </button>
              ) : null}
              <button
                type="button"
                className="btn-link btn-link-danger"
                onClick={() => void handleLogout()}
                disabled={loggingOut}
              >
                <LogoutIcon width={14} height={14} /> {loggingOut ? "Disconnecting…" : "Disconnect account"}
              </button>
            </div>
          </div>
        </div>

        <p className="auth-foot">
          A bot only sees posts made after it joins the chat, and only posts from people. Messages the bot sent
          itself are not visible. Press Refresh after a new post to see the chat here.
        </p>
      </div>
    </div>
  );
}
