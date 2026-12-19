"use client";

import { useCallback, useEffect, useState } from "react";
import Spinner from "../../../components/Spinner";
import { createUser, deleteUser, listUsers, type SessionUser } from "../api";

type UserRow = {
  id: string;
  username: string;
  role: string;
  createdAt: number | null;
  lastLoginAt: number | null;
  lastLoginIp: string | null;
  lastLoginUa: string | null;
  logins: { at: number | null; ip: string | null; ua: string | null }[];
};

function fmtTime(ms: number | null): string {
  if (!ms) return "Never";
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return String(ms);
  }
}

export default function Users({ currentUser, onSiteLogout }: { currentUser: SessionUser | null; onSiteLogout: () => Promise<void> | void }) {
  const [users, setUsers] = useState<UserRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState("user");
  const [creating, setCreating] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const isAdmin = currentUser?.role === "admin" || currentUser?.role === "owner";
  const isOwner = currentUser?.role === "owner";

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setUsers(await listUsers());
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load users.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    setCreating(true);
    setActionError(null);
    try {
      await createUser(username.trim(), password, role);
      setUsername("");
      setPassword("");
      setRole("user");
      await load();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Could not create the user.");
    } finally {
      setCreating(false);
    }
  }

  async function handleDelete(id: string, name: string) {
    if (!window.confirm(`Delete user "${name}"?`)) return;
    setActionError(null);
    try {
      await deleteUser(id);
      await load();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Could not delete the user.");
    }
  }

  if (!isAdmin) {
    return (
      <div className="center-screen">
        <div className="card">
          <h1 className="card-title">Not allowed</h1>
          <p className="card-text">You do not have access to user management.</p>
        </div>
      </div>
    );
  }

  return (
    <div className="app" style={{ padding: 16 }}>
      <header className="app-header" style={{ marginBottom: 12 }}>
        <div className="brand">
          <div className="brand-text">
            <div className="brand-title">Users</div>
            <div className="brand-sub">Create and manage sign-in accounts, and see where they signed in</div>
          </div>
        </div>
        <div className="header-actions">
          <button type="button" className="btn btn-secondary" onClick={() => void onSiteLogout()}>
            Log out
          </button>
        </div>
      </header>

      <main className="content">
        {actionError ? <div className="error-box">{actionError}</div> : null}

        <div className="card" style={{ marginBottom: 16 }}>
          <h2 className="card-title">Add a user</h2>
          <form onSubmit={handleCreate}>
            <label className="label" htmlFor="new-username">Username</label>
            <input id="new-username" className="input" value={username} onChange={(e) => setUsername(e.target.value)} required autoCapitalize="none" spellCheck={false} />

            <label className="label" htmlFor="new-password">Password</label>
            <input id="new-password" className="input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} required />

            {isOwner ? (
              <>
                <label className="label" htmlFor="new-role">Role</label>
                <select id="new-role" className="input" value={role} onChange={(e) => setRole(e.target.value)}>
                  <option value="user">Normal user</option>
                  <option value="admin">Admin</option>
                </select>
              </>
            ) : null}

            <button type="submit" className="btn btn-primary btn-block" disabled={creating} style={{ marginTop: 12 }}>
              {creating ? <Spinner small /> : null}
              {creating ? "Creating…" : "Create user"}
            </button>
          </form>
          <p className="card-text" style={{ marginTop: 8, fontSize: 12 }}>
            Password: 8 or more characters, with an uppercase letter, a lowercase letter and a number.
            Anyone can also create a normal account from the sign-in page. Admins can see and remove all accounts except the owner account.
            The list also shows the time, IP address and device of each sign-in. The gallery, bots and files of each user stay in their own browser and are not stored on the server.
          </p>
        </div>

        <div className="card">
          <h2 className="card-title">Existing users</h2>
          {loading ? (
            <div className="splash-text"><Spinner small /> Loading…</div>
          ) : error ? (
            <div className="error-box">{error}</div>
          ) : users.length === 0 ? (
            <p className="card-text">No extra users yet.</p>
          ) : (
            <ul style={{ listStyle: "none", padding: 0, margin: 0 }}>
              {users.map((u) => (
                <li key={u.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "8px 0", borderBottom: "1px solid var(--border, #eee)" }}>
                  <div style={{ minWidth: 0 }}>
                    <div>
                      <strong>{u.username}</strong>
                      <span style={{ marginLeft: 8, fontSize: 12, opacity: 0.7 }}>{u.role}</span>
                    </div>
                    <div style={{ fontSize: 12, opacity: 0.75, marginTop: 2 }}>
                      Created: {fmtTime(u.createdAt)} · Last sign-in: {fmtTime(u.lastLoginAt)}
                    </div>
                    {u.lastLoginAt ? (
                      <div style={{ fontSize: 12, opacity: 0.75 }}>
                        {u.lastLoginIp ? `IP: ${u.lastLoginIp} · ` : ""}Device: {u.lastLoginUa || "unknown"}
                      </div>
                    ) : null}
                    {u.logins && u.logins.length > 1 ? (
                      <details style={{ fontSize: 12, opacity: 0.8, marginTop: 2 }}>
                        <summary>Recent sign-ins ({u.logins.length})</summary>
                        <ul style={{ margin: "4px 0", paddingLeft: 18 }}>
                          {[...u.logins].reverse().map((l, i) => (
                            <li key={i}>
                              {fmtTime(l.at)}{l.ip ? ` · ${l.ip}` : ""}{l.ua ? ` · ${l.ua}` : ""}
                            </li>
                          ))}
                        </ul>
                      </details>
                    ) : null}
                  </div>
                  {u.username !== currentUser?.username ? (
                    <button type="button" className="btn btn-secondary" onClick={() => void handleDelete(u.id, u.username)}>
                      Delete
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          <button type="button" className="btn btn-secondary" onClick={() => void load()} style={{ marginTop: 12 }}>
            Refresh
          </button>
        </div>
      </main>
    </div>
  );
}
