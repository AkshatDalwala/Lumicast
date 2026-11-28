import fs from "node:fs";
import { parseEnv } from "node:util";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Read PORT / LAN_ACCESS from server/.env so both servers agree.
const envFile = new URL("../server/.env", import.meta.url);
const env = fs.existsSync(envFile) ? parseEnv(fs.readFileSync(envFile, "utf8")) : {};
const target = `http://127.0.0.1:${env.PORT || 4420}`;

export default defineConfig({
  plugins: [react()],
  server: {
    host: env.LAN_ACCESS === "true" ? "0.0.0.0" : "127.0.0.1",
    port: 5173,
    proxy: { "/api": target, "/files": target },
  },
});
