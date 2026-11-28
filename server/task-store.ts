/** Persist top-level tasks and their one-level checklists in one local JSON file. */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { calendarDate } from "./due-date.ts";
import type { AttributeChanges, TaskAttributes } from "./task-attributes.ts";

const storedSubtask = z.strictObject({ id: z.string(), title: z.string(), done: z.boolean() });
const storedTask = z.looseObject({
  ...storedSubtask.shape,
  dueDate: calendarDate.optional(),
  subtasks: z.array(storedSubtask).optional(),
});
const taskList = z.array(storedTask);
type Task = z.infer<typeof storedTask>;
type Subtask = z.infer<typeof storedSubtask>;
type SubtaskChanges = Partial<Pick<Subtask, "title" | "done">>;
type TaskChanges = SubtaskChanges & AttributeChanges & { dueDate?: string | null };

/** A valid request conflicts with the current completion state of a checklist. */
export class ChecklistConflict extends Error {}

export interface TaskStore {
  list(): Task[];
  create(title: string, dueDate?: string, attributes?: TaskAttributes): Task;
  update(id: string, changes: TaskChanges): Task | undefined;
  remove(id: string): boolean;
  createSubtask(parentId: string, title: string): Subtask | undefined;
  updateSubtask(parentId: string, id: string, changes: SubtaskChanges): Subtask | undefined;
  removeSubtask(parentId: string, id: string): boolean;
}

/** Open a store that synchronously reads and replaces the latest task list for each write. */
export function createJsonTaskStore(filename: string): TaskStore {
  function list(): Task[] {
    if (!existsSync(filename)) return [];
    return taskList.parse(JSON.parse(readFileSync(filename, "utf8")));
  }

  // 同一服务进程内同步完成读写；替换文件前，原清单始终完整可读。
  function save(tasks: Task[]) {
    mkdirSync(dirname(filename), { recursive: true });
    const temporary = filename + ".tmp";
    writeFileSync(temporary, JSON.stringify(tasks, null, 2) + "\n");
    renameSync(temporary, filename);
  }

  /** Save a change to the latest parent only when the requested target exists. */
  function changeTask<T>(id: string, change: (parent: Task) => T | undefined): T | undefined {
    const tasks = list();
    const parent = tasks.find((task) => task.id === id);

    if (!parent) return undefined;

    const result = change(parent);
    if (result !== undefined) save(tasks);

    return result;
  }

  return {
    list,

    /** Save one parent with its optional deadline and explicitly assigned attributes. */
    create(title, dueDate, attributes) {
      const task: Task = { id: randomUUID(), title, done: false, ...attributes };
      if (dueDate !== undefined) task.dueDate = calendarDate.parse(dueDate);

      save([...list(), task]);
      return task;
    },

    /** Apply parent changes together after checking that all steps allow completion. */
    update(id, changes) {
      return changeTask(id, (task) => {
        if (changes.done === true) {
          const pending = task.subtasks?.filter((step) => !step.done);
          if (pending?.length) {
            throw new ChecklistConflict(
              `请先完成「${task.title}」的子任务：${pending.map((step) => step.title).join("、")}。`,
            );
          }
        }

        const { dueDate, ...otherChanges } = changes;
        if (dueDate === null) delete task.dueDate;
        else if (dueDate !== undefined) task.dueDate = calendarDate.parse(dueDate);

        Object.assign(task, otherChanges);
        if (changes.priority === null) delete task.priority;
        if (changes.workload === null) delete task.workload;

        return task;
      });
    },

    remove(id) {
      const tasks = list();
      const remaining = tasks.filter((task) => task.id !== id);
      if (remaining.length === tasks.length) return false;

      save(remaining);
      return true;
    },

    /** Append a pending step to an open parent in creation order. */
    createSubtask(parentId, title) {
      return changeTask(parentId, (parent) => {
        if (parent.done)
          throw new ChecklistConflict(`请先重新打开「${parent.title}」，再添加子任务。`);

        const step = { id: randomUUID(), title, done: false };
        parent.subtasks ??= [];
        parent.subtasks.push(step);

        return step;
      });
    },

    /** Update one child under its parent. Reopening requires an open parent. */
    updateSubtask(parentId, id, changes) {
      return changeTask(parentId, (parent) => {
        const step = parent.subtasks?.find((item) => item.id === id);
        if (!step) return undefined;
        if (parent.done && changes.done === false) {
          throw new ChecklistConflict(`请先重新打开「${parent.title}」，再重新打开子任务。`);
        }

        return Object.assign(step, changes);
      });
    },

    /** Delete one child while preserving the order and status of its siblings. */
    removeSubtask(parentId, id) {
      const removed = changeTask(parentId, (parent) => {
        const steps = parent.subtasks ?? [];
        const index = steps.findIndex((item) => item.id === id);

        if (index < 0) return undefined;

        return steps.splice(index, 1)[0];
      });

      return removed !== undefined;
    },
  };
}
