import { randomUUID } from 'node:crypto';
import type { Dispatcher } from 'undici';
import { getDefaultHttpDispatcher } from '../proxy-dispatcher.js';
import { GeminiAdapter } from '../adapters/gemini.js';
import { readBoundedErrorBody, sanitizeUpstreamErrorBody } from './openai.js';
import { resolveClientMediaLimits } from './media-limits.js';
import type { ILLMClient, LLMChatRequest, LLMChatResponse, LLMToolCall, ReasoningEffort, RequestMediaLimits, StreamDelta, ChatDefaults, } from '../types.js';
import { scopeLogger, type Logger } from '../logger.js';
const LOCAL_TOOL_CALL_ID_PREFIX = 'gemini-local:';
/**
 * Fields copied directly from JSON Schema to Gemini `v1beta` `message Schema`
 * (googleapis/googleapis `google/ai/generativelanguage/v1beta/content.proto`).
 *
 * Full 21-field allowlist covered by `sanitizeGeminiSchema`:
 * - Direct scalar/constraint/passthrough (14): format, title, description,
 *   nullable, pattern, minimum, maximum, minLength, maxLength, minItems,
 *   maxItems, minProperties, maxProperties, example
 * - Normalized / recursive (7): type, enum, required, propertyOrdering,
 *   properties, items, anyOf
 *
 * Note: proto field #22 (`default`) is intentionally stripped because Google
 * ignores it during validation and older Gemini endpoints / proxies reject it.
 */
const GEMINI_DIRECT_SCHEMA_FIELDS = [
    'format',
    'title',
    'description',
    'nullable',
    'pattern',
    'minimum',
    'maximum',
    'minLength',
    'maxLength',
    'minItems',
    'maxItems',
    'minProperties',
    'maxProperties',
    'example',
] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeSchemaUnion(candidates: unknown): Record<string, unknown>[] | undefined {
    if (!Array.isArray(candidates)) {
        return undefined;
    }
    const sanitized = candidates
        .filter(isPlainObject)
        .map((item) => sanitizeGeminiSchema(item) as Record<string, unknown>);
    return sanitized.length > 0 ? sanitized : undefined;
}

/**
 * Normalizes and filters an arbitrary JSON Schema object to the strict
 * allowlist accepted by Gemini `v1beta` `FunctionDeclaration.parameters`.
 */
export function sanitizeGeminiSchema(schema: unknown): unknown {
    if (!isPlainObject(schema)) {
        return schema;
    }

    const result: Record<string, unknown> = {};

    for (const field of GEMINI_DIRECT_SCHEMA_FIELDS) {
        if (schema[field] !== undefined) {
            // `example` is google.protobuf.Value and must be passed through verbatim.
            result[field] = schema[field];
        }
    }

    let multiTypeRemaining: string[] | undefined;
    let multiTypeHasNull = false;
    if (typeof schema.type === 'string') {
        result.type = schema.type;
    } else if (Array.isArray(schema.type)) {
        const types = schema.type.filter((t): t is string => typeof t === 'string');
        const hasNull = types.some((t) => t.toLowerCase() === 'null');
        const remaining = types.filter((t) => t.toLowerCase() !== 'null');
        if (remaining.length === 1) {
            result.type = remaining[0];
            if (hasNull) {
                result.nullable = true;
            }
        } else if (remaining.length > 1) {
            multiTypeRemaining = remaining;
            multiTypeHasNull = hasNull;
        }
    }

    const isIntegerType = typeof result.type === 'string' && result.type.toLowerCase() === 'integer';
    if (isIntegerType) {
        if (typeof schema.exclusiveMinimum === 'number' && Number.isFinite(schema.exclusiveMinimum)) {
            const minBound = Math.floor(schema.exclusiveMinimum) + 1;
            if (typeof result.minimum !== 'number' || minBound > result.minimum) {
                result.minimum = minBound;
            }
        }
        if (typeof schema.exclusiveMaximum === 'number' && Number.isFinite(schema.exclusiveMaximum)) {
            const maxBound = Math.ceil(schema.exclusiveMaximum) - 1;
            if (typeof result.maximum !== 'number' || maxBound < result.maximum) {
                result.maximum = maxBound;
            }
        }
    }

    let normalizedEnum: string[] | undefined;
    if (Array.isArray(schema.enum)) {
        const items = schema.enum
            .filter((v) => v !== null && v !== undefined)
            .map((v) => (typeof v === 'string' ? v : String(v)));
        if (items.length > 0) {
            normalizedEnum = items;
        }
    } else if ('const' in schema && schema.const !== null && schema.const !== undefined) {
        normalizedEnum = [typeof schema.const === 'string' ? schema.const : String(schema.const)];
    }

    // Gemini v1beta only permits `enum` on STRING schemas.
    if (normalizedEnum) {
        if (result.type === undefined) {
            result.type = 'string';
            result.enum = normalizedEnum;
        } else if (typeof result.type === 'string' && result.type.toLowerCase() === 'string') {
            result.enum = normalizedEnum;
        }
    }

    if (Array.isArray(schema.propertyOrdering)) {
        const ordering = schema.propertyOrdering.filter((v): v is string => typeof v === 'string');
        if (ordering.length > 0) {
            result.propertyOrdering = ordering;
        }
    }

    if (isPlainObject(schema.properties)) {
        // Keys of `properties` are user-defined parameter names (e.g. `default`,
        // `additionalProperties`, `exclusiveMinimum`) and must never be filtered.
        const sanitizedProps: Record<string, unknown> = {};
        for (const [propName, propSchema] of Object.entries(schema.properties)) {
            sanitizedProps[propName] = sanitizeGeminiSchema(propSchema);
        }
        result.properties = sanitizedProps;
    }

    if (Array.isArray(schema.required)) {
        const required = schema.required.filter((v): v is string => typeof v === 'string');
        if (required.length > 0) {
            result.required = required;
        }
    }

    if (isPlainObject(schema.items)) {
        result.items = sanitizeGeminiSchema(schema.items);
    }

    const unionBranches = sanitizeSchemaUnion(schema.anyOf) ?? sanitizeSchemaUnion(schema.oneOf);
    if (unionBranches) {
        result.anyOf = unionBranches;
    } else if (multiTypeRemaining) {
        result.anyOf = multiTypeRemaining.map((t) => (multiTypeHasNull ? { type: t, nullable: true } : { type: t }));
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
function mapEffortToThinkingLevel(effort: Exclude<ReasoningEffort, 'none' | 'disabled'>, model: string): GeminiThinkingLevel {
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
    const shouldThink = effort !== 'none' && effort !== 'disabled' && (enableThinking === true || (enableThinking !== false && effort !== undefined));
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
    maxRequestMediaBytes?: number;
    maxMediaItemBytes?: number;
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
    private readonly mediaLimits: RequestMediaLimits;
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
        this.mediaLimits = resolveClientMediaLimits('gemini', options);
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
                        parameters: sanitizeGeminiSchema(t.inputSchema),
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
    getMediaLimits(): RequestMediaLimits {
        return { ...this.mediaLimits };
    }
}
