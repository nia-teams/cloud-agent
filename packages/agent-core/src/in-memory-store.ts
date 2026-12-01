import { isDeepStrictEqual } from 'node:util';
import { nanoid } from 'nanoid';
import type { AgentMessage, ConversationStore, MediaScope, MediaStore, MediaStorePutInput } from './types.js';
export class InMemoryConversationStore implements ConversationStore {
    private messages: AgentMessage[];
    private incoming: AgentMessage[] = [];
    constructor(initial: readonly AgentMessage[] = []) { this.messages = structuredClone([...initial]); }
    static fromUserMessage(content: string): InMemoryConversationStore {
        return new InMemoryConversationStore([{ type: 'event', eventType: 'user', timestamp: new Date(), content }]);
    }
    enqueue(...msgs: AgentMessage[]): void { this.incoming.push(...structuredClone(msgs)); }
    getMessages(): AgentMessage[] { return structuredClone([...this.messages, ...this.incoming]); }
    async loadAll(): Promise<AgentMessage[]> {
        this.messages.push(...this.incoming.splice(0));
        return structuredClone(this.messages);
    }
    async hasNew(): Promise<boolean> { return this.incoming.length > 0; }
    async fetchNew(): Promise<AgentMessage[]> {
        const batch = this.incoming.splice(0);
        this.messages.push(...batch);
        return structuredClone(batch);
    }
    async persist(messages: AgentMessage[]): Promise<void> { this.messages.push(...structuredClone(messages)); }
}
export class InMemoryMediaStore implements MediaStore {
    private readonly records = new Map<string, MediaStorePutInput>();
    async put(input: MediaStorePutInput): Promise<string> {
        const mediaId = nanoid();
        this.records.set(mediaId, { ...input, scope: { ...input.scope }, bytes: input.bytes && Buffer.from(input.bytes) });
        return mediaId;
    }
    async getBytes(mediaId: string): Promise<Buffer | null> {
        const bytes = this.records.get(mediaId)?.bytes;
        return bytes ? Buffer.from(bytes) : null;
    }
    async getPublicUrl(mediaId: string): Promise<string | null> {
        return this.records.get(mediaId)?.publicUrl ?? null;
    }
    async delete(scope: MediaScope): Promise<void> {
        for (const [id, entry] of this.records) {
            if (Object.entries(scope).every(([key, value]) => Object.hasOwn(entry.scope, key) && isDeepStrictEqual(entry.scope[key], value)))
                this.records.delete(id);
        }
    }
}
