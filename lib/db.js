const { readdir, readFile } = require("fs/promises");
const path = require("path");

const databaseUrl = () => String(process.env.DATABASE_URL || "").trim();
const published = () => String(process.env.CURSOR_APP_ID || "").trim() !== "";

const cache = globalThis;

function useDatabase() {
  if (databaseUrl() || published()) return true;
  return !process.env.SHELF_LIFE_DATA;
}

async function sql(text, params = []) {
  if (databaseUrl()) {
    if (!cache.dbPool) {
      const pg = require("pg");
      cache.dbPool = new pg.Pool({ connectionString: databaseUrl(), max: 5 });
    }
    const result = await cache.dbPool.query(text, params);
    return result.rows;
  }
  const building =
    process.env.npm_lifecycle_event === "build" || process.env.NEXT_PHASE === "phase-production-build";
  if (published() && !building) {
    throw new Error("DATABASE_URL is not set: declare the database in cursor-app.json and publish again");
  }
  cache.dbLocal ??= startLocal().catch((error) => {
    cache.dbLocal = undefined;
    throw error;
  });
  const db = await cache.dbLocal;
  const result = await db.query(text, params);
  return result.rows;
}

async function startLocal() {
  const { PGlite } = require("@electric-sql/pglite");
  const db = new PGlite(process.env.NODE_ENV === "production" ? undefined : ".pglite");
  try {
    await db.exec("create table if not exists schema_migrations (name text primary key)");
    const done = new Set((await db.query("select name from schema_migrations")).rows.map((row) => row.name));
    const dir = path.join(__dirname, "..", "migrations");
    const files = (await readdir(dir).catch(() => [])).filter((file) => file.endsWith(".sql")).sort();
    for (const file of files.filter((name) => !done.has(name))) {
      const sqlText = await readFile(path.join(dir, file), "utf8");
      await db.transaction(async (tx) => {
        await tx.exec(sqlText);
        await tx.query("insert into schema_migrations (name) values ($1)", [file]);
      });
    }
    return db;
  } catch (error) {
    await db.close().catch(() => undefined);
    throw error;
  }
}

module.exports = { sql, useDatabase };
