import { existsSync, readdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";

const { databasePath, dir, tmp, keep } = workerData;
const start = performance.now();
const timestamp = new Date().toISOString().replace(/\.\d{3}Z$/, "Z").replace(/[-:]/g, "");
const final = join(dir, `agentmemory-backup-${timestamp}.sqlite`);
const sidecars = [`${tmp}-wal`, `${tmp}-shm`];
const count = (db, table) => db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;

try {
  const source = new DatabaseSync(databasePath, { readOnly: true });
  try {
    source.prepare("VACUUM INTO ?").run(tmp);
  } finally {
    source.close();
  }
  const snapshot = new DatabaseSync(tmp, { readOnly: true });
  let integrity, kvRows, vectorRows;
  try {
    integrity = snapshot.prepare("PRAGMA integrity_check").all().map((row) => row.integrity_check).join("; ");
    kvRows = count(snapshot, "kv");
    vectorRows = count(snapshot, "vectors");
  } finally {
    snapshot.close();
  }
  if (integrity !== "ok") throw new Error(`snapshot integrity_check: ${integrity}`);
  for (const path of sidecars) if (existsSync(path)) unlinkSync(path);
  renameSync(tmp, final);
  const names = readdirSync(dir).filter((name) => /^agentmemory-backup-\d{8}T\d{6}Z\.sqlite$/.test(name)).sort().reverse();
  const pruned = keep > 0 ? names.slice(keep) : [];
  for (const name of pruned) unlinkSync(join(dir, name));
  parentPort.postMessage({ path: final, bytes: statSync(final).size, ms: Math.round(performance.now() - start), kvRows, vectorRows, integrity, pruned });
} catch (err) {
  for (const path of [tmp, ...sidecars]) if (existsSync(path)) unlinkSync(path);
  throw err;
}
