import { inArray } from "drizzle-orm";
import { getDb, isDbInTransaction, schema, type Db } from "../db/index.js";
import { trackTopic } from "../db/revisions.js";
import { galleryKey } from "../contracts/doujinProviders/index.js";

const TASK_STATUSES = ["completed", "queued", "downloading", "paused"];
const statusesSql = TASK_STATUSES.map((status) => `'${status}'`).join(", ");
const queue = schema.downloadQueue;
const TASK_ROW = {
  id: queue.id,
  source: queue.source,
  galleryId: queue.galleryId,
  status: queue.status,
  outputPath: queue.outputPath,
};

type DuplicateTask = Pick<typeof queue.$inferSelect, keyof typeof TASK_ROW>;
type TaskIndex = {
  byId: Map<number, DuplicateTask>;
  groups: Map<string, Map<number, DuplicateTask>>;
  byGallery: Map<string, DuplicateTask>;
  completed: Set<string>;
};

let indexedDb: Db | undefined;
let taskIndex: TaskIndex | undefined;
const changedIds = new Set<number>();

// Capture the persisted fields duplicate reports use, including writes from
// bulk queue operations and Protected Merge. Progress writes need no refresh.
trackTopic(
  "module:duplicate_tasks",
  [
    {
      table: "download_queue",
      event: "INSERT",
      rowId: "NEW.id",
      when: `NEW.status IN (${statusesSql})`,
    },
    {
      table: "download_queue",
      event: "UPDATE",
      rowId: "NEW.id",
      columns: ["source", "gallery_id", "status", "output_path"],
      when: `(OLD.status IN (${statusesSql}) OR NEW.status IN (${statusesSql})) AND
             (OLD.source IS NOT NEW.source OR OLD.gallery_id IS NOT NEW.gallery_id OR
              OLD.status IS NOT NEW.status OR OLD.output_path IS NOT NEW.output_path)`,
    },
    {
      table: "download_queue",
      event: "DELETE",
      rowId: "OLD.id",
      when: `OLD.status IN (${statusesSql})`,
    },
  ],
  (id) => {
    if (taskIndex) changedIds.add(id);
  }
);

function addTask(index: TaskIndex, task: DuplicateTask): string {
  index.byId.set(task.id, task);
  const key = galleryKey(task.source, task.galleryId);
  let group = index.groups.get(key);
  if (!group) index.groups.set(key, (group = new Map<number, DuplicateTask>()));
  group.set(task.id, task);
  return key;
}

function updateGallery(index: TaskIndex, key: string): void {
  const group = index.groups.get(key);
  index.completed.delete(key);
  if (!group?.size) {
    index.groups.delete(key);
    index.byGallery.delete(key);
    return;
  }
  // The fresh query traversed the status index in status ASC, id DESC order
  // and kept the last row for each gallery. Keep that precedence on updates.
  let last: DuplicateTask | undefined;
  for (const task of group.values()) {
    // A queued retry can take precedence without undoing an earlier completion.
    if (task.status === "completed") index.completed.add(key);
    if (
      !last ||
      task.status > last.status ||
      (task.status === last.status && task.id < last.id)
    )
      last = task;
  }
  if (last) index.byGallery.set(key, last);
}

function loadTasks(db: Db): TaskIndex {
  const loaded: TaskIndex = {
    byId: new Map(),
    groups: new Map(),
    byGallery: new Map(),
    completed: new Set(),
  };
  for (const task of db
    .select(TASK_ROW)
    .from(queue)
    .where(inArray(queue.status, TASK_STATUSES))
    .all())
    addTask(loaded, task);
  for (const key of loaded.groups.keys()) updateGallery(loaded, key);
  return loaded;
}

export function duplicateTasksByGallery(): ReadonlyMap<string, DuplicateTask> {
  return currentIndex().byGallery;
}

export function completedGalleryKeys(): ReadonlySet<string> {
  return currentIndex().completed;
}

function currentIndex(): TaskIndex {
  const db = getDb();
  // A trigger can run before a transaction rolls back. Keep the shared index
  // based on committed reads and leave its pending IDs intact in a transaction.
  if (isDbInTransaction()) return loadTasks(db);
  if (db !== indexedDb || !taskIndex) {
    taskIndex = loadTasks(db);
    indexedDb = db;
    changedIds.clear();
  }
  const index = taskIndex;
  if (!changedIds.size) return index;

  const ids = [...changedIds];
  const affected = new Set<string>();
  for (let offset = 0; offset < ids.length; offset += 500) {
    const chunk = ids.slice(offset, offset + 500);
    const current = db
      .select(TASK_ROW)
      .from(queue)
      .where(inArray(queue.id, chunk))
      .all();
    for (const id of chunk) {
      const previous = index.byId.get(id);
      if (!previous) continue;
      const key = galleryKey(previous.source, previous.galleryId);
      index.byId.delete(id);
      index.groups.get(key)?.delete(id);
      affected.add(key);
    }
    for (const task of current)
      if (TASK_STATUSES.includes(task.status))
        affected.add(addTask(index, task));
  }
  for (const key of affected) updateGallery(index, key);
  changedIds.clear();
  return index;
}
