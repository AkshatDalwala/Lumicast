// PostgreSQL database `jewelry_rendering` (login `jewelry_app`): one row per conversion.
// Settings and credentials (Meshy key, AI model, daily limit) live in server/.env, not in the database.
// Create or reset it with `npm run db:setup`. Photos and model files are stored on disk in server/data.
import pg from "pg";
import { config } from "./config.ts";

if (!config.databaseUrl) {
  console.error("DATABASE_URL is not set in server/.env. Run `npm run db:setup` once to create the database.");
  process.exit(1);
}

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });
pool.on("error", (e) => console.error("[db]", e.message));

export type Status = "submitting" | "queued" | "generating" | "saving" | "ready" | "failed" | "unknown";
export const ACTIVE: Status[] = ["queued", "generating", "saving"];

/** Schema version 1. Each entry runs once, in order, inside a transaction. */
const MIGRATIONS: string[] = [
  `
  CREATE TABLE conversions (
    id             uuid        PRIMARY KEY,
    name           text        NOT NULL,
    status         text        NOT NULL CHECK (status IN ('submitting','queued','generating','saving','ready','failed','unknown')),
    image_count    smallint    NOT NULL CHECK (image_count BETWEEN 1 AND 4),
    inputs         jsonb       NOT NULL,                 -- stored photo file names, front view first
    options        jsonb       NOT NULL,                 -- { detail, aiModel }
    progress       smallint    NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
    queue_position integer,
    meshy_task_id  text,
    meshy_endpoint text        CHECK (meshy_endpoint IN ('image-to-3d','multi-image-to-3d')),
    credits        integer,
    error          text,
    files          jsonb       NOT NULL DEFAULT '{}',    -- { glb: "model.glb", ..., thumbnail: "thumbnail.png" }
    created_at     timestamptz NOT NULL DEFAULT now(),
    updated_at     timestamptz NOT NULL DEFAULT now(),
    finished_at    timestamptz
  );
  CREATE INDEX conversions_created_at ON conversions (created_at DESC);
  CREATE INDEX conversions_active ON conversions (status) WHERE status IN ('queued','generating','saving');
  CREATE UNIQUE INDEX conversions_meshy_task ON conversions (meshy_task_id) WHERE meshy_task_id IS NOT NULL;

  CREATE TABLE settings (
    key        text        PRIMARY KEY CHECK (key IN ('meshy_api_key','ai_model','daily_limit')),
    value      text        NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
  );
  `,
  // 2: settings moved to server/.env.
  `DROP TABLE IF EXISTS settings;`,
  // 3: the model is ready once its GLB is saved; the other formats keep downloading while files_pending is true.
  `ALTER TABLE conversions ADD COLUMN files_pending boolean NOT NULL DEFAULT false;
   CREATE INDEX conversions_files_pending ON conversions (finished_at) WHERE files_pending;`,
  // 4: downloads are GLB + .3dm (made locally); queue a .3dm for every model that is already ready.
  `UPDATE conversions SET files_pending = true WHERE status = 'ready' AND files ? 'glb' AND NOT files ? '3dm';`,
  // 5: AI studio images (Gemini). Independent of conversions; a project may link to the conversion it came from.
  `
  CREATE TABLE studio_projects (
    id             uuid        PRIMARY KEY,
    name           text        NOT NULL,
    category       text        NOT NULL DEFAULT 'other' CHECK (category IN ('ring','earrings','pendant','necklace','bracelet','other')),
    conversion_id  uuid        REFERENCES conversions(id) ON DELETE SET NULL,
    primary_source uuid,
    created_at     timestamptz NOT NULL DEFAULT now(),
    updated_at     timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX studio_projects_created ON studio_projects (created_at DESC);
  CREATE INDEX studio_projects_conversion ON studio_projects (conversion_id);

  CREATE TABLE studio_sources (
    id          uuid        PRIMARY KEY,
    project_id  uuid        NOT NULL REFERENCES studio_projects(id) ON DELETE CASCADE,
    position    smallint    NOT NULL,
    file        text        NOT NULL,                 -- file name in data/studio/<project>/
    mime        text        NOT NULL,
    width       integer,
    height      integer,
    origin      text        NOT NULL CHECK (origin IN ('upload','conversion')),
    created_at  timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX studio_sources_project ON studio_sources (project_id, position);

  CREATE TABLE studio_batches (
    id             uuid        PRIMARY KEY,
    project_id     uuid        NOT NULL REFERENCES studio_projects(id) ON DELETE CASCADE,
    request_key    text        NOT NULL UNIQUE,       -- from the browser: a repeated click returns the same batch
    settings       jsonb       NOT NULL,              -- { metal, gem, background, pair, category, count }
    views          jsonb       NOT NULL,              -- requested view keys, in order
    source_ids     jsonb       NOT NULL,              -- references sent, primary first
    provider       text        NOT NULL,
    model          text        NOT NULL,
    prompt_version text        NOT NULL,
    created_at     timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX studio_batches_project ON studio_batches (project_id, created_at DESC);

  CREATE TABLE studio_images (
    id             uuid        PRIMARY KEY,
    batch_id       uuid        NOT NULL REFERENCES studio_batches(id) ON DELETE CASCADE,
    view           text        NOT NULL,
    attempt        smallint    NOT NULL DEFAULT 1,
    status         text        NOT NULL CHECK (status IN ('waiting','generating','saving','ready','failed','rejected','unknown')),
    error          text,
    note           text,                              -- text the model returned alongside (shortened)
    file           text,
    mime           text,
    width          integer,
    height         integer,
    bytes          integer,
    background     jsonb,                             -- { white: bool, mean: number } border check, for review only
    usage          jsonb,
    accepted       boolean     NOT NULL DEFAULT false,
    model          text        NOT NULL,
    prompt_version text        NOT NULL,
    created_at     timestamptz NOT NULL DEFAULT now(),
    started_at     timestamptz,
    finished_at    timestamptz
  );
  CREATE INDEX studio_images_batch ON studio_images (batch_id, view, attempt);
  CREATE INDEX studio_images_active ON studio_images (created_at) WHERE status IN ('waiting','generating','saving');
  `,
  // 6: guided 3D workflow. A product holds its reference images (original / cleaned / AI-estimated), the
  //    approved selection that may be sent to the 3D engine, and links to every model generated from it.
  `
  CREATE TABLE products (
    id          uuid        PRIMARY KEY,
    name        text        NOT NULL,
    sku         text,
    category    text        NOT NULL DEFAULT 'other' CHECK (category IN ('ring','earrings','pendant','necklace','bracelet','other')),
    dimension   jsonb,                               -- { value, unit, what }: reference note only, never used to scale
    primary_ref uuid,
    approval    jsonb,                               -- { refIds: [...in order], at } or null when anything changed
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX products_updated ON products (updated_at DESC);

  CREATE TABLE product_refs (
    id             uuid        PRIMARY KEY,
    product_id     uuid        NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    kind           text        NOT NULL CHECK (kind IN ('original','cleaned','estimated')),
    view           text        NOT NULL DEFAULT 'front' CHECK (view IN ('front','three-quarter','side','back','top','other')),
    source_ref     uuid,                             -- cleaned: the original it was made from
    status         text        NOT NULL CHECK (status IN ('waiting','generating','saving','ready','failed','rejected','unknown')),
    error          text,
    note           text,
    file           text,
    mime           text,
    width          integer,
    height         integer,
    bytes          integer,
    included       boolean     NOT NULL DEFAULT false,
    position       integer     NOT NULL DEFAULT 0,
    model          text,
    prompt_version text,
    usage          jsonb,
    created_at     timestamptz NOT NULL DEFAULT now(),
    started_at     timestamptz,
    finished_at    timestamptz
  );
  CREATE INDEX product_refs_product ON product_refs (product_id, position);
  CREATE INDEX product_refs_active ON product_refs (created_at) WHERE status IN ('waiting','generating','saving');

  ALTER TABLE conversions ADD COLUMN product_id uuid REFERENCES products(id) ON DELETE SET NULL;
  ALTER TABLE conversions ADD COLUMN generation_key text;
  CREATE UNIQUE INDEX conversions_generation_key ON conversions (generation_key) WHERE generation_key IS NOT NULL;
  CREATE INDEX conversions_product ON conversions (product_id) WHERE product_id IS NOT NULL;
  `,
  // 7: reference photos may also be still frames taken from a video of the piece.
  `ALTER TABLE studio_sources DROP CONSTRAINT IF EXISTS studio_sources_origin_check;
   ALTER TABLE studio_sources ADD CONSTRAINT studio_sources_origin_check CHECK (origin IN ('upload','conversion','video'));`,
  // 8: an uploaded video of the piece and what the video model understood from it:
  //    { file, mime, status: analysing | done | failed, notes, error, model, usage }
  `ALTER TABLE studio_projects ADD COLUMN video jsonb;`,
  // 9: view selection and review. Original frames keep their video time and the user's view label; each edited
  //    image records which original it came from, what was requested, and the user's review.
  `ALTER TABLE studio_sources ADD COLUMN video_time real, ADD COLUMN label text;
   ALTER TABLE studio_images ADD COLUMN source_id uuid, ADD COLUMN requested jsonb, ADD COLUMN response_id text,
     ADD COLUMN est_cost_usd numeric(8,4),
     ADD COLUMN review text NOT NULL DEFAULT 'needs_review' CHECK (review IN ('needs_review','approved','rejected'));
   UPDATE studio_images SET review = 'approved' WHERE accepted;`,
  // 10: what Claude saw in each original (real parts versus floor reflection), kept so it is asked only once:
  //     { inspection, model, usage } or { error }.
  `ALTER TABLE studio_sources ADD COLUMN analysis jsonb;`,
  // 11: the owner's own one-line description of the real piece (e.g. "one single row of emerald-cut stones"),
  //     given to the image editor so it knows what is product and what is floor reflection.
  `ALTER TABLE studio_projects ADD COLUMN facts text;`,
];

export async function migrate(): Promise<void> {
  const c = await pool.connect();
  try {
    await c.query("CREATE TABLE IF NOT EXISTS schema_migrations (version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
    const { rows } = await c.query<{ v: number | null }>("SELECT max(version) AS v FROM schema_migrations");
    for (let v = (rows[0].v ?? 0) + 1; v <= MIGRATIONS.length; v++) {
      await c.query("BEGIN");
      try {
        await c.query(MIGRATIONS[v - 1]);
        await c.query("INSERT INTO schema_migrations (version) VALUES ($1)", [v]);
        await c.query("COMMIT");
        console.log(`[db] applied schema version ${v}`);
      } catch (e) {
        await c.query("ROLLBACK");
        throw e;
      }
    }
  } finally {
    c.release();
  }
}

export interface ConversionRow {
  id: string;
  name: string;
  status: Status;
  image_count: number;
  inputs: string[];
  options: { detail: "standard" | "high"; aiModel: string };
  progress: number;
  queue_position: number | null;
  meshy_task_id: string | null;
  meshy_endpoint: string | null;
  credits: number | null;
  error: string | null;
  files: Record<string, string>;
  files_pending: boolean;
  product_id: string | null;
  created_at: Date;
  updated_at: Date;
  finished_at: Date | null;
}

const COLUMNS = new Set(["name", "status", "progress", "queue_position", "meshy_task_id", "meshy_endpoint", "credits", "error", "files", "files_pending", "finished_at"]);

export async function getConversion(id: string): Promise<ConversionRow | undefined> {
  const { rows } = await pool.query<ConversionRow>("SELECT * FROM conversions WHERE id = $1", [id]);
  return rows[0];
}

/** Updates the given columns of one conversion and stamps updated_at. */
export async function updateConversion(id: string, patch: Partial<Pick<ConversionRow, "name" | "status" | "progress" | "queue_position" | "meshy_task_id" | "meshy_endpoint" | "credits" | "error" | "files" | "files_pending" | "finished_at">>): Promise<void> {
  const entries = Object.entries(patch).filter(([k]) => COLUMNS.has(k));
  const sets = entries.map(([k], i) => `${k} = $${i + 2}`);
  const values = entries.map(([k, v]) => (k === "files" ? JSON.stringify(v) : v));
  await pool.query(`UPDATE conversions SET ${[...sets, "updated_at = now()"].join(", ")} WHERE id = $1`, [id, ...values]);
}

export const settings = {
  meshyKey: () => config.meshyApiKey,
  aiModel: () => config.meshyAiModel,
  dailyLimit: () => config.dailyLimit,
};
