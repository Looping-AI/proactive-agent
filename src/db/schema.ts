import { sqliteTable, text, integer, index } from "drizzle-orm/sqlite-core";

/**
 * Durable state for async A2A tasks (accept + notify lifecycle).
 *
 * One row per task: written by the Worker's accept path (`beginTask`, keyed by
 * `message_id` for gateway-dedup) and mutated by the `NotifyTaskWorkflow` via
 * DO RPC (`markWorking`, `completeTask`, `cancelTask`). `GetTask` / `ListTasks`
 * read it via `DurableTaskStore`. Table lives in the caller's DO SQLite
 * (`this.ctx.storage`).
 *
 * Indexes are declared in the table's config callback rather than as standalone
 * `index(...)` exports: only the callback form is recorded in the drizzle-kit
 * snapshot, so the standalone form makes every later `generate` diff propose
 * dropping the index it can no longer see.
 */
export const notifyTasks = sqliteTable(
  "notify_tasks",
  {
    taskId: text("task_id").primaryKey(),
    /** Gateway-assigned dedupe key — null for tasks created outside `beginTask`. */
    messageId: text("message_id").unique(),
    /** A2A context id, denormalized out of `task_json` so `ListTasks` can filter on it. */
    contextId: text("context_id").notNull().default(""),
    /** Human-readable `TaskState` (`working`, `input-required`, …) — see `taskStateLabel`. */
    state: text("state").notNull(),
    taskJson: text("task_json").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull()
  },
  (table) => [
    index("idx_notify_tasks_created_at").on(table.createdAt),
    index("idx_notify_tasks_context").on(table.contextId),
    index("idx_notify_tasks_state").on(table.state)
  ]
);
