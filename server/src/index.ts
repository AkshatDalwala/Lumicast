// Image Generator: upload a video or photos, pick frames, edit them onto white (Gemini), review and download.
// No 3D model generation in this project (that is the separate 3D Model Generator project).
// Default API address: http://127.0.0.1:4420.
import { buildApp, SESSION_COOKIE } from "./app.ts";
import { useSessionCookie } from "./auth.ts";
import { imagesPort, warnImagesConfig } from "./config-images.ts";
import { serve } from "./server.ts";
import { startStudioRunner } from "./studio.ts";

useSessionCookie(SESSION_COOKIE);
warnImagesConfig();
await serve(buildApp(), {
  title: "Image Generator",
  port: imagesPort,
  start: () => void startStudioRunner().catch((e) => console.error("[studio]", (e as Error).message)),
});
