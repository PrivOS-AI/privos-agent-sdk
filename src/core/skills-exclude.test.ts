/** excludeSkills: a named skill is neither listed nor invokable through the Skill tool. */

import { describe, expect, it } from "bun:test";
import path from "node:path";
import { Agent, getAgentInternals } from "./agent.js";
import { InMemorySessionStore } from "../sessions/memory.js";
import { MockProvider } from "./_test-mock-provider.js";
import type { Event } from "./events.js";

// Holds two skills: commit (model-invokable) and deploy.
const FIXTURE_DIR = path.resolve(import.meta.dir, "..", "..", "tests", "fixtures", "skills", "integration");

const USAGE = { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_creation_tokens: 0 };

function newAgent(provider: MockProvider, excludeSkills: string[]): Agent {
  return new Agent({
    provider,
    model: "test-model",
    sessionStore: new InMemorySessionStore(),
    configDir: FIXTURE_DIR,
    permissions: { mode: "yolo" },
    excludeSkills,
  });
}

describe("excludeSkills", () => {
  it("leaves an excluded skill out of the skill set and the listing, case-insensitively", async () => {
    const agent = newAgent(new MockProvider(), ["DEPLOY"]);
    await agent.session();
    const ai = getAgentInternals(agent);
    expect([...ai.skills.keys()]).toEqual(["commit"]);
    expect(ai.skillListingText).toContain("- commit:");
    expect(ai.skillListingText).not.toContain("deploy");
  });

  it("does not register the Skill tool when every skill is excluded", async () => {
    const agent = newAgent(new MockProvider(), ["commit", "deploy"]);
    await agent.session();
    const ai = getAgentInternals(agent);
    expect(ai.skills.size).toBe(0);
    expect(ai.tools.get("Skill")).toBeUndefined();
    expect(ai.skillListingText).toBeUndefined();
  });

  it("rejects a Skill tool call naming an excluded skill", async () => {
    const provider = new MockProvider();
    provider.enqueue({
      events: [
        { type: "message_start", model: "test-model" },
        { type: "tool_use_start", id: "tu_1", name: "Skill" },
        { type: "tool_use_input_delta", id: "tu_1", json_delta: JSON.stringify({ skill: "commit" }) },
        { type: "tool_use_end", id: "tu_1" },
        { type: "message_end", stop_reason: "tool_use", usage: USAGE },
      ],
    });
    provider.enqueue({
      events: [
        { type: "message_start", model: "test-model" },
        { type: "text_delta", text: "ok" },
        { type: "message_end", stop_reason: "end_turn", usage: USAGE },
      ],
    });
    const agent = newAgent(provider, ["commit"]);
    const session = await agent.session();
    const events: Event[] = [];
    for await (const ev of session.run("commit my changes")) events.push(ev);

    const toolResult = events
      .filter((e): e is Extract<Event, { type: "user" }> => e.type === "user")
      .flatMap(e => e.message.content)
      .find(c => c.type === "tool_result") as { content: string; is_error?: boolean } | undefined;
    expect(toolResult?.is_error).toBe(true);
    expect(toolResult?.content).toBe("Unknown skill: commit");
  });
});
