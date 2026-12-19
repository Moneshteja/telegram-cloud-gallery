"use client";

import { useState } from "react";
import Spinner from "../../../components/Spinner";
import { LogoIcon } from "../../../components/icons";
import { accountBackend } from "../backend";

function messageOf(err: unknown): string {
  return err instanceof Error && err.message ? err.message : "Something went wrong. Try again.";
}

type Mode = "choose" | "account" | "bot";

export default function Setup({
  initialError,
  onDone,
  onSiteLogout,
}: {
  initialError?: string | null;
  onDone: () => Promise<void> | void;
  onSiteLogout?: () => Promise<void> | void;
}) {
  const [mode] = useState<Mode>("account");
  const [phone, setPhone] = useState("");
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [needsPassword, setNeedsPassword] = useState(false);
  const [passwordHint, setPasswordHint] = useState("");
  const [codeSent, setCodeSent] = useState(false);
  const [isCodeViaApp, setIsCodeViaApp] = useState(false);
  const [error, setError] = useState<string | null>(initialError ?? null);
  const [busy, setBusy] = useState(false);

  async function sendCode(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const result = await accountBackend.beginLogin(phone);
      setCodeSent(true);
      setIsCodeViaApp(result.isCodeViaApp);
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  async function verifyCode(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const result = await accountBackend.submitCode(code);
      if (result.needsPassword) {
        setNeedsPassword(true);
        setPasswordHint(result.hint || "");
        return;
      }
      setCode("");
      setPassword("");
      setCodeSent(false);
      setNeedsPassword(false);
      await onDone();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  async function verifyPassword(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await accountBackend.submitPassword(password);
      setPassword("");
      setCode("");
      setCodeSent(false);
      setNeedsPassword(false);
      await onDone();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  }


  if (mode === "account") {
    return (
      <div className="center-screen">
        <div className="auth-wrap">
          <div className="auth-brand">
            <div className="brand-mark brand-mark-lg">
              <LogoIcon width={30} height={30} />
            </div>
            <div>
              <div className="auth-brand-title">Connect a Telegram account</div>
              <div className="auth-brand-sub">Full chat history and original files</div>
            </div>
          </div>

          <div className="card">
            {!codeSent ? (
              <form onSubmit={sendCode}>
                <h1 className="card-title">Enter the phone number</h1>
                <p className="card-text">
                  Use a separate Telegram account. Telegram Telegram Telegram Telegram Telegram Telegram Telegram Telegram Telegram Telegram Cloud Gallery will only read and download media. It will never send,
                  delete, or change messages.
                </p>
                <label className="label" htmlFor="phone">Phone number</label>
                <input
                  id="phone"
                  className="input"
                  autoComplete="tel"
                  inputMode="tel"
                  placeholder="+1 555 0100"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  required
                />
                <p className="fine-print">
                  Include the country code, for example +1 for the US. Telegram will send a login code to this account.
                </p>
                {error && <div className="error-box">{error}</div>}
                <button type="submit" className="btn btn-primary btn-block" disabled={busy}>
                  {busy ? <Spinner small /> : null}
                  {busy ? "Sending code…" : "Send login code"}
                </button>
              </form>
            ) : needsPassword ? (
              <form onSubmit={verifyPassword}>
                <h1 className="card-title">Two-step password</h1>
                <p className="card-text">
                  This account has a two-step password. Enter it to finish the login.
                </p>
                {passwordHint ? <div className="hint-box">Hint: {passwordHint}</div> : null}
                <label className="label" htmlFor="password">Password</label>
                <input
                  id="password"
                  type="password"
                  className="input"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                />
                {error && <div className="error-box">{error}</div>}
                <button type="submit" className="btn btn-primary btn-block" disabled={busy}>
                  {busy ? <Spinner small /> : null}
                  {busy ? "Signing in…" : "Sign in"}
                </button>
              </form>
            ) : (
              <form onSubmit={verifyCode}>
                <h1 className="card-title">Enter the login code</h1>
                <p className="card-text">
                  {isCodeViaApp
                    ? "Telegram sent the code to the Telegram app on another device."
                    : "Telegram sent the code by SMS."}
                </p>
                <label className="label" htmlFor="code">Login code</label>
                <input
                  id="code"
                  className="input"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  placeholder="12345"
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  required
                />
                {error && <div className="error-box">{error}</div>}
                <button type="submit" className="btn btn-primary btn-block" disabled={busy}>
                  {busy ? <Spinner small /> : null}
                  {busy ? "Checking code…" : "Verify code"}
                </button>
              </form>
            )}
          </div>

          {onSiteLogout ? (
            <button type="button" className="btn-link btn-block setup-logout" onClick={() => void onSiteLogout()}>
              Log out
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  return null;
}
