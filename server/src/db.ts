// PostgreSQL database `jewelry_rendering` (login `jewelry_app`). It is shared by two separate projects:
// Image Generator (tables studio_*) and 3D Model Generator (tables conversions / products / product_refs).
// Each project uses only its own tables.
// Schema history: SHARED_MIGRATIONS (1-13, tracked in schema_migrations) is identical in both projects and must
// never change. New changes go into OWN_MIGRATIONS, tracked per project in OWN_TABLE. Settings live in server/.env.
// Create or reset it with `npm run db:setup`. Photos and model files are stored on disk in server/data.
import pg from "pg";
import { config } from "./config.ts";

if (!config.databaseUrl) {
  console.error("DATABASE_URL is not set in server/.env. Run `npm run db:setup` once to create the database.");
  process.exit(1);
}

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });
pool.on("error", (e) => console.error("[db]", e.message));


/** Frozen schema history from before the split, identical in both projects. Do not edit or extend. */
const SHARED_MIGRATIONS: string[] = [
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
  // 12: what exactly went to the image editor for each edited image, and which model version Google reported:
  //     input = { sourceId, label, videoTime, width, height, mime, bytes, sha256, sent: "original-bytes" | ... }
  `ALTER TABLE studio_images ADD COLUMN input jsonb, ADD COLUMN model_version text;`,
  // 13: the two apps are separate. Image projects no longer link to 3D models at database level (the old
  //     conversion_id values are kept, unused), and the 3D app no longer makes AI images: unfinished ones are closed.
  `ALTER TABLE studio_projects DROP CONSTRAINT IF EXISTS studio_projects_conversion_id_fkey;
   UPDATE product_refs SET status = 'failed', finished_at = now(),
     error = 'AI preparation was removed from the 3D app. This image was not made.'
   WHERE kind <> 'original' AND status IN ('waiting','generating','saving');`,
];

/** This project's own schema changes. Each runs once, in order, in a transaction. Additive only. */
const OWN_TABLE = "images_schema_migrations";
const OWN_MIGRATIONS: string[] = [
  // 1: inventory reference library (imported from an archive such as Stock.zip) and reference-assisted editing.
  //    Originals are content-addressed (sha256); every archive location is kept; product links carry their evidence
  //    and status (verified / suggested / unknown); derived renders record model hash and recipe.
  `
  CREATE TABLE inventory_imports (
    id            uuid        PRIMARY KEY,
    archive_key   text        NOT NULL,                 -- sha256(path | size | mtime): same archive = same key
    archive_path  text        NOT NULL,
    archive_size  bigint      NOT NULL,
    archive_mtime timestamptz NOT NULL,
    status        text        NOT NULL CHECK (status IN ('running','finished','aborted')),
    options       jsonb       NOT NULL DEFAULT '{}',
    counts        jsonb       NOT NULL DEFAULT '{}',
    error         text,
    started_at    timestamptz NOT NULL DEFAULT now(),
    finished_at   timestamptz
  );
  CREATE INDEX inventory_imports_key ON inventory_imports (archive_key, started_at DESC);

  CREATE TABLE inventory_products (
    id              uuid        PRIMARY KEY,
    product_code    text        NOT NULL UNIQUE,        -- normalised folder code, e.g. "NLR 11140-2.84-6.5"
    design_code     text,                               -- leading letters + number, e.g. "NLR 11140" (hint)
    category        text        NOT NULL DEFAULT 'unknown' CHECK (category IN ('ring','earring','bracelet','necklace','pendant','chain','other','unknown')),
    category_source text        NOT NULL DEFAULT 'none' CHECK (category_source IN ('archive-folder','human','none')),
    style           text,
    folders         jsonb       NOT NULL DEFAULT '[]',  -- archive folders this code was found in
    metadata        jsonb       NOT NULL DEFAULT '{}',
    notes           text,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX inventory_products_category ON inventory_products (category, style);
  CREATE INDEX inventory_products_design ON inventory_products (design_code);

  CREATE TABLE inventory_assets (
    id                   uuid        PRIMARY KEY,
    sha256               text        NOT NULL UNIQUE,
    kind                 text        NOT NULL CHECK (kind IN ('image','model')),
    mime                 text        NOT NULL,
    bytes                bigint      NOT NULL,
    width                integer,
    height               integer,
    storage              text        NOT NULL CHECK (storage IN ('app','archive')),  -- archive: read from the archive entry
    file                 text,                          -- path under data/inventory when storage = 'app'
    thumb                text,
    original_name        text,
    status               text        NOT NULL DEFAULT 'ok' CHECK (status IN ('ok','unrenderable')),
    analysis             jsonb,                         -- image: measured background; model: GLB inspection
    validation           jsonb,                         -- model: Khronos glTF-Validator summary
    capture_kind         text        NOT NULL DEFAULT 'unknown' CHECK (capture_kind IN ('unknown','photo','render')),
    reflection           text        NOT NULL DEFAULT 'not-assessed' CHECK (reflection IN ('not-assessed','none-visible','present')),
    reference_status     text        NOT NULL DEFAULT 'unreviewed' CHECK (reference_status IN ('unreviewed','approved','rejected')),
    presentation_example boolean     NOT NULL DEFAULT false,
    view_label           text,
    notes                text,
    created_at           timestamptz NOT NULL DEFAULT now(),
    updated_at           timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX inventory_assets_kind ON inventory_assets (kind);

  CREATE TABLE inventory_asset_sources (
    archive_key  text        NOT NULL,
    entry_path   text        NOT NULL,
    asset_id     uuid        NOT NULL REFERENCES inventory_assets(id) ON DELETE CASCADE,
    archive_path text        NOT NULL,
    entry_size   bigint      NOT NULL,
    entry_crc32  bigint      NOT NULL,
    import_id    uuid        NOT NULL,
    created_at   timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (archive_key, entry_path)
  );
  CREATE INDEX inventory_asset_sources_asset ON inventory_asset_sources (asset_id);

  CREATE TABLE inventory_import_entries (
    archive_key text        NOT NULL,
    entry_path  text        NOT NULL,
    import_id   uuid        NOT NULL,
    status      text        NOT NULL CHECK (status IN ('imported','duplicate','skipped','rejected','failed')),
    kind        text,
    reason      text,
    asset_id    uuid,
    bytes       bigint,
    created_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (archive_key, entry_path)
  );

  CREATE TABLE inventory_links (
    product_id uuid        NOT NULL REFERENCES inventory_products(id) ON DELETE CASCADE,
    asset_id   uuid        NOT NULL REFERENCES inventory_assets(id) ON DELETE CASCADE,
    status     text        NOT NULL CHECK (status IN ('verified','suggested','unknown','rejected')),
    evidence   jsonb       NOT NULL DEFAULT '[]',       -- [{ source: archive-folder | model-naming | human, detail }]
    metal_hint text,                                    -- from the file name (W / Y / R): a hint only
    view_hint  text,
    set_by     text        NOT NULL DEFAULT 'import',
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (product_id, asset_id)
  );
  CREATE INDEX inventory_links_asset ON inventory_links (asset_id);

  CREATE TABLE inventory_renders (
    id               uuid        PRIMARY KEY,
    model_id         uuid        NOT NULL REFERENCES inventory_assets(id) ON DELETE CASCADE,
    model_sha256     text        NOT NULL,
    recipe_key       text        NOT NULL,
    view             text        NOT NULL,
    mode             text        NOT NULL CHECK (mode IN ('neutral','material')),
    appearance       text        NOT NULL CHECK (appearance IN ('geometry-reference','base-colour-preview')),
    recipe           jsonb       NOT NULL,
    renderer_version text        NOT NULL,
    width            integer     NOT NULL,
    height           integer     NOT NULL,
    file             text        NOT NULL,
    thumb            text        NOT NULL,
    sha256           text        NOT NULL,
    created_at       timestamptz NOT NULL DEFAULT now(),
    UNIQUE (model_id, recipe_key)
  );

  CREATE TABLE inventory_tags (
    id         uuid        PRIMARY KEY,
    product_id uuid        REFERENCES inventory_products(id) ON DELETE CASCADE,
    asset_id   uuid        REFERENCES inventory_assets(id) ON DELETE CASCADE,
    tag        text        NOT NULL,
    source     text        NOT NULL CHECK (source IN ('product-metadata','human','model-naming','machine-suggestion')),
    detail     text,
    created_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE UNIQUE INDEX inventory_tags_unique ON inventory_tags (coalesce(product_id::text, ''), coalesce(asset_id::text, ''), tag, source);

  -- The inventory product an image project shows (set by a person): { productId, confirmedAt, metal }.
  ALTER TABLE studio_projects ADD COLUMN inventory jsonb;
  -- References sent with an edit: { mode: original-only | reference-assisted, note, refs: [{ kind, id, role, ... }] }.
  ALTER TABLE studio_images ADD COLUMN reference_set jsonb;
  `,
  // 2: a hand-made crop is stored as a NEW original (lossless) next to the one it came from, which stays unchanged:
  //    crop = { of: source id, left, top, width, height } in the parent's pixels.
  `ALTER TABLE studio_sources ADD COLUMN crop jsonb;`,
  // 3: analyze-first workflow. Stage A: one evidence analysis per target (same model, text answer), kept forever.
  //    Generation refers to the analysis it used; Stage C inspection (a model self-check, never an approval) is stored
  //    with the image. override = the person chose to generate despite an UNCERTAIN / INSUFFICIENT_SOURCE analysis.
  `CREATE TABLE studio_analyses (
    id              uuid        PRIMARY KEY,
    project_id      uuid        NOT NULL REFERENCES studio_projects(id) ON DELETE CASCADE,
    source_id       uuid        NOT NULL,
    request_key     text        NOT NULL UNIQUE,
    supporting_ids  jsonb       NOT NULL DEFAULT '[]',
    reference_set   jsonb,
    model           text        NOT NULL,
    model_version   text,
    prompt_version  text        NOT NULL,
    status          text        NOT NULL CHECK (status IN ('waiting','analyzing','ready','invalid','failed','rejected','unknown')),
    final_status    text        CHECK (final_status IN ('READY','UNCERTAIN','INSUFFICIENT_SOURCE')),
    effective_status text       CHECK (effective_status IN ('READY','UNCERTAIN','INSUFFICIENT_SOURCE')),
    report          jsonb,
    problems        jsonb,
    raw_text        text,
    input           jsonb,
    usage           jsonb,
    est_cost_usd    numeric(10,4),
    response_id     text,
    error           text,
    created_at      timestamptz NOT NULL DEFAULT now(),
    finished_at     timestamptz
  );
  CREATE INDEX studio_analyses_project ON studio_analyses (project_id, source_id, created_at DESC);
  ALTER TABLE studio_images ADD COLUMN analysis_id uuid, ADD COLUMN override boolean NOT NULL DEFAULT false,
    ADD COLUMN inspect_after boolean NOT NULL DEFAULT false, ADD COLUMN inspection jsonb;`,
  // 4: one "Generate" = analyze the selected views, then generate from those whose analysis allows it.
  `ALTER TABLE studio_analyses ADD COLUMN then_generate jsonb;`,
  `ALTER TABLE inventory_products ADD COLUMN archived boolean NOT NULL DEFAULT false;
   ALTER TABLE inventory_assets ADD COLUMN archived boolean NOT NULL DEFAULT false;
   CREATE VIEW active_inventory_products AS SELECT * FROM inventory_products WHERE NOT archived;
   CREATE VIEW active_inventory_assets AS SELECT * FROM inventory_assets WHERE NOT archived;`,

];

async function apply(c: pg.PoolClient, table: string, list: string[]): Promise<void> {
  await c.query(`CREATE TABLE IF NOT EXISTS ${table} (version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  const { rows } = await c.query<{ v: number | null }>(`SELECT max(version) AS v FROM ${table}`);
  for (let v = (rows[0].v ?? 0) + 1; v <= list.length; v++) {
    await c.query("BEGIN");
    try {
      await c.query(list[v - 1]);
      await c.query(`INSERT INTO ${table} (version) VALUES ($1)`, [v]);
      await c.query("COMMIT");
      console.log(`[db] applied ${table} version ${v}`);
    } catch (e) {
      await c.query("ROLLBACK");
      throw e;
    }
  }
}

export async function migrate(): Promise<void> {
  const c = await pool.connect();
  try {
    // Both projects run this on start: a lock makes the second one wait instead of applying the same step twice.
    await c.query("SELECT pg_advisory_lock(4420443)");
    await apply(c, "schema_migrations", SHARED_MIGRATIONS);
    await apply(c, OWN_TABLE, OWN_MIGRATIONS);
  } finally {
    await c.query("SELECT pg_advisory_unlock(4420443)").catch(() => {});
    c.release();
  }
}
