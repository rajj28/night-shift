import { join } from "node:path";
import { readJson, writeJsonAtomic } from "./store.ts";
import type { Item, Queue } from "./types.ts";

/** Queue with the extra operations the crew needs beyond the shared Queue port. */
export interface DurableQueue extends Queue {
  /** Add items whose ids are not already present. */
  add(items: Item[]): void;
  /** Return an interrupted active item first, otherwise claim the next queued item. */
  claimNext(): Item | null;
  /** Merge a patch into an existing item and save the queue. */
  update(id: string, patch: Partial<Item>): Item | null;
}

interface QueueFile {
  items: Item[];
}

function cloneItem(item: Item): Item {
  return structuredClone(item);
}

function dedupe(items: Item[]): Item[] {
  const byId = new Map<string, Item>();
  for (const item of items) byId.set(item.id, item);
  return [...byId.values()];
}

function parseQueueFile(raw: QueueFile | Item[] | null): Item[] {
  if (raw === null) return [];
  const items = Array.isArray(raw) ? raw : raw.items;
  if (!Array.isArray(items)) return [];
  return dedupe(items);
}

/** Open the durable queue file in the state directory. */
export function openQueue(stateDir: string): DurableQueue {
  const path = join(stateDir, "queue.json");
  let items = parseQueueFile(readJson<QueueFile | Item[]>(path));

  function persist(): void {
    writeJsonAtomic(path, { items });
  }

  return {
    list(): Item[] {
      return items.map(cloneItem);
    },
    get(id: string): Item | null {
      const item = items.find((entry) => entry.id === id);
      return item === undefined ? null : cloneItem(item);
    },
    save(item: Item): void {
      const index = items.findIndex((entry) => entry.id === item.id);
      if (index === -1) items.push(cloneItem(item));
      else items[index] = cloneItem(item);
      persist();
    },
    replaceAll(next: Item[]): void {
      items = dedupe(next.map(cloneItem));
      persist();
    },
    add(next: Item[]): void {
      const known = new Set(items.map((entry) => entry.id));
      let changed = false;
      for (const item of next) {
        if (known.has(item.id)) continue;
        known.add(item.id);
        items.push(cloneItem(item));
        changed = true;
      }
      if (changed) persist();
    },
    claimNext(): Item | null {
      const active = items.find((entry) => entry.status === "active");
      if (active !== undefined) return cloneItem(active);
      const queued = items.find((entry) => entry.status === "queued");
      if (queued === undefined) return null;
      queued.status = "active";
      persist();
      return cloneItem(queued);
    },
    update(id: string, patch: Partial<Item>): Item | null {
      const index = items.findIndex((entry) => entry.id === id);
      if (index === -1) return null;
      const current = items[index];
      if (current === undefined) return null;
      const updated: Item = { ...current, ...patch, id: current.id };
      items[index] = updated;
      persist();
      return cloneItem(updated);
    }
  };
}
