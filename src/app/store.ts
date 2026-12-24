import { compareOps, isOp, type Op } from "../core/ops.ts";

/** Operations in IndexedDB, so a board opens instantly and offline work survives closing the tab. */
export async function openStore(room: string) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open("driftboard", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("ops", { keyPath: ["room", "c", "s"] });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  let queue: Op[] = [];
  let scheduled = false;
  const flush = () => {
    scheduled = false;
    if (!queue.length) return;
    const batch = queue;
    queue = [];
    const tx = db.transaction("ops", "readwrite");
    const ops = tx.objectStore("ops");
    // Keyed by client and sequence number: several tabs may store the same operation.
    for (const op of batch) ops.put({ room, ...op });
    tx.onabort = () => console.error("Could not save the board locally:", tx.error);
  };
  addEventListener("pagehide", flush);
  return {
    load: () => new Promise<Op[]>((resolve, reject) => {
      const req = db.transaction("ops").objectStore("ops").getAll(IDBKeyRange.bound([room], [room, []]));
      req.onsuccess = () => resolve((req.result as unknown[]).filter(isOp).sort(compareOps));
      req.onerror = () => reject(req.error);
    }),
    save(ops: Op[]) {
      for (const op of ops) queue.push(op);
      if (scheduled) return;
      scheduled = true;
      setTimeout(flush, 100);
    },
  };
}
