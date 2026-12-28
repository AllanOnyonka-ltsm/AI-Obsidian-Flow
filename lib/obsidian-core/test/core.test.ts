import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildVault,
  defaultOptions,
  extractKeywords,
  linkAlias,
  normalizeRole,
  parseExport,
  parsePastedConversation,
  planConversations,
  type Conversation,
} from "../src/index.ts";

describe("parsePastedConversation and normalizeRole", () => {
  it("maps every speaker label alternative in roleRegex to the expected role", () => {
    const cases: Array<{ label: string; expected: "user" | "assistant" | "system" }> = [
      { label: "User", expected: "user" },
      { label: "You", expected: "user" },
      { label: "Human", expected: "user" },
      { label: "Assistant", expected: "assistant" },
      { label: "AI", expected: "assistant" },
      { label: "ChatGPT", expected: "assistant" },
      { label: "Claude", expected: "assistant" },
      { label: "GPT", expected: "assistant" },
      { label: "Model", expected: "assistant" },
      { label: "System", expected: "system" },
    ];

    for (const { label, expected } of cases) {
      assert.equal(normalizeRole(label), expected, `normalizeRole(${label})`);
      const colonConv = parsePastedConversation(`${label}: hello from ${label}`);
      assert.equal(colonConv.messages.length, 1);
      assert.equal(colonConv.messages[0]?.role, expected);
      assert.equal(colonConv.messages[0]?.content, `hello from ${label}`);

      const angleConv = parsePastedConversation(`${label.toLowerCase()} > reply`);
      assert.equal(angleConv.messages.length, 1);
      assert.equal(angleConv.messages[0]?.role, expected);
      assert.equal(angleConv.messages[0]?.content, "reply");
    }
  });

  it("does not treat hyphenated words at line start as speaker labels", () => {
    const transcript = [
      "User: Describe the system architecture.",
      "Assistant: Here are the highlights:",
      "User-friendly onboarding flow",
      "AI-generated summaries for tickets",
      "model-based ranking pipeline",
      "system-wide rate limiting",
    ].join("\n");

    const conv = parsePastedConversation(transcript);
    assert.equal(conv.messages.length, 2);
    assert.equal(conv.messages[0]?.role, "user");
    assert.equal(conv.messages[1]?.role, "assistant");
    assert.match(conv.messages[1]?.content ?? "", /User-friendly onboarding flow/);
    assert.match(conv.messages[1]?.content ?? "", /AI-generated summaries for tickets/);
    assert.match(conv.messages[1]?.content ?? "", /model-based ranking pipeline/);
  });

  it("preserves unlabelled preamble text before the first speaker label", () => {
    const transcript = [
      "Initial prompt pasted without a speaker prefix.",
      "Second line of initial context.",
      "Assistant: Here is the answer.",
    ].join("\n");

    const conv = parsePastedConversation(transcript);
    assert.equal(conv.messages.length, 2);
    assert.equal(conv.messages[0]?.role, "user");
    assert.equal(
      conv.messages[0]?.content,
      "Initial prompt pasted without a speaker prefix.\nSecond line of initial context.",
    );
    assert.equal(conv.messages[1]?.role, "assistant");
    assert.equal(conv.messages[1]?.content, "Here is the answer.");
  });
});

describe("parseExport", () => {
  it("follows current_node or last child branch in ChatGPT exports", () => {
    const makeExport = (currentNode?: string) =>
      JSON.stringify([
        {
          conversation_id: "c1",
          title: "Branched chat",
           ...(currentNode ? { current_node: currentNode } : {}),
          mapping: {
            root: { parent: null, children: ["u1"] },
            u1: {
              parent: "root",
              children: ["a_abandoned", "a_active"],
              message: {
                author: { role: "user" },
                content: { parts: ["Question"] },
              },
            },
            a_abandoned: {
              parent: "u1",
              children: [],
              message: {
                author: { role: "assistant" },
                content: { parts: ["Old abandoned reply"] },
              },
            },
            a_active: {
              parent: "u1",
              children: ["u2"],
              message: {
                author: { role: "assistant" },
                content: { parts: ["Active reply"] },
              },
            },
            u2: {
              parent: "a_active",
              children: [],
              message: {
                author: { role: "user" },
                content: { parts: ["Follow-up on active branch"] },
              },
            },
          },
        },
      ]);

    const withCurrent = parseExport(makeExport("u2"));
    assert.equal(withCurrent.detectedFormat, "chatgpt");
    assert.deepEqual(
      withCurrent.conversations[0]?.messages.map((m) => m.content),
      ["Question", "Active reply", "Follow-up on active branch"],
    );

    const withoutCurrent = parseExport(makeExport());
    assert.deepEqual(
      withoutCurrent.conversations[0]?.messages.map((m) => m.content),
      ["Question", "Active reply", "Follow-up on active branch"],
    );
  });

  it("reads Claude content blocks when text is empty and parses single root conversation", () => {
    const singleClaude = JSON.stringify({
      uuid: "claude-1",
      name: "Single Claude export",
      chat_messages: [
        {
          sender: "human",
          text: "",
          content: [{ type: "text", text: "Prompt inside content block" }],
        },
        {
          sender: "assistant",
          text: "",
          content: [],
        },
        {
          sender: "assistant",
          text: "",
          content: [{ type: "text", text: "Answer inside content block" }],
        },
      ],
    });

    const parsed = parseExport(singleClaude);
    assert.equal(parsed.detectedFormat, "claude");
    assert.equal(parsed.conversations.length, 1);
    assert.deepEqual(
      parsed.conversations[0]?.messages.map((m) => m.content),
      ["Prompt inside content block", "Answer inside content block"],
    );
    assert.ok(parsed.warnings.some((w) => w.includes("Skipped 1 empty message")));
  });

  it("emits a warning when a detected format produces zero conversations", () => {
    const emptyClaude = parseExport(
      JSON.stringify({ uuid: "claude-empty", name: "Empty", chat_messages: [] }),
    );
    assert.equal(emptyClaude.detectedFormat, "claude");
    assert.equal(emptyClaude.conversations.length, 0);
    assert.ok(emptyClaude.warnings.length > 0);
  });
});

describe("topics and Obsidian vault generation", () => {
  it("ignores Markdown table separators during keyword extraction", () => {
    const conv: Conversation = {
      id: "tbl",
      title: "Comparison",
      source: "generic",
      messages: [
        {
          role: "assistant",
          content: [
            "| Engine | Latency | Storage |",
            "| --- | --- | --- |",
            "| Postgres | Fast | Relational |",
            "| --- | --- | --- |",
          ].join("\n"),
        },
      ],
    };

    const topics = extractKeywords(conv, 6);
    assert.ok(!topics.some((t) => t.includes("---")));
    const files = buildVault([conv], defaultOptions);
    assert.ok(!files.some((f) => f.path === "Topics/ .md" || f.path === "Topics/.md"));
  });

  it("quotes YAML string frontmatter values and keeps message_count numeric", () => {
    const conv: Conversation = {
      id: "yaml-1",
      title: "[Draft] 2024: Launch plan",
      source: "claude",
      model: "claude-sonnet-4",
      topics: ["../../unsafe/topic", "Graph Design"],
      createdAt: Date.UTC(2026, 11, 28, 12, 0, 0),
      messages: [
        { role: "user", content: "Plan details" },
        { role: "assistant", content: "Outline ready" },
      ],
    };

    const files = buildVault([conv], defaultOptions);
    const note = files.find((f) => f.path.startsWith("Conversations/"));
    assert.ok(note);
    assert.match(note.content, /title: "\[Draft\] 2024: Launch plan"/);
    assert.match(note.content, /model: "claude-sonnet-4"/);
    assert.match(note.content, /message_count: 2\n/);
    assert.ok(!note.content.includes("../../unsafe"));
    assert.ok(files.some((f) => f.path === "Topics/Unsafe Topic.md"));
    assert.ok(files.some((f) => f.path === "Topics/Graph Design.md"));
    assert.ok(!("includeBacklinks" in defaultOptions));
  });

  it("escapes brackets, pipes, and newlines in wikilink aliases", () => {
    assert.equal(linkAlias("[WIP] Alpha | Beta\nGamma"), "WIP Alpha Beta Gamma");

    const conv: Conversation = {
      id: "alias-1",
      title: "[WIP] Alpha | Beta",
      source: "chatgpt",
      topics: ["Architecture"],
      createdAt: Date.UTC(2026, 11, 28, 12, 0, 0),
      messages: [{ role: "user", content: "Hello" }],
    };

    const files = buildVault([conv], defaultOptions);
    const topicNote = files.find((f) => f.path === "Topics/Architecture.md");
    const moc = files.find((f) => f.path === "AI Conversations Index.md");
    assert.ok(topicNote?.content.includes("|WIP Alpha Beta]]"));
    assert.ok(moc?.content.includes("|WIP Alpha Beta]]"));
  });

  it("deduplicates filenames case-insensitively and avoids collisions with literal (2) titles", () => {
    const ts = new Date(2026, 11, 28, 9, 0, 0).getTime();
    const convs: Conversation[] = [
      { id: "1", title: "Plan (2)", source: "generic", createdAt: ts, messages: [{ role: "user", content: "a" }] },
      { id: "2", title: "Plan", source: "generic", createdAt: ts, messages: [{ role: "user", content: "b" }] },
      { id: "3", title: "plan", source: "generic", createdAt: ts, messages: [{ role: "user", content: "c" }] },
    ];

    const plans = planConversations(convs, defaultOptions);
    assert.deepEqual(
      plans.map((p) => p.filename),
      ["2026-12-28 Plan (2)", "2026-12-28 Plan", "2026-12-28 plan (3)"],
    );
  });
});
