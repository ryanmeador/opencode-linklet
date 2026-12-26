import { test } from "node:test";
import assert from "node:assert/strict";
import type { Plugin } from "@opencode/plugin";
import { register } from "../src/index.js";
import { compatibilityGuidance } from "../src/transport.js";
import { call, fixture, session } from "./helpers.js";

async function registered(nativeTools = new Map<string, { description: string }>()) {
  const f = fixture();
  const hooks = new Map<string, (event: any) => Promise<void>>();
  const tools: { name: string; input: any; output: any; options: { permission: string; codemode: boolean }; execute: (input: unknown, context: typeof call) => Promise<{ output: any; content: string }> }[] = [];
  const hook = (domain: string) => async (name: string, callback: (event: any) => Promise<void>) => {
    hooks.set(`${domain}/${name}`, callback);
    return { dispose: async () => {} };
  };
  const ctx = { ...f.ctx,
    event: { subscribe: async function* () {} },
    tool: { hook: hook("tool"), transform: async (callback: (editor: unknown) => void) => {
      callback({ namespace: () => {}, add: (tool: typeof tools[number]) => tools.push(tool),
        update: (id: string, change: (tool: { description: string }) => void) => {
          const tool = nativeTools.get(id);
          if (tool) change(tool);
        },
      });
      return { dispose: async () => {} };
    } },
    permission: { ...f.ctx.permission, hook: hook("permission") },
    session: { ...f.ctx.session, hook: hook("session") },
  } as unknown as Plugin.Context;
  await register(ctx, async () => f.linklet, f.linklet.transport.guidance);
  return { ...f, hooks, tools };
}
test("native prompt and creation tool descriptions direct peer traffic to Linklet", async () => {
  const prompt = { description: "Send a user-requested instruction to another independent session." };
  const create = { description: "Create independent sessions in existing directories." };
  await registered(new Map([["opencode_session_prompt", prompt], ["opencode_session_create", create]]));
  assert.match(prompt.description, /only when the human explicitly asks for a user turn/);
  assert.match(prompt.description, /use linklet_send_message, even when the human asks you to contact the session/);
  assert.match(create.description, /^Create independent sessions in existing directories\./);
  assert.match(create.description, /omit prompt and send it with linklet_send_message after creation/);
});
test("registers exactly four focused tools, with independent capability permissions and closed schemas", async () => {
  const f = await registered();
  assert.deepEqual(f.tools.map(tool => tool.name), ["find_projects", "find_sessions", "create_session", "send_message"]);
  assert.equal(new Set(f.tools.map(tool => tool.options.permission)).size, 4);
  for (const tool of f.tools) assert.equal(tool.options.codemode, tool.name !== "send_message",
    "Sending is a direct tool; discovery and creation remain in Code Mode");
  for (const tool of f.tools) assert.equal(tool.input.additionalProperties, false);
  const send = f.tools.find(tool => tool.name === "send_message")!;
  assert.equal(send.input.properties.sender, undefined);
  assert.equal(send.input.properties.senderTitle, undefined);
  assert.deepEqual(send.input.properties.delivery.enum, ["steer", "queue", "fyi"]);
});
test("every tool parameter has help that remains useful when the main description is abbreviated", async () => {
  const f = await registered();
  const check = (schema: any, path: string) => {
    for (const [name, value] of Object.entries(schema.properties ?? {})) {
      const property = value as { description?: string; properties?: unknown };
      assert.ok(property.description && property.description.length > 15, `Missing parameter help: ${path}.${name}`);
      if (property.properties) check(property, `${path}.${name}`);
    }
  };
  for (const tool of f.tools) check(tool.input, tool.name);
  const create = f.tools.find(tool => tool.name === "create_session")!.input.properties;
  assert.match(create.project.description, /actual current directory/);
  assert.match(create.agent.description, /destination's default agent/);
  assert.match(create.worktree.description, /Include this to create a new worktree/);
  const send = f.tools.find(tool => tool.name === "send_message")!.input.properties;
  assert.match(send.delivery.description, /steer \(default\)/);
  assert.match(send.delivery.description, /without waking an idle session/);
  assert.match(send.text.description, /65,536 UTF-8 bytes/);
});
test("all four tools declare structured outputs and retain readable UI text without undefined fields", async () => {
  const f = await registered();
  f.sessions.get("ses_peer")!.title = "Peer review";
  const input: Record<string, unknown> = {
    find_projects: {}, find_sessions: { relationship: "roots" },
    create_session: { title: "Structured result" }, send_message: { sessionID: "ses_peer", text: "test", delivery: "fyi" },
  };
  for (const tool of f.tools) {
    assert.equal(tool.output.type, "object");
    assert.equal(tool.output.additionalProperties, false);
    const progress: unknown[] = [];
    const context = { ...call, progress: async (update: unknown) => { progress.push(update); } };
    const result = await tool.execute(input[tool.name], context);
    assert.equal(typeof result.output, "object");
    assert.notEqual(typeof result.output, "string");
    assert.equal(typeof result.content, "string");
    assert.ok(result.content.length > 10);
    assert.doesNotMatch(result.content, /^\s*\{/);
    assert.deepEqual(result.output, JSON.parse(JSON.stringify(result.output)), "Omit undefined properties before host schema validation");
    if (tool.name === "send_message") assert.deepEqual(progress, [{ title: "Sending message to Peer review" }]);
  }
  const find = f.tools.find(tool => tool.name === "find_sessions")!;
  assert.ok(find.output.properties.sessions.items.properties.lastExecutionAt);
  const props = find.input.properties;
  assert.deepEqual(props.relationship.enum, ["all", "roots", "siblings"]);
  assert.match(props.activeSince.description, /Viewing or editing session metadata does not count/);
});
test("native delegation has no Linklet execution hooks, approval requests, or new channels", async () => {
  const f = await registered();
  assert.equal(f.hooks.has("tool/execute.before"), false);
  assert.equal(f.hooks.has("tool/execute.after"), false);
  f.deny("linklet.cross_agent");
  const event = { sessionID: call.sessionID, agent: call.agent, action: "subagent", resources: ["explore"],
    source: { type: "tool", messageID: call.messageID, id: call.id }, effect: "allow" };
  await f.hooks.get("permission/evaluate")!(event);
  assert.equal(event.effect, "allow");
  assert.equal(f.checks.length, 0);
  f.sessions.set("child", session("child", { parentID: call.sessionID, agent: "explore" }));
  assert.equal(await f.linklet.channels.has({ sessionID: call.sessionID, agentID: call.agent }, { sessionID: "child", agentID: "explore" }), false);
  await assert.rejects(f.linklet.send({ sessionID: "child", text: "Peer follow-up" }, call), /denied/);
});
test("context provides parent and creator separately, omits own ID, and keeps provenance guidance localized", async () => {
  const f = await registered();
  f.sessions.set(call.sessionID, session(call.sessionID, { parentID: "native-parent" }));
  f.storage.set(`v1/creator/${call.sessionID}`, "independent-creator");
  const event = { sessionID: call.sessionID, system: [] as { text: string }[] };
  await f.hooks.get("session/context")!(event);
  const text = event.system.map(part => part.text).join("\n");
  assert.match(text, /native-parent/);
  assert.match(text, /independent-creator/);
  assert.match(text, /not its parent/);
  assert.ok(text.includes(compatibilityGuidance), "Sessions receive the collaboration and escalation guidance");
  assert.match(text, /Use linklet_send_message for peer messages, assignments, and replies, even when the human asks you to contact another session/);
  assert.match(text, /Do not use opencode\.session\.prompt or the prompt argument to opencode\.session\.create for peer traffic/);
  assert.equal(text.includes(call.sessionID), false);
});
