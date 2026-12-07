// Admin sign-in: one admin account from server/.env (ADMIN_EMAIL + scrypt ADMIN_PASSWORD_HASH),
// a signed httpOnly session cookie, and a simple per-IP limit on failed attempts.
import crypto from "node:crypto";
import { promisify } from "node:util";
import type { NextFunction, Request, Response } from "express";
import { config } from "./config.ts";

const scrypt = promisify(crypto.scrypt) as (pw: crypto.BinaryLike, salt: crypto.BinaryLike, len: number, opts: crypto.ScryptOptions) => Promise<Buffer>;
const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
/** Each app has its own session cookie (the 3D app keeps the original name), so signing in to one app does not sign
 *  you in to the other, even though browsers send cookies to every port of the same host. */
let COOKIE = "lumicast_admin";
export const sessionCookie = () => COOKIE;
export function useSessionCookie(name: string): void {
  if (!/^[a-z_]+$/.test(name)) throw new Error("Invalid cookie name.");
  COOKIE = name;
}
const SESSION_MS = 7 * 24 * 3600 * 1000;

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password.normalize("NFKC"), salt, 32, SCRYPT);
  return `scrypt$${SCRYPT.N}$${salt.toString("base64")}$${key.toString("base64")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [alg, n, saltB64, keyB64] = stored.split("$");
  if (alg !== "scrypt" || !saltB64 || !keyB64) return false;
  const expected = Buffer.from(keyB64, "base64");
  const key = await scrypt(password.normalize("NFKC"), Buffer.from(saltB64, "base64"), expected.length, { ...SCRYPT, N: Number(n) });
  return crypto.timingSafeEqual(key, expected);
}

const sign = (v: string) => crypto.createHmac("sha256", config.sessionSecret).update(v).digest("base64url");

function readCookie(req: Request, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
}

export function isAdmin(req: Request): boolean {
  const token = readCookie(req, COOKIE);
  if (!token) return false;
  const [exp, sig] = token.split(".");
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  const good = Buffer.from(sign(exp));
  const got = Buffer.from(sig);
  return good.length === got.length && crypto.timingSafeEqual(good, got);
}

export function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (isAdmin(req)) return next();
  res.status(401).json({ error: "Sign in to the admin panel first." });
}

/** The whole app is private: every API route and stored file needs the signed-in session, except the health check
 *  and the sign-in routes themselves. Mounted before the routers in server.ts. */
const OPEN = new Set(["/api/health", "/api/admin/login", "/api/admin/logout", "/api/admin/me"]);
export function requireSignIn(req: Request, res: Response, next: NextFunction) {
  const p = req.path.replace(/\/+$/, "");
  if (OPEN.has(p) || !(p.startsWith("/api/") || p.startsWith("/files/")) || isAdmin(req)) return next();
  res.status(401).json({ error: "Sign in first." });
}

const failures = new Map<string, { count: number; until: number }>();

export async function login(req: Request, res: Response) {
  const ip = req.ip ?? "?";
  const f = failures.get(ip);
  if (f && f.count >= 8 && f.until > Date.now()) {
    return res.status(429).json({ error: "Too many failed sign-ins. Wait 15 minutes and try again." });
  }
  const email = String(req.body?.email ?? "").trim().toLowerCase();
  const password = String(req.body?.password ?? "");
  if (!config.adminEmail || !config.adminPasswordHash) {
    return res.status(503).json({ error: "No admin account is configured. Run `npm run admin:password` on the server." });
  }
  const ok = (await verifyPassword(password, config.adminPasswordHash)) && email === config.adminEmail;
  if (!ok) {
    const cur = f && f.until > Date.now() ? f : { count: 0, until: 0 };
    failures.set(ip, { count: cur.count + 1, until: Date.now() + 15 * 60 * 1000 });
    return res.status(401).json({ error: "Email or password is incorrect." });
  }
  failures.delete(ip);
  const exp = String(Date.now() + SESSION_MS);
  res.cookie(COOKIE, `${exp}.${sign(exp)}`, { httpOnly: true, sameSite: "lax", maxAge: SESSION_MS, path: "/" });
  res.json({ email: config.adminEmail });
}

export function logout(_req: Request, res: Response) {
  res.clearCookie(COOKIE, { path: "/" });
  res.json({ ok: true });
}
