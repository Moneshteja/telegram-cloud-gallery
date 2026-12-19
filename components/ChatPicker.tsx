"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Spinner from "@/components/Spinner";
import { LogoIcon, LogoutIcon } from "@/components/icons";
import type { ChatInfo, UserInfo } from "@/lib/types";

type Props = {
  user: UserInfo | null;
  onSelected: () => Promise<void> | void;
  onLogout: () => Promise<void> | void;
};

export default function ChatPicker({ user, onSelected, onLogout }: Props) {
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
      const res = await fetch("/api/chats", { cache: "no-store" });
      const data = (await res.json()) as { chats?: ChatInfo[]; error?: string };
      if (!res.ok) throw new Error(data.error || "Could not load your chats.");
      setChats(data.chats ?? []);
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
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chatId: chat.id, title: chat.title }),
      });
      const data = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(data.error || "Could not select this chat.");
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

  return (
    <div className="center-screen">
      <div className="auth-wrap auth-wrap-wide">
        <div className="auth-brand">
          <div className="brand-mark brand-mark-lg">
            <LogoIcon width={30} height={30} />
          </div>
          <div>
            <div className="auth-brand-title">Choose your storage chat</div>
            <div className="auth-brand-sub">Pick the group or channel that holds your photos and videos</div>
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
                ? "No groups or channels found for this account. Join your storage group with this account first."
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
                  Signed in as <strong>{user.name}</strong>
                  {user.username ? ` (@${user.username})` : ""}
                </>
              ) : (
                "Signed in"
              )}
            </span>
            <button type="button" className="btn-link btn-link-danger" onClick={() => void handleLogout()} disabled={loggingOut}>
              <LogoutIcon width={14} height={14} /> {loggingOut ? "Disconnecting…" : "Disconnect"}
            </button>
          </div>
        </div>

        <p className="auth-foot">Do not see your group? Make sure this Telegram account is a member of it, then press Refresh.</p>
      </div>
    </div>
  );
}
