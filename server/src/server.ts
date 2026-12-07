// HTTP shell: JSON body, sign-in gate, health check, sign-in routes, the app's routes, the built front-end
// (client/dist) and error handling. index.ts decides what is mounted.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import multer from "multer";
import { requireSignIn } from "./auth.ts";
import { authRoutes } from "./auth-routes.ts";
import { config } from "./config.ts";
import { migrate } from "./db.ts";

export interface AppSpec {
  /** Shown by /api/health. */
  name: string;
  /** Largest upload this app accepts, for the error message. */
  maxUploadMb: number;
  mount: (app: Express) => void;
}

export function createApp(spec: AppSpec): Express {
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "100kb" }));
  app.use(requireSignIn); // nothing below is reachable without signing in, apart from the sign-in routes
  app.get("/api/health", (_req, res) => res.json({ ok: true, app: spec.name }));
  app.use("/api/admin", authRoutes);
  spec.mount(app);
  app.use("/api", (_req, res) => res.status(404).json({ error: "Unknown API route." }));

  // In production the server also serves the built React front-end.
  const dist = config.clientDist;
  if (fs.existsSync(path.join(dist, "index.html"))) {
    app.use(express.static(dist, { index: false }));
    app.get(/^\/(?!api|files).*/, (_req, res) => res.sendFile(path.join(dist, "index.html")));
  }

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof multer.MulterError) {
      const msg = err.code === "LIMIT_FILE_SIZE" ? `That file is too large: photos up to ${spec.maxUploadMb} MB.` : err.code === "LIMIT_FILE_COUNT" || err.code === "LIMIT_UNEXPECTED_FILE" ? "Too many photos." : err.message;
      return res.status(400).json({ error: msg });
    }
    console.error(err);
    res.status(500).json({ error: "Something went wrong on the server." });
  });
  return app;
}

/** Brings the database up to date, listens, then starts the app's background work. */
export async function serve(app: Express, o: { title: string; port: number; start: () => void }): Promise<void> {
  try {
    await migrate();
  } catch (e) {
    console.error(`Could not open the database: ${(e as Error).message}
Check DATABASE_URL in server/.env, or run \`npm run db:setup\`.`);
    process.exit(1);
  }
  const host = config.lan ? "0.0.0.0" : "127.0.0.1";
  app.listen(o.port, host, () => {
    console.log(`${o.title} API on http://127.0.0.1:${o.port}`);
    if (config.lan) {
      for (const nets of Object.values(os.networkInterfaces())) {
        for (const n of nets ?? []) if (n.family === "IPv4" && !n.internal) console.log(`  network: http://${n.address}:${o.port}`);
      }
    }
    o.start();
  });
}
