import type { Conversation, Message } from "./parsers";
import { extractKeywords, sanitizeTopics, toTag, toTitleCase } from "./topics";

export interface ExportOptions {
  includeTopicNotes: boolean;
  includeMOC: boolean;
  folder: string;
  topicFolder: string;
  maxTopicsPerConversation: number;
  includeSystemMessages: boolean;
  collapseAssistantHeaders: boolean;
  authorLabels: { user: string; assistant: string; system: string };
}

export const defaultOptions: ExportOptions = {
  includeTopicNotes: true,
  includeMOC: true,
  folder: "Conversations",
  topicFolder: "Topics",
  maxTopicsPerConversation: 6,
  includeSystemMessages: false,
  collapseAssistantHeaders: false,
  authorLabels: { user: "User", assistant: "Assistant", system: "System" },
};

export interface ObsidianFile {
  path: string;
  content: string;
}

export interface ConversationPlan {
  conv: Conversation;
  topics: string[];
  filename: string;
}

function pad(n: number): string {
  return n.toString().padStart(2, "0");
}

function fmtDate(ms?: number): string {
  const d = ms && !Number.isNaN(ms) ? new Date(ms) : new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function fmtDateTime(ms?: number): string {
  if (!ms || Number.isNaN(ms)) return "";
  const d = new Date(ms);
  return `${fmtDate(ms)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function sanitizeFilename(name: string): string {
  const cleaned = name
    .replace(/[#^\[\]|\\\/:?"<>*\x00-\x1f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const truncated = cleaned.length > 80 ? cleaned.slice(0, 80).trim() : cleaned;
  return truncated || "Untitled";
}

export function linkAlias(title: string): string {
  const cleaned = title
    .replace(/[\[\]|\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || "Untitled";
}

function formatYamlScalar(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  if (typeof value === "boolean") {
    return String(value);
  }
  return JSON.stringify(String(value));
}

function buildFrontmatter(props: Record<string, unknown>): string {
  const lines: string[] = ["---"];
  for (const [key, value] of Object.entries(props)) {
    if (value == null) continue;
    if (Array.isArray(value)) {
      if (value.length === 0) continue;
      lines.push(`${key}:`);
      for (const v of value) {
        lines.push(`  - ${formatYamlScalar(v)}`);
      }
    } else {
      lines.push(`${key}: ${formatYamlScalar(value)}`);
    }
  }
  lines.push("---", "");
  return lines.join("\n");
}

function renderMessage(
  msg: Message,
  opts: ExportOptions,
): string {
  const label =
    msg.role === "user"
      ? opts.authorLabels.user
      : msg.role === "assistant"
        ? opts.authorLabels.assistant
        : msg.role === "system"
          ? opts.authorLabels.system
          : "Tool";

  const time = msg.createdAt ? `  · ${fmtDateTime(msg.createdAt)}` : "";

  if (opts.collapseAssistantHeaders && msg.role === "assistant") {
    return msg.content.trim() + "\n";
  }

  return `### ${label}${time}\n\n${msg.content.trim()}\n`;
}

function planFilenames(plans: ConversationPlan[]): void {
  const used = new Set<string>();
  for (const plan of plans) {
    const datePrefix = fmtDate(plan.conv.createdAt ?? plan.conv.updatedAt);
    const base = `${datePrefix} ${sanitizeFilename(plan.conv.title)}`;
    let candidate = base;
    let suffix = 2;
    while (used.has(candidate.toLowerCase())) {
      candidate = `${base} (${suffix})`;
      suffix++;
    }
    used.add(candidate.toLowerCase());
    plan.filename = candidate;
  }
}

export function planConversations(
  conversations: Conversation[],
  opts: ExportOptions,
): ConversationPlan[] {
  const plans: ConversationPlan[] = conversations.map((conv) => {
    const supplied = conv.topics?.length ? sanitizeTopics(conv.topics) : [];
    const topics = supplied.length
      ? supplied
      : extractKeywords(conv, opts.maxTopicsPerConversation);
    return {
      conv,
      topics,
      filename: "",
    };
  });
  planFilenames(plans);
  return plans;
}

function buildConversationNote(
  plan: ConversationPlan,
  opts: ExportOptions,
  topicLinkTargets: Map<string, string>,
): string {
  const { conv, topics } = plan;

  const tags = ["ai-conversation", `source/${conv.source}`];
  if (conv.model) {
    const modelTag = toTag(conv.model);
    if (modelTag) tags.push(`model/${modelTag}`);
  }

  const validTopics = topics.filter((t) => Boolean(toTag(t) && toTitleCase(t).trim()));
  const linkedTopics = validTopics.map(
    (t) => `[[${topicLinkTargets.get(toTag(t)) ?? sanitizeFilename(toTitleCase(t))}]]`,
  );
  const aliasList = validTopics.slice(0, 3).map((t) => toTitleCase(t));

  const fm = buildFrontmatter({
    title: conv.title,
    source: conv.source,
    model: conv.model,
    created: fmtDateTime(conv.createdAt),
    updated: fmtDateTime(conv.updatedAt),
    message_count: conv.messages.length,
    aliases: aliasList,
    tags: [...tags, ...validTopics.map((t) => `topic/${toTag(t)}`)],
  });

  const header = `# ${conv.title}\n`;

  const meta: string[] = [];
  if (conv.source) meta.push(`**Source:** ${conv.source}`);
  if (conv.model) meta.push(`**Model:** ${conv.model}`);
  if (conv.createdAt) meta.push(`**Date:** ${fmtDateTime(conv.createdAt)}`);
  meta.push(`**Messages:** ${conv.messages.length}`);
  const metaBlock = meta.join("  ·  ") + "\n";

  const topicsBlock = linkedTopics.length
    ? `\n**Topics:** ${linkedTopics.join(" · ")}\n`
    : "";

  const messagesBlock = conv.messages
    .filter((m) => opts.includeSystemMessages || m.role !== "system")
    .map((m) => renderMessage(m, opts))
    .join("\n");

  return `${fm}${header}\n${metaBlock}${topicsBlock}\n---\n\n${messagesBlock}\n`;
}

function buildTopicNote(
  topic: string,
  title: string,
  conversations: ConversationPlan[],
  opts: ExportOptions,
): string {
  const fm = buildFrontmatter({
    title,
    type: "topic",
    aliases: title === topic ? [title] : [title, topic],
    tags: ["topic", `topic/${toTag(topic)}`],
  });

  const intro = `# ${title}\n\nA topic that surfaced across ${conversations.length} AI conversation${conversations.length === 1 ? "" : "s"}.\n`;

  const list = conversations
    .map(
      (p) =>
        `- [[${opts.folder}/${p.filename}|${linkAlias(p.conv.title)}]]${p.conv.createdAt ? `  · *${fmtDate(p.conv.createdAt)}*` : ""}`,
    )
    .join("\n");

  return `${fm}${intro}\n## Conversations\n\n${list}\n`;
}

function buildMOC(plans: ConversationPlan[], opts: ExportOptions): string {
  const fm = buildFrontmatter({
    title: "AI Conversations Index",
    type: "moc",
    aliases: ["AI Conversations", "Index"],
    tags: ["moc", "ai-conversation"],
  });

  const bySource = new Map<string, ConversationPlan[]>();
  for (const plan of plans) {
    const arr = bySource.get(plan.conv.source) ?? [];
    arr.push(plan);
    bySource.set(plan.conv.source, arr);
  }

  let body = `# AI Conversations Index\n\nGenerated index of **${plans.length}** conversations exported to your vault.\n`;

  for (const [source, list] of bySource) {
    body += `\n## ${toTitleCase(source)} (${list.length})\n\n`;
    const sorted = [...list].sort(
      (a, b) => (b.conv.createdAt ?? 0) - (a.conv.createdAt ?? 0),
    );
    for (const p of sorted) {
      const dateStr = p.conv.createdAt ? `*${fmtDate(p.conv.createdAt)}* · ` : "";
      body += `- ${dateStr}[[${opts.folder}/${p.filename}|${linkAlias(p.conv.title)}]]\n`;
    }
  }

  return `${fm}${body}\n`;
}

export function buildVault(
  conversations: Conversation[],
  opts: ExportOptions,
): ObsidianFile[] {
  const plans = planConversations(conversations, opts);

  const topicMap = new Map<string, { topic: string; title: string; filename: string; plans: ConversationPlan[] }>();
  const usedTopicNames = new Set<string>();

  for (const plan of plans) {
    for (const topic of plan.topics) {
      const tag = toTag(topic);
      const rawTitle = toTitleCase(topic).trim();
      if (!tag || !rawTitle) continue;
      let entry = topicMap.get(tag);
      if (!entry) {
        const baseName = sanitizeFilename(rawTitle);
        let filename = baseName;
        let suffix = 2;
        while (usedTopicNames.has(filename.toLowerCase())) {
          filename = `${baseName} (${suffix})`;
          suffix++;
        }
        usedTopicNames.add(filename.toLowerCase());
        entry = { topic, title: rawTitle, filename, plans: [] };
        topicMap.set(tag, entry);
      }
      entry.plans.push(plan);
    }
  }

  const topicLinkTargets = new Map<string, string>();
  for (const [tag, { filename }] of topicMap) {
    if (opts.includeTopicNotes) {
      topicLinkTargets.set(tag, `${opts.topicFolder}/${filename}`);
    } else {
      topicLinkTargets.set(tag, filename);
    }
  }

  const files: ObsidianFile[] = [];

  for (const plan of plans) {
    files.push({
      path: `${opts.folder}/${plan.filename}.md`,
      content: buildConversationNote(plan, opts, topicLinkTargets),
    });
  }

  if (opts.includeTopicNotes) {
    for (const { topic, title, filename, plans: linked } of topicMap.values()) {
      if (linked.length === 0) continue;
      files.push({
        path: `${opts.topicFolder}/${filename}.md`,
        content: buildTopicNote(topic, title, linked, opts),
      });
    }
  }

  if (opts.includeMOC && plans.length) {
    files.push({
      path: "AI Conversations Index.md",
      content: buildMOC(plans, opts),
    });
  }

  return files;
}
