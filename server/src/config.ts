// Settings shared by both apps (3D models and studio images): sign-in, database, data folder, network.
// App-specific settings live in config-models.ts (Meshy) and config-images.ts (Gemini). All values come from
// server/.env (see .env.example). Restart the app after editing it.
import crypto from "node:crypto";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");

// Load server/.env here rather than with --env-file: in watch mode Node would also watch that file's
// folder on Windows, and file writes in server/data would restart the server in a loop.
try { process.loadEnvFile(path.join(root, ".env")); } catch { /* no .env: use defaults */ }

if (!process.env.SESSION_SECRET) {
  console.warn("SESSION_SECRET is not set in server/.env: admin sign-ins will not survive a server restart.");
}

export function intEnv(name: string, fallback: number, min: number, max: number): number {
  const v = (process.env[name] ?? "").trim();
  return /^\d+$/.test(v) ? Math.min(max, Math.max(min, Number(v))) : fallback;
}

export const config = {
  /** Listen on all network interfaces so other devices on the LAN can open the apps. */
  lan: process.env.LAN_ACCESS === "true",
  production: process.env.NODE_ENV === "production",
  databaseUrl: (process.env.DATABASE_URL ?? "").trim(),
  /** Uploaded photos, model files and images (the database stores only their names). Each app has its own subfolders. */
  dataDir: path.resolve(root, process.env.DATA_DIR ?? "data"),
  /** Built front-end. */
  clientDist: path.resolve(root, "../client/dist"),
  adminEmail: (process.env.ADMIN_EMAIL ?? "").trim().toLowerCase(),
  adminPasswordHash: (process.env.ADMIN_PASSWORD_HASH ?? "").trim(),
  sessionSecret: process.env.SESSION_SECRET || crypto.randomBytes(32).toString("hex"),
};
