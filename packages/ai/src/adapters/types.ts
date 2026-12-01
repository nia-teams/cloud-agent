import type { OutboundAgentMessage } from '@nia-teams/ai/protocol';
export interface AdapterCapabilities {
    supportsMidConversationTools?: boolean;
}
export interface ProviderAdapter {
    fromStorage(messages: OutboundAgentMessage[], systemPrompt: string, currentModel?: string, capabilities?: AdapterCapabilities): unknown[];
}
export function assertCanonicalMessages(messages: OutboundAgentMessage[]): void {
    const kinds = new Set(['event', 'assistant', 'tool', 'system_injection']);
    if (!Array.isArray(messages) || messages.some(message => !message || typeof message !== 'object' || !kinds.has(message.type))) {
        throw new TypeError('LLM client.chat requires canonical AgentMessage[]; provider-wire role/parts messages are not supported');
    }
}
