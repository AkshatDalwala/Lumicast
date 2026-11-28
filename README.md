# Lumicast

Turn jewelry photos into 3D models with the [Meshy](https://www.meshy.ai) API.

- **Converter** (`/`): add 1–4 photos of the same piece, choose standard or high detail, create a plain (untextured) CAD model, turn it in 3D and download it as GLB, FBX, OBJ, USDZ or STL.
- **Admin panel** (`/admin`, sign-in at `/admin/login`; not linked from the converter): Meshy credit balance, usage, and every model (open, download, delete).

```
client/   React + Vite (converter and admin pages, 3D viewer)
server/   Express API, Meshy client, PostgreSQL access; stored photos and models in server/data
```

## Run

Needs Node.js 24 or newer and PostgreSQL.

```
npm install
npm run db:setup   # once: creates the database (asks for the PostgreSQL admin password)
npm run dev
```

Open http://localhost:5173. With `LAN_ACCESS=true` in `server/.env`, other devices can use http://<this-PC-IP>:5173.
After editing `server/.env`, stop `npm run dev` (Ctrl+C) and start it again.

## Database

PostgreSQL database `jewelry_rendering`, used only through the login `jewelry_app`:

| Table | Holds |
| --- | --- |
| `conversions` | One row per model: name, status and progress, Meshy task id, options, credits used, error, stored file names |
| `schema_migrations` | Applied schema version (the server upgrades the schema on start) |

`npm run db:setup` deletes `jewelry_rendering` and `jewelry_rendering_test` together with all their data, creates an empty `jewelry_rendering`, gives `jewelry_app` a new password, saves `DATABASE_URL` in `server/.env` and clears `server/data`. Run it again whenever you want a clean start. Options: `-- --host`, `--port`, `--admin`.

## Set up

All credentials and settings are in `server/.env` (template: `server/.env.example`). Restart `npm run dev` after editing it.

| Variable | Meaning |
| --- | --- |
| `MESHY_API_KEY` | Meshy API key (meshy.ai → API). The converter is disabled until it is set. |
| `MESHY_AI_MODEL` | `latest` (Meshy 7.1, default), `meshy-6` or `meshy-6-lite` |
| `DAILY_LIMIT` | Models allowed per 24 hours (default 25) |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD_HASH`, `SESSION_SECRET` | Admin sign-in; set with `npm run admin:password` |
| `DATABASE_URL` | Written by `npm run db:setup` |

## How a conversion works

1. The photos are stored in `server/data/conversions/<id>/`.
2. One photo is sent to Meshy's Image to 3D endpoint; 2–4 photos go to Multi-Image to 3D (the first photo is the front view).
3. The server checks the task every few seconds. When it is done, all formats are downloaded into the same folder, so they stay available after Meshy's links expire.

Creating a model spends Meshy credits (about 20 per model, 25 with high detail; Meshy refunds failed tasks). The server never resends a request on its own.
If it can't tell whether Meshy received a request, it marks the model "Check Meshy" so you can check your Meshy dashboard before trying again.

## Production

```
npm run build
npm start
```

`npm start` serves the built app and the API together on http://localhost:4420.

## Studio images

`/images`: Upload a video or photos → select three views → review the originals → white-background images → review and
download → optionally start a 3D model from the images you approve.

- **Frames come from the real video.** The browser decodes the video and saves the frames you pick as lossless PNG at
  the video's own size. The video stays on your device; only the frames you approve are uploaded.
- **One Gemini model, editing only:** `gemini-3.1-flash-image`. It replaces the background of each approved original
  (one request per view, each from its own original). It is never asked for new angles. No other model is called.
- **Nothing is charged before "Generate selected views".** No automatic retries; a timed-out request is shown as
  "outcome unknown" and is not resent.
- **Settings** (`server/.env`, restart after editing): `GEMINI_API_KEY`, `GEMINI_IMAGE_MODEL=gemini-3.1-flash-image`,
  `GEMINI_IMAGE_SIZE` (1K, 2K or 4K; default 2K), `GEMINI_IMAGE_ASPECT_RATIO` (default 1:1),
  `GEMINI_IMAGE_CONCURRENCY` (default 1), `GEMINI_IMAGE_MAX_OUTPUTS_PER_BATCH` (default 3). A wrong model, size or
  ratio switches editing off with a message; nothing is substituted silently.
- **Data:** tables `studio_projects`, `studio_sources` (originals, with video time and view label), `studio_batches`,
  `studio_images` (edited results, with review state); files in `server/data/studio/<project>/`.
- **Tests** (Gemini mocked, needs a throwaway database with "test" in its name):
  `TEST_DATABASE_URL=postgres://... npm test -w server`.
## Guided 3D (`/prepare`)

Photos → Prepare → Review references → Generate → Model. Cleanup and estimated views (Gemini) are optional and each
needs a confirmation; only the images approved in the review step are sent to the 3D engine (one image: single-image
endpoint, 2–4 images: multi-image endpoint, first image = front). Tables `products` and `product_refs` (schema
version 6); files in `server/data/products/<product>/`. A downloaded GLB is checked (container, length, mesh
geometry, no external resources) before a model is marked ready.
