import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";

const skillsRoot = new URL("../skills/", import.meta.url);
const protocolRoot = new URL("../protocol/", import.meta.url);
const expectedSkills = [
  "wayline-admin-estimate",
  "wayline-admin-execution",
  "wayline-admin-review",
  "wayline-admin-workspace",
];

test("the Admin package exposes its own intent-scoped skill set", async () => {
  const entries = await readdir(skillsRoot, { withFileTypes: true });
  assert.deepEqual(entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort(), expectedSkills);

  for (const name of expectedSkills) {
    const contents = await readFile(new URL(`${name}/SKILL.md`, skillsRoot), "utf8");
    assert.match(contents, new RegExp(`^---\\nname: ${name}\\n`));
  }
});
test("protocol files ship from the repository root into every consumer skill", async () => {
  const protocolFiles = (await readdir(protocolRoot)).sort();
  assert.deepEqual(protocolFiles, [
    "graph-document.v3.schema.json",
    "protocol-manifest.json",
    "task-graph-protocol.md",
    "task-graph-version.v1.schema.json",
  ]);

  for (const consumer of ["wayline-admin-estimate", "wayline-admin-review"]) {
    const references = new URL(`${consumer}/references/`, skillsRoot);
    let entries: string[];
    try {
      entries = (await readdir(references)).sort();
    } catch {
      return assert.fail(`${consumer}: run "npm run build" to distribute protocol/ into the skill`);
    }
    assert.deepEqual(entries, protocolFiles, consumer);
    for (const file of protocolFiles) {
      assert.deepEqual(
        await readFile(new URL(file, references)),
        await readFile(new URL(file, protocolRoot)),
        `${consumer}/references/${file}`,
      );
    }
  }
});
test("the protocol manifest records its schema digests and stays ASCII-only", async () => {
  const manifest = JSON.parse(await readFile(new URL("protocol-manifest.json", protocolRoot), "utf8")) as {
    files: Record<string, { sha256: string }>;
  };
  for (const [file, entry] of Object.entries(manifest.files)) {
    const contents = await readFile(new URL(file, protocolRoot));
    assert.equal(createHash("sha256").update(contents).digest("hex"), entry.sha256, file);
    assert.doesNotMatch(contents.toString("utf8"), /[^\x00-\x7F]/u, file);
  }
});

test("Admin execution documents the mutable execution fields and Developer Profile attribution", async () => {
  const contents = await readFile(new URL("wayline-admin-execution/references/execution-state.md", skillsRoot), "utf8");
  for (const field of ["status", "priority", "planned_start_at", "assignee_developer_profile_ids"]) {
    assert.match(contents, new RegExp("`" + field + "`"));
  }
  assert.match(contents, /Developer Profile/);
});

test("Admin estimation and review never use service points", async () => {
  for (const name of ["wayline-admin-estimate", "wayline-admin-review"]) {
    const contents = await readFile(new URL(`${name}/SKILL.md`, skillsRoot), "utf8");
    assert.match(contents, /any `wayline-cli-admin service-point` command/, name);
    assert.match(contents, /service point balance, ledger, deductions, or usage/, name);
  }
});

test("Admin service point writes require an explicit, previewed request", async () => {
  const contents = await readFile(new URL("wayline-admin-execution/SKILL.md", skillsRoot), "utf8");
  assert.match(contents, /wayline-cli-admin service-point --help/);
  assert.match(contents, /cannot be reversed/);
  assert.match(contents, /Only grant, adjust, or deduct when the user has asked for that exact entry/);
  assert.match(contents, /submit only after the user confirms/);
  assert.match(contents, /Never pass them to `wayline-admin-estimate` or `wayline-admin-review`/);
});
