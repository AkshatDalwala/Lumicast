// Image Generator's HTTP app: sign-in, the studio image routes and the local inventory reference library.
import type { Express } from "express";
import { createApp } from "./server.ts";
import { inventoryRoutes } from "./inventory-routes.ts";
import { studio, studioFiles } from "./studio-routes.ts";

/** Own session cookie, so signing in here does not sign you in to 3D Model Generator on the same computer. */
export const SESSION_COOKIE = "lumicast_images";

export function buildApp(): Express {
  return createApp({
    name: "image-generator",
    maxUploadMb: 40,
    mount: (a) => {
      a.use("/api/studio", studio);
      a.use("/files/studio", studioFiles);
      a.use("/api/inventory", inventoryRoutes);
    },
  });
}
