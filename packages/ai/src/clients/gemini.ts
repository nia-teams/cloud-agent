import { randomUUID } from 'node:crypto';
import type { Dispatcher } from 'undici';
import { getDefaultHttpDispatcher } from '../proxy-dispatcher.js';
import { GeminiAdapter } from '../adapters/gemini.js';
import { readBoundedErrorBody, sanitizeUpstreamErrorBody } from './openai.js';
import type { ILLMClient, LLMChatRequest, LLMChatResponse, LLMToolCall, ReasoningEffort, StreamDelta, ChatDefaults, } from '../types.js';
import { scopeLogger, type Logger } from '../logger.js';
const LOCAL_TOOL_CALL_ID_PREFIX = 'gemini-local:';
const UNSUPPORTED_SCHEMA_FIELDS = Object.freeze(['additionalProperties', '$schema', 'default']);
function stripUnsupportedSchemaFields(schema: unknown): unknown {
    if (schema === null || schema === undefined || typeof schema !== 'object') {
        return schema;
    }
    if (Array.isArray(schema)) {
        return schema.map(stripUnsupportedSchemaFields);
    }
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
        if (UNSUPPORTED_SCHEMA_FIELDS.includes(key))
            continue;
        result[key] = stripUnsupportedSchemaFields(value);
    }
    return result;
}
type GeminiThinkingLevel = 'LOW' | 'MEDIUM' | 'HIGH' | 'XHIGH';
function isGemini25Model(model: string): boolean {
    return /(?:^|\/)gemini-2\.5(?:-|$)/i.test(model);
}
function isGemini4OrNewerModel(model: string): boolean {
    return /(?:^|\/)gemini-(?:[4-9]|\d{2,})(?:\.|-|$)/i.test(model);
}
function isGemini3OrNewerModel(model: string): boolean {
    return /(?:^|\/)gemini-(?:[3-9]|\d{2,})(?:\.|-|$)/i.test(model);
}
function mapEffortToThinkingLevel(effort: Exclude<ReasoningEffort, 'none'>, model: string): GeminiThinkingLevel {
    switch (effort) {
        case 'low': return 'LOW';
        case 'medium': return 'MEDIUM';
        case 'high': return 'HIGH';
        case 'xhigh':
        case 'max':
            return isGemini4OrNewerModel(model) ? 'XHIGH' : 'HIGH';
    }
}
function buildThinkingConfig(model: string, enableThinking: boolean | undefined, thinkingBudget: number | undefined, effort: ReasoningEffort | undefined): Record<string, unknown> | undefined {
    const shouldThink = effort !== 'none' && (enableThinking === true || (enableThinking !== false && effort !== undefined));
    if (!shouldThink) {
        return undefined;
    }
    if (isGemini25Model(model)) {
        return {
            thinkingBudget: thinkingBudget ?? 8000,
            includeThoughts: true,
        };
    }
    if (effort !== undefined) {
        return {
            thinkingLevel: mapEffortToThinkingLevel(effort, model),
            includeThoughts: true,
        };
    }
    if (thinkingBudget !== undefined) {
        return {
            thinkingBudget,
            includeThoughts: true,
        };
    }
    if (isGemini3OrNewerModel(model)) {
        return {
            includeThoughts: true,
        };
    }
    return {
        thinkingBudget: 8000,
        includeThoughts: true,
    };
}
function createGeminiHttpError(response: Response, errorText: string, streaming: boolean): Error & { status: number; statusCode: number; retryAfter: string | null } {
    const safeBody = sanitizeUpstreamErrorBody(errorText);
    const err = new Error(
        streaming
            ? `Gemini streaming API error: ${response.status} ${safeBody}`
            : `Gemini API error: ${response.status} ${safeBody}`,
    ) as Error & { status: number; statusCode: number; retryAfter: string | null };
    err.status = response.status;
    err.statusCode = response.status;
    err.retryAfter = response.headers.get('retry-after');
    return err;
}
interface GeminiUsageMetadata {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
    cachedContentTokenCount?: number;
}
function parseGeminiUsage(meta: GeminiUsageMetadata | undefined): LLMChatResponse['usage'] {
    if (!meta)
        return undefined;
    const promptTokens = meta.promptTokenCount ?? 0;
    const candidatesTokens = meta.candidatesTokenCount ?? 0;
    const thoughtsTokens = meta.thoughtsTokenCount ?? 0;
    const cachedTokens = meta.cachedContentTokenCount ?? 0;
    return {
        promptTokens,
        completionTokens: candidatesTokens + thoughtsTokens,
        ...(thoughtsTokens > 0 ? { reasoningTokens: thoughtsTokens } : {}),
        ...(cachedTokens > 0 ? { cachedTokens } : {}),
    };
}
interface GeminiPart {
    text?: string;
    functionCall?: {
        name: string;
        args: Record<string, unknown>;
        id?: string;
    };
    functionResponse?: {
        id?: string;
        name: string;
        response: Record<string, unknown>;
    };
    thoughtSignature?: string;
    thought?: boolean;
}
interface GeminiContent {
    role: 'user' | 'model';
    parts: GeminiPart[];
}
interface GeminiStreamChunk {
    candidates?: Array<{
        content?: {
            role?: string;
            parts?: GeminiPart[];
        };
        finishReason?: string | null;
    }>;
    usageMetadata?: GeminiUsageMetadata;
}
export interface GeminiClientOptions {
    /** API-key header by default; select bearer for gateways requiring token authentication. */
    authHeader?: 'x-goog-api-key' | 'bearer';
    extraHeaders?: Record<string, string>;
    dispatcher?: Dispatcher;
    logger?: Logger;
    apiKey: string;
    model: string;
    baseURL?: string;
    sessionId?: string;
    defaults?: ChatDefaults;
}
export class GeminiClient implements ILLMClient {
    private extraHeaders: Record<string, string>;
    private dispatcher?: Dispatcher;
    private apiKey: string;
    private authHeader: 'x-goog-api-key' | 'bearer';
    private model: string;
    private baseURL: string;
    private sessionId?: string;
    private defaults: ChatDefaults;
    private readonly log: Logger;
    private fetch(url: string, init: RequestInit): Promise<Response> {
        if (this.dispatcher) Object.assign(init, { dispatcher: this.dispatcher });
        return fetch(url, init);
    }
    constructor(options: GeminiClientOptions) {
        this.extraHeaders = options.extraHeaders ?? {};
        this.dispatcher = options.dispatcher ?? getDefaultHttpDispatcher();
        this.log = scopeLogger(options.logger, 'gemini-client');
        this.apiKey = options.apiKey;
        this.authHeader = options.authHeader ?? 'x-goog-api-key';
        this.model = options.model;
        this.baseURL = (options.baseURL || 'https://generativelanguage.googleapis.com').replace(/\/+$/, '');
        this.sessionId = options.sessionId;
        this.defaults = options.defaults ?? {};
    }
    async chat(request: LLMChatRequest): Promise<LLMChatResponse> {
        const providerMessages = new GeminiAdapter().fromStorage(request.messages, request.systemPrompt ?? '', this.model);
        const { tools, systemPrompt, onStreamDelta, signal, } = request;
        const enableThinking = request.enableThinking ?? this.defaults.enableThinking;
        const thinkingBudget = request.thinkingBudget ?? this.defaults.thinkingBudget;
        const effort = request.effort ?? this.defaults.effort;
        const maxTokens = request.maxTokens ?? this.defaults.maxOutputTokens;
        const requestBody: Record<string, unknown> = {
            contents: providerMessages as GeminiContent[],
            generationConfig: {
                maxOutputTokens: maxTokens || 65536,
            },
        };
        if (systemPrompt) {
            requestBody.systemInstruction = {
                parts: [{ text: systemPrompt }],
            };
        }
        if (tools && tools.length > 0) {
            if (request.toolChoice === 'none') {
                requestBody.toolConfig = { functionCallingConfig: { mode: 'NONE' } };
            }
            requestBody.tools = [
                {
                    functionDeclarations: tools.map((t) => ({
                        name: t.name,
                        description: t.description,
                        parameters: stripUnsupportedSchemaFields(t.inputSchema),
                    })),
                },
            ];
        }
        const thinkingConfig = buildThinkingConfig(this.model, enableThinking, thinkingBudget, effort);
        if (thinkingConfig) {
            (requestBody.generationConfig as Record<string, unknown>).thinkingConfig = thinkingConfig;
        }
        if (onStreamDelta) {
            return this.chatStreaming(requestBody, onStreamDelta, signal);
        }
        return this.chatNonStreaming(requestBody, signal);
    }
    private async chatNonStreaming(requestBody: Record<string, unknown>, signal?: AbortSignal): Promise<LLMChatResponse> {
        const url = `${this.baseURL}/v1beta/models/${this.model}:generateContent`;
        const response = await this.fetch(url, {
            method: 'POST',
            headers: {
                ...this.extraHeaders,
                'Content-Type': 'application/json',
                ...(this.authHeader === 'bearer'
                    ? { Authorization: `Bearer ${this.apiKey}` }
                    : { 'x-goog-api-key': this.apiKey }),
            },
            body: JSON.stringify(requestBody),
            signal,
        });
        if (!response.ok) {
            const errorText = await readBoundedErrorBody(response, signal);
            throw createGeminiHttpError(response, errorText, false);
        }
        const data = (await response.json()) as GeminiStreamChunk;
        return this.parseChunkResponse(data);
    }
    private async chatStreaming(requestBody: Record<string, unknown>, onStreamDelta: (delta: StreamDelta) => void, signal?: AbortSignal): Promise<LLMChatResponse> {
        const streamStartMs = performance.now();
        let firstChunkMs: number | undefined;
        const markFirstChunk = () => {
            if (firstChunkMs === undefined)
                firstChunkMs = performance.now();
        };
        const url = `${this.baseURL}/v1beta/models/${this.model}:streamGenerateContent?alt=sse`;
        const response = await this.fetch(url, {
            method: 'POST',
            headers: {
                ...this.extraHeaders,
                'Content-Type': 'application/json',
                ...(this.authHeader === 'bearer'
                    ? { Authorization: `Bearer ${this.apiKey}` }
                    : { 'x-goog-api-key': this.apiKey }),
            },
            body: JSON.stringify(requestBody),
            signal,
        });
        if (!response.ok) {
            const errorText = await readBoundedErrorBody(response, signal);
            throw createGeminiHttpError(response, errorText, true);
        }
        const reader = response.body?.getReader();
        if (!reader)
            throw new Error('No response body');
        const decoder = new TextDecoder();
        let buffer = '';
        let content = '';
        let reasoning = '';
        const toolCalls: LLMToolCall[] = [];
        let thoughtSignature = '';
        let finishReason = '';
        let hasUsage = false;
        const usageMeta: GeminiUsageMetadata = {};
        const processLine = (line: string) => {
            if (!line.startsWith('data:'))
                return;
            const data = line.slice(5).trim();
            if (!data || data === '[DONE]')
                return;
            try {
                const chunk = JSON.parse(data) as GeminiStreamChunk;
                if (!chunk.candidates && !chunk.usageMetadata)
                    return;
                if (chunk.usageMetadata) {
                    hasUsage = true;
                    if (chunk.usageMetadata.promptTokenCount !== undefined)
                        usageMeta.promptTokenCount = chunk.usageMetadata.promptTokenCount;
                    if (chunk.usageMetadata.candidatesTokenCount !== undefined)
                        usageMeta.candidatesTokenCount = chunk.usageMetadata.candidatesTokenCount;
                    if (chunk.usageMetadata.thoughtsTokenCount !== undefined)
                        usageMeta.thoughtsTokenCount = chunk.usageMetadata.thoughtsTokenCount;
                    if (chunk.usageMetadata.cachedContentTokenCount !== undefined)
                        usageMeta.cachedContentTokenCount = chunk.usageMetadata.cachedContentTokenCount;
                }
                const candidate = chunk.candidates?.[0];
                if (candidate?.finishReason) {
                    finishReason = candidate.finishReason;
                }
                if (!candidate?.content?.parts)
                    return;
                for (const part of candidate.content.parts) {
                    if (part.thoughtSignature) {
                        thoughtSignature = part.thoughtSignature;
                    }
                    if (part.thought) {
                        if (part.text) {
                            markFirstChunk();
                            reasoning += part.text;
                            onStreamDelta({ type: 'thinking', content: part.text });
                        }
                    }
                    else if (part.text) {
                        markFirstChunk();
                        content += part.text;
                        onStreamDelta({ type: 'text', content: part.text });
                    }
                    if (part.functionCall) {
                        const fc = part.functionCall;
                        const id = fc.id ?? `${LOCAL_TOOL_CALL_ID_PREFIX}${randomUUID()}`;
                        const argsJson = JSON.stringify(fc.args || {});
                        markFirstChunk();
                        onStreamDelta({
                            type: 'tool_input_start',
                            content: '',
                            toolCallId: id,
                            toolName: fc.name,
                        });
                        onStreamDelta({
                            type: 'tool_input_delta',
                            content: argsJson,
                            toolCallId: id,
                            toolName: fc.name,
                            partialJson: argsJson,
                        });
                        toolCalls.push({
                            id,
                            name: fc.name,
                            arguments: argsJson,
                        });
                    }
                }
            }
            catch {
            }
        };
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done)
                    break;
                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split('\n');
                buffer = lines.pop() || '';
                for (const line of lines) {
                    processLine(line);
                }
            }
            if (buffer.trim()) {
                processLine(buffer);
            }
        }
        finally {
            reader.releaseLock();
        }
        let stopReason: LLMChatResponse['stopReason'] = 'end_turn';
        if (toolCalls.length > 0) {
            stopReason = 'tool_use';
        }
        else if (finishReason === 'MAX_TOKENS') {
            stopReason = 'max_tokens';
        }
        const usage = hasUsage ? parseGeminiUsage(usageMeta) : undefined;
        let timings: LLMChatResponse['timings'];
        if (firstChunkMs !== undefined) {
            const endMs = performance.now();
            const ttftMs = Math.round(firstChunkMs - streamStartMs);
            const generateMs = Math.max(0, Math.round(endMs - firstChunkMs));
            const outputTokens = usage?.completionTokens;
            const outputTokensPerSec = outputTokens !== undefined && generateMs >= 100
                ? outputTokens / (generateMs / 1000)
                : undefined;
            timings = { ttftMs, generateMs, outputTokensPerSec };
        }
        return {
            content: content || null,
            toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
            reasoning: reasoning || undefined,
            reasoningSignature: thoughtSignature || undefined,
            stopReason,
            ...(usage ? { usage } : {}),
            ...(timings ? { timings } : {}),
        };
    }
    private parseChunkResponse(data: GeminiStreamChunk): LLMChatResponse {
        const candidate = data.candidates?.[0];
        if (!candidate?.content?.parts) {
            throw new Error('Gemini returned empty response (no candidates)');
        }
        let content = '';
        let reasoning = '';
        const toolCalls: LLMToolCall[] = [];
        let thoughtSignature = '';
        for (const part of candidate.content.parts) {
            if (part.thoughtSignature)
                thoughtSignature = part.thoughtSignature;
            if (part.thought) {
                if (part.text)
                    reasoning += part.text;
            }
            else if (part.text) {
                content += part.text;
            }
            if (part.functionCall) {
                const fc = part.functionCall;
                toolCalls.push({
                    id: fc.id ?? `${LOCAL_TOOL_CALL_ID_PREFIX}${randomUUID()}`,
                    name: fc.name,
                    arguments: JSON.stringify(fc.args || {}),
                });
            }
        }
        let stopReason: LLMChatResponse['stopReason'] = 'end_turn';
        if (toolCalls.length > 0)
            stopReason = 'tool_use';
        else if (candidate.finishReason === 'MAX_TOKENS')
            stopReason = 'max_tokens';
        return {
            content: content || null,
            toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
            reasoning: reasoning || undefined,
            reasoningSignature: thoughtSignature || undefined,
            stopReason,
            usage: parseGeminiUsage(data.usageMetadata),
        };
    }
    async close(): Promise<void> {
        // The dispatcher is shared or caller-owned.
    }
    getProviderName(): string {
        return 'gemini';
    }
    getModelName(): string {
        return this.model;
    }
}
