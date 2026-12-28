import type { SessionKey, SessionStore, SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";
import type { RedisStore } from "../../redis/store.ts";

/** 最後に使ってからセッションを残す期間。消えた後は、保存済みの会話から作り直す。 */
const TTL_SECONDS = 30 * 24 * 60 * 60;

/** Claude Agent SDK のセッションを Redis に写し、別の Pod から再開できるようにする。 */
export class RedisSessionStore implements SessionStore {
  private readonly store: RedisStore;

  constructor(store: RedisStore) {
    this.store = store;
  }

  async append(key: SessionKey, entries: SessionStoreEntry[]): Promise<void> {
    if (entries.length === 0) return;
    await this.store.appendSession(
      name(key),
      entries.map((entry) => ({
        json: JSON.stringify(entry),
        ...(typeof entry.uuid === "string" && { uuid: entry.uuid }),
      })),
      TTL_SECONDS,
    );
  }

  async load(key: SessionKey): Promise<SessionStoreEntry[] | null> {
    const entries = await this.store.loadSession(name(key));
    return entries.length === 0 ? null : entries.map((entry) => JSON.parse(entry) as SessionStoreEntry);
  }
}

function name(key: SessionKey): string {
  return [key.projectKey, key.sessionId, key.subpath].filter((part) => part !== undefined).join(":");
}
