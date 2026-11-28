// Admin panel: sign in, credit balance and usage, and all models (open/download/delete).
// Credentials and settings are not editable here: they live in server/.env.
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { api, ApiError, isActive, STATUS_LABEL, timeAgo, type Conversion, type Status } from "../api.ts";
import { Logo } from "../components/Logo.tsx";

interface Overview {
  balance: { balance: number; monthly_credits?: number; permanent_credits?: number } | null;
  balanceError: string | null;
  stats: { total: number; ready: number; failed: number; active: number; creditsThisMonth: number; today: number };
  settings: { dailyLimit: number };
}

const LOGIN = "/admin/login";
const DASHBOARD = "/admin";
const currentPath = () => window.location.pathname.replace(/\/+$/, "") || "/";

/** "/admin/login" shows the sign-in form; "/admin" shows the dashboard. Each sends you to the other when needed. */
export function Admin() {
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  const [path, setPath] = useState(currentPath);

  useEffect(() => {
    api.get("/api/admin/me").then(() => setSignedIn(true)).catch(() => setSignedIn(false));
    const onPop = () => setPath(currentPath());
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  const go = (to: string, replace = false) => {
    if (currentPath() !== to) window.history[replace ? "replaceState" : "pushState"](null, "", to);
    setPath(to);
  };

  // Unknown /admin/... addresses go to the dashboard; the guard below sends signed-out visitors to sign in.
  const want = path === LOGIN ? LOGIN : DASHBOARD;
  const target = signedIn === null ? null : signedIn ? DASHBOARD : LOGIN;
  useEffect(() => {
    if (target && want !== target) go(target, true);
    else if (path !== want) go(want, true);
  }, [target, want, path]);

  if (target === null || want !== target) return <div className="page center"><div className="spinner" aria-label="Loading" /></div>;
  return signedIn
    ? <Dashboard onSignOut={() => { setSignedIn(false); go(LOGIN); }} />
    : <Login admin onIn={() => { setSignedIn(true); go(DASHBOARD); }} />;
}

/** The one sign-in form: shown before any page of the app, and at "/admin/login" for the dashboard. */
export function Login({ onIn, admin = false }: { onIn: () => void; admin?: boolean }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.send("POST", "/api/admin/login", { email, password });
      onIn();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Sign-in failed.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="page login-page">
      <form className="login-card" onSubmit={(e) => void submit(e)}>
        {admin ? <Logo sub="Admin" /> : <Logo />}
        <h1>Sign in</h1>
        <label className="field">
          <span>Email</span>
          <input type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus />
        </label>
        <label className="field">
          <span>Password</span>
          <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
        </label>
        {error && <div className="note error" role="alert">{error}</div>}
        <button className="btn primary block" disabled={busy}>{busy ? "Signing in…" : "Sign in"}</button>
        {admin && <a className="back-link" href="/">Back to the converter</a>}
      </form>
    </div>
  );
}

function Dashboard({ onSignOut }: { onSignOut: () => void }) {
  const [ov, setOv] = useState<Overview | null>(null);
  const [rows, setRows] = useState<Conversion[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "ready" | "active" | "problem">("all");

  const load = useCallback(async () => {
    try {
      const [o, r] = await Promise.all([api.get<Overview>("/api/admin/overview"), api.get<Conversion[]>("/api/admin/conversions")]);
      setOv(o);
      setRows(r);
      setError(null);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) return onSignOut();
      setError(e instanceof ApiError ? e.message : "Could not load the dashboard.");
    }
  }, [onSignOut]);

  useEffect(() => { void load(); }, [load]);
  const anyActive = rows?.some((r) => isActive(r.status) || r.filesPending);
  useEffect(() => {
    if (!anyActive) return;
    const t = setInterval(() => void load(), 4000);
    return () => clearInterval(t);
  }, [anyActive, load]);

  const signOut = async () => {
    await api.send("POST", "/api/admin/logout").catch(() => {});
    onSignOut();
  };

  const visible = useMemo(() => (rows ?? []).filter((r) => {
    if (query && !r.name.toLowerCase().includes(query.toLowerCase())) return false;
    if (filter === "ready") return r.status === "ready";
    if (filter === "active") return isActive(r.status);
    if (filter === "problem") return r.status === "failed" || r.status === "unknown";
    return true;
  }), [rows, query, filter]);

  return (
    <div className="page admin">
      <header className="topbar">
        <Logo sub="Admin" />
        <nav className="topbar-nav">
          <a className="btn ghost sm" href="/">Open converter</a>
          <button type="button" className="btn ghost sm" onClick={() => void signOut()}>Sign out</button>
        </nav>
      </header>

      {error && <div className="note error admin-note" role="alert">{error}</div>}

      <section className="stats" aria-label="Overview">
        <div className="stat feature">
          <span>Credits available</span>
          <b>{ov?.balance ? ov.balance.balance.toLocaleString() : "—"}</b>
          <small>
            {ov?.balance
              ? `${(ov.balance.monthly_credits ?? 0).toLocaleString()} monthly + ${(ov.balance.permanent_credits ?? 0).toLocaleString()} permanent`
              : ov?.balanceError ?? "Loading…"}
          </small>
        </div>
        <div className="stat"><span>Models today</span><b>{ov ? ov.stats.today : "—"}</b><small>{ov ? `of ${ov.settings.dailyLimit} allowed per 24 h` : ""}</small></div>
        <div className="stat"><span>Credits used this month</span><b>{ov ? ov.stats.creditsThisMonth.toLocaleString() : "—"}</b><small>by this app</small></div>
        <div className="stat"><span>All models</span><b>{ov ? ov.stats.total : "—"}</b><small>{ov ? `${ov.stats.ready} ready · ${ov.stats.failed} failed${ov.stats.active ? ` · ${ov.stats.active} in progress` : ""}` : ""}</small></div>
      </section>

      <section className="card" aria-label="Models">
          <div className="card-head">
            <h2>Models</h2>
            <div className="filters">
              <input type="search" placeholder="Search by name" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search models" />
              <div className="pills" role="tablist" aria-label="Filter by status">
                {([["all", "All"], ["ready", "Ready"], ["active", "In progress"], ["problem", "Problems"]] as const).map(([v, l]) => (
                  <button key={v} type="button" role="tab" aria-selected={filter === v} className={filter === v ? "on" : ""} onClick={() => setFilter(v)}>{l}</button>
                ))}
              </div>
            </div>
          </div>
          {rows === null ? (
            <div className="table-empty"><div className="spinner" /></div>
          ) : visible.length === 0 ? (
            <div className="table-empty">{rows.length === 0 ? "No models yet. They appear here as soon as someone uses the converter." : "No models match this filter."}</div>
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr><th>Model</th><th>Status</th><th>Photos</th><th>Detail</th><th className="num">Credits</th><th>Created</th><th aria-label="Actions" /></tr>
                </thead>
                <tbody>
                  {visible.map((r) => <Row key={r.id} r={r} onDeleted={() => void load()} />)}
                </tbody>
              </table>
            </div>
          )}
      </section>
    </div>
  );
}

function StatusChip({ status, progress }: { status: Status; progress: number }) {
  const tone = status === "ready" ? "ok" : status === "failed" ? "err" : status === "unknown" ? "warn" : "busy";
  return <span className={`chip ${tone}`}>{STATUS_LABEL[status]}{status === "generating" ? ` ${progress}%` : ""}</span>;
}

function Row({ r, onDeleted }: { r: Conversion; onDeleted: () => void }) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const del = async () => {
    setBusy(true);
    try { await api.send("DELETE", `/api/admin/conversions/${r.id}`); onDeleted(); } finally { setBusy(false); setConfirm(false); }
  };
  return (
    <tr>
      <td>
        <a className="model-cell" href={`/?id=${r.id}`} title="Open in the converter">
          <span className="mini">{r.thumbnail && <img src={r.thumbnail} alt="" loading="lazy" />}</span>
          <span><b>{r.name}</b><small>{r.id.slice(0, 8)}</small></span>
        </a>
      </td>
      <td><StatusChip status={r.status} progress={r.progress} />{r.error && <small className="row-error" title={r.error}>{r.error}</small>}</td>
      <td>{r.imageCount}</td>
      <td>{r.options.detail === "high" ? "High" : "Standard"}</td>
      <td className="num">{r.credits ?? "—"}</td>
      <td title={new Date(r.createdAt).toLocaleString()}>{timeAgo(r.createdAt)}</td>
      <td className="actions">
        {r.downloads.glb && <a className="btn ghost xs" href={`${r.downloads.glb}?download`} download>GLB</a>}
        {confirm ? (
          <>
            <button type="button" className="btn danger xs" disabled={busy} onClick={() => void del()}>{busy ? "Deleting…" : "Delete"}</button>
            <button type="button" className="btn ghost xs" onClick={() => setConfirm(false)}>Keep</button>
          </>
        ) : (
          <button type="button" className="btn ghost xs" onClick={() => setConfirm(true)} aria-label={`Delete ${r.name}`}>Delete</button>
        )}
      </td>
    </tr>
  );
}
