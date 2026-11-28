/** Expose tasks and their parent-scoped checklist items through the REST API. */
import { Router } from "express";
import { z } from "zod";
import { calendarDate } from "./due-date.ts";
import { attributeChanges, taskAttributes } from "./task-attributes.ts";
import type { TaskStore } from "./task-store.ts";

const title = z.string().trim().min(1).max(200);
const createSubtaskSchema = z.strictObject({ title });
const createTaskSchema = z.strictObject({
  title,
  dueDate: calendarDate.optional(),
  ...taskAttributes.shape,
});
const subtaskChanges = { title: title.optional(), done: z.boolean().optional() };
const updateSubtaskSchema = z
  .strictObject(subtaskChanges)
  .refine((changes) => Object.keys(changes).length > 0);

const updateTaskSchema = z
  .strictObject({ ...subtaskChanges, ...attributeChanges.shape, dueDate: calendarDate.nullish() })
  .refine((changes) => Object.keys(changes).length > 0);

const taskNotFound = { error: "找不到这条任务。" };
const checklistNotFound = { error: "找不到对应的父任务或子任务。" };

/** Build task and checklist routes backed by the same store as the chat agent. */
export function taskRouter(tasks: TaskStore): Router {
  const router = Router();

  router.get("/", (_req, res) => {
    res.json(tasks.list());
  });

  router.post("/", (req, res) => {
    const input = createTaskSchema.safeParse(req.body);
    if (!input.success) {
      if (input.error.issues.some((issue) => issue.path[0] === "dueDate")) {
        return res.status(400).json({ error: "截止日期必须是有效的 YYYY-MM-DD 日期。" });
      }
      if (
        input.error.issues.some((issue) => ["priority", "workload"].includes(String(issue.path[0])))
      ) {
        return res.status(400).json({ error: "请提供有效的优先级或工作量。" });
      }
      return res.status(400).json({ error: "请提供 1 至 200 个字符的任务标题。" });
    }
    const { title, dueDate, ...attributes } = input.data;
    res.status(201).json(tasks.create(title, dueDate, attributes));
  });

  router.patch("/:id", (req, res) => {
    const input = updateTaskSchema.safeParse(req.body);
    if (!input.success) {
      return res
        .status(400)
        .json({ error: "请提供有效的 title、done、dueDate、priority 或 workload 字段。" });
    }

    const updated = tasks.update(req.params.id, input.data);
    if (!updated) return res.status(404).json(taskNotFound);
    res.json(updated);
  });

  router.delete("/:id", (req, res) => {
    if (!tasks.remove(req.params.id)) return res.status(404).json(taskNotFound);
    res.sendStatus(204);
  });

  router.get("/:parentId/subtasks", (req, res) => {
    const parent = tasks.list().find((task) => task.id === req.params.parentId);
    if (!parent) return res.status(404).json(taskNotFound);

    res.json(parent.subtasks ?? []);
  });

  router.post("/:parentId/subtasks", (req, res) => {
    const input = createSubtaskSchema.safeParse(req.body);
    if (!input.success)
      return res.status(400).json({ error: "请只提供 1 至 200 个字符的子任务标题。" });

    const step = tasks.createSubtask(req.params.parentId, input.data.title);
    if (!step) return res.status(404).json(taskNotFound);

    res.status(201).json(step);
  });

  router.patch("/:parentId/subtasks/:id", (req, res) => {
    const input = updateSubtaskSchema.safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: "请提供有效的 title 或 done 字段。" });

    const step = tasks.updateSubtask(req.params.parentId, req.params.id, input.data);
    if (!step) return res.status(404).json(checklistNotFound);

    res.json(step);
  });

  router.delete("/:parentId/subtasks/:id", (req, res) => {
    if (!tasks.removeSubtask(req.params.parentId, req.params.id)) {
      return res.status(404).json(checklistNotFound);
    }

    res.sendStatus(204);
  });

  return router;
}
