/** Exercise the chat and REST endpoints against isolated, file-backed task lists. */
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ChatMessage } from "../shared/chat.ts";
import { reply } from "./agent.ts";
import { createApp } from "./app.ts";
import { createJsonTaskStore, type TaskStore } from "./task-store.ts";

/** Start a local HTTP server, optionally running the agent with a scripted model. */
async function startTestApp(
  t: TestContext,
  interpret?: Parameters<typeof reply>[2],
  turnStartedAt?: Date,
) {
  const directory = await mkdtemp(join(tmpdir(), "todo-agent-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = join(directory, "tasks.json");
  const conversations: ChatMessage[][] = [];
  const tasks = createJsonTaskStore(filename);
  const app = createApp({
    tasks,
    async reply(messages) {
      conversations.push(messages);

      if (interpret) return reply(messages, tasks, interpret, turnStartedAt);

      return "收到";
    },
  });

  const server = app.listen(0, "127.0.0.1");
  t.after(() => server[Symbol.asyncDispose]());
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;

  /** Send JSON over HTTP and capture the status and decoded response. */
  async function request(method: string, path: string, body?: unknown) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return {
      status: response.status,
      body: response.status === 204 ? null : await response.json(),
    };
  }

  return { request, conversations, filename };
}

test("任务 API 可以创建、列出、修改和删除任务", async (t) => {
  const { request } = await startTestApp(t);
  const collection = "/api/tasks";
  assert.deepEqual(await request("GET", collection), { status: 200, body: [] });

  const created = await request("POST", collection, { title: " 买牛奶 " });
  assert.equal(created.status, 201);
  const task = created.body;
  assert.equal(typeof task.id, "string");
  assert.deepEqual(task, { id: task.id, title: "买牛奶", done: false });

  const item = collection + "/" + task.id;
  const completed = await request("PATCH", item, { done: true });
  assert.deepEqual(completed, { status: 200, body: { ...task, done: true } });
  const renamed = await request("PATCH", item, { title: "买面包" });
  assert.deepEqual(renamed, { status: 200, body: { ...task, title: "买面包", done: true } });
  assert.deepEqual((await request("GET", collection)).body, [renamed.body]);

  assert.deepEqual(await request("DELETE", item), { status: 204, body: null });
  assert.deepEqual((await request("GET", collection)).body, []);
});

test("任务 API 拒绝无效输入并区分不存在的任务", async (t) => {
  const { request } = await startTestApp(t);
  assert.equal((await request("POST", "/api/tasks", { title: " " })).status, 400);
  assert.equal((await request("PATCH", "/api/tasks/missing", {})).status, 400);
  assert.equal((await request("PATCH", "/api/tasks/missing", { done: true })).status, 404);
  assert.equal((await request("DELETE", "/api/tasks/missing")).status, 404);
});

test("更新已有 JSON 清单时保留其他任务和扩展字段", async (t) => {
  const { request, filename } = await startTestApp(t);
  const first = { id: "a", title: "买牛奶", done: false, priority: 1 };
  const second = { id: "b", title: "取快递", done: false };
  await writeFile(filename, JSON.stringify([first, second]));

  assert.equal((await request("PATCH", "/api/tasks/a", { done: true })).status, 200);
  assert.deepEqual(createJsonTaskStore(filename).list(), [{ ...first, done: true }, second]);
});

test("聊天 API 只将有效的完整对话传给智能体，并返回其回复", async (t) => {
  const { request, conversations } = await startTestApp(t);
  const messages = [
    { role: "user", content: "你好" },
    { role: "assistant", content: "你好！" },
    { role: "user", content: "今天有哪些待办？" },
  ];
  const valid = await request("POST", "/api/chat", { messages });
  assert.deepEqual(valid, { status: 200, body: { reply: "收到" } });

  const invalid = await request("POST", "/api/chat", { messages: messages.slice(0, 2) });
  assert.equal(invalid.status, 400);
  assert.deepEqual(conversations, [messages]);
});

test("README 六轮对话通过聊天接口更新同一份持久化清单", async (t) => {
  const history: ChatMessage[] = [];
  let modelDecision: unknown;
  const { request, filename } = await startTestApp(t, async (messages) => {
    assert.deepEqual(messages, history);

    return JSON.stringify(modelDecision);
  });

  /** Carry the actual assistant answer into the next turn, as the browser does. */
  async function chat(content: string, decision: unknown): Promise<string> {
    modelDecision = decision;
    history.push({ role: "user", content });
    const response = await request("POST", "/api/chat", { messages: history });

    assert.equal(response.status, 200);
    history.push({ role: "assistant", content: response.body.reply });

    return response.body.reply;
  }

  /** Inspect the same records through the public task endpoint after each turn. */
  async function listTasks(): Promise<ReturnType<TaskStore["list"]>> {
    const response = await request("GET", "/api/tasks");

    assert.equal(response.status, 200);

    return response.body;
  }

  assert.equal(
    await chat("帮我记一下买牛奶", { action: "create", title: "买牛奶" }),
    "已添加「买牛奶」。",
  );
  const firstList = await listTasks();
  const [milkTask] = firstList;
  assert.deepEqual(firstList, [{ id: milkTask.id, title: "买牛奶", done: false }]);

  assert.equal(
    await chat("再记一条取快递", { action: "create", title: "取快递" }),
    "已添加「取快递」。",
  );
  const bothPending = await listTasks();
  const parcelTask = bothPending[1];
  assert.deepEqual(bothPending, [milkTask, { id: parcelTask.id, title: "取快递", done: false }]);

  assert.equal(
    await chat("我有哪些任务？", { action: "list", filter: "all" }),
    "待办（2 项）\n· 买牛奶\n· 取快递",
  );
  assert.deepEqual(await listTasks(), bothPending);

  assert.equal(
    await chat("牛奶买好了", { action: "complete", id: milkTask.id }),
    "已完成「买牛奶」。",
  );
  const completedMilk = { ...milkTask, done: true };
  assert.deepEqual(await listTasks(), [completedMilk, parcelTask]);

  assert.equal(
    await chat("取快递这条删掉吧", { action: "delete", id: parcelTask.id }),
    "已删除「取快递」。",
  );
  assert.deepEqual(await listTasks(), [completedMilk]);

  assert.equal(
    await chat("再给我看看清单", { action: "list", filter: "all" }),
    "已完成（1 项）\n· 买牛奶",
  );
  assert.deepEqual(await listTasks(), [completedMilk]);
  assert.deepEqual(createJsonTaskStore(filename).list(), [completedMilk]);
});

test("先澄清歧义，再根据用户的回答完成对应任务", async (t) => {
  const question = "你取的是公司快递，还是家里快递？";
  const { request } = await startTestApp(t, async (messages, snapshot) => {
    if (messages.length === 1) return JSON.stringify({ action: "clarify", question });

    assert.deepEqual(messages.slice(1), [
      { role: "assistant", content: question },
      { role: "user", content: "家里那个" },
    ]);
    const homeParcel = snapshot.find((task) => task.title === "取家里快递");
    assert.ok(homeParcel);

    return JSON.stringify({ action: "complete", id: homeParcel.id });
  });
  const office = (await request("POST", "/api/tasks", { title: "取公司快递" })).body;
  const home = (await request("POST", "/api/tasks", { title: "取家里快递" })).body;
  const messages: ChatMessage[] = [{ role: "user", content: "快递取好了" }];

  const clarification = await request("POST", "/api/chat", { messages });
  assert.deepEqual(clarification, { status: 200, body: { reply: question } });
  assert.deepEqual((await request("GET", "/api/tasks")).body, [office, home]);

  messages.push(
    { role: "assistant", content: clarification.body.reply },
    { role: "user", content: "家里那个" },
  );
  assert.deepEqual(await request("POST", "/api/chat", { messages }), {
    status: 200,
    body: { reply: "已完成「取家里快递」。" },
  });
  assert.deepEqual((await request("GET", "/api/tasks")).body, [office, { ...home, done: true }]);
});

test("无效决策、未知 ID 和在模型返回前被改名的任务都不会触发删除", async (t) => {
  let modelOutput = "";
  let renameBeforeReply = false;
  const { request, filename } = await startTestApp(t, async () => {
    if (renameBeforeReply) {
      const store = createJsonTaskStore(filename);
      const [task] = store.list();
      store.update(task.id, { title: "买面包" });
    }

    return modelOutput;
  });

  const original = (await request("POST", "/api/tasks", { title: "买牛奶" })).body;
  const body = { messages: [{ role: "user", content: "把买牛奶删掉" }] };

  for (const invalid of [
    "invalid JSON",
    '{"action":"create","title":" "}',
    JSON.stringify({ action: "delete", id: original.id, extra: true }),
    '{"action":"delete","id":"missing"}',
  ]) {
    modelOutput = invalid;
    const result = await request("POST", "/api/chat", body);

    assert.equal(result.status, 200);
    assert.doesNotMatch(result.body.reply, /已删除|已添加/);
    assert.deepEqual((await request("GET", "/api/tasks")).body, [original]);
  }

  modelOutput = JSON.stringify({ action: "delete", id: original.id });
  renameBeforeReply = true;
  const stale = await request("POST", "/api/chat", body);

  assert.match(stale.body.reply, /确认/);
  assert.deepEqual((await request("GET", "/api/tasks")).body, [{ ...original, title: "买面包" }]);
});

test("清单按状态筛选，重复完成一条任务时保留原有记录", async (t) => {
  let decision: unknown = { action: "list", filter: "pending" };
  const { request } = await startTestApp(t, async () => JSON.stringify(decision));

  /** Exercise a fresh chat turn against the current REST-visible records. */
  async function ask(content: string): Promise<string> {
    const result = await request("POST", "/api/chat", { messages: [{ role: "user", content }] });
    assert.equal(result.status, 200);

    return result.body.reply;
  }

  assert.equal(await ask("还有什么要做？"), "目前没有待办任务。");
  const milk = (await request("POST", "/api/tasks", { title: "买牛奶" })).body;
  const parcel = (await request("POST", "/api/tasks", { title: "取快递" })).body;
  await request("PATCH", `/api/tasks/${milk.id}`, { done: true });

  assert.equal(await ask("还有什么要做？"), "待办（1 项）\n· 取快递");
  decision = { action: "list", filter: "done" };
  assert.equal(await ask("哪些做完了？"), "已完成（1 项）\n· 买牛奶");
  decision = { action: "list", filter: "all" };
  assert.equal(await ask("看看清单"), "待办（1 项）\n· 取快递\n\n已完成（1 项）\n· 买牛奶");

  decision = { action: "complete", id: milk.id };
  assert.equal(await ask("牛奶买好了"), "「买牛奶」已经完成了。");
  assert.deepEqual((await request("GET", "/api/tasks")).body, [{ ...milk, done: true }, parcel]);
});

test("Due dates use the Hong Kong turn date and intersect with the requested status", async (t) => {
  const justAfterMidnight = new Date("2026-12-31T16:05:00Z");
  let decision: unknown;
  const { request, filename } = await startTestApp(
    t,
    async (_messages, _tasks, today) => {
      assert.equal(today, "2027-01-01");

      return JSON.stringify(decision);
    },
    justAfterMidnight,
  );

  /** Run an interpreted turn through the same HTTP entry point as the browser. */
  async function chat(content: string, modelDecision: unknown): Promise<string> {
    decision = modelDecision;
    const result = await request("POST", "/api/chat", { messages: [{ role: "user", content }] });
    assert.equal(result.status, 200);

    return result.body.reply;
  }

  const legacy = { id: "legacy", title: "散步", done: false };
  await writeFile(filename, JSON.stringify([legacy]));

  for (const [title, reference, expected] of [
    ["交报告", "today", "2027-01-01"],
    ["修电脑", "yesterday", "2026-12-31"],
    ["还书", "tomorrow", "2027-01-02"],
    ["寄信", "2027-01-01", "2027-01-01"],
  ]) {
    const answer = await chat(title, { action: "create", title, dueDate: reference });
    assert.ok(answer.includes(expected));
  }

  const saved = createJsonTaskStore(filename).list();
  assert.deepEqual(
    saved.map((task) => task.dueDate),
    [undefined, "2027-01-01", "2026-12-31", "2027-01-02", "2027-01-01"],
  );
  const letter = saved[4];
  await chat("信寄好了", { action: "complete", id: letter.id });

  assert.equal(
    await chat("今天有哪些任务到期？", { action: "list", dueDate: "today", filter: "pending" }),
    "待办（1 项）\n· 交报告 — 今天到期",
  );
  assert.equal(
    await chat("今天到期的哪些已完成？", { action: "list", dueDate: "today", filter: "done" }),
    "已完成（1 项）\n· 寄信",
  );
  assert.equal(
    await chat("昨天有哪些任务到期？", { action: "list", dueDate: "yesterday", filter: "all" }),
    "待办（1 项）\n· 修电脑 — 已逾期，2026年12月31日",
  );
  assert.equal(
    await chat("明天有哪些任务到期？", { action: "list", dueDate: "tomorrow", filter: "all" }),
    "待办（1 项）\n· 还书 — 1月2日到期",
  );

  await chat("报告交好了", { action: "complete", id: saved[1].id });
  assert.equal(
    await chat("今天有哪些任务到期？", { action: "list", dueDate: "today", filter: "pending" }),
    "今天没有待办任务到期。",
  );
  const reopened = createJsonTaskStore(filename).list();
  assert.deepEqual(reopened[0], legacy);
  assert.deepEqual(reopened[4], { ...letter, done: true });
});

test("REST and chat reject invalid deadlines and preserve valid leap days", async (t) => {
  const { request } = await startTestApp(t, async () =>
    JSON.stringify({
      action: "create",
      title: "交报告",
      dueDate: "2026-02-30",
    }),
  );

  for (const invalid of ["2026-02-30", "2027-02-29", "2026-2-1", "today", null]) {
    const response = await request("POST", "/api/tasks", { title: "交报告", dueDate: invalid });
    assert.equal(response.status, 400);
  }

  await request("POST", "/api/chat", { messages: [{ role: "user", content: "2月30日交报告" }] });
  assert.deepEqual((await request("GET", "/api/tasks")).body, []);

  const leapDay = await request("POST", "/api/tasks", { title: "交报告", dueDate: "2028-02-29" });
  assert.equal(leapDay.status, 201);
  assert.equal(leapDay.body.dueDate, "2028-02-29");
  const updated = await request("PATCH", "/api/tasks/" + leapDay.body.id, { done: true });
  assert.deepEqual(updated.body, { ...leapDay.body, done: true });
});

test("List replies count visible tasks and sort pending deadlines without changing stored records", async (t) => {
  // At 00:05 in Hong Kong, a UTC-based formatter would label today's tasks as future.
  const turnStartedAt = new Date("2026-11-27T16:05:00Z");
  let decision: unknown = { action: "list", filter: "all" };
  const { request, filename } = await startTestApp(
    t,
    async () => JSON.stringify(decision),
    turnStartedAt,
  );
  const storedTasks = [
    { id: "a", title: "买牛奶", done: false },
    { id: "b", title: "订机票", done: false, dueDate: "2027-01-03" },
    { id: "c", title: "寄信", done: true, dueDate: "2026-11-28" },
    { id: "d", title: "还书", done: false, dueDate: "2026-11-28" },
    { id: "e", title: "交报告", done: false, dueDate: "2026-11-27" },
    { id: "f", title: "散步", done: false },
    { id: "g", title: "洗衣服", done: true, dueDate: "2026-11-25" },
    { id: "h", title: "交作业", done: false, dueDate: "2026-11-28" },
  ];
  await writeFile(filename, JSON.stringify(storedTasks));

  const fullList = await request("POST", "/api/chat", {
    messages: [{ role: "user", content: "我有哪些任务？" }],
  });
  assert.deepEqual(fullList, {
    status: 200,
    body: {
      reply: [
        "待办（6 项）",
        "· 交报告 — 已逾期，11月27日",
        "· 还书 — 今天到期",
        "· 交作业 — 今天到期",
        "· 订机票 — 2027年1月3日到期",
        "· 买牛奶",
        "· 散步",
        "",
        "已完成（2 项）",
        "· 寄信",
        "· 洗衣服",
      ].join("\n"),
    },
  });

  decision = { action: "list", filter: "pending", dueDate: "today" };
  const dueToday = await request("POST", "/api/chat", {
    messages: [{ role: "user", content: "今天有哪些任务到期？" }],
  });
  assert.deepEqual(dueToday, {
    status: 200,
    body: { reply: "待办（2 项）\n· 还书 — 今天到期\n· 交作业 — 今天到期" },
  });
  assert.deepEqual(await request("GET", "/api/tasks"), { status: 200, body: storedTasks });
});

test("Scoped chat decisions clarify duplicate steps and keep parent counts and completion explicit", async (t) => {
  let decision: unknown;
  const { request, filename } = await startTestApp(
    t,
    async () => JSON.stringify(decision),
    new Date("2026-11-27T16:05:00Z"),
  );
  const history: ChatMessage[] = [];

  /** Send a full conversation and assert the real agent reply to a scripted model decision. */
  async function turn(content: string, nextDecision: unknown): Promise<string> {
    decision = nextDecision;
    history.push({ role: "user", content });
    const result = await request("POST", "/api/chat", { messages: history });
    assert.equal(result.status, 200);
    history.push({ role: "assistant", content: result.body.reply });

    return result.body.reply;
  }

  const legacy = { id: "legacy", title: "散步", done: false };
  await writeFile(filename, JSON.stringify([legacy]));
  const first = (await request("POST", "/api/tasks", { title: "准备面试", dueDate: "2026-11-28" }))
    .body;
  const other = (await request("POST", "/api/tasks", { title: "准备会议" })).body;
  const firstSteps = `/api/tasks/${first.id}/subtasks`;
  const otherSteps = `/api/tasks/${other.id}/subtasks`;
  for (const parent of [first, other]) {
    assert.match(
      await turn(`给${parent.title}添加子任务：查资料`, {
        action: "create",
        parentId: parent.id,
        title: "查资料",
      }),
      /已为/,
    );
  }

  const [research] = (await request("GET", firstSteps)).body;
  const draft = (await request("POST", firstSteps, { title: "写提纲" })).body;
  const original = (await request("GET", "/api/tasks")).body;
  const question = "你指的是准备面试还是准备会议？";
  assert.equal(await turn("资料查好了", { action: "clarify", question }), question);
  assert.deepEqual((await request("GET", "/api/tasks")).body, original);

  assert.match(
    await turn("面试的那个", { action: "complete", parentId: first.id, id: research.id }),
    /已完成/,
  );
  assert.equal((await request("GET", otherSteps)).body[0].done, false);
  assert.equal(
    await turn("今天有哪些任务到期？", { action: "list", filter: "pending", dueDate: "today" }),
    "待办（1 项）\n· 准备面试（1/2 项已完成） — 今天到期",
  );
  assert.equal(
    await turn("面试还剩哪些步骤？", { action: "list", parentId: first.id, filter: "pending" }),
    "「准备面试」的待办子任务（1 项）\n· 待办：写提纲",
  );
  assert.equal(
    await turn("列出面试的所有步骤", { action: "list", parentId: first.id, filter: "all" }),
    "「准备面试」的子任务（2 项）\n· 已完成：查资料\n· 待办：写提纲",
  );

  assert.match(
    await turn("面试准备好了", { action: "complete", id: first.id }),
    /请先完成.*写提纲/,
  );
  await turn("提纲写好了", { action: "complete", parentId: first.id, id: draft.id });
  assert.equal((await request("GET", "/api/tasks")).body[1].done, false);
  assert.equal(
    await turn("完成面试准备", { action: "complete", id: first.id }),
    "已完成「准备面试」。",
  );
  assert.match(
    await turn("再加一步", { action: "create", parentId: first.id, title: "练习" }),
    /重新打开/,
  );
  assert.match(
    await turn("删掉提纲这一步", { action: "delete", parentId: first.id, id: draft.id }),
    /已删除/,
  );

  const persisted = createJsonTaskStore(filename).list();
  assert.deepEqual(persisted[0], legacy);
  assert.deepEqual(persisted[1], { ...first, done: true, subtasks: [{ ...research, done: true }] });
  assert.deepEqual(persisted[2], original[2]);
});

test("REST enforces checklist ownership, one level, parent-only deadlines, and completion conflicts", async (t) => {
  const { request } = await startTestApp(t);
  const parent = (await request("POST", "/api/tasks", { title: "准备面试" })).body;
  const other = (await request("POST", "/api/tasks", { title: "准备会议" })).body;
  const item = "/api/tasks/" + parent.id;
  const steps = item + "/subtasks";
  assert.deepEqual(await request("GET", steps), { status: 200, body: [] });
  assert.equal(
    (await request("POST", "/api/tasks/missing/subtasks", { title: "找资料" })).status,
    404,
  );
  for (const invalid of [
    { title: "" },
    { title: "检查", dueDate: "2026-11-28" },
    { title: "检查", subtasks: [] },
  ]) {
    assert.equal((await request("POST", steps, invalid)).status, 400);
  }

  const created = await request("POST", steps, { title: " 查资料 " });
  assert.equal(created.status, 201);
  const step = created.body;
  assert.deepEqual(step, { id: step.id, title: "查资料", done: false });
  const child = steps + "/" + step.id;
  assert.equal((await request("POST", child + "/subtasks", { title: "下一层" })).status, 404);
  assert.equal((await request("PATCH", child, { dueDate: "2026-11-28" })).status, 400);
  assert.equal((await request("DELETE", `/api/tasks/${other.id}/subtasks/${step.id}`)).status, 404);
  assert.equal((await request("PATCH", item, { title: "不应生效", done: true })).status, 409);
  assert.deepEqual((await request("GET", "/api/tasks")).body[0], { ...parent, subtasks: [step] });

  assert.equal((await request("PATCH", child, { title: "研究公司", done: true })).status, 200);
  assert.equal((await request("GET", "/api/tasks")).body[0].done, false);
  assert.equal((await request("PATCH", item, { done: true })).status, 200);
  assert.equal((await request("PATCH", child, { done: false })).status, 409);
  assert.equal((await request("POST", steps, { title: "新步骤" })).status, 409);
  assert.equal((await request("PATCH", item, { done: false })).status, 200);
  assert.equal((await request("PATCH", child, { done: false })).status, 200);

  const sibling = (await request("POST", steps, { title: "写提纲" })).body;
  assert.equal((await request("DELETE", child)).status, 204);
  assert.deepEqual((await request("GET", steps)).body, [sibling]);
  assert.equal((await request("DELETE", item)).status, 204);
  assert.equal((await request("GET", steps)).status, 404);
  assert.deepEqual((await request("GET", "/api/tasks")).body, [other]);
});

test("A stale or cross-parent child decision cannot modify a different checklist", async (t) => {
  let decision: unknown;
  let beforeDecision: (() => void) | undefined;
  const { request, filename } = await startTestApp(t, async () => {
    beforeDecision?.();
    return JSON.stringify(decision);
  });
  const store = createJsonTaskStore(filename);
  const parent = store.create("准备面试");
  const other = store.create("准备会议");
  const step = store.createSubtask(parent.id, "查资料")!;
  const chat = { messages: [{ role: "user", content: "删除查资料这一步" }] };

  decision = { action: "delete", parentId: other.id, id: step.id };
  assert.match((await request("POST", "/api/chat", chat)).body.reply, /确认/);
  decision = { action: "delete", parentId: parent.id, id: step.id };
  beforeDecision = () => {
    store.updateSubtask(parent.id, step.id, { title: "查地址" });
  };
  assert.match((await request("POST", "/api/chat", chat)).body.reply, /确认/);
  beforeDecision = () => {
    store.update(parent.id, { title: "准备笔试" });
  };
  assert.match((await request("POST", "/api/chat", chat)).body.reply, /确认/);
  assert.deepEqual(store.list()[0].subtasks, [{ ...step, title: "查地址" }]);
});

test("Parent attributes survive reopening and only explicitly selected fields change", async (t) => {
  let decision: unknown;
  const { request, filename } = await startTestApp(t, async () => JSON.stringify(decision));
  const collection = "/api/tasks";

  /** Run a specific model decision through the HTTP chat handler. */
  async function turn(content: string, nextDecision: unknown): Promise<string> {
    decision = nextDecision;
    const response = await request("POST", "/api/chat", { messages: [{ role: "user", content }] });
    assert.equal(response.status, 200);

    return response.body.reply;
  }

  const title = "准备面试";
  const attributes = { priority: "high", workload: "small" };
  assert.equal(
    await turn("记录准备面试，高优先级，工作量小", { action: "create", title, ...attributes }),
    "已添加「准备面试」，优先级：高，工作量：小。",
  );
  const [first] = (await request("GET", collection)).body;
  assert.deepEqual(first, { id: first.id, title, done: false, ...attributes });
  const other = (await request("POST", collection, { title: "准备会议", ...attributes })).body;
  const initial = [first, other];
  const question = "你指的是面试还是会议？";
  assert.equal(await turn("修改准备任务的优先级", { action: "clarify", question }), question);
  assert.deepEqual((await request("GET", collection)).body, initial);

  const target = { action: "updateAttributes", id: first.id };
  assert.match(
    await turn("面试的，优先级改成低，工作量改成大", {
      ...target,
      priority: "low",
      workload: "large",
    }),
    /优先级：低.*工作量：大/,
  );
  const updated = { ...first, priority: "low", workload: "large" };
  assert.deepEqual(createJsonTaskStore(filename).list(), [updated, other]);

  await turn("清除面试的工作量", { ...target, workload: null });
  const item = collection + "/" + first.id;
  assert.deepEqual((await request("GET", collection)).body[0], {
    id: first.id,
    title,
    done: false,
    priority: "low",
  });
  assert.deepEqual((await request("PATCH", item, { priority: null, workload: "medium" })).body, {
    id: first.id,
    title,
    done: false,
    workload: "medium",
  });
  assert.deepEqual(createJsonTaskStore(filename).list(), [
    { id: first.id, title, done: false, workload: "medium" },
    other,
  ]);
});

test("Invalid, stale and child-scoped attribute requests preserve task records", async (t) => {
  let decision: unknown;
  let renameDuringTurn = false;
  const { request, filename } = await startTestApp(t, async () => {
    if (renameDuringTurn) createJsonTaskStore(filename).update("p", { title: "新标题" });
    return JSON.stringify(decision);
  });
  const step = { id: "s", title: "写提纲", done: false };
  const parent = { id: "p", title: "准备面试", done: false, priority: 1, subtasks: [step] };
  await writeFile(filename, JSON.stringify([parent]));
  const item = "/api/tasks/p";
  for (const invalid of [
    { priority: "urgent" },
    { workload: 3 },
    { dueDate: "2026-02-30" },
    { dueDate: "today" },
  ]) {
    assert.equal((await request("POST", "/api/tasks", { title: "任务", ...invalid })).status, 400);
    assert.equal((await request("PATCH", item, { title: "其他", ...invalid })).status, 400);
  }
  for (const attributes of [{ workload: "small" }, { priority: "high" }, { dueDate: null }]) {
    assert.equal(
      (await request("POST", item + "/subtasks", { title: "步骤", ...attributes })).status,
      400,
    );
    assert.equal((await request("PATCH", item + "/subtasks/s", attributes)).status, 400);
  }
  const chat = { messages: [{ role: "user", content: "设置优先级" }] };
  for (decision of [
    { action: "updateAttributes", id: parent.id },
    { action: "updateAttributes", id: parent.id, priority: "urgent" },
    { action: "updateAttributes", id: parent.id, priority: "low", dueDate: "2027-02-29" },
    { action: "updateAttributes", parentId: parent.id, id: step.id, dueDate: null },
    { action: "updateAttributes", id: step.id, workload: "large" },
    { action: "updateAttributes", parentId: parent.id, id: step.id, priority: "low" },
    { action: "create", parentId: parent.id, title: "步骤", workload: "small" },
    { action: "list", filter: "all", sort: { by: "priority", direction: "sideways" } },
  ]) {
    assert.match((await request("POST", "/api/chat", chat)).body.reply, /理解|确认/);
  }
  assert.deepEqual((await request("GET", "/api/tasks")).body, [parent]);
  decision = { action: "updateAttributes", id: parent.id, priority: "high" };
  renameDuringTurn = true;
  assert.match((await request("POST", "/api/chat", chat)).body.reply, /确认/);
  assert.deepEqual((await request("GET", "/api/tasks")).body, [{ ...parent, title: "新标题" }]);
});

test("Parent lists combine filters and sort each visible section in either direction", async (t) => {
  let decision: unknown;
  const { request, filename } = await startTestApp(
    t,
    async () => JSON.stringify(decision),
    new Date("2026-11-28T04:00:00Z"),
  );
  const today = "2026-11-28";
  // A and C tie on both attributes but C is due first. Legacy E is unassigned in chat.
  const records = [
    {
      id: "a",
      title: "A",
      done: false,
      priority: "high",
      workload: "small",
      dueDate: "2026-11-29",
    },
    { id: "b", title: "B", done: false, priority: "low", workload: "large", dueDate: "2026-11-27" },
    { id: "c", title: "C", done: false, priority: "high", workload: "small", dueDate: today },
    { id: "d", title: "D", done: false, priority: "medium", workload: "medium", dueDate: today },
    { id: "e", title: "E", done: false, priority: 1 },
    { id: "f", title: "F", done: true },
    { id: "g", title: "G", done: true, priority: "high", workload: "small", dueDate: today },
    { id: "h", title: "H", done: true, priority: "low", workload: "large" },
    { id: "i", title: "I", done: false, priority: "high", workload: "large", dueDate: today },
  ];
  await writeFile(filename, JSON.stringify(records));

  /** Read headings and rows from the public reply for a scripted parent list decision. */
  async function list(options: Record<string, unknown>): Promise<string> {
    decision = { action: "list", filter: "all", ...options };
    const response = await request("POST", "/api/chat", {
      messages: [{ role: "user", content: "列出任务" }],
    });
    assert.equal(response.status, 200);

    return response.body.reply;
  }

  for (const [options, expected] of [
    [{}, "BCDIAEFGH"],
    [{ sort: { by: "priority", direction: "asc" } }, "BDCIAEHGF"],
    [{ sort: { by: "priority", direction: "desc" } }, "CIADBEGHF"],
    [{ sort: { by: "workload", direction: "asc" } }, "CADBIEGHF"],
    [{ sort: { by: "workload", direction: "desc" } }, "BIDCAEHGF"],
  ] as const) {
    const answer = await list(options);
    const titles = Array.from(answer.matchAll(/^· ([A-I])/gm), (match) => match[1]).join("");
    assert.equal(titles, expected);
    assert.match(answer, /^待办（6 项）/);
    assert.match(answer, /已完成（3 项）/);
    assert.match(answer, /^· E$/m);
  }
  const filters = { priority: "high", workload: "small", dueDate: "today", filter: "pending" };
  assert.equal(await list(filters), "待办（1 项）\n· C · 优先级：高 · 工作量：小 — 今天到期");
  assert.equal(await list({ ...filters, priority: "medium" }), "没有符合筛选条件的任务。");
  assert.deepEqual((await request("GET", "/api/tasks")).body, records);
});

test("Rescheduling moves only the parent deadline between visible date lists", async (t) => {
  let decision: unknown;
  const { request, filename } = await startTestApp(
    t,
    async () => JSON.stringify(decision),
    new Date("2026-11-28T04:00:00Z"),
  );
  const store = createJsonTaskStore(filename);
  const report = store.create("交报告", "2026-11-28", { priority: "low", workload: "large" });
  const step = store.createSubtask(report.id, "查资料");
  const other = store.create("取快递", "2026-11-30");
  const target = { action: "updateAttributes", id: report.id };

  /** Send a scripted decision through chat and return its public reply. */
  async function turn(content: string, nextDecision: unknown): Promise<string> {
    decision = nextDecision;
    const result = await request("POST", "/api/chat", { messages: [{ role: "user", content }] });
    assert.equal(result.status, 200);

    return result.body.reply;
  }

  const list = { action: "list", filter: "pending" };
  assert.match(await turn("把交报告推迟到明天", { ...target, dueDate: "tomorrow" }), /2026-11-29/);
  assert.equal(
    await turn("今天有哪些任务到期？", { ...list, dueDate: "today" }),
    "今天没有待办任务到期。",
  );
  assert.match(
    await turn("明天有哪些待办到期？", { ...list, dueDate: "tomorrow" }),
    /^待办（1 项）\n· 交报告/,
  );
  assert.deepEqual(createJsonTaskStore(filename).list(), [
    { ...report, dueDate: "2026-11-29", subtasks: [step] },
    other,
  ]);

  assert.match(await turn("清除报告的截止日期", { ...target, dueDate: null }), /已清除截止日期/);
  assert.match(await turn("查看待办", list), /· 取快递[^\n]*\n· 交报告/);
  const undated = store.list()[0];
  assert.equal(Object.hasOwn(undated, "dueDate"), false);
  assert.match(await turn("把报告定在今天", { ...target, dueDate: "today" }), /2026-11-28/);
  assert.deepEqual(store.list(), [{ ...undated, dueDate: "2026-11-28" }, other]);

  const otherPath = "/api/tasks/" + other.id;
  await request("PATCH", otherPath, { done: true });
  assert.match(
    await turn("把已完成的快递日期纠正为昨天", {
      action: "updateAttributes",
      id: other.id,
      dueDate: "yesterday",
    }),
    /2026-11-27/,
  );
  assert.deepEqual(store.list()[1], { ...other, done: true, dueDate: "2026-11-27" });
  const cleared = await request("PATCH", otherPath, { dueDate: null });
  assert.deepEqual(cleared.body, { id: other.id, title: other.title, done: true });
  assert.deepEqual(createJsonTaskStore(filename).list()[1], cleared.body);
});

test("A concurrent deadline change pauses the entire edit until the proposed date is confirmed", async (t) => {
  const clock = new Date("2026-12-31T15:59:59Z");
  let decision: unknown;
  let duringInterpretation: (() => Promise<void>) | undefined;
  const { request, filename } = await startTestApp(
    t,
    async () => {
      await duringInterpretation?.();
      return JSON.stringify(decision);
    },
    clock,
  );
  const store = createJsonTaskStore(filename);
  const parent = store.create("交报告", "2026-12-31");
  const path = "/api/tasks/" + parent.id;
  const messages: ChatMessage[] = [{ role: "user", content: "把报告推迟到明天并设为高优先级" }];
  const target = { action: "updateAttributes", id: parent.id, priority: "high" };
  decision = { ...target, dueDate: "tomorrow" };

  // The requested "tomorrow" belongs to the original turn even if the model finishes after midnight.
  duringInterpretation = async () => {
    clock.setTime(Date.parse("2026-12-31T16:00:01Z"));
    assert.equal((await request("PATCH", path, { dueDate: null })).status, 200);
  };
  const {
    body: { reply: question },
  } = await request("POST", "/api/chat", { messages });
  assert.match(question, /未设置.*确认.*2027-01-01.*优先级：高/);
  assert.deepEqual(store.list(), [{ id: parent.id, title: parent.title, done: false }]);

  messages.push({ role: "assistant", content: question }, { role: "user", content: "确认" });
  decision = { ...target, dueDate: "2027-01-01" };
  // Checklist changes during this second turn should survive the confirmed reschedule.
  duringInterpretation = async () => {
    assert.equal((await request("POST", path + "/subtasks", { title: "校对" })).status, 201);
  };
  assert.match(
    (await request("POST", "/api/chat", { messages })).body.reply,
    /截止日期：2027-01-01/,
  );
  const [step] = (await request("GET", path + "/subtasks")).body;
  assert.equal(step.title, "校对");
  assert.deepEqual(store.list(), [
    { ...parent, dueDate: "2027-01-01", priority: "high", subtasks: [step] },
  ]);

  // Clearing is also a deadline edit: report the latest date if another writer just set it.
  duringInterpretation = async () => {
    assert.equal((await request("PATCH", path, { dueDate: "2027-01-02" })).status, 200);
  };
  decision = { action: "updateAttributes", id: parent.id, dueDate: null };
  const clear = await request("POST", "/api/chat", {
    messages: [{ role: "user", content: "取消截止日期" }],
  });
  assert.match(clear.body.reply, /2027-01-02.*确认清除截止日期/);
  assert.equal(store.list()[0].dueDate, "2027-01-02");
});
