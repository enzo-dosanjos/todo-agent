# Xiaoming task agent

Xiaoming creates, lists, completes, and deletes tasks through a Chinese Deepseek chat. The welcome screen has three runnable examples: add a high-priority report due today, list tasks due today, and sort pending tasks by workload.

## Task behavior

- Parent tasks support deadlines, priority, and workload. Users can set, change, or clear each field. Correcting a deadline on a completed task preserves its completion state.
- Each parent supports one subtask level. Users can add, list, complete, and delete subtasks. The parent row shows progress (e.g. 1/3). Open steps block parent completion. Finishing the last step still requires a separate request to complete the parent.
- Status, date, priority, and workload filters combine. The due-today query defaults to pending tasks. Pending tasks sort by deadline, undated last, with labels for overdue and due-today tasks. Completed tasks have their own section. Explicit priority and workload sorts support both directions, with unassigned values last.

## Implementation

DeepSeek receives the conversation and a task snapshot. It returns one action per turn. Zod validates the action. Before a mutation, the server rechecks the target ID and title. Child edits also require the matching parent ID. Clarification writes nothing. [Architecture](docs/architecture.md)

The agent captures the date before calling DeepSeek. If another request changes the deadline during interpretation, the agent shows the current and proposed dates and asks for confirmation. The entire edit waits, including priority and workload changes.

Chat and REST share `data/tasks.json`. The store writes a temporary file and renames it into place. `GET /api/tasks` returns records in creation order regardless of chat sorting. [API contract](server/openapi.yaml)

## Run and verify

Run `npm ci` and `npm test`. For live chat, copy `.env.example` to `.env`, set `DEEPSEEK_API_KEY`, and run `npm run dev`. Open <http://127.0.0.1:3000>. [Setup](GETTING_STARTED.md)

All automated tests passed on main. The suite uses real HTTP routes, a scripted model, and temporary task files. Assertions check replies and stored records. [Tests](server/app.test.ts)

| Case | Observed result |
| --- | --- |
| Six-turn [README conversation](README.md) | Only the completed milk task remained. |
| Same step title under two parents | Clarification changed neither checklist. The follow-up completed only the selected step. Its parent stayed pending. |
| Invalid date and new priority in one update | The deadline and priority stayed unchanged. |
| Delete a step through the wrong parent | The step remained in its original checklist. |
| Filtered lists with completed, undated, and legacy tasks | Counts matched visible rows. All four priority/workload sort orders passed. REST retained creation order. |
| “Tomorrow” at 23:59:59 on December 31 in Hong Kong | A concurrent deadline clear paused both the date and priority edits. Confirmation after midnight applied January 1 and high priority. A step added during confirmation survived. |

A final live DeepSeek test chat, including rescheduling and a server restart with identical records. Earlier runs returned completed tasks for a pending-only query and missed the selected child after clarification. The revised prompt passed both cases on the final run.

## Open issues

- A valid ID can still identify the wrong task. We should keep a repeatable live evaluation set for duplicate names and omitted status.
- Refresh preserves tasks but clears the conversation. We should persist the outstanding confirmation and target ID, then recheck the record before resuming.
