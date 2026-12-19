"use client";

import { useState } from "react";
import Spinner from "@/components/Spinner";
import { LogoIcon } from "@/components/icons";

type Step = "creds" | "code" | "password";

type ApiResult = {
  status?: "ok" | "password_needed";
  flowId?: string;
  hint?: string | null;
  error?: string;
};

export default function Setup({ initialError, onDone }: { initialError?: string | null; onDone: () => Promise<void> | void }) {
  const [step, setStep] = useState<Step>("creds");
  const [apiId, setApiId] = useState("");
  const [apiHash, setApiHash] = useState("");
  const [phone, setPhone] = useState("");
  const [flowId, setFlowId] = useState("");
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [hint, setHint] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(initialError ?? null);
  const [busy, setBusy] = useState(false);

  async function post(url: string, body: unknown): Promise<ApiResult> {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = (await res.json().catch(() => ({}))) as ApiResult;
    if (!res.ok) throw new Error(data.error || "Something went wrong. Try again.");
    return data;
  }

  async function submitCreds(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const data = await post("/api/auth/start", { apiId, apiHash, phone });
      if (!data.flowId) throw new Error("Telegram did not start the login. Try again.");
      setFlowId(data.flowId);
      setCode("");
      setPassword("");
      setStep("code");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong. Try again.");
    } finally {
      setBusy(false);
    }
  }

  async function submitCode(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const data = await post("/api/auth/code", { flowId, code });
      if (data.status === "password_needed") {
        setHint(data.hint ?? null);
        setPassword("");
        setStep("password");
        return;
      }
      await onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong. Try again.");
    } finally {
      setBusy(false);
    }
  }

  async function submitPassword(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await post("/api/auth/password", { flowId, password });
      await onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong. Try again.");
    } finally {
      setBusy(false);
    }
  }

  function startOver() {
    setStep("creds");
    setFlowId("");
    setCode("");
    setPassword("");
    setHint(null);
    setError(null);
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
          {step === "creds" && (
            <form onSubmit={submitCreds}>
              <h1 className="card-title">Connect your Telegram account</h1>
              <p className="card-text">
                Cloud Gallery reads the photos and videos from your Telegram group. It signs in as your Telegram account
                through the Telegram API.
              </p>
              <div className="hint-box">
                Use the account that owns the bot and is a member of your storage group. A bot token cannot read old
                group messages. Your login stays on this server.
              </div>

              <label className="label" htmlFor="apiId">
                API ID
              </label>
              <input
                id="apiId"
                className="input"
                inputMode="numeric"
                autoComplete="off"
                placeholder="1234567"
                value={apiId}
                onChange={(e) => setApiId(e.target.value)}
                required
              />

              <label className="label" htmlFor="apiHash">
                API hash
              </label>
              <input
                id="apiHash"
                className="input"
                autoComplete="off"
                spellCheck={false}
                placeholder="32 letters and numbers"
                value={apiHash}
                onChange={(e) => setApiHash(e.target.value)}
                required
              />

              <label className="label" htmlFor="phone">
                Phone number
              </label>
              <input
                id="phone"
                className="input"
                type="tel"
                autoComplete="tel"
                placeholder="+1 415 555 0123"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                required
              />

              <p className="fine-print">
                Get the API ID and API hash at{" "}
                <a href="https://my.telegram.org/apps" target="_blank" rel="noreferrer">
                  my.telegram.org → API development tools
                </a>
                .
              </p>

              {error && <div className="error-box">{error}</div>}

              <button type="submit" className="btn btn-primary btn-block" disabled={busy}>
                {busy ? <Spinner small /> : null}
                {busy ? "Sending code…" : "Send login code"}
              </button>
            </form>
          )}

          {step === "code" && (
            <form onSubmit={submitCode}>
              <h1 className="card-title">Enter the login code</h1>
              <p className="card-text">
                Telegram sent a login code to your Telegram app (or by SMS) for <strong>{phone}</strong>. Enter it
                below.
              </p>

              <label className="label" htmlFor="code">
                Login code
              </label>
              <input
                id="code"
                className="input input-code"
                inputMode="numeric"
                autoComplete="one-time-code"
                placeholder="12345"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                autoFocus
                required
              />

              {error && <div className="error-box">{error}</div>}

              <button type="submit" className="btn btn-primary btn-block" disabled={busy}>
                {busy ? <Spinner small /> : null}
                {busy ? "Signing in…" : "Sign in"}
              </button>
              <button type="button" className="btn-link btn-block" onClick={startOver} disabled={busy}>
                Start over
              </button>
            </form>
          )}

          {step === "password" && (
            <form onSubmit={submitPassword}>
              <h1 className="card-title">Two-step verification</h1>
              <p className="card-text">Your account has a 2-step verification password. Enter it to finish the login.</p>
              {hint && <div className="hint-box">Password hint: {hint}</div>}

              <label className="label" htmlFor="password">
                Password
              </label>
              <input
                id="password"
                className="input"
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoFocus
                required
              />

              {error && <div className="error-box">{error}</div>}

              <button type="submit" className="btn btn-primary btn-block" disabled={busy}>
                {busy ? <Spinner small /> : null}
                {busy ? "Checking…" : "Unlock and continue"}
              </button>
              <button type="button" className="btn-link btn-block" onClick={startOver} disabled={busy}>
                Start over
              </button>
            </form>
          )}
        </div>

        <p className="auth-foot">Read-only: the app never deletes or changes anything in your Telegram chat.</p>
      </div>
    </div>
  );
}
