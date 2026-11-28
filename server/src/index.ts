import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import multer from "multer";
import { requireSignIn } from "./auth.ts";
import { config } from "./config.ts";
import { startPoller } from "./conversions.ts";
import { migrate } from "./db.ts";
import { productFiles, products } from "./product-routes.ts";
import { startPrepRunner } from "./products.ts";
import { api, files } from "./routes.ts";
import { startStudioRunner } from "./studio.ts";
import { studio, studioFiles } from "./studio-routes.ts";

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "100kb" }));

app.use(requireSignIn); // nothing below is reachable without signing in, apart from the sign-in routes
app.get("/api/health", (_req, res) => res.json({ ok: true }));
app.use("/api/studio", studio);
app.use("/api/products", products);
app.use("/api", api);
app.use("/files/studio", studioFiles);
app.use("/files/products", productFiles);
app.use("/files", files);
app.use("/api", (_req, res) => res.status(404).json({ error: "Unknown API route." }));

// In production the server also serves the built React app.
if (fs.existsSync(config.clientDist)) {
  app.use(express.static(config.clientDist, { index: false }));
  app.get(/^\/(?!api|files).*/, (_req, res) => res.sendFile(path.join(config.clientDist, "index.html")));
}

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof multer.MulterError) {
    const msg = err.code === "LIMIT_FILE_SIZE" ? "That file is too large: photos up to 20 MB." : err.code === "LIMIT_FILE_COUNT" || err.code === "LIMIT_UNEXPECTED_FILE" ? "Too many photos." : err.message;
    return res.status(400).json({ error: msg });
  }
  console.error(err);
  res.status(500).json({ error: "Something went wrong on the server." });
});

try {
  await migrate();
} catch (e) {
  console.error(`Could not open the database: ${(e as Error).message}
Check DATABASE_URL in server/.env, or run \`npm run db:setup\`.`);
  process.exit(1);
}

const host = config.lan ? "0.0.0.0" : "127.0.0.1";
app.listen(config.port, host, () => {
  console.log(`Lumicast API on http://127.0.0.1:${config.port}`);
  if (config.lan) {
    for (const nets of Object.values(os.networkInterfaces())) {
      for (const n of nets ?? []) if (n.family === "IPv4" && !n.internal) console.log(`  network: http://${n.address}:${config.port}`);
    }
  }
  startPoller().catch((e) => console.error("[poll]", (e as Error).message));
  startStudioRunner().catch((e) => console.error("[studio]", (e as Error).message));
  startPrepRunner().catch((e) => console.error("[prep]", (e as Error).message));
});
