"use client";

import { useState } from "react";
import Spinner from "../../../components/Spinner";
import { LogoIcon } from "../../../components/icons";
import { backend } from "../backend";

function messageOf(err: unknown): string {
  return err instanceof Error && err.message ? err.message : "Something went wrong. Try again.";
}

export default function Setup({ initialError, onDone }: { initialError?: string | null; onDone: () => Promise<void> | void }) {
  const [token, setToken] = useState("");
  const [error, setError] = useState<string | null>(initialError ?? null);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await backend.loginWithToken(token);
      setToken("");
      await onDone();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="center-screen">
      <div className="auth-wrap">
        <div className="auth-brand">
          <div className="brand-mark brand-mark-lg">
            <LogoIcon width={30} height={30} />
          </div>
          <div>
            <div className="auth-brand-title">Cloud Gallery</div>
            <div className="auth-brand-sub">Your Telegram group, shown like a photo library</div>
          </div>
        </div>

        <div className="card">
          <form onSubmit={submit}>
            <h1 className="card-title">Connect your Telegram bot</h1>
            <p className="card-text">
              Cloud Gallery shows the photos and videos that your Telegram bot can see. It talks to Telegram from
              this phone with the bot token. No phone number, login code or password is needed.
            </p>
            <div className="hint-box">
              A bot only sees posts made after it joins the chat. In a channel, make the bot an admin. In a group,
              make the bot an admin, or turn off privacy mode in @BotFather. A bot cannot see messages that it
              sent itself. Telegram keeps bot updates for 24 hours, so open the app often and press Sync new.
            </div>

            <label className="label" htmlFor="token">
              Bot token
            </label>
            <input
              id="token"
              className="input"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder="123456789:AA…"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              required
            />

            <p className="fine-print">
              Get a bot token from <strong>@BotFather</strong> in Telegram. Send <strong>/newbot</strong>, follow the
              steps, and copy the token here. Then add the bot to your storage chat.
            </p>

            {error && <div className="error-box">{error}</div>}

            <button type="submit" className="btn btn-primary btn-block" disabled={busy}>
              {busy ? <Spinner small /> : null}
              {busy ? "Checking token…" : "Connect bot"}
            </button>
          </form>
        </div>

        <p className="auth-foot">Read-only: the app only reads updates and files. It never posts in your chat.</p>
      </div>
    </div>
  );
}
