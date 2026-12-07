import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import pg from "pg";

const DB = "jewelry_rendering";
const OLD_DBS = [DB, "jewelry_rendering_test"];
const ROLE = "jewelry_app";

const root = path.resolve(import.meta.dirname, "..");
const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};
const host = arg("host", "localhost");
const port = Number(arg("port", "5432"));
const admin = arg("admin", "postgres");
const envFile = path.resolve(arg("env", path.join(root, ".env")));
const dataDir = path.join(root, "data");

// ---- prompts (the password is not echoed) --------------------------------------------------------

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
const lines: string[] = [];
const waiting: ((s: string) => void)[] = [];
rl.on("line", (l) => (waiting.length ? waiting.shift()!(l) : lines.push(l)));
let muted = false;
const out = rl as unknown as { _writeToOutput: (s: string) => void; output: NodeJS.WriteStream };
const write = out._writeToOutput.bind(rl);
out._writeToOutput = (s: string) => (muted ? undefined : write(s));
function ask(question: string, hidden = false): Promise<string> {
  process.stdout.write(question);
  muted = hidden && Boolean(process.stdin.isTTY);
  return new Promise((resolve) => {
    const done = (s: string) => { if (muted) process.stdout.write("\n"); muted = false; resolve(s.trim()); };
    lines.length ? done(lines.shift()!) : waiting.push(done);
  });
}

// ---- main -----------------------------------------------------------------------------------------

console.log(`\nThis resets Lumicast's database on PostgreSQL ${host}:${port}.`);
console.log(`It permanently deletes the databases ${OLD_DBS.join(" and ")} and the files in server/data.\n`);

const password = await ask(`PostgreSQL admin password (user "${admin}"): `, true);
const adminDb = new pg.Client({ host, port, user: admin, password, database: "postgres" });
try {
  await adminDb.connect();
} catch (e) {
  console.error(`\nCould not sign in to PostgreSQL as "${admin}": ${(e as Error).message}`);
  process.exit(1);
}

const { rows: existing } = await adminDb.query<{ datname: string; size: string }>(
  "SELECT datname, pg_size_pretty(pg_database_size(datname)) AS size FROM pg_database WHERE datname = ANY($1)", [OLD_DBS]);
console.log(existing.length
  ? `\nFound: ${existing.map((d) => `${d.datname} (${d.size})`).join(", ")}`
  : `\nNo existing ${DB} database: a new one will be created.`);
// The database is shared with the 3D Model Generator project (its own tables). Never reset it while that project
// still has data in it: that would delete the other project's work too.
if (existing.some((d) => d.datname === DB)) {
  const probe = new pg.Client({ host, port, user: admin, password, database: DB });
  await probe.connect();
  const { rows: [t] } = await probe.query<{ found: boolean }>("SELECT to_regclass('public.conversions') IS NOT NULL AS found");
  const o = t.found ? (await probe.query<{ n: number }>("SELECT count(*)::int AS n FROM conversions")).rows[0] : { n: 0 };
  await probe.end();
  if (o.n > 0) {
    console.log(`
${DB} also holds ${o.n} record(s) of the 3D Model Generator project (conversions).`);
    console.log("Resetting it would delete that project's data too, so nothing was changed.");
    await adminDb.end();
    rl.close();
    process.exit(1);
  }
}
if ((await ask('Type RESET to delete the old data and rebuild the database: ')) !== "RESET") {
  console.log("Nothing was changed.");
  await adminDb.end();
  process.exit(0);
}

for (const name of OLD_DBS) {
  await adminDb.query(`DROP DATABASE IF EXISTS ${pg.escapeIdentifier(name)} WITH (FORCE)`);
}
console.log(`Dropped ${OLD_DBS.join(", ")}.`);

const appPassword = crypto.randomBytes(24).toString("base64url");
const { rowCount: roleExists } = await adminDb.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [ROLE]);
await adminDb.query(`${roleExists ? "ALTER" : "CREATE"} ROLE ${pg.escapeIdentifier(ROLE)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD ${pg.escapeLiteral(appPassword)}`);
await adminDb.query(`CREATE DATABASE ${pg.escapeIdentifier(DB)} OWNER ${pg.escapeIdentifier(ROLE)} ENCODING 'UTF8' TEMPLATE template0`);
await adminDb.query(`REVOKE ALL ON DATABASE ${pg.escapeIdentifier(DB)} FROM PUBLIC`);
await adminDb.query(`GRANT CONNECT, TEMPORARY ON DATABASE ${pg.escapeIdentifier(DB)} TO ${pg.escapeIdentifier(ROLE)}`);
await adminDb.end();
console.log(`Created an empty ${DB} owned by ${ROLE} (new password).`);

// The public schema belongs to the database owner (PostgreSQL 15+); make sure of it on older servers too.
const appUrl = `postgresql://${ROLE}:${encodeURIComponent(appPassword)}@${host}:${port}/${DB}`;
const ownerDb = new pg.Client({ host, port, user: admin, password, database: DB });
await ownerDb.connect();
await ownerDb.query(`ALTER SCHEMA public OWNER TO ${pg.escapeIdentifier(ROLE)}`);
await ownerDb.query("REVOKE CREATE ON SCHEMA public FROM PUBLIC");
await ownerDb.end();

// Save DATABASE_URL (replacing any previous one) without printing it.
let env = fs.existsSync(envFile) ? fs.readFileSync(envFile, "utf8") : "";
env = env.split(/\r?\n/).filter((l) => !/^\s*DATABASE_URL\s*=/.test(l)).join("\n").replace(/\n*$/, "\n");
fs.writeFileSync(envFile, `${env}DATABASE_URL=${appUrl}\n`);
console.log(`Saved DATABASE_URL in ${path.relative(process.cwd(), envFile) || envFile}.`);

// Create the tables as the app login.
process.env.DATABASE_URL = appUrl;
const { migrate, pool } = await import("../src/db.ts");
await migrate();
await pool.end();

// Old photos and models belonged to rows that no longer exist.
fs.rmSync(path.join(dataDir, "studio"), { recursive: true, force: true });
console.log("Cleared server/data.");

console.log("\nDone. Start the app with `npm run dev`.");
rl.close();
