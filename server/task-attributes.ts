/** Share the allowed parent attributes across REST, chat decisions and stored records. */
import { z } from "zod";

export const priority = z.enum(["low", "medium", "high"]);
export const workload = z.enum(["small", "medium", "large"]);

export const taskAttributes = z.object({
  priority: priority.optional(),
  workload: workload.optional(),
});
export const attributeChanges = z.object({
  priority: priority.nullish(),
  workload: workload.nullish(),
});

export type TaskAttributes = z.infer<typeof taskAttributes>;
export type AttributeChanges = z.infer<typeof attributeChanges>;

/** Read recognized labels independently because older records allowed arbitrary extension fields. */
export function readAttributes(record: Record<string, unknown>): TaskAttributes {
  return {
    priority: priority.safeParse(record.priority).data,
    workload: workload.safeParse(record.workload).data,
  };
}
