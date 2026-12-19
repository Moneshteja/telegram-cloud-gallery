"use client";

import { useState } from "react";
import Spinner from "../../../components/Spinner";
import { LogoIcon } from "../../../components/icons";
import { loginRequest, registerRequest } from "../api";

function messageOf(err: unknown): string {
  return err instanceof Error && err.message ? err.message : "Something went wrong. Try again.";
}

export default function Login({ onDone }: { onDone: () => void }) {
  const [mode, setMode] = useState<"login" | "register">("login");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  function switchMode(next: "login" | "register") {
    setMode(next);
    setError(null);
    setPassword("");
    setConfirm("");
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (mode === "register" && password !== confirm) {
      setError("The two passwords do not match.");
      return;
    }
    setBusy(true);
    try {
      if (mode === "register") {
        await registerRequest(username.trim(), password);
      } else {
        await loginRequest(username.trim(), password);
      }
      setPassword("");
      setConfirm("");
      onDone();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  const isRegister = mode === "register";

  return (
    <div className="center-screen">
      <div className="auth-wrap">
        <div className="auth-brand">
          <div className="brand-mark brand-mark-lg">
            <LogoIcon width={30} height={30} />
          </div>
          <div>
            <div className="auth-brand-title">Telegram Cloud Gallery</div>
            <div className="auth-brand-sub">Your Telegram group, shown like a photo library</div>
          </div>
        </div>

        <div className="card">
          <form onSubmit={submit}>
            <div style={{ display: "flex", gap: 8, marginBottom: 12 }}>
              <button
                type="button"
                className={`btn ${mode === "login" ? "btn-primary" : "btn-secondary"}`}
                style={{ flex: 1 }}
                onClick={() => switchMode("login")}
              >
                Sign in
              </button>
              <button
                type="button"
                className={`btn ${mode === "register" ? "btn-primary" : "btn-secondary"}`}
                style={{ flex: 1 }}
                onClick={() => switchMode("register")}
              >
                Create account
              </button>
            </div>

            <h1 className="card-title">{isRegister ? "Create your account" : "Sign in"}</h1>
            <p className="card-text">
              {isRegister
                ? "Make your own account. Your gallery starts empty and stays private to you."
                : "Sign in with your account. The owner signs in with the owner details."}
            </p>

            <label className="label" htmlFor="username">
              Username
            </label>
            <input
              id="username"
              className="input"
              name="username"
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              minLength={isRegister ? 3 : undefined}
              maxLength={isRegister ? 32 : undefined}
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              required
            />
            {isRegister ? (
              <p className="card-text" style={{ fontSize: 12, marginTop: 4 }}>
                3 to 32 characters. Use letters, numbers, dots, dashes or underscores.
              </p>
            ) : null}

            <label className="label" htmlFor="password">
              Password
            </label>
            <input
              id="password"
              className="input"
              name="password"
              type="password"
              autoComplete={isRegister ? "new-password" : "current-password"}
              minLength={isRegister ? 8 : undefined}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
            />

            {isRegister ? (
              <>
                <p className="card-text" style={{ fontSize: 12, marginTop: 4 }}>
                  At least 8 characters. Include an uppercase letter, a lowercase letter and a number.
                </p>

                <label className="label" htmlFor="confirm-password">
                  Confirm password
                </label>
                <input
                  id="confirm-password"
                  className="input"
                  name="confirm-password"
                  type="password"
                  autoComplete="new-password"
                  value={confirm}
                  onChange={(e) => setConfirm(e.target.value)}
                  required
                />
              </>
            ) : null}

            {error && <div className="error-box">{error}</div>}

            <button type="submit" className="btn btn-primary btn-block" disabled={busy}>
              {busy ? <Spinner small /> : null}
              {busy
                ? isRegister
                  ? "Creating account…"
                  : "Signing in…"
                : isRegister
                  ? "Create account"
                  : "Sign in"}
            </button>
          </form>
        </div>

        <p className="auth-foot">
          {isRegister ? "Already have an account? Choose Sign in above." : "New here? Choose Create account above."}
        </p>
      </div>
    </div>
  );
}
