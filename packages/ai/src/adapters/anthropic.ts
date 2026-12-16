import { assertCanonicalMessages } from './types.js';
import type { ProviderAdapter, AdapterCapabilities } from './types.js';
import type { OutboundAgentMessage, ResolvedMediaPart, } from '../protocol/types.js';
import { mergeSystemInjectionsIntoFollowingMessage } from './system-injection.js';
import { renderAiPostContexts } from '../protocol/ai-post-context.js';
import { isResponsesVideoToolName } from '../protocol/responses-video.js';
import { parseMediaUrl, unsupportedMedia } from './media.js';
type MediaSource = ReturnType<typeof parseMediaUrl>;
type ImageBlock = { type: 'image'; source: MediaSource };
type DocumentBlock = { type: 'document'; source: MediaSource };
type MediaBlock = ImageBlock | DocumentBlock;
type TextBlock = { type: 'text'; text: string };
type ToolResultBlock = {
    type: 'tool_result';
    tool_use_id: string;
    content: string | Array<TextBlock | ImageBlock>;
    is_error?: boolean;
};
function mediaBlock(part: ResolvedMediaPart): MediaBlock {
    if (part.type !== 'image' && part.type !== 'pdf')
        throw unsupportedMedia('Anthropic', part.type);
    return { type: part.type === 'pdf' ? 'document' : 'image', source: parseMediaUrl(part.url) };
}
type AnthropicMessage =
    | { role: 'user' | 'assistant'; content: AnthropicContentBlock[] }
    | { role: 'system'; content: MidConversationSystemBlock[] };
type AnthropicContentBlock = MediaBlock | TextBlock | {
    type: 'thinking';
    thinking: string;
    signature?: string;
} | {
    type: 'tool_use';
    id: string;
    name: string;
    input: unknown;
} | ToolResultBlock;
type MidConversationSystemBlock = {
    type: 'text';
    text: string;
} | {
    type: 'tool_addition';
    tool: {
        type: 'tool_reference';
        name: string;
    };
} | {
    type: 'tool_removal';
    tool: {
        type: 'tool_reference';
        name: string;
    };
};
export class AnthropicAdapter implements ProviderAdapter {
    fromStorage(messages: OutboundAgentMessage[], _systemPrompt: string, currentModel?: string, capabilities?: AdapterCapabilities): unknown[] {
        assertCanonicalMessages(messages);
        const supportsNative = capabilities?.supportsMidConversationTools === true;
        const sourceMessages = supportsNative
            ? messages
            : mergeSystemInjectionsIntoFollowingMessage(messages);
        const result: AnthropicMessage[] = [];
        const skippedVideoCallIds = new Set<string>();
        const toolResults: ToolResultBlock[] = [];
        const toolDocuments: DocumentBlock[] = [];
        const eventBlocks: AnthropicContentBlock[] = [];
        const flushUser = () => {
            if (!toolResults.length && !eventBlocks.length)
                return;
            // Keep the tool_result prefix contiguous, with tool PDFs as sibling blocks.
            result.push({ role: 'user', content: [...toolResults, ...toolDocuments, ...eventBlocks] });
            toolResults.length = 0;
            toolDocuments.length = 0;
            eventBlocks.length = 0;
        };
        for (const msg of sourceMessages) {
            if (msg.type === 'event') {
                const text = [msg.content, renderAiPostContexts(msg.context)].filter(Boolean).join('\n\n');
                for (const a of msg.attachments ?? []) {
                    eventBlocks.push({ type: a.type, source: { type: 'base64', media_type: a.mediaType, data: a.data } });
                }
                if (text || !msg.resolvedMedia?.length)
                    eventBlocks.push({ type: 'text', text });
                for (const part of msg.resolvedMedia ?? []) {
                    eventBlocks.push(mediaBlock(part));
                }
            }
            else if (msg.type === 'assistant') {
                const content: AnthropicContentBlock[] = [];
                const hasValidThinkingSignature = typeof msg.reasoningSignature === 'string' && msg.reasoningSignature.length > 100;
                const historicalModel = msg.usedFallbackModel ?? msg.model;
                const isCurrentModelThinking = !currentModel || !historicalModel || historicalModel === currentModel;
                if (msg.reasoning && hasValidThinkingSignature && isCurrentModelThinking) {
                    content.push({
                        type: 'thinking',
                        thinking: msg.reasoning,
                        signature: msg.reasoningSignature,
                    });
                }
                if (msg.content) {
                    content.push({ type: 'text', text: msg.content });
                }
                if (msg.toolCalls) {
                    for (const tc of msg.toolCalls) {
                        if (isResponsesVideoToolName(tc.name)) {
                            skippedVideoCallIds.add(tc.id);
                            continue;
                        }
                        let input: unknown;
                        try {
                            input = JSON.parse(tc.arguments);
                        }
                        catch {
                            input = {};
                        }
                        content.push({ type: 'tool_use', id: tc.id, name: tc.name, input });
                    }
                }
                if (content.length === 0)
                    continue;
                flushUser();
                const prev = result[result.length - 1];
                if (prev?.role === 'assistant')
                    prev.content.push(...content);
                else
                    result.push({ role: 'assistant', content });
            }
            else if (msg.type === 'tool') {
                if (skippedVideoCallIds.has(msg.toolCallId))
                    continue;
                const text = [msg.content, renderAiPostContexts(msg.guidance)].filter(Boolean).join('\n\n');
                const images: ImageBlock[] = [];
                for (const part of msg.resolvedMedia ?? []) {
                    const block = mediaBlock(part);
                    if (block.type === 'document')
                        toolDocuments.push(block);
                    else
                        images.push(block);
                }
                toolResults.push({
                    type: 'tool_result',
                    tool_use_id: msg.toolCallId,
                    content: images.length ? [...(text ? [{ type: 'text' as const, text }] : []), ...images] : text,
                    is_error: msg.isError || undefined,
                });
            }
            else if (msg.type === 'system_injection') {
                const blocks: MidConversationSystemBlock[] = [];
                if (msg.blocks && msg.blocks.length > 0) {
                    for (const b of msg.blocks) {
                        if (b.type === 'text') {
                            blocks.push({ type: 'text', text: b.text });
                        }
                        else if (b.type === 'tool_addition') {
                            blocks.push({
                                type: 'tool_addition',
                                tool: { type: 'tool_reference', name: b.toolName },
                            });
                        }
                        else if (b.type === 'tool_removal') {
                            blocks.push({
                                type: 'tool_removal',
                                tool: { type: 'tool_reference', name: b.toolName },
                            });
                        }
                    }
                }
                else if (msg.content) {
                    blocks.push({ type: 'text', text: msg.content });
                }
                if (blocks.length === 0)
                    continue;
                flushUser();
                result.push({ role: 'system', content: blocks });
            }
        }
        flushUser();
        return result;
    }
}
