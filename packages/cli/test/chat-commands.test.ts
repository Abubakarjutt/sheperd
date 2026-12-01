import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { COMMAND_HELP } from "@rewire/tui";
import { expect, test } from "vitest";
import { SKILLS_USAGE } from "../src/skills-command.js";

// The chat's system prompt tells the model rewire's own commands, so it points the user to them
// instead of guessing (it once said no skill install command existed). It must never name one
// that does not exist.
const here = dirname(fileURLToPath(import.meta.url));
const prompt = readFileSync(resolve(here, "../../session/prompts/chat.md"), "utf8");

test("every slash command the chat prompt names is a real TUI command", () => {
  const named = [...prompt.matchAll(/`\/([a-z-]+)/g)].map((m) => m[1] as string);
  expect(named.length).toBeGreaterThan(10);
  const real = new Set(COMMAND_HELP.map((c) => c.name));
  expect(named.filter((n) => !real.has(n))).toEqual([]);
});

test("the skill install command the chat prompt gives is the real one", () => {
  expect(prompt).toContain("`rewire skills install <source> --on`");
  expect(SKILLS_USAGE).toContain("rewire skills install <source> [--on]");
});
