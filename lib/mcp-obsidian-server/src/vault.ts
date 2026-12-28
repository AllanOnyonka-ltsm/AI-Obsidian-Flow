import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  buildVault,
  defaultOptions,
  planConversations,
  sanitizeTopics,
  type Conversation,
  type ExportOptions,
  type Message,
} from "@workspace/obsidian-core";

export interface SavedConversation {
  id: string;
  filename: string;
  title: string;
  source: Conversation["source"];
  model?: string;
  topics?: string[];
  createdAt: number;
  updatedAt: number;
  messages: Message[];
}

export interface ConversationSummary extends Omit<SavedConversation, "topics"> {
  topics: string[];
}

export interface VaultState {
  version: 1;
  conversations: SavedConversation[];
  options: ExportOptions;
  generatedFiles?: string[];
  fileHashes?: Record<string, string>;
}

export interface SyncResult {
  written: number;
  removed: number;
  skipped: string[];
}

const STATE_DIR = ".obsidian-mcp";
const STATE_FILE = ".obsidian-mcp/state.json";

function normalizeRelPath(p: string): string {
  return p.replace(/\\/g, "/");
}

function hashContent(content: string): string {
  return createHash("sha256").update(content, "utf-8").digest("hex");
}

async function readFileIfExists(fullPath: string): Promise<string | null> {
  try {
    return await fs.readFile(fullPath, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

function validateSubfolder(folder: string, fieldName: string): string {
  const trimmed = folder.trim();
  if (!trimmed) {
    throw new Error(`${fieldName} must not be empty`);
  }
  if (
    isAbsolute(trimmed) ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    /^[a-zA-Z]:/.test(trimmed)
  ) {
    throw new Error(`${fieldName} must be a relative path inside the vault`);
  }
  const segments = trimmed.split(/[\\/]+/);
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      throw new Error(`${fieldName} contains invalid path segment "${seg || "/"}"`);
    }
    if (seg === STATE_DIR || seg === ".obsidian") {
      throw new Error(`${fieldName} cannot target reserved directory "${seg}"`);
    }
    if (/[<>:"|?*\x00-\x1f]/.test(seg)) {
      throw new Error(`${fieldName} contains invalid characters in "${seg}"`);
    }
  }
  return segments.join("/");
}

function sanitizeOptions(
  base: ExportOptions,
  partial?: Partial<ExportOptions>,
): ExportOptions {
  if (!partial) {
    return { ...base, authorLabels: { ...base.authorLabels } };
  }
  const folder =
    partial.folder !== undefined
      ? validateSubfolder(partial.folder, "folder")
      : base.folder;
  const topicFolder =
    partial.topicFolder !== undefined
      ? validateSubfolder(partial.topicFolder, "topicFolder")
      : base.topicFolder;
  const maxTopics =
    partial.maxTopicsPerConversation !== undefined
      ? partial.maxTopicsPerConversation
      : base.maxTopicsPerConversation;
  if (!Number.isInteger(maxTopics) || maxTopics < 1) {
    throw new Error("maxTopicsPerConversation must be a positive integer");
  }
  return {
    includeTopicNotes: partial.includeTopicNotes ?? base.includeTopicNotes,
    includeMOC: partial.includeMOC ?? base.includeMOC,
    folder,
    topicFolder,
    maxTopicsPerConversation: maxTopics,
    includeSystemMessages:
      partial.includeSystemMessages ?? base.includeSystemMessages,
    collapseAssistantHeaders:
      partial.collapseAssistantHeaders ?? base.collapseAssistantHeaders,
    authorLabels: partial.authorLabels
      ? { ...base.authorLabels, ...partial.authorLabels }
      : { ...base.authorLabels },
  };
}

function toConversation(c: SavedConversation): Conversation {
  return {
    id: c.id,
    title: c.title,
    source: c.source,
    model: c.model,
    topics: c.topics?.length ? c.topics : undefined,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    messages: c.messages,
  };
}

function randomId(): string {
  return Math.random().toString(36).slice(2, 12) + Date.now().toString(36);
}

function stripMd(name: string): string {
  return name.replace(/\.md$/i, "");
}

export class Vault {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(public readonly root: string) {}

  private runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private statePath(): string {
    return join(this.root, STATE_FILE);
  }

  private resolveVaultPath(candidateRelative: string): string {
    const trimmed = candidateRelative.trim();
    if (
      !trimmed ||
      isAbsolute(trimmed) ||
      trimmed.startsWith("/") ||
      trimmed.startsWith("\\") ||
      /^[a-zA-Z]:/.test(trimmed)
    ) {
      throw new Error(`Invalid vault-relative path: "${candidateRelative}"`);
    }
    const rootPath = resolve(this.root);
    const resolvedTarget = resolve(rootPath, trimmed);
    const rel = relative(rootPath, resolvedTarget);
    if (!rel || rel === "." || rel.startsWith("..") || isAbsolute(rel)) {
      throw new Error(`Path escapes vault root: "${candidateRelative}"`);
    }
    const parts = rel.split(/[\\/]+/);
    if (parts.includes("..") || parts.includes(".") || parts[0] === STATE_DIR) {
      throw new Error(`Disallowed vault target path: "${candidateRelative}"`);
    }
    return resolvedTarget;
  }

  async ensure(): Promise<void> {
    await fs.mkdir(this.root, { recursive: true });
    await fs.mkdir(join(this.root, STATE_DIR), { recursive: true });
  }

  async loadState(): Promise<VaultState> {
    let raw: string;
    try {
      raw = await fs.readFile(this.statePath(), "utf-8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return {
          version: 1,
          conversations: [],
          options: sanitizeOptions(defaultOptions),
          generatedFiles: [],
          fileHashes: {},
        };
      }
      throw error;
    }

    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Invalid vault state: expected a JSON object");
    }
    if (parsed.version !== 1) {
      throw new Error(
        `Unsupported vault state version: ${String(parsed.version)}`,
      );
    }
    if (!Array.isArray(parsed.conversations)) {
      throw new Error("Invalid vault state: conversations must be an array");
    }

    const generatedFiles = Array.isArray(parsed.generatedFiles)
      ? parsed.generatedFiles
          .filter((p): p is string => typeof p === "string")
          .map(normalizeRelPath)
      : [];

    const fileHashes: Record<string, string> = {};
    if (
      parsed.fileHashes &&
      typeof parsed.fileHashes === "object" &&
      !Array.isArray(parsed.fileHashes)
    ) {
      for (const [k, v] of Object.entries(
        parsed.fileHashes as Record<string, unknown>,
      )) {
        if (typeof v === "string") {
          fileHashes[normalizeRelPath(k)] = v;
        }
      }
    }

    return {
      version: 1,
      conversations: parsed.conversations as SavedConversation[],
      options: sanitizeOptions(
        defaultOptions,
        parsed.options && typeof parsed.options === "object"
          ? (parsed.options as Partial<ExportOptions>)
          : undefined,
      ),
      generatedFiles,
      fileHashes,
    };
  }

  async saveState(state: VaultState): Promise<void> {
    await this.ensure();
    const targetPath = this.statePath();
    const tmpPath = `${targetPath}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(state, null, 2), "utf-8");
    await fs.rename(tmpPath, targetPath);
  }

  private async regenerateLocked(
    state: VaultState,
    onlyConversationId?: string,
  ): Promise<SyncResult> {
    await this.ensure();

    const conversations = state.conversations.map(toConversation);
    const plans = planConversations(conversations, state.options);
    const planById = new Map(plans.map((p) => [p.conv.id, p]));
    for (const record of state.conversations) {
      const plan = planById.get(record.id);
      if (plan) {
        record.filename = plan.filename;
      }
    }

    const allFiles = buildVault(conversations, state.options);
    const desiredPaths = new Set(allFiles.map((f) => normalizeRelPath(f.path)));

    const untouchedConvPaths = new Set<string>();
    if (onlyConversationId) {
      for (const plan of plans) {
        if (plan.conv.id !== onlyConversationId) {
          untouchedConvPaths.add(
            normalizeRelPath(`${state.options.folder}/${plan.filename}.md`),
          );
        }
      }
    }

    const prevGenerated = new Set(
      (state.generatedFiles ?? []).map(normalizeRelPath),
    );
    const prevHashes: Record<string, string> = {};
    for (const [k, v] of Object.entries(state.fileHashes ?? {})) {
      prevHashes[normalizeRelPath(k)] = v;
    }

    const nextGenerated = new Set<string>();
    const nextHashes: Record<string, string> = {};
    const skipped: string[] = [];
    let written = 0;
    let removed = 0;

    for (const relPath of untouchedConvPaths) {
      if (prevGenerated.has(relPath)) {
        nextGenerated.add(relPath);
        if (prevHashes[relPath]) {
          nextHashes[relPath] = prevHashes[relPath];
        }
      }
    }

    for (const file of allFiles) {
      const relPath = normalizeRelPath(file.path);
      if (untouchedConvPaths.has(relPath)) {
        continue;
      }

      const fullPath = this.resolveVaultPath(relPath);
      const existingContent = await readFileIfExists(fullPath);

      if (existingContent !== null) {
        if (!prevGenerated.has(relPath)) {
          skipped.push(relPath);
          continue;
        }
        const expectedHash = prevHashes[relPath];
        const diskHash = hashContent(existingContent);
        if (!expectedHash || diskHash !== expectedHash) {
          if (existingContent !== file.content) {
            skipped.push(relPath);
            nextGenerated.add(relPath);
            if (expectedHash) {
              nextHashes[relPath] = expectedHash;
            }
            continue;
          }
        }
      }

      await fs.mkdir(dirname(fullPath), { recursive: true });
      await fs.writeFile(fullPath, file.content, "utf-8");
      nextGenerated.add(relPath);
      nextHashes[relPath] = hashContent(file.content);
      written++;
    }

    for (const oldRelPath of prevGenerated) {
      if (desiredPaths.has(oldRelPath)) {
        continue;
      }
      const fullPath = this.resolveVaultPath(oldRelPath);
      const existingContent = await readFileIfExists(fullPath);
      if (existingContent === null) {
        continue;
      }
      const expectedHash = prevHashes[oldRelPath];
      const diskHash = hashContent(existingContent);
      if (expectedHash && diskHash === expectedHash) {
        await fs.unlink(fullPath);
        removed++;
      } else {
        skipped.push(oldRelPath);
      }
    }

    state.generatedFiles = [...nextGenerated].sort();
    state.fileHashes = nextHashes;

    return { written, removed, skipped };
  }

  async regenerate(providedState?: VaultState): Promise<SyncResult> {
    return this.runExclusive(async () => {
      const state = providedState ?? (await this.loadState());
      const result = await this.regenerateLocked(state);
      await this.saveState(state);
      return result;
    });
  }

  async saveConversation(input: {
    title: string;
    messages: Message[];
    source?: Conversation["source"];
    topics?: string[];
    model?: string;
  }): Promise<{
    filename: string;
    topics: string[];
    vaultPath: string;
    skipped: string[];
  }> {
    return this.runExclusive(async () => {
      const state = await this.loadState();

      const now = Date.now();
      const id = randomId();
      const suppliedTopics = input.topics?.length
        ? sanitizeTopics(input.topics)
        : [];

      const record: SavedConversation = {
        id,
        filename: "",
        title: input.title.trim() || "Untitled brainstorm",
        source: input.source ?? "generic",
        ...(input.model ? { model: input.model } : {}),
        ...(suppliedTopics.length ? { topics: suppliedTopics } : {}),
        createdAt: now,
        updatedAt: now,
        messages: input.messages,
      };

      const candidateList = [...state.conversations, record];
      const plans = planConversations(
        candidateList.map(toConversation),
        state.options,
      );
      const newPlan = plans.find((p) => p.conv.id === id);
      if (!newPlan) {
        throw new Error("Failed to plan new conversation filename");
      }

      const targetRelPath = normalizeRelPath(
        `${state.options.folder}/${newPlan.filename}.md`,
      );
      const prevGenerated = new Set(
        (state.generatedFiles ?? []).map(normalizeRelPath),
      );
      const existingAtTarget = await readFileIfExists(
        this.resolveVaultPath(targetRelPath),
      );
      if (existingAtTarget !== null && !prevGenerated.has(targetRelPath)) {
        throw new Error(
          `Refusing to overwrite existing untracked file "${targetRelPath}"`,
        );
      }

      record.filename = newPlan.filename;
      state.conversations.push(record);

      const sync = await this.regenerateLocked(state, id);
      await this.saveState(state);

      return {
        filename: record.filename,
        topics: newPlan.topics,
        vaultPath: targetRelPath,
        skipped: sync.skipped,
      };
    });
  }

  async appendToConversation(
    filename: string,
    messages: Message[],
  ): Promise<{
    filename: string;
    messageCount: number;
    skipped: string[];
  }> {
    return this.runExclusive(async () => {
      const state = await this.loadState();
      const stripped = stripMd(filename);
      const target = state.conversations.find(
        (c) => c.filename === filename || c.filename === stripped,
      );
      if (!target) {
        throw new Error(`No saved conversation matches filename "${filename}"`);
      }
      target.messages.push(...messages);
      target.updatedAt = Date.now();
      const sync = await this.regenerateLocked(state, target.id);
      await this.saveState(state);
      return {
        filename: target.filename,
        messageCount: target.messages.length,
        skipped: sync.skipped,
      };
    });
  }

  async listConversations(limit = 50): Promise<ConversationSummary[]> {
    const state = await this.loadState();
    const plans = planConversations(
      state.conversations.map(toConversation),
      state.options,
    );
    const topicsById = new Map(plans.map((p) => [p.conv.id, p.topics]));

    return [...state.conversations]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit)
      .map((c) => ({
        ...c,
        topics: topicsById.get(c.id) ?? [],
      }));
  }

  async readConversation(filename: string): Promise<string> {
    const state = await this.loadState();
    const fname = stripMd(filename);
    const target = state.conversations.find(
      (c) => c.filename === filename || c.filename === fname,
    );
    if (!target) throw new Error(`Conversation "${filename}" not found`);
    const fullPath = this.resolveVaultPath(
      `${state.options.folder}/${target.filename}.md`,
    );
    return await fs.readFile(fullPath, "utf-8");
  }

  async searchConversations(
    query: string,
    limit = 20,
  ): Promise<
    Array<{
      filename: string;
      title: string;
      topics: string[];
      snippet: string;
      score: number;
    }>
  > {
    const state = await this.loadState();
    const q = query.toLowerCase().trim();
    if (!q) return [];

    const plans = planConversations(
      state.conversations.map(toConversation),
      state.options,
    );

    const scored = plans.map((plan) => {
      const c = plan.conv;
      let score = 0;
      if (c.title.toLowerCase().includes(q)) score += 5;
      if (plan.topics.some((t) => t.toLowerCase().includes(q))) score += 3;
      let snippet = "";
      for (const m of c.messages) {
        const lc = m.content.toLowerCase();
        const idx = lc.indexOf(q);
        if (idx !== -1) {
          score += 1;
          if (!snippet) {
            const start = Math.max(0, idx - 60);
            const end = Math.min(m.content.length, idx + q.length + 60);
            snippet =
              (start > 0 ? "…" : "") +
              m.content.slice(start, end) +
              (end < m.content.length ? "…" : "");
          }
        }
      }
      return { plan, score, snippet };
    });

    return scored
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map(({ plan, snippet, score }) => ({
        filename: plan.filename,
        title: plan.conv.title,
        topics: plan.topics,
        snippet,
        score,
      }));
  }

  async listTopics(): Promise<
    Array<{ topic: string; count: number; conversations: string[] }>
  > {
    const state = await this.loadState();
    const plans = planConversations(
      state.conversations.map(toConversation),
      state.options,
    );
    const map = new Map<string, { topic: string; conversations: string[] }>();
    for (const plan of plans) {
      for (const t of plan.topics) {
        const key = t.toLowerCase();
        const entry = map.get(key) ?? { topic: t, conversations: [] };
        entry.conversations.push(plan.filename);
        map.set(key, entry);
      }
    }
    return [...map.values()]
      .map((e) => ({
        topic: e.topic,
        count: e.conversations.length,
        conversations: e.conversations,
      }))
      .sort((a, b) => b.count - a.count);
  }

  async updateOptions(
    partial: Partial<ExportOptions>,
  ): Promise<{ options: ExportOptions; skipped: string[] }> {
    return this.runExclusive(async () => {
      const state = await this.loadState();
      state.options = sanitizeOptions(state.options, partial);
      const sync = await this.regenerateLocked(state);
      await this.saveState(state);
      return { options: state.options, skipped: sync.skipped };
    });
  }
}
