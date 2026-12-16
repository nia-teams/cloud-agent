import { assertCanonicalMessages } from './types.js';
import type { ProviderAdapter } from './types.js';
import type { OutboundAgentMessage, ResolvedMediaPart } from '../protocol/types.js';
import { mergeSystemInjectionsIntoFollowingMessage } from './system-injection.js';
import { renderAiPostContexts } from '../protocol/ai-post-context.js';
import { isResponsesVideoToolName } from '../protocol/responses-video.js';
import { parseMediaUrl } from './media.js';
interface GeminiPart {
    inlineData?: {
        mimeType: string;
        data: string;
    };
    fileData?: {
        fileUri: string;
        mimeType?: string;
    };
    text?: string;
    functionCall?: {
        id?: string;
        name: string;
        args: Record<string, unknown>;
    };
    functionResponse?: {
        id?: string;
        name: string;
        response: Record<string, unknown>;
    };
    thoughtSignature?: string;
}
interface GeminiContent {
    role: 'user' | 'model';
    parts: GeminiPart[];
}
const LOCAL_TOOL_CALL_ID_PREFIX = 'gemini-local:';
const MIME_TYPE_BY_EXTENSION: Readonly<Record<string, string>> = Object.freeze({
    pdf: 'application/pdf',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    ogg: 'audio/ogg',
    m4a: 'audio/mp4',
    webm: 'audio/webm',
    flac: 'audio/flac',
    aac: 'audio/aac',
    mp4: 'video/mp4',
    mov: 'video/quicktime',
});
function isWireToolCallId(id: string | undefined): id is string {
    return Boolean(id && !id.startsWith(LOCAL_TOOL_CALL_ID_PREFIX));
}
function inferFileDataMimeType(part: ResolvedMediaPart, url: string): string | undefined {
    if (part.mimeType)
        return part.mimeType;
    const ext = /\.([^./]+)$/.exec(new URL(url).pathname)?.[1].toLowerCase();
    if (ext && ext in MIME_TYPE_BY_EXTENSION) {
        return MIME_TYPE_BY_EXTENSION[ext];
    }
    if (part.type === 'pdf') {
        return 'application/pdf';
    }
    return undefined;
}
function mediaPart(part: ResolvedMediaPart): GeminiPart {
    const source = parseMediaUrl(part.url);
    if (source.type === 'base64') {
        return {
            inlineData: {
                mimeType: source.media_type,
                data: source.data,
            },
        };
    }
    // Note: direct Google AI Studio requests require a Gemini Files API URI in fileData.fileUri.
    const mimeType = inferFileDataMimeType(part, source.url);
    return {
        fileData: {
            fileUri: source.url,
            ...(mimeType ? { mimeType } : {}),
        },
    };
}
export class GeminiAdapter implements ProviderAdapter {
    fromStorage(messages: OutboundAgentMessage[], _systemPrompt: string, _currentModel?: string): unknown[] {
        assertCanonicalMessages(messages);
        const result: GeminiContent[] = [];
        const skippedVideoCallIds = new Set<string>();
        const flattened = mergeSystemInjectionsIntoFollowingMessage(messages);
        const pendingToolMedia: GeminiPart[] = [];
        const pendingToolGuidance: GeminiPart[] = [];
        const flushToolAttachments = () => {
            if (!pendingToolMedia.length && !pendingToolGuidance.length)
                return;
            this.pushMerged(result, {
                role: 'user',
                parts: [...pendingToolMedia, ...pendingToolGuidance],
            });
            pendingToolMedia.length = 0;
            pendingToolGuidance.length = 0;
        };
        for (const msg of flattened) {
            if (msg.type !== 'tool') {
                flushToolAttachments();
            }
            if (msg.type === 'event') {
                const text = [msg.content, renderAiPostContexts(msg.context)].filter(Boolean).join('\n\n');
                const parts: GeminiPart[] = [
                    ...(msg.attachments ?? []).map((a) => ({ inlineData: { mimeType: a.mediaType, data: a.data } })),
                ];
                if (text || !msg.resolvedMedia?.length) {
                    parts.push({ text });
                }
                for (const part of msg.resolvedMedia ?? []) {
                    parts.push(mediaPart(part));
                }
                this.pushMerged(result, {
                    role: 'user',
                    parts,
                });
            }
            else if (msg.type === 'assistant') {
                const parts: GeminiPart[] = [];
                let skippedVideoCall = false;
                const keptToolCalls = msg.toolCalls?.filter((tc) => {
                    if (isResponsesVideoToolName(tc.name)) {
                        skippedVideoCallIds.add(tc.id);
                        skippedVideoCall = true;
                        return false;
                    }
                    return true;
                }) ?? [];
                if (msg.content) {
                    const textPart: GeminiPart = { text: msg.content };
                    if (msg.reasoningSignature && keptToolCalls.length === 0) {
                        textPart.thoughtSignature = msg.reasoningSignature;
                    }
                    parts.push(textPart);
                }
                if (keptToolCalls.length > 0) {
                    for (let i = 0; i < keptToolCalls.length; i++) {
                        const tc = keptToolCalls[i];
                        let args: Record<string, unknown>;
                        try {
                            const parsed = JSON.parse(tc.arguments);
                            args = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
                                ? parsed as Record<string, unknown>
                                : {};
                        }
                        catch {
                            args = {};
                        }
                        const fcPart: GeminiPart = {
                            functionCall: {
                                ...(isWireToolCallId(tc.id) ? { id: tc.id } : {}),
                                name: tc.name,
                                args,
                            },
                        };
                        if (msg.reasoningSignature && i === 0) {
                            fcPart.thoughtSignature = msg.reasoningSignature;
                        }
                        parts.push(fcPart);
                    }
                }
                if (parts.length === 0) {
                    if (skippedVideoCall)
                        continue;
                    parts.push({
                        text: '',
                        ...(msg.reasoningSignature ? { thoughtSignature: msg.reasoningSignature } : {}),
                    });
                }
                this.pushMerged(result, { role: 'model', parts });
            }
            else if (msg.type === 'tool') {
                if (skippedVideoCallIds.has(msg.toolCallId))
                    continue;
                const funcName = this.findToolCallName(messages, msg.toolCallId);
                let responseObj: Record<string, unknown>;
                if (msg.isError) {
                    responseObj = { error: msg.content };
                }
                else {
                    try {
                        const parsed = JSON.parse(msg.content);
                        responseObj = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
                            ? parsed as Record<string, unknown>
                            : { content: msg.content };
                    }
                    catch {
                        responseObj = { content: msg.content };
                    }
                }
                const guidanceText = renderAiPostContexts(msg.guidance);
                this.pushMerged(result, {
                    role: 'user',
                    parts: [
                        {
                            functionResponse: {
                                ...(isWireToolCallId(msg.toolCallId) ? { id: msg.toolCallId } : {}),
                                name: funcName,
                                response: responseObj,
                            },
                        },
                    ],
                });
                for (const part of msg.resolvedMedia ?? []) {
                    pendingToolMedia.push(mediaPart(part));
                }
                if (guidanceText) {
                    pendingToolGuidance.push({ text: guidanceText });
                }
            }
        }
        flushToolAttachments();
        return result;
    }
    private pushMerged(result: GeminiContent[], entry: GeminiContent): void {
        const prev = result[result.length - 1];
        if (prev && prev.role === entry.role) {
            prev.parts.push(...entry.parts);
        }
        else {
            result.push(entry);
        }
    }
    private findToolCallName(messages: OutboundAgentMessage[], toolCallId: string): string {
        for (let i = messages.length - 1; i >= 0; i--) {
            const msg = messages[i];
            if (msg.type === 'assistant' && msg.toolCalls) {
                const tc = msg.toolCalls.find((t) => t.id === toolCallId);
                if (tc)
                    return tc.name;
            }
        }
        if (toolCallId.startsWith('gemini:')) {
            const parts = toolCallId.split(':');
            if (parts.length >= 2)
                return parts[1];
        }
        return toolCallId;
    }
}
