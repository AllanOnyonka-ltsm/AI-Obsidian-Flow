import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Vault } from "../src/vault.ts";

describe("Vault persistence, safety, and concurrency", () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(join(tmpdir(), "obsidian-mcp-test-"));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it("preserves pre-existing user notes in Topics and refuses to overwrite untracked files", async () => {
    await fs.mkdir(join(root, "Topics"), { recursive: true });
    await fs.writeFile(join(root, "Topics", "Personal.md"), "# My own note\n", "utf-8");
    await fs.writeFile(join(root, "Topics", "Postgres.md"), "# Hand-written Postgres note\n", "utf-8");

    const vault = new Vault(root);
    const saved = await vault.saveConversation({
      title: "Database tuning",
      topics: ["Postgres", "Indexing"],
      messages: [{ role: "user", content: "Let us tune Postgres indexes." }],
    });

    assert.ok(saved.skipped.includes("Topics/Postgres.md"));
    assert.equal(
      await fs.readFile(join(root, "Topics", "Personal.md"), "utf-8"),
      "# My own note\n",
    );
    assert.equal(
      await fs.readFile(join(root, "Topics", "Postgres.md"), "utf-8"),
      "# Hand-written Postgres note\n",
    );
    assert.ok(await fs.stat(join(root, "Topics", "Indexing.md")));

    await vault.updateOptions({ topicFolder: "Themes" });
    assert.equal(
      await fs.readFile(join(root, "Topics", "Personal.md"), "utf-8"),
      "# My own note\n",
    );
    assert.equal(
      await fs.readFile(join(root, "Topics", "Postgres.md"), "utf-8"),
      "# Hand-written Postgres note\n",
    );
  });

  it("rejects unsafe folder and topicFolder paths in updateOptions", async () => {
    const vault = new Vault(root);
    const badPaths = ["", "   ", ".", "..", "../outside", "a/../b", "/abs/path", "C:\\outside", ".obsidian-mcp", ".obsidian"];

    for (const bad of badPaths) {
      await assert.rejects(() => vault.updateOptions({ topicFolder: bad }));
      await assert.rejects(() => vault.updateOptions({ folder: bad }));
    }
  });

  it("fails closed on corrupt or unsupported state.json without overwriting it", async () => {
    await fs.mkdir(join(root, ".obsidian-mcp"), { recursive: true });
    const stateFile = join(root, ".obsidian-mcp", "state.json");
    await fs.writeFile(stateFile, "{corrupt json", "utf-8");

    const vault = new Vault(root);
    await assert.rejects(() =>
      vault.saveConversation({
        title: "Should not overwrite",
        messages: [{ role: "user", content: "Hello" }],
      }),
    );
    assert.equal(await fs.readFile(stateFile, "utf-8"), "{corrupt json");

    await fs.writeFile(stateFile, JSON.stringify({ version: 99, conversations: [] }), "utf-8");
    await assert.rejects(() => vault.loadState(), /Unsupported vault state version/);
  });

  it("does not rewrite unrelated notes and preserves Obsidian edits across saves and regeneration", async () => {
    const vault = new Vault(root);
    const first = await vault.saveConversation({
      title: "First note",
      topics: ["Alpha"],
      messages: [{ role: "user", content: "Initial thought" }],
    });

    const firstPath = join(root, first.vaultPath);
    const originalContent = await fs.readFile(firstPath, "utf-8");
    const userEdited = `${originalContent}\n## My Obsidian Annotation\nKeep this paragraph.\n`;
    await fs.writeFile(firstPath, userEdited, "utf-8");

    await vault.saveConversation({
      title: "Second note",
      topics: ["Beta"],
      messages: [{ role: "user", content: "Another thought" }],
    });

    assert.equal(await fs.readFile(firstPath, "utf-8"), userEdited);

    const regen = await vault.regenerate();
    assert.ok(regen.skipped.includes(first.vaultPath));
    assert.equal(await fs.readFile(firstPath, "utf-8"), userEdited);

    const appended = await vault.appendToConversation(first.filename, [
      { role: "assistant", content: "Follow-up reply" },
    ]);
    assert.ok(appended.skipped.includes(first.vaultPath));
    assert.equal(await fs.readFile(firstPath, "utf-8"), userEdited);
  });

  it("assigns distinct stored filenames to same-day duplicate titles", async () => {
    const vault = new Vault(root);
    const a = await vault.saveConversation({
      title: "Standup",
      messages: [{ role: "user", content: "First standup message" }],
    });
    const b = await vault.saveConversation({
      title: "Standup",
      messages: [{ role: "user", content: "Second standup message" }],
    });

    assert.notEqual(a.filename, b.filename);
    assert.ok(b.filename.endsWith("(2)"));

    await vault.appendToConversation(b.filename, [
      { role: "assistant", content: "Appended only to second" },
    ]);

    const firstMd = await vault.readConversation(a.filename);
    const secondMd = await vault.readConversation(b.filename);
    assert.ok(!firstMd.includes("Appended only to second"));
    assert.ok(secondMd.includes("Appended only to second"));
  });

  it("writes caller-supplied topics and model to generated notes and refreshes auto topics on append", async () => {
    const vault = new Vault(root);
    const explicit = await vault.saveConversation({
      title: "Custom metadata",
      model: "claude-sonnet-4",
      topics: ["Vector Search", "Embeddings"],
      messages: [{ role: "user", content: "Short text" }],
    });

    const explicitMd = await vault.readConversation(explicit.filename);
    assert.match(explicitMd, /model: "claude-sonnet-4"/);
    assert.match(explicitMd, /model\/claude-sonnet-4/);
    assert.match(explicitMd, /\[\[Topics\/Vector Search\]\]/);
    assert.match(explicitMd, /\[\[Topics\/Embeddings\]\]/);

    const auto = await vault.saveConversation({
      title: " General chat",
      messages: [{ role: "user", content: "sourdough fermentation hydration baking" }],
    });

    await vault.appendToConversation(auto.filename, [
      {
        role: "assistant",
        content: "kubernetes cluster autoscaling kubernetes pods deployment kubernetes",
      },
    ]);

    const allTopics = await vault.listTopics();
    assert.ok(allTopics.some((t) => t.topic.includes("kubernetes")));
    const matches = await vault.searchConversations("kubernetes");
    assert.ok(matches.some((m) => m.filename === auto.filename && m.topics.some((t) => t.includes("kubernetes"))));
  });

  it("removes stale generated files when changing folders or disabling index", async () => {
    const vault = new Vault(root);
    const saved = await vault.saveConversation({
      title: "Migration test",
      topics: ["Caching"],
      messages: [{ role: "user", content: "Redis caching strategies" }],
    });

    const oldNotePath = join(root, "Conversations", `${saved.filename}.md`);
    const oldTopicPath = join(root, "Topics", "Caching.md");
    const mocPath = join(root, "AI Conversations Index.md");
    assert.ok(await fs.stat(oldNotePath));
    assert.ok(await fs.stat(oldTopicPath));
    assert.ok(await fs.stat(mocPath));

    await vault.updateOptions({
      folder: "Notes",
      topicFolder: "Themes",
      includeMOC: false,
    });

    await assert.rejects(() => fs.stat(oldNotePath));
    await assert.rejects(() => fs.stat(oldTopicPath));
    await assert.rejects(() => fs.stat(mocPath));
    assert.ok(await fs.stat(join(root, "Notes", `${saved.filename}.md`)));
    assert.ok(await fs.stat(join(root, "Themes", "Caching.md")));
  });

  it("serializes concurrent saveConversation and appendToConversation calls", async () => {
    const vault = new Vault(root);
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, idx) =>
        vault.saveConversation({
          title: `Concurrent ${idx + 1}`,
          messages: [{ role: "user", content: `Message body ${idx + 1}` }],
        }),
      ),
    );

    assert.equal(results.length, 6);
    const listed = await vault.listConversations(20);
    assert.equal(listed.length, 6);

    await Promise.all([
      vault.appendToConversation(results[0]!.filename, [{ role: "assistant", content: "Reply A" }]),
      vault.appendToConversation(results[0]!.filename, [{ role: "user", content: "Reply B" }]),
    ]);

    const first = (await vault.listConversations(20)).find(
      (c) => c.filename === results[0]!.filename,
    );
    assert.equal(first?.messages.length, 3);
  });

  it("serves MCP tools over stdio from the bundled server and reports skipped files and validation errors", async () => {
    await fs.mkdir(join(root, "Topics"), { recursive: true });
    await fs.writeFile(join(root, "Topics", "Existing.md"), "# User note\n", "utf-8");

    const here = dirname(fileURLToPath(import.meta.url));
    const bundlePath = join(
      here,
      "../../../artifacts/obsidian-exporter/public/mcp-obsidian-server.mjs",
    );

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [bundlePath],
      env: {
        ...process.env,
        OBSIDIAN_VAULT_PATH: root,
      },
      stderr: "pipe",
    });

    const client = new Client(
      { name: "vault-test-client", version: "1.0.0" },
      { capabilities: {} },
    );

    await client.connect(transport);
    try {
      const toolsResult = await client.listTools();
      assert.equal(toolsResult.tools.length, 8);

      const saveResult = await client.callTool({
        name: "save_brainstorm",
        arguments: {
          title: "[RFC] Query Planner",
          model: "claude-sonnet-4",
          topics: ["Existing", "Query Planner"],
          messages: [{ role: "user", content: "Discuss cost-based optimizer." }],
        },
      });
      assert.ok(!saveResult.isError);
      const saveText = (saveResult.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
      assert.match(saveText, /Skipped modified or pre-existing files: Topics\/Existing\.md/);

      const badOpts = await client.callTool({
        name: "update_options",
        arguments: { topicFolder: "../outside" },
      });
      assert.equal(badOpts.isError, true);

      const listResult = await client.callTool({
        name: "list_brainstorms",
        arguments: {},
      });
      const listText = (listResult.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
      const fnameMatch = listText.match(/^- (.+)$/m);
      assert.ok(fnameMatch?.[1]);

      const readResult = await client.callTool({
        name: "read_brainstorm",
        arguments: { filename: fnameMatch[1] },
      });
      const noteMd = (readResult.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
      assert.match(noteMd, /title: "\[RFC\] Query Planner"/);
      assert.match(noteMd, /model: "claude-sonnet-4"/);
    } finally {
      await client.close();
    }
  });
});
