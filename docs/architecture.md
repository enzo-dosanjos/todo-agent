# Xiaoming task agent architecture

A user can create, list, complete, and delete tasks in Chinese. Each turn can change at most one task. DeepSeek interprets the request, and the local server validates the decision, applies it to the saved list, and reports the outcome in Chinese. Top-level tasks may carry a priority, a workload, a Hong Kong calendar due date, and a one-level checklist. [PlantUML diagram](architecture.puml)

## Modules and responsibilities

| Module | Responsibility and interactions |
| --- | --- |
| [Chat UI](../src/App.tsx) and [history view](../src/ChatHistory.tsx) | Hold the current conversation in browser memory, send the history with each new message, and display Xiaoming’s reply. On a failed request, the UI restores the draft for the user. Refreshing starts a fresh conversation. |
| [Chat client](../src/chat-client.ts) and [chat contract](../shared/chat.ts) | The client posts `{ messages }` to `/api/chat` and reads `{ reply }` or an error. The shared contract defines message roles and content and requires the last message to come from the user. |
| [HTTP entry point](../server/app.ts) | Validate incoming chat history, invoke the supplied `reply(messages)` function, and return its text as JSON. Mount the task REST router and translate request or server failures into HTTP errors for the client. |
| [Startup wiring](../server/index.ts) | Create one JSON task store at startup. Pass it to the REST router through the existing app factory and bind that same instance to the chat handler. Both entry points then operate on the same list. |
| [Chat agent](../server/agent.ts) | Read current tasks, build the interpretation request, validate the model’s decision with Zod, and call the corresponding store method. Own Chinese confirmations, clarification questions, and grouped list formatting. |
| [Model client](../server/model.ts) and DeepSeek | The existing helper supplies a server-side SDK client and configured model name. The agent uses it to send the conversation and the current task IDs, titles, completion states, assigned priority and workload, optional deadlines, child IDs, child titles and statuses, and the turn’s Hong Kong date. DeepSeek returns one structured decision for the agent to inspect. |
| [Task REST router](../server/tasks.ts) | Expose the same saved list to direct API callers. Validate request fields, delegate CRUD operations to the store, and translate results into HTTP status codes. A reviewer can use `GET /api/tasks` to verify a chat action independently. [Endpoint contract](../server/openapi.yaml) |
| [JSON task store](../server/task-store.ts) | Own task IDs and persistence. Read `data/tasks.json`, assign a UUID and `done: false` on creation, and replace the file via a temporary file on each write. A new server process can read the previous process’s tasks. |
| [Due dates](../server/due-date.ts) | Supply the shared calendar-date validator for the agent, REST router, and JSON store. Resolve relative dates from the Hong Kong calendar day captured at the start of a turn. |
| [Task attributes](../server/task-attributes.ts) | Define the shared priority and workload values for chat and REST. Read supported labels from older records that could contain arbitrary extension fields. |

## Due dates

A saved task may include `dueDate`, a real Gregorian date written as `YYYY-MM-DD`. An omitted field represents an undated task, including records created before this milestone. Creating a task through REST accepts an optional absolute date. Renaming or completing a task preserves its deadline.

In chat, DeepSeek can return `yesterday`, `today`, `tomorrow`, or an explicit date when creating, rescheduling, or listing tasks. The agent resolves relative values against one date in `Asia/Hong_Kong` recorded before the model call. A request crossing midnight uses its original date. A vague deadline prompts a clarification before any write.

For “今天有哪些任务到期？” (Which tasks are due today?), the decision is `{"action":"list","filter":"pending","dueDate":"today"}`. Yesterday’s unqualified due-date query includes both statuses. Explicit requests for all, completed, or pending tasks select the requested status. The agent compares the resolved date for equality and then applies the status filter.

### Rescheduling a parent

For “把交报告推迟到明天” (Move the report deadline to tomorrow), DeepSeek returns `updateAttributes` with the existing parent ID and `dueDate: "tomorrow"`. The agent resolves the date against the Hong Kong day captured before interpretation. A first deadline, a replacement deadline and an explicit correction on a completed parent use the same update. Clearing the deadline uses `dueDate: null`. Omitting it preserves the saved date.

Before writing, the agent compares the selected parent's ID, title and, for deadline edits, its deadline with the turn snapshot. If the deadline changed during interpretation, the agent reports the current deadline and asks whether to apply the proposed changes. This turn writes nothing, including any priority or workload supplied with the deadline. The confirmation question uses the resolved calendar date so a follow-up after midnight can confirm that exact date. A follow-up uses the conversation history and repeats the checks against a fresh snapshot. Unrelated concurrent edits survive because the store applies only the requested fields to the latest record.

Parent REST PATCH accepts an absolute calendar date or null. The store removes a cleared property from JSON and preserves task identity, completion state and checklist progress on a deadline-only edit. The existing date filters and ordering read the saved result. Deadlines belong exclusively to parent tasks.

## List display

The agent applies the requested date and status filters before building the reply. Each nonempty status section shows its own visible task count. If the query has no matches, the agent returns the existing empty-result message for that query.

By default, pending tasks appear first, ordered by earliest deadline, with undated tasks last. Equal deadlines and undated tasks retain creation order. The formatter uses the Hong Kong date captured for this turn to mark overdue and due-today tasks. Other pending deadlines show the month and day, with the year included for deadlines outside the current year. Undated pending tasks and completed tasks display their titles without a deadline label. Completed tasks appear in creation order.

This ordering belongs to the chat reply. The task store and REST list retain creation order, and the browser renders the formatted reply as ordinary multiline text.

## Priority and workload

A parent can have a priority (`low`, `medium`, `high`) and a workload (`small`, `medium`, `large`). The chat agent shows assigned values on the parent row. Missing values have no label. Existing records may contain arbitrary extension fields, including numeric priorities. REST preserves those records on reads and unrelated writes. Only recognized values participate in chat labels, filters, sorting, and model context.

Parent creation accepts either field. Parent PATCH and the chat decision `updateAttributes` accept one or both fields together. An omitted field preserves its value. Explicit `null` clears it by removing the saved property. The agent checks the parent's ID and title before calling the shared store. Child routes and decisions accept only the existing checklist fields.

A parent list can intersect priority and workload with the existing status and Hong Kong date filters. The agent filters before counting. An explicit `sort` object selects `by` (priority or workload) and `direction` (asc or desc) within each status section. Ascending runs from low to high or small to large. When a request names only a sort field, the model selects high priority first or small workload first. Unassigned values come last in either direction. Ties use the usual order for that section (deadline then creation for pending, creation for completed). Sorting applies to one reply and leaves REST in creation order.

## Subtasks

Each parent may store a `subtasks` array of `{ id, title, done }` in creation order. An absent array is an empty checklist. The store generates child IDs and reads the latest parent before each synchronous read-modify-save. Deleting a child affects that item only. Deleting its parent removes the embedded checklist in the same file replacement.

Completing a parent with pending steps returns the open step titles. Finishing the last step updates progress; the parent still requires an explicit completion request. Adding or reopening a step on a completed parent requires reopening the parent via `PATCH /api/tasks/{id}` with `done: false`. Chat and REST share these rules. REST reports a conflict as HTTP 409 and a missing parent or child as 404.

Top-level counts, due-date filters and deadline ordering apply to parents. Rows with a checklist include the number completed out of the total. A checklist query returns children in creation order with their individual statuses and counts only the requested matches. Children have no deadline or checklist of their own.

REST exposes the collection at `/api/tasks/{parentId}/subtasks` (GET, POST) and a member at `/api/tasks/{parentId}/subtasks/{id}` (PATCH title or done, DELETE). The existing chat endpoint returns multiline text.

## Decision contract

The agent asks for one JSON object per turn. The `action` field selects one of the shapes below. Conversation history resolves references such as “家里那个” (the one at home). Saved task IDs identify the records that can change.

| Action | Payload | Agent behavior |
| --- | --- | --- |
| `create` | `title`, optional `dueDate`, `priority`, `workload` | Trim and validate the title using the REST API’s 1–200 character rule. Pass the title, resolved deadline and attributes to the store and confirm the saved values. |
| `list` | `filter` equal to `all`, `pending`, or `done`, optional `dueDate`, `priority`, `workload`, `sort` | Read the latest list, apply the filter, and format the matching tasks under 待办 (pending) and 已完成 (completed). Give an explicit empty result when nothing matches. |
| `updateAttributes` | `id` and at least one of `dueDate`, `priority`, or `workload` | Recheck the parent, apply the supplied changes together, and confirm the saved values. |
| `complete` | `id` | Resolve the ID against the supplied snapshot and current store. If already done, say so. Otherwise call `update(id, { done: true })` and confirm using the returned task. |
| `delete` | `id` | Resolve the ID the same way, call `remove(id)`, and name the deleted task only after the store reports success. |
| `clarify` | `question` | Return a short Chinese question and perform zero writes. Use this when the target is ambiguous, required information is missing, or the user needs to choose one action. |

The same four actions support a checklist scope. For `create` and `list`, supply `parentId` alongside the title or status filter and omit parent attributes, sorting and `dueDate`. For `complete` and `delete`, supply both `parentId` and the child's `id`. The model sees children under their parents. If a title matches steps under two parents, it asks which parent the user means before issuing a mutation. The agent checks the chosen parent and child against both the request snapshot and current state.

**Where a turn can stop.** The model is responsible for recognizing ambiguity. An ID can be valid even when the model has misunderstood the user, so the two-parcel scenario below needs a live language check. The agent rejects malformed decisions before dispatch. If a referenced record disappeared or its title changed while the model was responding, ask the user to identify the task again. Provider and filesystem errors follow the existing HTTP error path. A successful mutation reply is produced only after the store operation succeeds.

## Walkthrough of an ambiguous completion

1. The saved list contains two pending tasks, 取公司快递 (pick up the office parcel) and 取家里快递 (pick up the home parcel). The user says “快递取好了” (I picked up the parcel). The browser sends the conversation to the chat endpoint.
2. The agent reads both tasks and sends their IDs and titles with the conversation to DeepSeek. The proposed decision is `clarify`. Xiaoming asks “你取的是公司快递，还是家里快递？” (Did you pick up the office parcel or the home parcel?) Both tasks are still pending.
3. The user replies “家里那个” (the one at home). This request includes the clarification question. The agent reads the current tasks again and receives a `complete` decision naming the home parcel’s ID.
4. The agent checks that record and persists the update. Xiaoming replies “已完成「取家里快递」。” (Marked the home parcel as complete.) A direct REST query now shows the home parcel complete and the office parcel pending.

## How to validate the design after implementation

| Check | Observable result |
| --- | --- |
| Run the six-turn [README conversation](../README.md) through chat with DeepSeek. | 买牛奶 (buy milk) and 取快递 (pick up the parcel) are initially pending. Completing the milk task changes only that record. The final list contains only the completed milk task. |
| Refresh the browser, then restart the server and ask for the list again. | Both new conversations show the same saved task and completion state. |
| Run the two-parcel walkthrough. Inspect `GET /api/tasks` after each user turn. | The first turn changes zero records. The second changes exactly the home parcel. |
| Exercise the chat endpoint with a stubbed model and a temporary store. | Valid decisions cause the specified operation. A malformed decision or missing target leaves the stored records intact. Repeating a completion reports the existing state. |
| Ask what is due today with pending, completed, undated, and adjacent-day tasks present. | Only pending tasks with today’s Hong Kong date appear. Explicit status filters can show completed tasks. |
| Fix the clock around midnight on January 1 in Hong Kong, then reopen the saved list. | Yesterday, today, and tomorrow span the correct year boundary. Dated and legacy undated records survive restart. |
| Request the full list and then only pending tasks due today with a fixed clock and mixed records. | Section counts match the visible rows, pending deadlines sort earliest first, ties retain creation order, and a REST read returns the original records in their stored order. |
| Create identically named steps under two parents, clarify the target, and finish one checklist. | Clarification writes nothing. Only the selected child changes. Parent progress and due-today counts agree with REST. The parent stays pending until explicitly completed. |
| Delete a step and restart the server with legacy and nested records. | Siblings and legacy records survive. Deleting the parent removes its whole checklist. |
| Create, update and clear parent attributes through chat and REST, then reopen the store. | Supplied changes persist together, omitted fields survive, and invalid, ambiguous or child-scoped updates leave all records intact. |
| Filter by date, status and both attributes, then sort by each attribute in both directions. | Counts match visible rows, ties follow section order, missing values come last, and the default list still uses deadline order. |
| Move a pending deadline from today to tomorrow, correct a completed parent, and clear an existing deadline. | Date queries and list ordering reflect the saved change. Other fields survive restart. |
| Change a deadline through REST during a chat update. | The first turn asks for confirmation and saves none of the proposed edits. Confirming the named date applies the update on a fresh turn. |
