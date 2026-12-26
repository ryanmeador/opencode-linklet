// Opt-in real-host validation. Uses a separate HOME/XDG tree and API server;
// never changes the user's configuration, service, sessions, or worktrees.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { OpenCode } from "@opencode/client";
import { Rpc } from "@opencode/plugin/rpc";
import { actions } from "../src/policy.js";

const root = await mkdtemp("/tmp/opencode/linklet-validation-");
const project = resolve(root, "project");
await mkdir(project);
execFileSync("git", ["--no-pager", "init", project], { stdio: "ignore" });
const socket = createServer();
socket.listen(0, "127.0.0.1");
await once(socket, "listening");
const address = socket.address();
assert.ok(address && typeof address !== "string");
const port = address.port;
await new Promise<void>(done => socket.close(() => done()));
const url = `http://127.0.0.1:${port}`;
await mkdir(resolve(root, "config/opencode"), { recursive: true });
await writeFile(resolve(root, "config/opencode/opencode.json"), JSON.stringify({
  agents: { plan: { permissions: [{ action: "shell", resource: "git push *", effect: "deny" }] } },
  plugins: [{ package: resolve("test/host-plugin"), options: { server: { url,
    usernameEnv: "OPENCODE_SERVER_USERNAME", passwordEnv: "OPENCODE_SERVER_PASSWORD" } } }],
}));
const env: NodeJS.ProcessEnv = { ...process.env, HOME: root, XDG_CONFIG_HOME: resolve(root, "config"),
  XDG_DATA_HOME: resolve(root, "data"), XDG_STATE_HOME: resolve(root, "state"), XDG_CACHE_HOME: resolve(root, "cache") };
for (const key of Object.keys(env)) if (key.startsWith("OPENCODE")) delete env[key];
env.OPENCODE_SERVER_USERNAME = "opencode";
env.OPENCODE_SERVER_PASSWORD = randomBytes(24).toString("hex");
env.LINKLET_VALIDATION_ENTRY = process.env.LINKLET_VALIDATION_ENTRY ?? resolve("dist/index.js");
let logs = "";
const start = () => {
  const process = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", String(port)], { cwd: project, env });
  process.stderr.on("data", chunk => { logs += String(chunk); });
  const ready = new Promise<void>((done, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Server startup timed out: ${logs}`)), 20000);
    process.stdout.on("data", chunk => {
      logs += String(chunk);
      if (String(chunk).includes("http://")) { clearTimeout(timeout); done(); }
    });
    process.once("exit", code => { clearTimeout(timeout); reject(new Error(`Server exited ${code}: ${logs}`)); });
    process.once("error", reject);
  });
  return { process, ready };
};
let server = start();
const client = OpenCode.make({ baseUrl: url, headers: {
  authorization: `Basic ${Buffer.from(`opencode:${env.OPENCODE_SERVER_PASSWORD}`).toString("base64")}`,
} });
const contract = Rpc.define({ id: "linklet.validation", methods: {
  invoke: { input: { type: "object" }, output: { type: "object" } },
  stored: { input: { type: "object" }, output: {} },
  toolDescription: { input: { type: "string" }, output: { type: "string" } },
}, events: {} });
const rpc = client.rpc(contract);
const waitForHarness = async () => {
  // Only retry this read-only probe, never a creation or message admission.
  for (let attempt = 0; attempt < 200; attempt++) {
    try {
      await rpc.stored({ key: "validation/readiness" }, { location: { directory: project }, signal: AbortSignal.timeout(5000) });
      const agents = (await client.agent.list({ location: { directory: project } })).data;
      if (agents.some(agent => agent.id === "plan") && agents.some(agent => agent.id === "build")) return;
    } catch (error) {
      if (!error || typeof error !== "object" || !("type" in error) || error.type !== "rpc.unavailable") throw error;
    }
    await new Promise(done => setTimeout(done, 25));
  }
  throw new Error("Validation RPC did not become ready");
};
try {
  await server.ready;
  const caller = await client.session.create({ location: { directory: project }, agent: "plan", title: "Validation caller" });
  // Session creation need not wait for location plugins to finish activating.
  await waitForHarness();
  const hostVersion = (await client.server.info()).version;
  const toolDescription = (id: string) => rpc.toolDescription(id, { location: { directory: project } });
  // Require both tools on the host pinned in CI; test any that are exposed elsewhere.
  const nativePrompt = await toolDescription("opencode_session_prompt");
  assert.ok(typeof nativePrompt === "string");
  if (hostVersion === "2.6.7" || nativePrompt) assert.match(nativePrompt, /use linklet_send_message/);
  const nativeCreate = await toolDescription("opencode_session_create");
  assert.ok(typeof nativeCreate === "string");
  if (hostVersion === "2.6.7" || nativeCreate) assert.match(nativeCreate, /omit prompt and send it with linklet_send_message/);
  const invoke = async (tool: string, args: object, sessionID = caller.id, agent = "plan") => {
    const result = await rpc.invoke({ tool: `linklet_${tool}`, args, sessionID, agent }, {
      location: { directory: project }, signal: AbortSignal.timeout(15000),
    }).catch(error => { throw new Error(`Validation call failed: ${tool} (session ${sessionID})`, { cause: error }); }) as { output: Record<string, any>; content: string };
    assert.equal(typeof result.output, "object", "Tools must return structured output, not a JSON string");
    assert.ok(result.output);
    assert.equal(typeof result.content, "string", "Keep readable text for the tool-call UI");
    return result.output;
  };
  const projects = await invoke("find_projects", {});
  assert.ok(projects.projects.some((item: { id: string }) => item.id === caller.projectID));
  const unborn = await invoke("find_sessions", { sessionID: caller.id });
  assert.equal("commitSHA" in unborn.sessions[0], false);
  execFileSync("git", ["--no-pager", "-C", project, "-c", "user.name=Validation", "-c", "user.email=test@example.com",
    "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "Validation"], { stdio: "ignore" });
  const head = execFileSync("git", ["--no-pager", "-C", project, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  assert.equal((await invoke("find_sessions", { sessionID: caller.id })).sessions[0].commitSHA, head);
  const idle = await invoke("create_session", { title: "Idle validation", agent: "Plan" });
  assert.equal(idle.status, "created");
  assert.equal((await client.session.get({ sessionID: idle.sessionID })).parentID, undefined);
  const body = " \n\tUTF-8: 😀\r\n  ";
  assert.equal((await invoke("send_message", { sessionID: idle.sessionID, text: body, delivery: "fyi" })).status, "admitted");
  const inbox = await client.session.inbox.list({ sessionID: idle.sessionID });
  const admitted = inbox.find(item => item.type === "synthetic" && item.payload.metadata?.["linklet.v1"]);
  assert.ok(admitted && admitted.type === "synthetic");
  assert.equal(admitted.payload.description, "Message from Validation caller");
  assert.equal(admitted.payload.text.slice(admitted.payload.text.indexOf("\n\n") + 2), body);
  assert.equal((await client.session.active())[idle.sessionID], undefined, "FYI must not wake an idle session");
  assert.equal((await invoke("send_message", { sessionID: idle.sessionID, text: "😀".repeat(16384), delivery: "fyi" })).status, "admitted");

  // Reproduce selecting the caller's worktree path as its project. Denied
  // boundary rules ensure an accidental cross-project check cannot pass.
  // Use a repo committed before discovery so its project ID is stable.
  const reproProject = resolve(root, "worktree-repro");
  await mkdir(reproProject);
  execFileSync("git", ["--no-pager", "init", reproProject], { stdio: "ignore" });
  execFileSync("git", ["--no-pager", "-C", reproProject, "-c", "user.name=Validation", "-c", "user.email=test@example.com",
    "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "Validation"], { stdio: "ignore" });
  const canonicalCaller = await client.session.create({ location: { directory: reproProject }, agent: "plan" });
  const callerWorktree = resolve(root, "caller-worktree");
  execFileSync("git", ["--no-pager", "-C", reproProject, "worktree", "add", "--detach", callerWorktree, "HEAD"], { stdio: "ignore" });
  const worktreeCaller = await client.session.create({ location: { directory: callerWorktree }, agent: "plan" });
  assert.equal(worktreeCaller.projectID, canonicalCaller.projectID);
  const sessionPermissions = [
    { action: "edit", resource: "*", effect: "deny" },
    { action: actions.crossCreate, resource: "*", effect: "deny" },
    { action: actions.discover, resource: "*", effect: "deny" },
  ] as const;
  await client.session.update({ sessionID: worktreeCaller.id, permissions: sessionPermissions });
  const sameProject = await invoke("create_session", { project: callerWorktree, checkout: reproProject, agent: "plan" }, worktreeCaller.id);
  assert.equal(sameProject.status, "created");
  assert.equal(sameProject.directory, reproProject);
  const sameProjectSession = await client.session.get({ sessionID: sameProject.sessionID });
  assert.equal(sameProjectSession.projectID, canonicalCaller.projectID);
  assert.deepEqual(sameProjectSession.permissions, sessionPermissions);

  const waitForApproval = async (action: string) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const found = (await client.permission.request.list({ location: { directory: project } })).data.find(item => item.action === action);
      if (found) return found;
      await new Promise(done => setTimeout(done, 25));
    }
    throw new Error(`Expected approval prompt: ${action}`);
  };

  const built = await invoke("create_session", { agent: "Build", title: "Cross-agent validation" });
  assert.equal(built.status, "created");
  // Creation alone doesn't approve peer messaging. The host asks on the first send.
  const pendingSend = invoke("send_message", { sessionID: built.sessionID, text: "First peer message", delivery: "fyi" });
  let request = await waitForApproval(actions.crossAgent);
  await client.permission.reply({ sessionID: caller.id, requestID: request.id, decision: "once" });
  assert.equal((await pendingSend).status, "admitted");
  assert.equal((await invoke("send_message", { sessionID: caller.id, text: "Reply", delivery: "fyi" }, built.sessionID, "build")).status, "admitted");

  // The first Git commit above can change the project ID associated with new
  // sessions while the already-running permission service retains its scope.
  const approvalParent = await client.session.create({ location: { directory: project }, agent: "build" });
  if (hostVersion === "2.6.7")
    assert.notEqual(approvalParent.projectID, caller.projectID, "Regression requires the first commit to change the session project ID");
  const firstChild = await client.session.create({ parentID: approvalParent.id, agent: "plan" });
  const firstSend = invoke("send_message", { sessionID: approvalParent.id, text: "Preauthorize", delivery: "fyi" }, firstChild.id);
  request = await waitForApproval("linklet.cross_agent");
  assert.equal(request.sessionID, firstChild.id);
  assert.deepEqual(request.save, ["*"]);
  await client.permission.reply({ sessionID: firstChild.id, requestID: request.id, decision: "always" });
  assert.equal((await firstSend).status, "admitted");
  const nextChild = await client.session.create({ parentID: approvalParent.id, agent: "plan" });
  assert.equal((await invoke("send_message", { sessionID: approvalParent.id, text: "Saved child approval", delivery: "fyi" }, nextChild.id)).status, "admitted");
  const another = await client.session.create({ location: { directory: project }, agent: "build" });
  assert.equal((await invoke("send_message", { sessionID: another.id, text: "Saved approval", delivery: "fyi" })).status, "admitted");

  const otherDirectory = resolve(root, "other-project");
  await mkdir(otherDirectory);
  execFileSync("git", ["--no-pager", "init", otherDirectory], { stdio: "ignore" });
  const foreign = await client.session.create({ location: { directory: otherDirectory }, agent: "build" });
  assert.notEqual(foreign.projectID, worktreeCaller.projectID);
  for (let attempt = 0; ; attempt++) {
    const { data: agents } = await client.agent.list({ location: { directory: otherDirectory } });
    const plan = agents.find(agent => agent.id === "plan");
    if (plan?.permissions.some(rule => rule.action === "shell" && rule.resource === "git push *" && rule.effect === "deny")) break;
    assert.ok(attempt < 100, "Destination Plan permissions did not become ready");
    await new Promise(done => setTimeout(done, 25));
  }
  await client.session.update({ sessionID: worktreeCaller.id, permissions: [
    ...sessionPermissions.filter(rule => rule.action !== "edit"),
    { action: "edit", resource: "blocked-allow.txt", effect: "allow" },
    { action: "edit", resource: "blocked-ask.txt", effect: "ask" },
    { action: "shell", resource: "git push", effect: "ask" },
  ] });
  const createdInForeign = await invoke("create_session", { project: foreign.projectID, agent: "plan" }, worktreeCaller.id);
  assert.equal(createdInForeign.status, "created");
  const foreignSession = await client.session.get({ sessionID: createdInForeign.sessionID });
  assert.equal(foreignSession.projectID, foreign.projectID);
  assert.ok(foreignSession.permissions?.some(rule => rule.action === actions.crossCreate && rule.effect === "deny"));
  assert.ok(!foreignSession.permissions?.some(rule => rule.effect === "allow"));
  for (const resource of ["blocked-allow.txt", "blocked-ask.txt"]) {
    const result = await client.permission.create({ sessionID: foreignSession.id, action: "edit", resources: [resource] });
    assert.equal(result.effect, "deny", `Source ${resource} rule must not weaken the Plan agent's edit denial`);
  }
  const barePush = await client.permission.create({ sessionID: foreignSession.id, action: "shell", resources: ["git push"] });
  assert.equal(barePush.effect, "deny", "OpenCode's trailing-space wildcard also matches the bare command");
  const planFile = await client.permission.create({ sessionID: foreignSession.id, action: "edit", resources: [resolve(root, ".opencode/plan/notes.md")] });
  assert.equal(planFile.effect, "allow", "An inherited restriction for another file must not erase the Plan agent's exception");
  await assert.rejects(invoke("create_session", { project: foreign.projectID, worktree: {} }, worktreeCaller.id));
  assert.equal((await invoke("send_message", { sessionID: foreign.id, text: "Known ID across projects", delivery: "fyi" })).status, "admitted");
  const channelKey = `v1/channel/${[caller.id, foreign.id].sort().map(encodeURIComponent).join("/")}`;
  const record = await rpc.stored({ key: channelKey }, { location: { directory: otherDirectory } });
  assert.ok(record, "Channel storage must be visible from both projects");

  const savedGrant = (await client.permission.saved.list({ projectID: caller.projectID })).find(rule => rule.action === actions.crossAgent);
  assert.ok(savedGrant, "Always allow must persist in the running permission service's project");
  await client.permission.saved.remove({ id: savedGrant.id });
  await client.location.reload();
  await waitForHarness();
  assert.equal((await invoke("send_message", { sessionID: built.sessionID, text: "After reload", delivery: "fyi" })).status, "admitted");

  await client.session.update({ sessionID: caller.id, permissions: [{ action: "linklet.send_message", resource: built.sessionID, effect: "deny" }] });
  await assert.rejects(invoke("send_message", { sessionID: built.sessionID, text: "Must be denied", delivery: "fyi" }));
  const found = await invoke("find_sessions", {});
  assert.ok(found.sessions.some((item: { sessionID: string }) => item.sessionID === idle.sessionID));
  const child = await client.session.create({ location: { directory: project }, parentID: caller.id, agent: "plan", title: "Validation child" });
  const sibling = await client.session.create({ location: { directory: project }, parentID: caller.id, agent: "plan", title: "Validation sibling" });
  const roots = await invoke("find_sessions", { relationship: "roots" });
  assert.ok(roots.sessions.every((item: { parentID?: string }) => !item.parentID));
  assert.ok(!roots.sessions.some((item: { sessionID: string }) => item.sessionID === child.id));
  const siblings = await invoke("find_sessions", { relationship: "siblings" }, child.id);
  assert.deepEqual(siblings.sessions.map((item: { sessionID: string }) => item.sessionID), [sibling.id]);

  await client.session.update({ sessionID: idle.sessionID, title: "Metadata update is not execution" });
  const recent = await invoke("find_sessions", { activeSince: new Date(Date.now() - 86400000).toISOString() });
  assert.equal(recent.sessions.length, 0, "Creating sessions and changing titles must not count as execution");
  const lookedUp = await invoke("find_sessions", { sessionID: idle.sessionID });
  assert.equal("lastExecutionAt" in lookedUp.sessions[0], false, "Do not invent a timestamp for an idle session that never executed");

  const paged: string[] = [];
  let cursor: string | null = null;
  do {
    const page = await invoke("find_sessions", { relationship: "roots", limit: 1, ...(cursor ? { cursor } : {}) });
    paged.push(...page.sessions.map((item: { sessionID: string }) => item.sessionID));
    cursor = page.nextCursor;
    if (cursor) assert.equal(cursor.length, 24);
    assert.ok(paged.length <= roots.sessions.length, "Pagination must progress without duplicate pages");
  } while (cursor);
  assert.deepEqual([...paged].sort(), roots.sessions.map((item: { sessionID: string }) => item.sessionID).sort());
  assert.equal(new Set(paged).size, paged.length);
  await client.session.update({ sessionID: caller.id, permissions: [] });
  server.process.kill("SIGTERM");
  await once(server.process, "exit");
  server = start();
  await server.ready;
  await waitForHarness();
  assert.equal((await invoke("send_message", { sessionID: built.sessionID, text: "After server restart", delivery: "fyi" })).status, "admitted");
  console.log(`Host validation passed (OpenCode ${hostVersion}). Artifacts: ${root}`);
} catch (error) {
  console.error(logs);
  throw error;
} finally {
  if (server.process.exitCode === null && server.process.signalCode === null) {
    server.process.kill("SIGTERM");
    await once(server.process, "exit");
  }
}
