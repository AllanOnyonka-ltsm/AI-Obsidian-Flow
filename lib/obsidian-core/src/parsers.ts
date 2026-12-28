export type Role = "user" | "assistant" | "system" | "tool";

export interface Message {
  role: Role;
  content: string;
  createdAt?: number;
}

export interface Conversation {
  id: string;
  title: string;
  source: "chatgpt" | "claude" | "generic" | "pasted";
  model?: string;
  topics?: string[];
  createdAt?: number;
  updatedAt?: number;
  messages: Message[];
}

export interface ParseResult {
  conversations: Conversation[];
  detectedFormat: "chatgpt" | "claude" | "generic" | "unknown";
  warnings: string[];
}

function safeString(v: unknown): string {
  if (v == null) return "";
  if (typeof v === "string") return v;
  if (Array.isArray(v)) {
    return v
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          const obj = part as Record<string, unknown>;
          if (typeof obj.text === "string") return obj.text;
          if (typeof obj.content === "string") return obj.content;
        }
        return "";
      })
      .filter((s) => s.trim().length > 0)
      .join("\n");
  }
  if (typeof v === "object") {
    const obj = v as Record<string, unknown>;
    if (typeof obj.text === "string") return obj.text;
    if (Array.isArray(obj.parts)) return safeString(obj.parts);
  }
  return "";
}

export function normalizeRole(r: unknown): Role {
  const s = String(r ?? "").trim().toLowerCase();
  if (s === "user" || s === "human" || s === "you") return "user";
  if (
    s === "assistant" ||
    s === "ai" ||
    s === "model" ||
    s === "chatgpt" ||
    s === "claude" ||
    s === "gpt"
  ) {
    return "assistant";
  }
  if (s === "system") return "system";
  return "tool";
}

function parseIsoTimestamp(v: unknown): number | undefined {
  if (typeof v !== "string" || !v.trim()) return undefined;
  const parsed = Date.parse(v);
  return Number.isNaN(parsed) ? undefined : parsed;
}

type ChatGptMapNode = {
  message?: Record<string, unknown>;
  parent?: string | null;
  children?: string[];
};

function selectChatGptBranch(
  mapping: Record<string, ChatGptMapNode>,
  currentNodeId: unknown,
): ChatGptMapNode[] {
  if (
    typeof currentNodeId === "string" &&
    Object.prototype.hasOwnProperty.call(mapping, currentNodeId)
  ) {
    const chain: ChatGptMapNode[] = [];
    const seen = new Set<string>();
    let cursorId: string | null | undefined = currentNodeId;
    while (
      typeof cursorId === "string" &&
      !seen.has(cursorId) &&
      Object.prototype.hasOwnProperty.call(mapping, cursorId)
    ) {
      seen.add(cursorId);
      const node: ChatGptMapNode | undefined = mapping[cursorId];
      if (!node || typeof node !== "object") break;
      chain.push(node);
      cursorId = node.parent;
    }
    chain.reverse();
    return chain;
  }

  const rootEntry = Object.entries(mapping).find(
    ([, node]) =>
      node &&
      typeof node === "object" &&
      (!node.parent || !Object.prototype.hasOwnProperty.call(mapping, node.parent)),
  );
  if (!rootEntry) return [];

  const chain: ChatGptMapNode[] = [];
  const seen = new Set<string>([rootEntry[0]]);
  let cursor: ChatGptMapNode | undefined = rootEntry[1];

  while (cursor) {
    chain.push(cursor);
    const childIds: string[] = Array.isArray(cursor.children) ? cursor.children : [];
    let nextId: string | undefined;
    for (let i = childIds.length - 1; i >= 0; i--) {
      const candidate = childIds[i];
      if (
        typeof candidate === "string" &&
        !seen.has(candidate) &&
        Object.prototype.hasOwnProperty.call(mapping, candidate)
      ) {
        nextId = candidate;
        break;
      }
    }
    if (!nextId) break;
    seen.add(nextId);
    cursor = mapping[nextId];
  }

  return chain;
}

function parseChatGPT(data: unknown): Conversation[] {
  const arr = Array.isArray(data) ? data : [data];
  const out: Conversation[] = [];

  for (const convo of arr) {
    if (!convo || typeof convo !== "object") continue;
    const c = convo as Record<string, unknown>;
    const mapping = c.mapping as Record<string, ChatGptMapNode> | undefined;
    if (!mapping || typeof mapping !== "object") continue;

    const branch = selectChatGptBranch(mapping, c.current_node);
    const messages: Message[] = [];

    for (const node of branch) {
      const msg = node.message as Record<string, unknown> | undefined;
      if (!msg) continue;
      const author = msg.author as Record<string, unknown> | undefined;
      const role = normalizeRole(author?.role);
      const content = msg.content as Record<string, unknown> | undefined;
      const text = safeString(content?.parts ?? content);
      if (text.trim() && role !== "tool") {
        messages.push({
          role,
          content: text,
          createdAt:
            typeof msg.create_time === "number"
              ? msg.create_time * 1000
              : undefined,
        });
      }
    }

    if (messages.length === 0) continue;

    const createTime = typeof c.create_time === "number" ? c.create_time * 1000 : undefined;
    const updateTime = typeof c.update_time === "number" ? c.update_time * 1000 : undefined;
    const id = String(c.conversation_id ?? c.id ?? cryptoRandomId());

    out.push({
      id,
      title: String(c.title || "Untitled conversation").trim() || "Untitled conversation",
      source: "chatgpt",
      model: typeof c.default_model_slug === "string" ? c.default_model_slug : undefined,
      createdAt: createTime,
      updatedAt: updateTime,
      messages,
    });
  }

  return out;
}

function parseClaude(data: unknown, warnings: string[]): Conversation[] {
  const root = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  const list: unknown[] = Array.isArray(data)
    ? data
    : Array.isArray(root.conversations)
      ? root.conversations
      : Array.isArray(root.chat_messages) || Array.isArray(root.messages)
        ? [data]
        : [];

  const out: Conversation[] = [];
  let skippedMessages = 0;

  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const c = item as Record<string, unknown>;
    const rawMessages = (c.chat_messages ?? c.messages) as unknown[] | undefined;
    if (!Array.isArray(rawMessages)) continue;

    const messages: Message[] = [];
    for (const m of rawMessages) {
      if (!m || typeof m !== "object") {
        skippedMessages++;
        continue;
      }
      const obj = m as Record<string, unknown>;
      const role = normalizeRole(obj.sender ?? obj.role);
      const primaryText = safeString(obj.text);
      const text = primaryText.trim() ? primaryText : safeString(obj.content);
      if (!text.trim()) {
        skippedMessages++;
        continue;
      }
      messages.push({
        role,
        content: text,
        createdAt: parseIsoTimestamp(obj.created_at),
      });
    }

    if (messages.length === 0) continue;

    out.push({
      id: String(c.uuid ?? c.id ?? cryptoRandomId()),
      title:
        String(c.name || c.title || "Untitled conversation").trim() ||
        "Untitled conversation",
      source: "claude",
      createdAt: parseIsoTimestamp(c.created_at),
      updatedAt: parseIsoTimestamp(c.updated_at),
      messages,
    });
  }

  if (skippedMessages > 0) {
    warnings.push(`Skipped ${skippedMessages} empty message(s).`);
  }

  return out;
}

function parseGeneric(data: unknown): Conversation[] {
  const list = Array.isArray(data) ? data : [data];
  const out: Conversation[] = [];

  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const c = item as Record<string, unknown>;
    const rawMessages = c.messages as unknown[] | undefined;
    if (!Array.isArray(rawMessages)) continue;

    const messages: Message[] = [];
    for (const m of rawMessages) {
      if (!m || typeof m !== "object") continue;
      const obj = m as Record<string, unknown>;
      const role = normalizeRole(obj.role ?? obj.sender);
      const primaryText = safeString(obj.content);
      const text = primaryText.trim() ? primaryText : safeString(obj.text);
      if (!text.trim()) continue;
      messages.push({ role, content: text });
    }

    if (messages.length === 0) continue;

    out.push({
      id: String(c.id ?? cryptoRandomId()),
      title: String(c.title || "Untitled conversation"),
      source: "generic",
      messages,
    });
  }

  return out;
}

function cryptoRandomId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return Math.random().toString(36).slice(2, 12);
}

export function parseExport(raw: string): ParseResult {
  const warnings: string[] = [];
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    warnings.push(`Could not parse JSON: ${(err as Error).message}`);
    return { conversations: [], detectedFormat: "unknown", warnings };
  }

  const sample = Array.isArray(data) ? data[0] : data;
  if (sample && typeof sample === "object" && "mapping" in (sample as object)) {
    const conversations = parseChatGPT(data);
    if (conversations.length === 0) {
      warnings.push("Detected ChatGPT export format, but no conversations contained messages.");
    }
    return { conversations, detectedFormat: "chatgpt", warnings };
  }

  const claudeCheck =
    sample &&
    typeof sample === "object" &&
    ("chat_messages" in (sample as object) || "uuid" in (sample as object));
  const claudeWrapper =
    !Array.isArray(data) &&
    data !== null &&
    typeof data === "object" &&
    Array.isArray((data as Record<string, unknown>).conversations);
  if (claudeCheck || claudeWrapper) {
    const conversations = parseClaude(data, warnings);
    if (conversations.length === 0) {
      warnings.push("Detected Claude export format, but no conversations contained messages.");
    }
    return { conversations, detectedFormat: "claude", warnings };
  }

  const genericCheck =
    sample &&
    typeof sample === "object" &&
    Array.isArray((sample as Record<string, unknown>).messages);
  const generic = parseGeneric(data);
  if (generic.length || genericCheck) {
    if (generic.length === 0) {
      warnings.push("Detected generic conversation format, but no conversations contained messages.");
    }
    return { conversations: generic, detectedFormat: "generic", warnings };
  }

  warnings.push("Could not detect a known format. Expected ChatGPT, Claude, or generic JSON.");
  return { conversations: [], detectedFormat: "unknown", warnings };
}

export function parsePastedConversation(text: string, title?: string): Conversation {
  const lines = text.split(/\r?\n/);
  const messages: Message[] = [];
  let role: Role | null = null;
  let buf: string[] = [];

  const flush = () => {
    if (buf.length) {
      const content = buf.join("\n").trim();
      if (content) {
        messages.push({ role: role ?? "user", content });
      }
    }
    buf = [];
  };

  const roleRegex = /^(user|you|human|assistant|ai|chatgpt|claude|gpt|model|system)\s*[:>]\s*/i;

  for (const line of lines) {
    const m = line.match(roleRegex);
    if (m) {
      flush();
      role = normalizeRole(m[1]);
      buf.push(line.slice(m[0].length));
    } else {
      buf.push(line);
    }
  }
  flush();

  return {
    id: cryptoRandomId(),
    title: title?.trim() || "Pasted conversation",
    source: "pasted",
    messages,
    createdAt: Date.now(),
  };
}
