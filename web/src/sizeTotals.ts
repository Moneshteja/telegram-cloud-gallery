// Sum the file sizes in the local media index. The index is in the same
// IndexedDB database that account.ts uses, so the totals match the counts.
import { activeBotId } from "./localBot";

const DB_NAME = "cloud-gallery-account";
const DB_VERSION = 3;

export type SizeTotals = {
  total: number;
  photos: number;
  videos: number;
  audios: number;
  documents: number;
  apks: number;
  others: number;
};

const EMPTY: SizeTotals = { total: 0, photos: 0, videos: 0, audios: 0, documents: 0, apks: 0, others: 0 };

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    // No version: open the current database, or make an empty one that account.ts upgrades later.
    const req = indexedDB.open(DB_NAME);
    req.onsuccess = () => {
      const database = req.result;
      // Never trigger an upgrade from this read-only helper.
      if (database.version < DB_VERSION && database.objectStoreNames.length === 0) {
        try { database.close(); } catch { /* ignore */ }
        reject(new Error("media index is not ready"));
        return;
      }
      resolve(database);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function readSizeTotals(): Promise<SizeTotals> {
  let database: IDBDatabase;
  try {
    database = await openDb();
  } catch {
    return { ...EMPTY };
  }
  try {
    if (!database.objectStoreNames.contains("media")) return { ...EMPTY };
    const rows = await new Promise<any[]>((resolve, reject) => {
      const req = database.transaction("media", "readonly").objectStore("media").getAll();
      req.onsuccess = () => resolve(req.result as any[]);
      req.onerror = () => reject(req.error);
    });
    const botId = activeBotId();
    const botPrefix = botId ? `bot:${botId}` : null;
    const sizeOf = (r: any) => Math.max(0, Number(r.size) || 0);
    const sum = (kind?: string) =>
      rows
        .filter((r) => {
          const id = String(r.accountId || "");
          const isBot = id.startsWith("bot:");
          return !isBot || (botPrefix !== null && id === botPrefix);
        })
        .filter((r) => !kind || r.kind === kind)
        .reduce((total, r) => total + sizeOf(r), 0);
    return {
      total: sum(),
      photos: sum("photo"),
      videos: sum("video"),
      audios: sum("audio"),
      documents: sum("document"),
      apks: sum("apk"),
      others: sum("other"),
    };
  } catch {
    return { ...EMPTY };
  } finally {
    try { database.close(); } catch { /* ignore */ }
  }
}
