// The sign-in form, shown before any page of Image Generator.
import { useState, type FormEvent } from "react";
import { api } from "../api.ts";
import { Gem } from "../fx/Gem.tsx";
import { msg } from "./ui.tsx";

export function Login({ onIn }: { onIn: () => void }) {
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
      setError(msg(err, "Sign-in failed."));
      setBusy(false);
    }
  };
  return (
    <div className="login">
      <Gem energy={busy ? 1 : 0} />
      <form onSubmit={(e) => void submit(e)}>
        <h1>Image Generator</h1>
        <label className="field"><span>Email</span><input type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus /></label>
        <label className="field"><span>Password</span><input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required /></label>
        {error && <p key={error} className="note err shake" role="alert">{error}</p>}
        <button className={`btn primary lg ${busy ? "working-btn" : ""}`} disabled={busy}>{busy ? "Signing in…" : "Sign in"}</button>
      </form>
    </div>
  );
}
