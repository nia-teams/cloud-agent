import { nanoid } from 'nanoid';
import type { AgentMessage, ConversationStore, MediaStore, MediaStorePutInput } from './types.js';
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
    private readonly records = new Map<string, { base64?: string; publicUrl?: string; sessionId: string }>();
    async put({ bytes, publicUrl, sessionId }: MediaStorePutInput): Promise<string> {
        const mediaId = nanoid();
        this.records.set(mediaId, { base64: bytes?.toString('base64'), publicUrl, sessionId });
        return mediaId;
    }
    async getBase64(mediaId: string): Promise<string | null> {
        return this.records.get(mediaId)?.base64 ?? null;
    }
    async getPublicUrl(mediaId: string): Promise<string | null> {
        return this.records.get(mediaId)?.publicUrl ?? null;
    }
    async delete(sessionId: string): Promise<void> {
        for (const [id, entry] of this.records) {
            if (entry.sessionId === sessionId)
                this.records.delete(id);
        }
    }
}
