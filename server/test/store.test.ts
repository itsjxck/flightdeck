import { describe, expect, test } from "bun:test";
import { Store } from "../src/store";

const me = { session: "s-me", repo: "flightdeck", branch: "main", cwd: "/r/flightdeck" };

describe("schema", () => {
  test("opens an empty store and formats ids", () => {
    const store = new Store(":memory:");
    expect(store.listTasks({})).toEqual([]);
    expect(store.taskId("T-12")).toBe(12);
    const g = store.proposeGoal(me, { title: "g", body: "", tasks: [{ key: "a", title: "a", repo: "x" }] });
    const loose = store.addTask(me, { title: "l", repo: "x" });
    const inGoal = store.listTasks({ goal: g.id })[0];
    expect([store.tref(inGoal.id), store.tref(loose.id)]).toEqual([`G${g.id}.1`, "T1"]);
    expect([store.taskId(`G${g.id}.1`), store.taskId(`g-${g.id}.1`), store.taskId("T1")]).toEqual([inGoal.id, inGoal.id, loose.id]);
    expect(() => store.taskId("X-1")).toThrow("not a task id");
  });
});

describe("tasks", () => {
  test("start creates a doing task for the caller", () => {
    const store = new Store(":memory:");
    const t = store.startTask(me, { title: "Fix tick" });
    expect(t.status).toBe("doing");
    expect(t.session).toBe("s-me");
    expect(t.repo).toBe("flightdeck");
    expect(store.myTask("s-me").id).toBe(t.id);
  });

  test("myTask needs an id when the caller has several", () => {
    const store = new Store(":memory:");
    store.startTask(me, { title: "a" });
    store.startTask(me, { title: "b" });
    expect(() => store.myTask("s-me")).toThrow("several tasks");
  });

  test("myTask refuses another session's task", () => {
    const store = new Store(":memory:");
    const t = store.startTask({ ...me, session: "s-other" }, { title: "theirs" });
    expect(() => store.myTask("s-me", store.tref(t.id))).toThrow("not yours");
  });

  test("done promotes dependents once every dependency is done", () => {
    const store = new Store(":memory:");
    const g = store.proposeGoal(me, { title: "g", body: "", tasks: [] });
    const a = store.addTask(me, { title: "a", repo: "x", goal: g.id });
    const b = store.addTask(me, { title: "b", repo: "y", goal: g.id });
    const c = store.addTask(me, { title: "c", repo: "y", goal: g.id, needs: [a.id, b.id] });
    expect(store.task(c.id).status).toBe("todo");
    store.startTask({ ...me, session: "w1" }, { id: a.id });
    store.doneTask("w1", { ref: store.tref(a.id), outcome: "succeeded", summary: "ok" });
    expect(store.task(c.id).status).toBe("todo");
    store.startTask({ ...me, session: "w2" }, { id: b.id });
    store.doneTask("w2", { ref: store.tref(b.id), outcome: "succeeded", summary: "ok" });
    expect(store.task(c.id).status).toBe("ready");
  });

  test("a failed task does not promote dependents", () => {
    const store = new Store(":memory:");
    const g = store.proposeGoal(me, { title: "g", body: "", tasks: [] });
    const a = store.addTask(me, { title: "a", repo: "x", goal: g.id });
    const c = store.addTask(me, { title: "c", repo: "x", goal: g.id, needs: [a.id] });
    store.startTask({ ...me, session: "w1" }, { id: a.id });
    store.doneTask("w1", { ref: store.tref(a.id), outcome: "failed", summary: "no creds" });
    expect(store.task(a.id).status).toBe("failed");
    expect(store.task(c.id).status).toBe("todo");
  });

  test("note records an event and sets pr", () => {
    const store = new Store(":memory:");
    const t = store.startTask(me, { title: "a" });
    store.note("s-me", { body: "**Opened PR**", pr: "https://github.com/x/y/pull/3" });
    expect(store.task(t.id).pr).toBe("https://github.com/x/y/pull/3");
    expect(store.events(t.id).map((e) => e.kind)).toEqual(["note"]);
  });
});

describe("goals and conversation", () => {
  const plan = {
    title: "Cross-repo auth", body: "Swap token format",
    tasks: [
      { key: "api", title: "Issue new tokens", repo: "api" },
      { key: "web", title: "Read new tokens", repo: "web", needs: ["api"] },
    ],
  };

  test("propose creates a proposed goal with dependent tasks", () => {
    const store = new Store(":memory:");
    const g = store.proposeGoal(me, plan);
    expect(g.status).toBe("proposed");
    const [api, web] = store.listTasks({ goal: g.id });
    expect(api.status).toBe("ready");
    expect(web.status).toBe("todo");
  });

  test("a plan naming an unknown dependency is rejected whole", () => {
    const store = new Store(":memory:");
    expect(() => store.proposeGoal(me, { ...plan, tasks: [{ key: "b", title: "b", repo: "x", needs: ["missing"] }] }))
      .toThrow("isn't listed before it");
    expect(store.listGoals()).toEqual([]);
  });

  test("join makes the caller coordinator; finishing every task tells it", () => {
    const store = new Store(":memory:");
    const g = store.proposeGoal(me, { ...plan, tasks: [plan.tasks[0]] });
    store.startGoal(g.id);
    store.joinGoal({ ...me, session: "coord" }, g.id);
    expect(store.goal(g.id).coordinator).toBe("coord");
    const t = store.listTasks({ goal: g.id }).find((x) => x.session !== "coord")!;
    store.startTask({ ...me, session: "w" }, { id: t.id });
    store.doneTask("w", { outcome: "succeeded", summary: "done" });
    expect(store.goalEvents(g.id).map((e) => e.kind)).toContain("status");
  });

  test("a coordinator can ask the user, and its own task doesn't block the goal finishing", () => {
    const store = new Store(":memory:");
    const g = store.proposeGoal(me, { ...plan, tasks: [plan.tasks[0]] });
    store.startGoal(g.id);
    store.joinGoal({ ...me, session: "coord" }, g.id);
    const worker = store.listTasks({ goal: g.id }).find((t) => t.session !== "coord")!;
    store.startTask({ ...me, session: "w" }, { id: worker.id });
    store.doneTask("w", { outcome: "succeeded", summary: "done" });
    expect(store.goalEvents(g.id).map((e) => e.kind)).toContain("status");
    store.ask("coord", { question: "Merge order?" });
    expect(store.waiting()[0].task.title).toBe("Coordinate Cross-repo auth");
  });

  test("a coordinator closes a finished worker without reopening its task, and can restart it with context", () => {
    const store = new Store(":memory:");
    const g = store.proposeGoal(me, { ...plan, tasks: [plan.tasks[0]] });
    store.startGoal(g.id);
    const coord = { ...me, session: "coord" };
    store.joinGoal(coord, g.id);
    const t = store.listTasks({ goal: g.id }).find((x) => x.session !== "coord")!;
    const w = store.requestWorker(coord, t.id);
    store.workerStarted(w.id, "42");
    store.startTask({ ...me, session: "w" }, { id: t.id });
    store.doneTask("w", { outcome: "succeeded", summary: "done" });
    store.stopWorker(coord, t.id);
    expect(store.task(t.id).status).toBe("done");
    store.workerStopped(w.id);
    const again = store.requestWorker(coord, t.id, "Also update the docs.");
    expect(store.task(t.id).status).toBe("ready");
    expect(again.context).toBe("Also update the docs.");
  });

  test("a repository scan adds, keeps ignore choices, reports name clashes and drops vanished repos", () => {
    const store = new Store(":memory:");
    expect(store.syncScanned([{ name: "a", path: "/p/a" }, { name: "b", path: "/p/b" }]).added).toBe(2);
    store.setRepoIgnored("a", true);
    expect(store.repos().map((r) => r.name)).toEqual(["b"]);
    const again = store.syncScanned([{ name: "a", path: "/p/a" }, { name: "a", path: "/q/a" }]);
    expect(again).toMatchObject({ added: 0, removed: 1, duplicates: [{ name: "a", path: "/q/a" }] });
    expect(store.repos({ ignored: true })).toMatchObject([{ name: "a", ignored: 1 }]);
    store.setRepoIssuesIgnored("a", true);
    expect(store.repos({ ignored: true })).toMatchObject([{ name: "a", ignored: 1, issues_ignored: 1 }]);
  });

  test("cleanup deletes closed goals with their tasks and old finished loose tasks, nothing else", () => {
    let clock = 1000;
    const store = new Store(":memory:", () => clock);
    const old = store.proposeGoal(me, { title: "old", body: "", tasks: [{ key: "a", title: "a", repo: "x" }] });
    store.closeGoal(old.id, "done");
    const open = store.proposeGoal(me, { title: "open", body: "", tasks: [{ key: "b", title: "b", repo: "x" }] });
    const loose = store.startTask(me, { title: "loose" });
    store.doneTask("s-me", { outcome: "succeeded", summary: "ok" });
    clock = 5000;
    const recent = store.addTask(me, { title: "recent", repo: "x" });
    expect(store.cleanup(2000)).toEqual({ goals: 1, tasks: 2 });
    expect(store.listGoals().map((g) => g.id)).toEqual([open.id]);
    expect(store.listTasks({}).map((t) => t.title).sort()).toEqual(["b", "recent"]);
    expect(() => store.task(loose.id)).toThrow();
    expect(recent.id).toBeGreaterThan(0);
  });

  test("issues link to a goal once each, and unlink", () => {
    const store = new Store(":memory:");
    const g = store.proposeGoal(me, { title: "g", body: "", tasks: [] });
    store.linkIssue(g.id, { repo: "o/a", number: 3, title: "Bug" });
    store.linkIssue(g.id, { repo: "o/a", number: 3, title: "Bug, renamed" });
    store.linkIssue(g.id, { repo: "o/b", number: 1 });
    expect(store.goalIssues(g.id)).toMatchObject([{ repo: "o/a", number: 3, title: "Bug, renamed" }, { repo: "o/b", url: "https://github.com/o/b/issues/1" }]);
    store.unlinkIssue(g.id, "o/a", 3);
    expect(store.goalIssues(g.id).length).toBe(1);
  });

  test("goal_complete finishes every task the coordinator holds, its own last", () => {
    const store = new Store(":memory:");
    const g = store.proposeGoal(me, { title: "g", body: "", tasks: [{ key: "a", title: "a", repo: "web-app" }] });
    store.startGoal(g.id);
    store.joinGoal({ ...me, session: "c1" }, g.id);
    const [a] = store.listTasks({ goal: g.id }).filter((t) => t.title === "a");
    store.startTask({ ...me, session: "c1" }, { id: a.id });
    store.completeGoal({ ...me, session: "c1" }, { summary: "done" });
    expect(store.listTasks({ goal: g.id }).map((t) => t.status)).toEqual(["done", "done"]);
  });

  test("a proposed goal can be deleted with its tasks; a started one can't", () => {
    const store = new Store(":memory:");
    const g = store.proposeGoal(me, { title: "g", body: "", tasks: [{ key: "a", title: "a", repo: "web-app" }, { key: "b", title: "b", repo: "web-app", needs: ["a"] }] });
    store.deleteGoal(g.id);
    expect(store.listGoals("proposed")).toEqual([]);
    expect(store.listTasks({})).toEqual([]);
    const h = store.proposeGoal(me, { title: "h", body: "", tasks: [] });
    store.startGoal(h.id);
    expect(() => store.deleteGoal(h.id)).toThrow("close it instead");
  });

  test("a goal branch is per goal and repository, and can be dropped again", () => {
    const store = new Store(":memory:");
    const g = store.proposeGoal(me, { title: "g", body: "", tasks: [{ key: "a", title: "a", repo: "web-app" }] });
    store.startGoal(g.id);
    store.joinGoal({ ...me, session: "c1" }, g.id);
    store.setGoalBranch("c1", "web-app", `g${g.id}-thing`);
    expect(store.goalBranch(g.id, "web-app")).toBe(`g${g.id}-thing`);
    expect(store.goalBranch(g.id, "api")).toBeNull();
    expect(() => store.setGoalBranch("w1", "web-app", "x")).toThrow();
    store.setGoalBranch("c1", "web-app", null);
    expect(store.goalBranches(g.id)).toEqual([]);
  });

  test("an idle coordinator's unread inbox goes to its pane after a while, once", () => {
    let now = 1_000_000;
    const store = new Store(":memory:", () => now);
    const g = store.proposeGoal(me, { title: "g", body: "", tasks: [{ key: "a", title: "a", repo: "web-app" }] });
    store.startGoal(g.id);
    store.joinGoal({ ...me, session: "c1" }, g.id);
    const [a] = store.listTasks({ goal: g.id }).filter((t) => t.session !== "c1");
    store.startTask({ ...me, session: "w1" }, { id: a.id });
    store.doneTask("w1", { ref: store.tref(a.id), outcome: "succeeded", summary: "PR #1 merged" });
    const forC1 = () => store.pendingDeliveries().filter((d) => d.task.session === "c1");
    expect(forC1()).toEqual([]);
    now += 121_000;
    const due = forC1();
    expect(due.map((d) => d.event.body).join()).toContain("PR #1 merged");
    for (const d of due) store.markDelivered(d.event.id);
    expect(forC1()).toEqual([]);
    expect(store.inbox("c1").map((e) => e.body).join()).not.toContain("PR #1 merged");
  });

  test("coordinators reach each other by goal id, and hear when a goal starts", () => {
    const store = new Store(":memory:");
    const one = store.proposeGoal(me, { title: "one", body: "", tasks: [{ key: "a", title: "a", repo: "web-app" }] });
    const two = store.proposeGoal(me, { title: "two", body: "", tasks: [] });
    store.startGoal(one.id); store.startGoal(two.id);
    store.joinGoal({ ...me, session: "c1" }, one.id);
    store.joinGoal({ ...me, session: "c2" }, two.id);
    expect(store.inbox("c1").map((e) => e.body).join()).toContain(`Goal G${two.id} started`);
    store.message("c2", { to: `G${one.id}`, body: "I use port 3001" });
    expect(store.inbox("c1").map((e) => e.body).join()).toContain("I use port 3001");
    expect(store.otherGoals(two.id)).toBe(`- G${one.id}: one (web-app)`);
  });

  test("dependencies read both ways, and in words for agents", () => {
    const store = new Store(":memory:");
    const g = store.proposeGoal(me, { title: "g", body: "", tasks: [
      { key: "a", title: "a", repo: "x" }, { key: "b", title: "b", repo: "x" }, { key: "c", title: "c", repo: "x", needs: ["a", "b"] }] });
    const [a, , c] = store.listTasks({ goal: g.id });
    const deps = store.dependencies();
    expect(deps.get(c.id)!.needs.map((n) => n.ref)).toEqual([`G${g.id}.1`, `G${g.id}.2`]);
    expect(deps.get(a.id)!.blocks.map((b) => b.ref)).toEqual([`G${g.id}.3`]);
    expect(store.dependencyText(c.id)).toBe(`waits on G${g.id}.1 (ready), G${g.id}.2 (ready)`);
    expect(store.dependencyText(a.id)).toBe(`holds up G${g.id}.3`);
  });

  test("a goal can start with no tasks; its coordinator adds, edits and rewires them", () => {
    const store = new Store(":memory:");
    const g = store.proposeGoal(me, { title: "g", body: "", tasks: [] });
    store.startGoal(g.id);
    store.joinGoal({ ...me, session: "coord" }, g.id);
    const a = store.addTask(me, { title: "a", repo: "x", goal: g.id });
    const b = store.addTask(me, { title: "b", repo: "x", goal: g.id });
    expect(store.task(b.id).status).toBe("ready");
    store.editTask(g.id, b.id, { title: "b2", needs: [a.id] });
    expect(store.task(b.id)).toMatchObject({ title: "b2", status: "todo" });
    store.editTask(g.id, b.id, { needs: [] });
    expect(store.task(b.id).status).toBe("ready");
  });

  test("a queued worktree cleanup is listed until done, then the task forgets its worktree", () => {
    const store = new Store(":memory:");
    store.learnRepo("x", "/r/x");
    const t = store.addTask(me, { title: "a", repo: "x" });
    store.db.query("update tasks set branch = 'b', worktree = '/w/x/b', status = 'done' where id = ?").run(t.id);
    store.queueCleanup(t.id);
    expect(store.pendingCleanups()).toEqual([{ id: t.id, repoPath: "/r/x", branch: "b", worktree: "/w/x/b" }]);
    store.cleanupDone(t.id);
    expect(store.pendingCleanups()).toEqual([]);
    expect(store.task(t.id).worktree).toBeNull();
  });

  test("a coordinator finishes its goal itself, only once tasks, workers, questions and worktrees are dealt with", () => {
    const store = new Store(":memory:");
    store.learnRepo("x", "/r/x");
    const g = store.proposeGoal(me, { ...plan, tasks: [plan.tasks[0]] });
    store.startGoal(g.id);
    const coord = { ...me, session: "coord" };
    store.joinGoal(coord, g.id);
    expect(() => store.doneTask("coord", { outcome: "succeeded", summary: "x" })).toThrow("goal_complete");
    const worker = store.listTasks({ goal: g.id }).find((t) => t.session !== "coord")!;
    expect(() => store.completeGoal(coord, { summary: "s" })).toThrow("isn't done yet");
    const w = store.requestWorker(coord, worker.id);
    store.workerStarted(w.id, "42");
    store.startTask({ ...me, session: "w", cwd: "/r/x" }, { id: worker.id });
    store.doneTask("w", { outcome: "succeeded", summary: "done" });
    expect(() => store.completeGoal(coord, { summary: "s" })).toThrow("worker is still open");
    expect(() => store.requestWorktreeRemoval(coord, worker.id)).toThrow("worker_stop");
    store.stopWorker(coord, worker.id);
    store.workerStopped(w.id);
    store.ask("coord", { question: "Ship?" });
    expect(() => store.completeGoal(coord, { summary: "s" })).toThrow("wait for the user");
    store.answer(store.listTasks({ goal: g.id }).find((t) => t.session === "coord")!.id, "yes");
    store.inbox("coord");
    expect(store.completeGoal(coord, { summary: "all merged" }).status).toBe("done");
  });

  test("a worktree removal the coordinator asks for is reported back to it", () => {
    const store = new Store(":memory:");
    store.learnRepo("x", "/r/x");
    const g = store.proposeGoal(me, { ...plan, tasks: [plan.tasks[0]] });
    store.startGoal(g.id);
    const coord = { ...me, session: "coord" };
    store.joinGoal(coord, g.id);
    const t = store.listTasks({ goal: g.id }).find((x) => x.session !== "coord")!;
    store.db.query("update tasks set status = 'done', worktree = '/w/x/b', branch = 'b' where id = ?").run(t.id);
    store.requestWorktreeRemoval(coord, t.id);
    expect(store.pendingCleanups().map((c) => c.id)).toEqual([t.id]);
    store.cleanupDone(t.id);
    expect(store.inbox("coord").map((e) => e.body)).toContain("Removed G1.1's worktree and branch b.");
  });


  test("a note marked answered closes the open question", () => {
    const store = new Store(":memory:");
    store.startTask(me, { title: "a" });
    store.ask("s-me", { question: "Which?" });
    store.note("s-me", { body: "User chose 2 in the pane", answered: true });
    expect(store.waiting()).toEqual([]);
  });

  test("goal progress counts its tasks before a coordinator has joined", () => {
    const store = new Store(":memory:");
    const g = store.proposeGoal(me, { title: "g", body: "", tasks: [{ key: "a", title: "a", repo: "x" }, { key: "b", title: "b", repo: "x" }] });
    store.startGoal(g.id);
    expect(store.progress(g.id)).toEqual({ done: 0, total: 2 });
  });

  test("goal progress counts finished worker tasks, not the coordinator's", () => {
    const store = new Store(":memory:");
    const g = store.proposeGoal(me, { title: "g", body: "", tasks: [{ key: "a", title: "a", repo: "x" }, { key: "b", title: "b", repo: "x" }] });
    store.startGoal(g.id);
    store.joinGoal({ ...me, session: "coord" }, g.id);
    const a = store.listTasks({ goal: g.id }).find((t) => t.title === "a")!;
    store.startTask({ ...me, session: "w" }, { id: a.id });
    store.doneTask("w", { outcome: "succeeded", summary: "ok" });
    expect(store.progress(g.id)).toEqual({ done: 1, total: 2 });
  });

  test("a question makes the task waiting until answered", () => {
    const store = new Store(":memory:");
    const t = store.startTask(me, { title: "a" });
    store.ask("s-me", { question: "Which?", options: ["one", "two"], recommended: 1 });
    expect(store.waiting().map((w) => w.task.id)).toEqual([t.id]);
    store.answer(t.id, "2");
    expect(store.waiting()).toEqual([]);
    const answer = store.events(t.id).at(-1)!;
    expect(answer.kind).toBe("answer");
    expect(answer.to_target).toBe(`T-${t.id}`);
  });

  test("a finished task's unanswered question stops waiting", () => {
    const store = new Store(":memory:");
    store.startTask(me, { title: "a" });
    store.ask("s-me", { question: "Ship it?" });
    store.doneTask("s-me", { outcome: "succeeded", summary: "shipped anyway" });
    expect(store.waiting()).toEqual([]);
  });

  test("@goal reaches every other task with an agent", () => {
    const store = new Store(":memory:");
    const g = store.proposeGoal(me, { ...plan, tasks: [plan.tasks[0], { key: "b", title: "b", repo: "x" }, { key: "c", title: "c", repo: "x" }] });
    const [a, b] = store.listTasks({ goal: g.id });
    store.startTask({ ...me, session: "wa" }, { id: a.id });
    store.startTask({ ...me, session: "wb" }, { id: b.id });
    const sent = store.message("wa", { to: "@goal", body: "heads up" });
    expect(sent.map((e) => e.to_target)).toEqual([`T-${b.id}`]);
  });
});

describe("repositories", () => {
  test("callers teach the store where each repository lives", () => {
    const store = new Store(":memory:");
    store.learnRepo("api", "/Users/j/projects/api");
    store.learnRepo("api", "/Users/j/projects/api");
    expect(store.repoPath("api")).toBe("/Users/j/projects/api");
    expect(store.repoPath("unknown")).toBeNull();
  });
});

describe("workers, inbox, deliveries", () => {
  function goalWithCoordinator(store: Store, n = 1) {
    const tasks = Array.from({ length: n }, (_, i) => ({ key: `t${i}`, title: `t${i}`, repo: "x" }));
    const g = store.proposeGoal(me, { title: "g", body: "", tasks });
    store.startGoal(g.id);
    store.joinGoal({ ...me, session: "coord" }, g.id);
    return { g, tasks: store.listTasks({ goal: g.id }) };
  }

  test("a coordinator can request a worker on a ready task, once", () => {
    const store = new Store(":memory:");
    const { tasks } = goalWithCoordinator(store);
    const w = store.requestWorker({ ...me, session: "coord" }, tasks[0].id);
    expect(w.status).toBe("requested");
    expect(() => store.requestWorker({ ...me, session: "coord" }, tasks[0].id)).toThrow("already has a worker");
  });

  test("only the coordinator may request workers", () => {
    const store = new Store(":memory:");
    const { tasks } = goalWithCoordinator(store);
    expect(() => store.requestWorker(me, tasks[0].id)).toThrow("coordinator");
  });

  test("at most four workers per goal", () => {
    const store = new Store(":memory:");
    const { tasks } = goalWithCoordinator(store, 5);
    for (const t of tasks.slice(0, 4)) store.requestWorker({ ...me, session: "coord" }, t.id);
    expect(() => store.requestWorker({ ...me, session: "coord" }, tasks[4].id)).toThrow("4 workers");
  });

  test("stopping a worker puts its task back to ready", () => {
    const store = new Store(":memory:");
    const { tasks } = goalWithCoordinator(store);
    const w = store.requestWorker({ ...me, session: "coord" }, tasks[0].id);
    store.workerStarted(w.id, "123");
    store.startTask({ ...me, session: "w" }, { id: tasks[0].id });
    store.stopWorker({ ...me, session: "coord" }, tasks[0].id);
    expect(store.task(tasks[0].id).status).toBe("ready");
    expect(store.pendingWorkers().stops.map((s) => s.id)).toEqual([w.id]);
  });

  test("inbox returns a worker's done once", () => {
    const store = new Store(":memory:");
    const { tasks } = goalWithCoordinator(store);
    store.startTask({ ...me, session: "w" }, { id: tasks[0].id });
    store.doneTask("w", { outcome: "succeeded", summary: "ok" });
    expect(store.inbox("coord").map((e) => e.kind)).toEqual(["done", "status"]);
    expect(store.inbox("coord")).toEqual([]);
  });

  test("a coordinator's inbox takes the user's answers to its own questions, so its pane isn't sent them too", () => {
    const store = new Store(":memory:");
    const g = store.proposeGoal(me, { title: "g", body: "", tasks: [] });
    store.startGoal(g.id);
    store.joinGoal({ ...me, session: "coord" }, g.id);
    const own = store.listTasks({ goal: g.id })[0];
    store.ask("coord", { question: "Merge?" });
    store.answer(own.id, "yes");
    expect(store.inbox("coord").map((e) => e.body)).toEqual(["yes"]);
    expect(store.pendingDeliveries()).toEqual([]);
  });

  test("@goal messages reach the other working agents' panes", () => {
    const store = new Store(":memory:");
    const g = store.proposeGoal(me, { title: "g", body: "", tasks: [{ key: "a", title: "a", repo: "x" }, { key: "b", title: "b", repo: "x" }] });
    const [a, b] = store.listTasks({ goal: g.id });
    store.startTask({ ...me, session: "wa" }, { id: a.id });
    store.startTask({ ...me, session: "wb" }, { id: b.id });
    store.message("wa", { to: "@goal", body: "heads up" });
    expect(store.pendingDeliveries().map((d) => d.task.id)).toEqual([b.id]);
  });

  test("agent messages to one agent are spaced two minutes apart; answers aren't", () => {
    let clock = 0;
    const store = new Store(":memory:", () => clock);
    const g = store.proposeGoal(me, { title: "g", body: "", tasks: [{ key: "a", title: "a", repo: "x" }, { key: "b", title: "b", repo: "x" }] });
    const [a, b] = store.listTasks({ goal: g.id });
    store.startTask({ ...me, session: "wa" }, { id: a.id });
    store.startTask({ ...me, session: "wb" }, { id: b.id });
    store.message("wa", { to: store.tref(b.id), body: "one" });
    const firstBatch = store.pendingDeliveries();
    expect(firstBatch.length).toBe(1);
    store.markDelivered(firstBatch[0].event.id);
    clock = 10_000;
    store.message("wa", { to: store.tref(b.id), body: "two" });
    store.answer(b.id, "yes");
    expect(store.pendingDeliveries().map((d) => d.event.kind)).toEqual(["answer"]);
    clock = 130_000;
    expect(store.pendingDeliveries().map((d) => d.event.kind)).toEqual(["message", "answer"]);
  });
});
