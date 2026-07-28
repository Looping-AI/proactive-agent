import { TaskState, type Task } from "@a2a-js/sdk";
import { and, count, desc, eq, gte, lt, type SQL } from "drizzle-orm";
import { taskStateLabel, type PlainTask } from "@/a2a/task";
import { buildSubmittedTask } from "@/a2a/notify";
import { notifyTasks } from "@/db/schema";
import type { DB } from "@/db/db";

function nowIso(): string {
  return new Date().toISOString();
}

/** Filters + paging for {@link makeTasks} `list` (the A2A `ListTasks` method). */
export interface TaskListQuery {
  /** A2A context id to filter on; `""` (the proto default) means no filter. */
  contextId: string;
  /** Task state to filter on, or `undefined` for any state. */
  state?: TaskState;
  /** Only tasks whose status was written at or after this epoch-ms instant. */
  updatedAfter?: number;
  /** Drop `artifacts` from the returned tasks (the spec's default). */
  includeArtifacts: boolean;
  /** Cap on each task's `history`; `undefined` keeps it whole, `0` drops it. */
  historyLength?: number;
  limit: number;
  offset: number;
}

/**
 * Query methods for the `notify_tasks` table (async A2A task state).
 *
 * Bound to a drizzle handle by {@link AgentDB} and reached as `db.tasks.*`.
 * Migrations are owned by `AgentDB`, not this factory — it only issues queries.
 */
export function makeTasks(db: DB) {
  const parse = (row: { taskJson: string }): PlainTask =>
    JSON.parse(row.taskJson) as PlainTask;

  const readOne = (taskId: string): PlainTask | null => {
    const row = db
      .select()
      .from(notifyTasks)
      .where(eq(notifyTasks.taskId, taskId))
      .get();
    return row ? parse(row) : null;
  };

  const upsert = (task: Task): void => {
    const now = Date.now();
    const columns = {
      contextId: task.contextId,
      state: taskStateLabel(
        task.status?.state ?? TaskState.TASK_STATE_UNSPECIFIED
      ),
      taskJson: JSON.stringify(task),
      updatedAt: now
    };
    db.insert(notifyTasks)
      .values({ taskId: task.id, messageId: null, createdAt: now, ...columns })
      .onConflictDoUpdate({ target: notifyTasks.taskId, set: columns })
      .run();
  };

  /** Re-stamp a task's status state + timestamp and persist it. */
  const transition = (taskId: string, state: TaskState): PlainTask | null => {
    const task = readOne(taskId);
    if (!task) return null;
    task.status = { ...task.status, state, timestamp: nowIso() };
    upsert(task);
    return task;
  };

  return {
    /**
     * Accept a turn: return the `submitted` Task for the given `messageId`,
     * creating it on first sight. Idempotent on `messageId` (the gateway's
     * dedupe key, stable across dispatch retries).
     */
    begin(input: {
      messageId: string;
      taskId: string;
      contextId: string;
    }): PlainTask {
      const existing = db
        .select()
        .from(notifyTasks)
        .where(eq(notifyTasks.messageId, input.messageId))
        .get();
      if (existing) return parse(existing);

      const task = buildSubmittedTask(input.taskId, input.contextId);
      const now = Date.now();
      db.insert(notifyTasks)
        .values({
          taskId: task.id,
          messageId: input.messageId,
          contextId: task.contextId,
          state: taskStateLabel(task.status.state),
          taskJson: JSON.stringify(task),
          createdAt: now,
          updatedAt: now
        })
        .run();
      return task;
    },

    /** Load a task by id (for `GetTask` via the Worker's `DurableTaskStore`). */
    get(taskId: string): PlainTask | null {
      return readOne(taskId);
    },

    /**
     * A page of this caller's tasks for `ListTasks`, newest first, with the
     * total matching count so the store can decide whether a next page exists.
     */
    list(query: TaskListQuery): { tasks: PlainTask[]; totalSize: number } {
      const filters: SQL[] = [];
      if (query.contextId) {
        filters.push(eq(notifyTasks.contextId, query.contextId));
      }
      if (query.state !== undefined) {
        filters.push(eq(notifyTasks.state, taskStateLabel(query.state)));
      }
      if (query.updatedAfter !== undefined) {
        filters.push(gte(notifyTasks.updatedAt, query.updatedAfter));
      }
      const where = filters.length > 0 ? and(...filters) : undefined;

      const rows = db
        .select()
        .from(notifyTasks)
        .where(where)
        .orderBy(desc(notifyTasks.createdAt))
        .limit(query.limit)
        .offset(query.offset)
        .all();
      const total = db
        .select({ value: count() })
        .from(notifyTasks)
        .where(where)
        .get();

      return {
        tasks: rows.map((row) => project(parse(row), query)),
        totalSize: total?.value ?? 0
      };
    },

    /** Upsert a task by id. Preserves the `message_id` set by {@link begin}. */
    save(task: Task): void {
      upsert(task);
    },

    /** Move a task to `working` (the workflow's first step). No-op if unknown. */
    markWorking(taskId: string): void {
      transition(taskId, TaskState.TASK_STATE_WORKING);
    },

    /** Persist the terminal completed Task (the workflow's `complete` step). */
    complete(task: Task): void {
      upsert(task);
    },

    /**
     * Best-effort cancel: flip the task to `canceled` and return it. The
     * in-flight workflow's `notify` step skips a canceled task.
     */
    cancel(taskId: string): PlainTask | null {
      return transition(taskId, TaskState.TASK_STATE_CANCELED);
    },

    /** Delete all tasks older than 30 days (called by the weekly maintenance cron). */
    cleanup(): void {
      const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
      db.delete(notifyTasks).where(lt(notifyTasks.createdAt, cutoff)).run();
    }
  };
}

/**
 * Apply the `ListTasks` response-shaping options to one stored task. Rows are
 * JSON blobs written by older code paths too, so the repeated fields are
 * defaulted rather than assumed present.
 */
function project(task: PlainTask, query: TaskListQuery): PlainTask {
  const history = task.history ?? [];
  return {
    ...task,
    artifacts: query.includeArtifacts ? (task.artifacts ?? []) : [],
    history:
      query.historyLength === undefined
        ? history
        : history.slice(Math.max(0, history.length - query.historyLength))
  };
}
