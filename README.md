# Image Generator

Edit jewelry photos and video frames onto a white background with Gemini.

Workflow (`/`): upload a video or photos → manually select source frames → generate white-background images →
compare with the originals → approve and download. Earlier image projects are listed under `/gallery`.

3D models are **not** made here. They are made by the separate **3D Model Generator** project
(`D:\3D Model Generator`), which has its own code, settings, port and sign-in.

```
client/   React + Vite: pages (Studio, Gallery, Inventory), studio/ (upload, frame picker, review workspace), components/ (shared UI), fx/ (the WebGL diamond and the "being made" light), styles/
server/   Express API, Gemini client, PostgreSQL access; originals and edited images in server/data/studio
```

## Run

Needs Node.js 24 or newer and PostgreSQL.

```
npm install
npm run dev
```

Open http://localhost:5173 (API on port 4420). With `LAN_ACCESS=true` in `server/.env`, other devices can use
http://<this-PC-IP>:5173. After editing `server/.env`, stop `npm run dev` (Ctrl+C) and start it again.

Production: `npm run build`, then `npm start` serves the built page and the API together on http://localhost:4420.

## Settings

All credentials and settings are in `server/.env` (template: `server/.env.example`).

| Variable | Meaning |
| --- | --- |
| `GEMINI_API_KEY` | Google Gemini API key. Image editing is off until it is set. |
| `GEMINI_IMAGE_MODEL` | `gemini-nano-banana-2.1` (default), `gemini-3-pro-image` or `gemini-3.1-flash-image`. Anything else switches editing off; nothing is substituted. |
| `GEMINI_IMAGE_SIZE`, `GEMINI_IMAGE_ASPECT_RATIO` | `2K` (default; `1K`, `4K` also allowed) and `1:1` (default) |
| `GEMINI_TIMEOUT_MS`, `GEMINI_DAILY_IMAGE_LIMIT`, `GEMINI_IMAGE_CONCURRENCY`, `GEMINI_IMAGE_MAX_OUTPUTS_PER_BATCH`, `GEMINI_PRICE_PER_IMAGE_USD` | Timeout, daily cap, parallel requests, images per run, your own price for the estimate |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD_HASH`, `SESSION_SECRET` | Sign-in; set with `npm run admin:password` |
| `DATABASE_URL`, `PORT`, `LAN_ACCESS` | Database, API port (4420), network access |

## How editing works

- **Frames come from the real video.** The browser decodes the video and saves the frames you pick as lossless PNG at
  the video's own size. The video stays on your device; only the frames you choose are uploaded. Frame choice is
  always manual ("+ Add frames from the video" adds more later).
- **One generation call per image.** The original, supporting originals and selected inventory references are labeled inside one image-generation request. Reflection identification, product preservation and detail checks are instructions within that request, not separate analysis/inspection calls.
- **Nothing is charged before you confirm.** Each dialog shows the images that will be sent (with their roles), the
  call sequence and an estimate from Google's list price (not the bill). No automatic retries; a timed-out request is
  shown as "outcome unknown" and is not resent.
- **Review is manual.** Every result starts as "Needs review", without any automatic model approval. The
  app does not measure sharpness, count stones or judge shine; compare each result with its originals and earlier
  versions before approving. Output size (2K/4K) is not a quality measure.

## Database

PostgreSQL database `jewelry_rendering` (login `jewelry_app`). It is **shared with 3D Model Generator**; each project
uses only its own tables. Image Generator uses `studio_projects`, `studio_sources`, `studio_batches` and
`studio_images`. Schema steps 1–13 are shared history (`schema_migrations`) and identical in both projects; later
changes are tracked per project (`images_schema_migrations`).

`npm run db:setup` rebuilds the database from scratch. It refuses while 3D Model Generator still has models stored in
it, because resetting would delete them too.

## Tests

Gemini is mocked; no paid call is made. The database tests need a throwaway database with "test" in its name:
`TEST_DATABASE_URL=postgres://... npm test -w server`. `server/test/separation.test.ts` checks that no 3D code is
reachable from either entry point.

## Inventory references (optional)

A small local library of **unique concepts** from the inventory archive, used as labelled reference images next to
the uploaded original. It does not train Gemini and never replaces the uploaded piece.

```
npm run inventory:import -- "D:\Stock.zip"                 # ~6 concepts per category, one per style (default)
npm run inventory:import -- "D:\Stock.zip" --plan          # show the selection only
npm run inventory:import -- "D:\Stock.zip" --product "NLR 11140"   # add one exact product in full
npm run inventory:import -- "D:\Stock.zip" --all           # everything (reads ~39 GB of GLB data)
npm run inventory:import -- --render-missing               # re-render after a recipe change
```

Local only, safe and resumable (rerun the same command after an interruption). Images are copied by content hash
into `server/data/inventory`; GLBs stay in the archive (path, entry, sha256 recorded) unless `--copy-models`.
GLBs are validated (Khronos glTF-Validator), inspected and rendered locally as neutral geometry views A/B/C on white.

Use: open **Inventory** to confirm a product's files, approve examples and correct metadata. In a project, link the
uploaded piece to its inventory product ("This is the same piece (confirm)"). The Generate dialog then shows the
chosen references (at most `JEWELRY_REFERENCE_MAX_IMAGES`, one per concept), their roles and the estimated cost.
Untick all references for an original-only edit of the same view, to compare the two.

## Single-call generation (jewelry-edit-v15-showcase)

Select frames and press **Generate**. The local preview shows the actual images and roles, framing, native output size and estimate. One view sends exactly one image-generation request. Three views send three requests. No analysis is required, no synthetic analysis is created, and the worker never schedules paid analysis, inspection or automatic retry.

The target controls pose and geometry. Supporting originals and selected inventory images are attached as labeled evidence, not blended viewpoints or replacement designs. Without a separately verified reflection boundary the app does not cut or paint away the source; reflection removal is requested inside generation. This may still fail, so compare the result against its original before approving.

The server rejects retired analysis/inspection actions with HTTP 410, even for old clients. Historical reports and outputs remain readable. On restart it stops unsubmitted historical text jobs without sending them; interrupted requests remain unknown. Explicit Regenerate is one new paid generation and keeps the earlier result.

Nano Banana 2.1 Standard estimates show the image output price ($0.0504 at 2K). Inputs are additional. Other model estimates include inputs when priced, but exclude variable thinking/text output, taxes and exchange fees. One call is not a guaranteed ₹13–₹14 price or a guarantee of correct reflection removal/full-product focus. No paid generation was used to validate the implementation.
