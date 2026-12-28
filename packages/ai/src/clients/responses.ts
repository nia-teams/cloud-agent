import { STREAM_CLOSED, withStreamTransport } from '../abort.js';
import { OpenAIAdapter } from '../adapters/openai.js';
import { canonicalAudioMimeType, parseMediaUrl } from '../adapters/media.js';
import type { ResolvedMediaPart } from '../protocol/types.js';
import { RESPONSES_VIDEO_METADATA_TOOL_NAME, RESPONSES_VIDEO_READ_TOOL_NAME, isResponsesVideoToolName } from '../protocol/responses-video.js';
import { _iterSSEMessages } from 'openai/streaming';
import type { Dispatcher } from 'undici';
import { createProxyDispatcher, getDefaultHttpDispatcher } from '../proxy-dispatcher.js';
import { repairToolInputJson } from './tool-input-repair.js';
import { resolveClientMediaLimits } from './media-limits.js';
import { CitationMarkupStreamSanitizer, stripCitationMarkup, stripCitationMarkupFromToolInput } from './citation-markup.js';
import { MalformedToolArgumentsError, OpenAICompatibleHttpError, OpenAIStreamProtocolError, UpstreamStreamError, parseUpstreamErrorBodyMetadata, parseUpstreamErrorMetadata, readBoundedErrorBody, sanitizeUpstreamErrorBody, type AnthropicBase64DocumentBlock, type AnthropicBase64ImageBlock, type OpenAIFileBlock, type OpenAIImageUrlBlock, type OpenAITextBlock, type UpstreamRequestMeta, } from './openai.js';
import type { ILLMClient, LLMChatRequest, LLMChatResponse, LLMToolCall, RequestMediaLimits, ServerToolCall, ServerToolCallAction, ServerToolCallSource, StreamDelta, ChatDefaults, } from '../types.js';
import { scopeLogger, type Logger } from '../logger.js';
export type ResponsesInputContentPart = {
    type: 'input_text' | 'output_text';
    text: string;
} | {
    type: 'input_image';
    image_url: string;
    detail?: string;
} | {
    type: 'input_file';
    file_data?: string;
    file_url?: string;
    file_id?: string;
    filename?: string;
} | {
    type: 'input_audio';
    audio_url: string;
};
type ResponsesVideoPart = { type: 'input_video'; video_url: string } | { type: 'input_video_reference'; execution: 'client'; video_id: string };
export interface ResponsesMessageInput {
    type?: 'message';
    id?: string;
    role: 'system' | 'developer' | 'user' | 'assistant';
    content: string | Array<ResponsesInputContentPart | ResponsesVideoPart>;
    status?: string;
}
export interface ResponsesFunctionCallInput {
    type: 'function_call';
    id?: string;
    call_id: string;
    name: string;
    arguments: string;
    status?: 'completed';
}
export interface ResponsesFunctionCallOutput {
    type: 'function_call_output';
    call_id: string;
    output: string | ResponsesInputContentPart[];
}
export interface ResponsesReasoningItem {
    type: 'reasoning';
    id?: string;
    encrypted_content?: string;
    summary: Array<{
        type: 'summary_text';
        text: string;
    }>;
}
export type ResponsesInputItem = ResponsesMessageInput | ResponsesFunctionCallInput | ResponsesFunctionCallOutput | ResponsesReasoningItem | Record<string, unknown>;
function mediaBlock(part: ResolvedMediaPart, hasVideoRead: boolean): ResponsesInputContentPart | ResponsesVideoPart {
    if (part.type === 'video' && part.mediaId) {
        if (hasVideoRead) {
            return { type: 'input_video_reference', execution: 'client', video_id: part.mediaId };
        }
        if (!part.url) {
            throw new Error('ResponsesClient requires videoRead: true for reference video media');
        }
    }
    const source = parseMediaUrl(part.url);
    switch (part.type) {
        case 'image': return { type: 'input_image', image_url: part.url };
        case 'video': return { type: 'input_video', video_url: part.url };
        case 'audio': return {
            type: 'input_audio',
            audio_url: source.type === 'url'
                ? source.url
                : `data:${canonicalAudioMimeType(source.media_type)};base64,${source.data}`,
        };
        case 'pdf': return source.type === 'url'
            ? { type: 'input_file', file_url: source.url }
            : { type: 'input_file', filename: 'document.pdf', file_data: part.url };
    }
}
interface ResponsesMessageOutputContent {
    type: 'output_text' | 'refusal';
    text?: string;
    refusal?: string;
    annotations?: unknown[];
}
interface ResponsesMessageOutput {
    id?: string;
    type: 'message';
    role: 'assistant';
    status?: string;
    content: ResponsesMessageOutputContent[];
}
interface ResponsesFunctionCallItem {
    id?: string;
    type: 'function_call';
    call_id: string;
    name: string;
    arguments: string;
    status?: string;
}
interface ResponsesReasoningOutput {
    id?: string;
    type: 'reasoning';
    encrypted_content?: string;
    summary?: Array<{
        type: 'summary_text';
        text: string;
    }>;
}
type ResponsesOutputItem = ResponsesMessageOutput | ResponsesFunctionCallItem | ResponsesReasoningOutput | Record<string, unknown>;
interface ResponsesUsage {
    input_tokens: number;
    output_tokens: number;
    input_tokens_details?: {
        cached_tokens?: number;
        cache_write_tokens?: number;
    };
    output_tokens_details?: {
        reasoning_tokens?: number;
    };
}
function parseResponsesUsage(usage: ResponsesUsage | undefined): LLMChatResponse['usage'] {
    if (!usage)
        return undefined;
    const cacheWriteTokens = usage.input_tokens_details?.cache_write_tokens;
    return {
        promptTokens: usage.input_tokens || 0,
        completionTokens: usage.output_tokens || 0,
        cachedTokens: usage.input_tokens_details?.cached_tokens,
        ...(typeof cacheWriteTokens === 'number' && Number.isFinite(cacheWriteTokens) && cacheWriteTokens >= 0
            ? { cacheCreationTokens: cacheWriteTokens }
            : {}),
        reasoningTokens: usage.output_tokens_details?.reasoning_tokens,
    };
}
interface ResponsesResponse {
    id: string;
    status: string;
    incomplete_details?: {
        reason?: string;
    } | null;
    error?: {
        code?: string | number;
        message?: string;
        type?: string;
    } | null;
    output: ResponsesOutputItem[];
    usage?: ResponsesUsage;
}
type CompatibleContentPart = OpenAITextBlock | OpenAIImageUrlBlock | OpenAIFileBlock | AnthropicBase64ImageBlock | AnthropicBase64DocumentBlock | ResponsesInputContentPart;
interface OpenAIMessage {
    role: 'system' | 'user' | 'assistant' | 'tool';
    content: string | CompatibleContentPart[] | null;
    tool_calls?: Array<{
        id: string;
        type: 'function';
        function: {
            name: string;
            arguments: string;
        };
    }>;
    tool_call_id?: string;
    is_error?: boolean;
    resolvedMedia?: ResolvedMediaPart[];
    reasoning_content?: string;
    reasoning_details?: unknown[];
}
export interface ResponsesWebSearchConfig {
    allowedDomains?: string[];
    userLocation?: {
        type: 'approximate';
        country?: string;
        city?: string;
        region?: string;
        timezone?: string;
    };
    searchContextSize?: 'low' | 'medium' | 'high';
    includeSources?: boolean;
}
export interface ResponsesClientOptions {
    logger?: Logger;
    apiKey: string;
    model: string;
    baseURL?: string;
    providerName?: string;
    supportsThinking?: boolean;
    httpProxy?: string;
    dispatcher?: Dispatcher;
    extraHeaders?: Record<string, string>;
    promptCacheKey?: string;
    serviceTier?: string;
    webSearch?: boolean | ResponsesWebSearchConfig;
    /** Enable OpenAI Responses client-executed `video_read` tool (`{ type: 'video_read', execution: 'client' }`). */
    videoRead?: boolean;
    defaults?: ChatDefaults;
    maxRequestMediaBytes?: number;
    maxMediaItemBytes?: number;
    maxRequestAudioDurationSeconds?: number;
}
const VALID_CONFIGURATION_UPDATE_EFFORTS = Object.freeze([
    'none',
    'disabled',
    'minimal',
    'low',
    'medium',
    'high',
    'xhigh',
    'max',
]);
function extractConfigurationUpdateEffort(item: unknown): string | undefined {
    if (!item || typeof item !== 'object' || Array.isArray(item))
        return undefined;
    if ((item as {
        type?: unknown;
    }).type !== 'configuration_update')
        return undefined;
    const reasoning = (item as {
        reasoning?: unknown;
    }).reasoning;
    if (!reasoning || typeof reasoning !== 'object' || Array.isArray(reasoning))
        return undefined;
    const effort = (reasoning as {
        effort?: unknown;
    }).effort;
    if (typeof effort !== 'string')
        return undefined;
    const normalized = effort.trim().toLowerCase();
    return VALID_CONFIGURATION_UPDATE_EFFORTS.includes(normalized) ? normalized : undefined;
}
type ResponsesVideoCallType = 'video_metadata_call' | 'video_read_call';
function isVideoCallType(type: unknown): type is ResponsesVideoCallType {
    return type === 'video_metadata_call' || type === 'video_read_call';
}
function isResponsesReplayItem(item: unknown): item is Record<string, unknown> {
    if (!item || typeof item !== 'object' || Array.isArray(item))
        return false;
    const t = (item as {
        type?: unknown;
    }).type;
    if (t === 'configuration_update') {
        return extractConfigurationUpdateEffort(item) !== undefined;
    }
    return (t === 'reasoning' ||
        t === 'message' ||
        t === 'function_call' ||
        t === 'custom_tool_call' ||
        t === 'web_search_call' ||
        isVideoCallType(t));
}
function parseJsonObject(raw: string): Record<string, unknown> | null {
    try {
        const parsed: unknown = JSON.parse(raw);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
    }
    catch {
        return null;
    }
}
function videoReadArgs(item: Record<string, unknown>): Record<string, unknown> {
    return {
        video_id: typeof item.video_id === 'string' ? item.video_id : '',
        ...(typeof item.start_seconds === 'number' ? { start_seconds: item.start_seconds } : {}),
        ...(typeof item.end_seconds === 'number' ? { end_seconds: item.end_seconds } : {}),
        ...(Array.isArray(item.modalities) ? { modalities: item.modalities } : {}),
        ...(item.frames != null ? { frames: item.frames } : {}),
        ...(item.compression != null ? { compression: item.compression } : {}),
    };
}
function videoCallToToolCall(item: Record<string, unknown>): LLMToolCall | null {
    const id = typeof item.call_id === 'string' ? item.call_id : '';
    if (!id || !isVideoCallType(item.type))
        return null;
    return item.type === 'video_metadata_call'
        ? { id, name: RESPONSES_VIDEO_METADATA_TOOL_NAME, arguments: JSON.stringify({ video_id: typeof item.video_id === 'string' ? item.video_id : '' }) }
        : { id, name: RESPONSES_VIDEO_READ_TOOL_NAME, arguments: JSON.stringify(videoReadArgs(item)) };
}
function videoCallOutputItem(kind: ResponsesVideoCallType, call_id: string, msg: OpenAIMessage, text: string): ResponsesInputItem {
    if (kind === 'video_metadata_call') {
        return { type: 'video_metadata_call_output', call_id, execution: 'client', output: msg.is_error ? text : (parseJsonObject(text) ?? text) };
    }
    let output: Record<string, unknown> | string = text || {};
    if (!msg.is_error) {
        const frames: Array<{ timestamp_seconds: number; image_url: string }> = [];
        let audio: { start_seconds: number; audio_url: string } | undefined;
        for (const part of msg.resolvedMedia ?? []) {
            const source = parseMediaUrl(part.url);
            if (part.type === 'image') {
                frames.push({ timestamp_seconds: Number.isFinite(part.timestampSeconds) ? part.timestampSeconds! : 0, image_url: part.url });
            }
            else if (part.type === 'audio') {
                audio = {
                    start_seconds: Number.isFinite(part.startSeconds) ? part.startSeconds! : 0,
                    audio_url: source.type === 'url' ? source.url : `data:${canonicalAudioMimeType(source.media_type)};base64,${source.data}`,
                };
            }
        }
        if (frames.length || audio)
            output = { ...(frames.length ? { frames } : {}), ...(audio ? { audio } : {}) };
    }
    return { type: 'video_read_call_output', call_id, execution: 'client', status: 'completed', output };
}
function invalidContentPart(messageIndex: number, partIndex: number, reason: string): Error {
    return new Error(`[@nia-teams/ai] ResponsesClient cannot normalize messages[${messageIndex}].content[${partIndex}]: ${reason}`);
}
function normalizeMessageContent(role: 'system' | 'user' | 'assistant', content: string | CompatibleContentPart[] | null, messageIndex: number): string | ResponsesInputContentPart[] {
    if (content === null || content === undefined)
        return '';
    if (typeof content === 'string')
        return content;
    if (!Array.isArray(content)) {
        throw invalidContentPart(messageIndex, 0, 'content must be string or array');
    }
    const defaultTextType = role === 'assistant' ? 'output_text' : 'input_text';
    return content.map((part, partIndex): ResponsesInputContentPart => {
        if (!part || typeof part !== 'object' || !('type' in part)) {
            throw invalidContentPart(messageIndex, partIndex, 'part must be an object with a string type');
        }
        const p = part as Record<string, unknown>;
        const type = p.type;
        if (type === 'text' || type === 'input_text' || type === 'output_text') {
            if (typeof p.text !== 'string') {
                throw invalidContentPart(messageIndex, partIndex, 'text part requires a string text field');
            }
            return {
                type: type === 'output_text' || role === 'assistant' ? 'output_text' : defaultTextType,
                text: p.text,
            };
        }
        if (type === 'input_image') {
            if (typeof p.image_url !== 'string') {
                throw invalidContentPart(messageIndex, partIndex, 'input_image part requires a string image_url');
            }
            return {
                type: 'input_image',
                image_url: p.image_url,
                ...(typeof p.detail === 'string' ? { detail: p.detail } : {}),
            };
        }
        if (type === 'image_url') {
            const img = p.image_url as Record<string, unknown> | undefined;
            if (!img || typeof img.url !== 'string') {
                throw invalidContentPart(messageIndex, partIndex, 'image_url part requires image_url.url');
            }
            return {
                type: 'input_image',
                image_url: img.url,
                ...(typeof img.detail === 'string' ? { detail: img.detail } : {}),
            };
        }
        if (type === 'input_file') {
            const fileData = typeof p.file_data === 'string' ? p.file_data : undefined;
            const fileUrl = typeof p.file_url === 'string' ? p.file_url : undefined;
            const fileId = typeof p.file_id === 'string' ? p.file_id : undefined;
            if (!fileData && !fileUrl && !fileId) {
                throw invalidContentPart(messageIndex, partIndex, 'input_file part requires file_data, file_url, or file_id');
            }
            return {
                type: 'input_file',
                ...(fileData ? { file_data: fileData } : {}),
                ...(fileUrl ? { file_url: fileUrl } : {}),
                ...(fileId ? { file_id: fileId } : {}),
                ...(typeof p.filename === 'string' ? { filename: p.filename } : {}),
            };
        }
        if (type === 'file') {
            const file = p.file as Record<string, unknown> | undefined;
            if (!file || typeof file.file_data !== 'string') {
                throw invalidContentPart(messageIndex, partIndex, 'file part requires file.file_data');
            }
            return {
                type: 'input_file',
                file_data: file.file_data,
                ...(typeof file.filename === 'string' ? { filename: file.filename } : {}),
            };
        }
        if (type === 'image' || type === 'document') {
            const source = p.source as Record<string, unknown> | undefined;
            if (!source ||
                source.type !== 'base64' ||
                typeof source.media_type !== 'string' ||
                typeof source.data !== 'string') {
                throw invalidContentPart(messageIndex, partIndex, `${String(type)} part requires source:{type:'base64',media_type,data}`);
            }
            const dataUrl = `data:${source.media_type};base64,${source.data}`;
            if (type === 'image') {
                return { type: 'input_image', image_url: dataUrl };
            }
            return {
                type: 'input_file',
                file_data: dataUrl,
                filename: typeof p.filename === 'string' ? p.filename : 'document.pdf',
            };
        }
        throw invalidContentPart(messageIndex, partIndex, `unsupported part type ${JSON.stringify(type)}`);
    });
}
export class ResponsesClient implements ILLMClient {
    private apiKey: string;
    private model: string;
    private baseURL: string;
    private providerName: string;
    private supportsThinking: boolean;
    private proxyAgent?: Dispatcher;
    private readonly ownedProxyAgent?: Dispatcher;
    private extraHeaders: Record<string, string>;
    private defaults: ChatDefaults;
    private readonly promptCacheKey?: string;
    private readonly serviceTier?: string;
    private readonly webSearch?: boolean | ResponsesWebSearchConfig;
    private readonly videoRead: boolean;
    private readonly mediaLimits: RequestMediaLimits;
    private readonly log: Logger;
    constructor(options: ResponsesClientOptions) {
        this.log = scopeLogger(options.logger, 'responses');
        this.apiKey = options.apiKey;
        this.promptCacheKey = options.promptCacheKey?.trim() || undefined;
        this.serviceTier = options.serviceTier?.trim() || undefined;
        this.webSearch = options.webSearch;
        this.videoRead = Boolean(options.videoRead);
        this.model = options.model;
        this.baseURL = (options.baseURL || 'https://api.openai.com/v1').replace(/\/+$/, '');
        this.providerName = options.providerName || 'responses';
        this.supportsThinking = options.supportsThinking ?? true;
        this.ownedProxyAgent = options.dispatcher ? undefined : createProxyDispatcher(options.httpProxy);
        this.proxyAgent = options.dispatcher ?? this.ownedProxyAgent ?? getDefaultHttpDispatcher();
        this.extraHeaders = options.extraHeaders ?? {};
        this.defaults = options.defaults ?? {};
        this.mediaLimits = resolveClientMediaLimits('responses', options);
    }
    getProviderName(): string {
        return this.providerName;
    }
    getModelName(): string {
        return this.model;
    }
    getMediaLimits(): RequestMediaLimits {
        return { ...this.mediaLimits };
    }
    async close(): Promise<void> {
        await this.ownedProxyAgent?.close();
    }
    private static extractUpstreamRequestId(response: Response): string | null {
        return (response.headers.get('x-oneapi-request-id') ||
            response.headers.get('x-request-id') ||
            response.headers.get('x-trace-id') ||
            null);
    }
    private static createHttpError(response: Response, responseBody: string, messagePrefix: string): OpenAICompatibleHttpError {
        const safeResponseBody = sanitizeUpstreamErrorBody(responseBody);
        const metadata = parseUpstreamErrorBodyMetadata(responseBody);
        return new OpenAICompatibleHttpError({
            message: `${messagePrefix}${safeResponseBody}`,
            status: response.status,
            responseBody: safeResponseBody,
            retryAfter: response.headers.get('retry-after'),
            upstreamRequestId: ResponsesClient.extractUpstreamRequestId(response),
            ...metadata,
        });
    }
    private async postResponses(body: Record<string, unknown>, signal: AbortSignal | undefined, streaming: boolean): Promise<Response> {
        signal?.throwIfAborted();
        const url = `${this.baseURL}/responses`;
        const headers = new Headers({
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.apiKey}`,
        });
        for (const [key, value] of Object.entries(this.extraHeaders)) {
            headers.set(key, value);
        }
        const requestInit: RequestInit = {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            signal,
        };
        if (this.proxyAgent) {
            (requestInit as Record<string, unknown>).dispatcher = this.proxyAgent;
        }
        const response = await fetch(url, requestInit);
        signal?.throwIfAborted();
        if (!response.ok) {
            const errorBody = await readBoundedErrorBody(response, signal);
            throw ResponsesClient.createHttpError(response, errorBody, streaming
                ? `Responses streaming API error: ${response.status} `
                : `Responses API error: ${response.status} ${response.statusText}. `);
        }
        return response;
    }
    private buildWebSearchTool(): Record<string, unknown> | undefined {
        if (!this.webSearch)
            return undefined;
        if (this.webSearch === true) {
            return { type: 'web_search' as const };
        }
        const { allowedDomains, userLocation, searchContextSize } = this.webSearch;
        return {
            type: 'web_search' as const,
            ...(allowedDomains?.length ? { filters: { allowed_domains: allowedDomains } } : {}),
            ...(userLocation ? { user_location: userLocation } : {}),
            ...(searchContextSize ? { search_context_size: searchContextSize } : {}),
        };
    }
    async chat(request: LLMChatRequest): Promise<LLMChatResponse> {
        const providerMessages = new OpenAIAdapter('responses').fromStorage(request.messages, '', this.model);
        const { tools, systemPrompt, onStreamDelta, signal } = request;
        const enableThinking = request.enableThinking ?? this.defaults.enableThinking;
        const maxTokens = request.maxTokens ?? this.defaults.maxOutputTokens;
        const effort = request.effort ?? this.defaults.effort;
        const input = this.convertMessages(providerMessages as OpenAIMessage[]);
        if (systemPrompt) {
            input.unshift({
                type: 'message',
                role: 'developer',
                content: [{ type: 'input_text', text: systemPrompt }],
            });
        }
        const functionTools = tools
            ?.filter((t) => !isResponsesVideoToolName(t.name))
            .map((t) => ({
                type: 'function' as const,
                name: t.name,
                description: t.description,
                parameters: t.inputSchema as Record<string, unknown>,
                strict: false,
            })) ?? [];
        const webSearchTool = this.buildWebSearchTool();
        const videoReadTool = this.videoRead
            ? { type: 'video_read' as const, execution: 'client' as const }
            : undefined;
        const responsesTools: Record<string, unknown>[] = [
            ...functionTools,
            ...(webSearchTool ? [webSearchTool] : []),
            ...(videoReadTool ? [videoReadTool] : []),
        ];
        const thinkingEnabled = enableThinking !== false && this.supportsThinking && effort !== 'none' && effort !== 'disabled';
        const reasoning = thinkingEnabled
            ? {
                effort: (effort ?? 'medium') as Exclude<typeof effort, 'none' | 'disabled' | undefined>,
            }
            : effort === 'none' || effort === 'disabled'
                ? { effort }
                : undefined;
        const include: string[] = ['reasoning.encrypted_content'];
        if (this.webSearch && typeof this.webSearch === 'object' && this.webSearch.includeSources) {
            include.push('web_search_call.action.sources');
        }
        const body: Record<string, unknown> = {
            model: this.model,
            input,
            max_output_tokens: maxTokens || 16384,
            store: false,
            include,
        };
        if (this.promptCacheKey)
            body.prompt_cache_key = this.promptCacheKey;
        if (this.serviceTier)
            body.service_tier = this.serviceTier;
        if (reasoning)
            body.reasoning = reasoning;
        if (responsesTools.length > 0) {
            body.tools = responsesTools;
            body.tool_choice = request.toolChoice === 'none' ? 'none' : 'auto';
        }
        if (onStreamDelta) {
            return withStreamTransport(signal, transport => this.chatStreaming(body, onStreamDelta, transport, signal));
        }
        return this.chatNonStreaming(body, signal);
    }
    private async chatNonStreaming(body: Record<string, unknown>, signal?: AbortSignal): Promise<LLMChatResponse> {
        const response = await this.postResponses(body, signal, false);
        const upstreamRequestId = ResponsesClient.extractUpstreamRequestId(response);
        const data = (await response.json()) as ResponsesResponse;
        signal?.throwIfAborted();
        return this.parseResponse(data, {
            upstreamRequestId,
            upstreamCompletionId: data.id || null,
        });
    }
    private async chatStreaming(body: Record<string, unknown>, onStreamDelta: (delta: StreamDelta) => void, transport: AbortController, signal?: AbortSignal): Promise<LLMChatResponse> {
        const response = await this.postResponses({ ...body, stream: true }, transport.signal, true);
        const upstreamRequestId = ResponsesClient.extractUpstreamRequestId(response);
        const sseController = new AbortController();
        const events = _iterSSEMessages(response as never, sseController);
        let responseId = '';
        let content = '';
        let refusalText = '';
        let reasoning = '';
        let usage: ResponsesUsage | undefined;
        let terminalStatus: string | undefined;
        let incompleteReason: string | undefined;
        let sawTerminalEvent = false;
        const functionCallsByIndex = new Map<number, {
            id?: string;
            call_id: string;
            name: string;
            arguments: string;
            started?: boolean;
        }>();
        const doneItemsByIndex = new Map<number, ResponsesOutputItem>();
        const unindexedDoneItems: ResponsesOutputItem[] = [];
        let completedOutputItems: ResponsesOutputItem[] | undefined;
        let lastFcOutputIndex = -1;
        const textSanitizer = new CitationMarkupStreamSanitizer();
        const reasoningSanitizer = new CitationMarkupStreamSanitizer();
        const toolArgSanitizer = new CitationMarkupStreamSanitizer({ json: true });
        const emitText = (chunk: string) => {
            if (!chunk)
                return;
            content += chunk;
            onStreamDelta({ type: 'text', content: chunk });
        };
        const emitReasoning = (chunk: string) => {
            if (!chunk)
                return;
            reasoning += chunk;
            onStreamDelta({ type: 'thinking', content: chunk });
        };
        const emitToolArgDelta = (outputIndex: number, chunk: string) => {
            const call = functionCallsByIndex.get(outputIndex);
            if (!call)
                return;
            if (call.call_id && call.name && !call.started) {
                call.started = true;
                onStreamDelta({
                    type: 'tool_input_start',
                    content: '',
                    toolCallId: call.call_id,
                    toolName: call.name,
                });
            }
            if (!chunk)
                return;
            call.arguments += chunk;
            if (call.call_id) {
                onStreamDelta({
                    type: 'tool_input_delta',
                    content: chunk,
                    toolCallId: call.call_id,
                    toolName: call.name,
                    partialJson: chunk,
                });
            }
        };
        const reasoningKey = (ev: Record<string, any>, evType: string) => {
            const outputIndex = typeof ev.output_index === 'number' ? ev.output_index : 0;
            const partIndex = typeof ev.summary_index === 'number'
                ? ev.summary_index
                : typeof ev.content_index === 'number' ? ev.content_index : 0;
            return `${outputIndex}:${evType.includes('summary') ? 's' : 'r'}:${partIndex}`;
        };
        const protocolError = (message: string) => new OpenAIStreamProtocolError(message, {
            upstreamRequestId,
            upstreamCompletionId: responseId || null,
        });
        const stopSource = () => {
            sseController.abort(STREAM_CLOSED);
            transport.abort(STREAM_CLOSED);
            void events.return(undefined).catch(() => { });
            void response.body?.cancel().catch(() => { });
        };
        try {
            while (true) {
                signal?.throwIfAborted();
                const next = await events.next();
                signal?.throwIfAborted();
                if (next.done)
                    break;
                const rawData = next.value.data?.trim();
                if (!rawData || rawData === '[DONE]')
                    continue;
                let event: Record<string, any>;
                try {
                    event = JSON.parse(rawData);
                }
                catch {
                    throw protocolError('Invalid JSON in upstream Responses SSE event');
                }
                if (!event || typeof event !== 'object' || Array.isArray(event)) {
                    throw protocolError('Invalid upstream Responses SSE event shape');
                }
                const type = (typeof event.type === 'string' && event.type) || next.value.event || '';
                if (typeof event.response?.id === 'string' && event.response.id) {
                    responseId = event.response.id;
                }
                if (type === 'error' ||
                    type === 'response.failed' ||
                    type === 'response.error' ||
                    (event.error && typeof event.error === 'object') ||
                    (event.response?.error && typeof event.response.error === 'object')) {
                    const errObj = (event.response?.error && typeof event.response.error === 'object'
                        ? event.response.error
                        : undefined) ??
                        (event.error && typeof event.error === 'object' ? event.error : undefined) ??
                        event;
                    const code = errObj.code ?? 'unknown';
                    const message = typeof errObj.message === 'string'
                        ? errObj.message
                        : 'Upstream stream error';
                    throw new UpstreamStreamError(`Upstream LLM error in stream (code=${code}): ${sanitizeUpstreamErrorBody(message)}`, {
                        ...parseUpstreamErrorMetadata(errObj),
                        upstreamRequestId,
                        upstreamCompletionId: responseId || null,
                    });
                }
                switch (type) {
                    case 'response.output_text.delta': {
                        const delta = event.delta as string;
                        if (delta) {
                            const key = `${typeof event.output_index === 'number' ? event.output_index : 0}:${typeof event.content_index === 'number' ? event.content_index : 0}`;
                            emitText(textSanitizer.push(key, delta));
                        }
                        break;
                    }
                    case 'response.output_text.done': {
                        const key = `${typeof event.output_index === 'number' ? event.output_index : 0}:${typeof event.content_index === 'number' ? event.content_index : 0}`;
                        emitText(textSanitizer.flush(key));
                        break;
                    }
                    case 'response.refusal.delta': {
                        const delta = event.delta as string;
                        if (delta) {
                            refusalText += delta;
                        }
                        break;
                    }
                    case 'response.reasoning_summary_text.delta':
                    case 'response.reasoning_text.delta': {
                        const delta = event.delta as string;
                        if (delta) {
                            emitReasoning(reasoningSanitizer.push(reasoningKey(event, type), delta));
                        }
                        break;
                    }
                    case 'response.reasoning_summary_text.done':
                    case 'response.reasoning_text.done': {
                        emitReasoning(reasoningSanitizer.flush(reasoningKey(event, type)));
                        break;
                    }
                    case 'response.output_item.added': {
                        const item = event.item as Record<string, any> | undefined;
                        const outputIndex = typeof event.output_index === 'number'
                            ? event.output_index
                            : functionCallsByIndex.size;
                        if (item?.type === 'function_call') {
                            lastFcOutputIndex = outputIndex;
                            const callId = typeof item.call_id === 'string' ? item.call_id : '';
                            const name = typeof item.name === 'string' ? item.name : '';
                            const fcState = {
                                id: typeof item.id === 'string' ? item.id : undefined,
                                call_id: callId,
                                name,
                                arguments: typeof item.arguments === 'string' ? item.arguments : '',
                                started: false,
                            };
                            if (callId && name) {
                                fcState.started = true;
                                onStreamDelta({
                                    type: 'tool_input_start',
                                    content: '',
                                    toolCallId: callId,
                                    toolName: name,
                                });
                            }
                            functionCallsByIndex.set(outputIndex, fcState);
                        }
                        break;
                    }
                    case 'response.function_call_arguments.delta': {
                        const delta = event.delta as string;
                        const outputIndex = typeof event.output_index === 'number' ? event.output_index : lastFcOutputIndex;
                        if (delta && functionCallsByIndex.has(outputIndex)) {
                            emitToolArgDelta(outputIndex, toolArgSanitizer.push(String(outputIndex), delta));
                        }
                        break;
                    }
                    case 'response.function_call_arguments.done': {
                        const outputIndex = typeof event.output_index === 'number' ? event.output_index : lastFcOutputIndex;
                        if (outputIndex >= 0) {
                            emitToolArgDelta(outputIndex, toolArgSanitizer.flush(String(outputIndex)));
                        }
                        break;
                    }
                    case 'response.output_item.done': {
                        const item = event.item as Record<string, any> | undefined;
                        const outputIndex = typeof event.output_index === 'number' ? event.output_index : undefined;
                        if (item && typeof item === 'object') {
                            if (outputIndex !== undefined) {
                                doneItemsByIndex.set(outputIndex, item as ResponsesOutputItem);
                            }
                            else {
                                unindexedDoneItems.push(item as ResponsesOutputItem);
                            }
                            if (item.type === 'message') {
                                for (const tail of textSanitizer.flushPrefix(outputIndex === undefined ? '' : `${outputIndex}:`)) {
                                    emitText(tail);
                                }
                            }
                            else if (item.type === 'reasoning') {
                                for (const tail of reasoningSanitizer.flushPrefix(outputIndex === undefined ? '' : `${outputIndex}:`)) {
                                    emitReasoning(tail);
                                }
                            }
                            else if (item.type === 'function_call') {
                                const callId = typeof item.call_id === 'string' ? item.call_id : '';
                                let targetIndex = outputIndex;
                                let target = outputIndex !== undefined ? functionCallsByIndex.get(outputIndex) : undefined;
                                if (!target && callId) {
                                    for (const [idx, fc] of functionCallsByIndex.entries()) {
                                        if (fc.call_id === callId) {
                                            target = fc;
                                            targetIndex = idx;
                                            break;
                                        }
                                    }
                                }
                                if (targetIndex !== undefined) {
                                    emitToolArgDelta(targetIndex, toolArgSanitizer.flush(String(targetIndex)));
                                }
                                if (target) {
                                    if (typeof item.id === 'string' && item.id)
                                        target.id = item.id;
                                    if (callId)
                                        target.call_id = callId;
                                    if (typeof item.name === 'string' && item.name)
                                        target.name = item.name;
                                    if (typeof item.arguments === 'string' && item.arguments) {
                                        target.arguments = item.arguments;
                                    }
                                }
                                else if (callId && typeof item.name === 'string') {
                                    const idx = outputIndex ?? functionCallsByIndex.size;
                                    functionCallsByIndex.set(idx, {
                                        id: typeof item.id === 'string' ? item.id : undefined,
                                        call_id: callId,
                                        name: item.name,
                                        arguments: typeof item.arguments === 'string' ? item.arguments : '',
                                        started: true,
                                    });
                                }
                            }
                        }
                        break;
                    }
                    case 'response.completed':
                    case 'response.incomplete':
                    case 'response.done': {
                        sawTerminalEvent = true;
                        const resp = event.response as ResponsesResponse | undefined;
                        if (resp?.id)
                            responseId = resp.id;
                        if (resp?.usage)
                            usage = resp.usage;
                        if (resp?.status)
                            terminalStatus = resp.status;
                        else if (type === 'response.incomplete')
                            terminalStatus = 'incomplete';
                        else
                            terminalStatus = 'completed';
                        if (resp?.incomplete_details?.reason) {
                            incompleteReason = resp.incomplete_details.reason;
                        }
                        if (Array.isArray(resp?.output) && resp.output.length > 0) {
                            completedOutputItems = resp.output;
                        }
                        break;
                    }
                }
            }
        }
        finally {
            stopSource();
        }
        if (!sawTerminalEvent) {
            throw protocolError('Upstream Responses stream interrupted before terminal event');
        }
        for (const tail of textSanitizer.flushAll().values()) emitText(tail);
        for (const tail of reasoningSanitizer.flushAll().values()) emitReasoning(tail);
        for (const [id, tail] of toolArgSanitizer.flushAll()) emitToolArgDelta(Number(id), tail);
        if (refusalText)
            refusalText = stripCitationMarkup(refusalText);
        const orderedOutputItems: ResponsesOutputItem[] = completedOutputItems && completedOutputItems.length > 0
            ? completedOutputItems
            : [
                ...[...doneItemsByIndex.entries()]
                    .sort((a, b) => a[0] - b[0])
                    .map(([, item]) => item),
                ...unindexedDoneItems,
            ];
        if (!reasoning && orderedOutputItems.length > 0) {
            const summaries: string[] = [];
            for (const item of orderedOutputItems) {
                if (item && typeof item === 'object' && (item as {
                    type?: unknown;
                }).type === 'reasoning') {
                    const r = item as ResponsesReasoningOutput;
                    if (Array.isArray(r.summary)) {
                        for (const s of r.summary) {
                            if (s?.type === 'summary_text' && typeof s.text === 'string' && s.text) {
                                const cleaned = stripCitationMarkup(s.text);
                                if (cleaned)
                                    summaries.push(cleaned);
                            }
                        }
                    }
                }
            }
            if (summaries.length > 0)
                reasoning = summaries.join('');
        }
        if (!content && !refusalText && orderedOutputItems.length > 0) {
            const texts: string[] = [];
            const refusals: string[] = [];
            for (const item of orderedOutputItems) {
                if (item && typeof item === 'object' && (item as {
                    type?: unknown;
                }).type === 'message') {
                    const msg = item as ResponsesMessageOutput;
                    if (Array.isArray(msg.content)) {
                        for (const part of msg.content) {
                            if (part?.type === 'output_text' && typeof part.text === 'string') {
                                texts.push(stripCitationMarkup(part.text));
                            }
                            else if (part?.type === 'refusal' && typeof part.refusal === 'string') {
                                refusals.push(stripCitationMarkup(part.refusal));
                            }
                        }
                    }
                }
            }
            if (texts.length > 0)
                content = texts.join('');
            if (refusals.length > 0)
                refusalText = refusals.join('');
        }
        const upstreamMeta: UpstreamRequestMeta = {
            upstreamRequestId,
            upstreamCompletionId: responseId || null,
        };
        const sortedFcEntries = [...functionCallsByIndex.entries()].sort((a, b) => a[0] - b[0]);
        const fcByCallId = new Map(sortedFcEntries.filter(([, fc]) => fc.call_id).map(([, fc]) => [fc.call_id, fc]));
        const toolCalls: LLMToolCall[] = [];
        const seenCallIds = new Set<string>();
        const normalizedArgsByCallId = new Map<string, string>();
        let firstMalformed: { id: string; name: string; raw: string } | undefined;
        const pushFunctionCall = (callId: string, name: string, rawInputArgs: string) => {
            if (!callId || !name || seenCallIds.has(callId))
                return;
            seenCallIds.add(callId);
            const rawArgs = stripCitationMarkupFromToolInput(rawInputArgs || '{}');
            const validated = ResponsesClient.validateOrRepairToolArguments(callId, name, rawArgs);
            if (validated.malformedError && !firstMalformed)
                firstMalformed = { id: callId, name, raw: rawArgs };
            normalizedArgsByCallId.set(callId, validated.arguments);
            toolCalls.push({ id: callId, name, arguments: validated.arguments, ...(validated.malformedError ? { malformedError: validated.malformedError } : {}) });
        };
        for (const item of orderedOutputItems) {
            if (!item || typeof item !== 'object' || Array.isArray(item))
                continue;
            const rec = item as Record<string, unknown>;
            if (rec.type === 'function_call') {
                const callId = typeof rec.call_id === 'string' ? rec.call_id : '';
                const streamed = callId ? fcByCallId.get(callId) : undefined;
                pushFunctionCall(callId, (typeof rec.name === 'string' && rec.name) || streamed?.name || '', (typeof rec.arguments === 'string' && rec.arguments) || streamed?.arguments || '');
            }
            else if (isVideoCallType(rec.type)) {
                const vc = videoCallToToolCall(rec);
                if (vc && !seenCallIds.has(vc.id)) {
                    seenCallIds.add(vc.id);
                    toolCalls.push(vc);
                }
            }
        }
        for (const [, fc] of sortedFcEntries)
            pushFunctionCall(fc.call_id, fc.name, fc.arguments);
        if (toolCalls.length > 0) {
            this.log.info({
                model: this.model,
                toolCalls: toolCalls.map((tc) => ({
                    id: tc.id,
                    name: tc.name,
                    argsLength: tc.arguments.length,
                    argsPreview: tc.arguments.substring(0, 200),
                })),
            }, '🔧 Responses streaming tool calls parsed');
        }
        const sanitizedOutputItems = orderedOutputItems.map((item) => {
            if (item &&
                typeof item === 'object' &&
                (item as {
                    type?: unknown;
                }).type === 'function_call' &&
                typeof (item as {
                    call_id?: unknown;
                }).call_id === 'string') {
                const callId = (item as {
                    call_id: string;
                }).call_id;
                const normalizedArgs = normalizedArgsByCallId.get(callId);
                if (normalizedArgs !== undefined) {
                    return { ...item, arguments: normalizedArgs } as ResponsesOutputItem;
                }
            }
            return item;
        });
        const reasoningDetails = ResponsesClient.extractReplayableOutputItems(sanitizedOutputItems);
        const serverToolCalls = ResponsesClient.extractServerToolCalls(orderedOutputItems);
        const hasToolCalls = toolCalls.length > 0;
        const isContentFilterIncomplete = terminalStatus === 'incomplete' && incompleteReason === 'content_filter';
        const isRefusal = !content && !hasToolCalls && (refusalText.length > 0 || isContentFilterIncomplete);
        const isMaxTokens = !hasToolCalls &&
            !isRefusal &&
            terminalStatus === 'incomplete';
        const assembledResponse: LLMChatResponse = {
            content: content || (isRefusal ? refusalText || 'Response blocked by content filter.' : null),
            toolCalls: hasToolCalls ? toolCalls : undefined,
            ...(serverToolCalls ? { serverToolCalls } : {}),
            reasoning: reasoning || undefined,
            ...(reasoningDetails ? { reasoningDetails } : {}),
            stopReason: hasToolCalls
                ? 'tool_use'
                : isRefusal
                    ? 'refusal'
                    : isMaxTokens
                        ? 'max_tokens'
                        : 'end_turn',
            usage: parseResponsesUsage(usage),
            upstreamRequestId: upstreamMeta.upstreamRequestId,
            upstreamCompletionId: upstreamMeta.upstreamCompletionId,
        };
        if (firstMalformed) {
            throw new MalformedToolArgumentsError(firstMalformed.id, firstMalformed.name, firstMalformed.raw, upstreamMeta, assembledResponse);
        }
        return assembledResponse;
    }
    private static validateOrRepairToolArguments(callId: string, name: string, rawArgs: string): {
        arguments: string;
        malformedError?: string;
    } {
        try {
            const parsed = JSON.parse(rawArgs);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                return { arguments: rawArgs };
            }
        }
        catch {
        }
        if (rawArgs.trim() !== '') {
            const repaired = repairToolInputJson(rawArgs, { allowAutoclose: false });
            if (repaired) {
                return { arguments: repaired.repairedJson };
            }
        }
        const preview = rawArgs.length > 200 ? rawArgs.slice(0, 200) + '...' : rawArgs;
        return {
            arguments: '{}',
            malformedError: `tool_call.arguments not valid JSON for tool=${name} id=${callId} ` +
                `(length=${rawArgs.length}): ${JSON.stringify(preview)}`,
        };
    }
    private static extractServerToolCalls(output: readonly ResponsesOutputItem[]): ServerToolCall[] | undefined {
        const calls: ServerToolCall[] = [];
        for (const item of output) {
            if (!item || typeof item !== 'object' || (item as Record<string, unknown>).type !== 'web_search_call')
                continue;
            const rec = item as Record<string, unknown>;
            const raw = rec.action && typeof rec.action === 'object' && !Array.isArray(rec.action)
                ? (rec.action as Record<string, unknown>) : undefined;
            const sources: ServerToolCallSource[] = Array.isArray(raw?.sources)
                ? raw.sources.flatMap((src) => {
                    const s = src && typeof src === 'object' && !Array.isArray(src) ? (src as Record<string, unknown>) : undefined;
                    return typeof s?.url === 'string' && s.url.trim()
                        ? [{ url: s.url, ...(typeof s.title === 'string' && s.title ? { title: s.title } : {}) }]
                        : [];
                }) : [];
            const action: ServerToolCallAction | undefined = typeof raw?.type === 'string' && raw.type ? {
                type: raw.type,
                ...(typeof raw.query === 'string' ? { query: raw.query } : {}),
                ...(typeof raw.url === 'string' ? { url: raw.url } : {}),
                ...(typeof raw.pattern === 'string' ? { pattern: raw.pattern } : {}),
                ...(sources.length > 0 ? { sources } : {}),
            } : undefined;
            calls.push({
                id: typeof rec.id === 'string' ? rec.id : '',
                type: 'web_search',
                ...(typeof rec.status === 'string' && rec.status ? { status: rec.status } : {}),
                ...(action ? { action } : {}),
            });
        }
        return calls.length > 0 ? calls : undefined;
    }
    private static extractReplayableOutputItems(output: readonly ResponsesOutputItem[]): unknown[] | undefined {
        if (!Array.isArray(output) || output.length === 0)
            return undefined;
        const needsRawReplay = output.some((item) => {
            const t = item && typeof item === 'object' ? (item as { type?: unknown }).type : undefined;
            return t === 'reasoning' || t === 'web_search_call' || isVideoCallType(t);
        });
        if (!needsRawReplay)
            return undefined;
        return output.filter(isResponsesReplayItem);
    }
    private convertMessages(messages: OpenAIMessage[]): ResponsesInputItem[] {
        const result: ResponsesInputItem[] = [];
        const pendingVideos: ResponsesMessageInput[] = [];
        const videoCallKindByCallId = new Map<string, ResponsesVideoCallType>();
        const skippedVideoCallIds = new Set<string>();
        const flushVideos = () => { result.push(...pendingVideos.splice(0)); };
        const pushToolCallFallback = (tc: NonNullable<OpenAIMessage['tool_calls']>[number]) => {
            if (isResponsesVideoToolName(tc.function.name)) {
                if (!this.videoRead) {
                    skippedVideoCallIds.add(tc.id);
                    return;
                }
                const kind: ResponsesVideoCallType = tc.function.name === RESPONSES_VIDEO_METADATA_TOOL_NAME ? 'video_metadata_call' : 'video_read_call';
                const args = parseJsonObject(tc.function.arguments || '{}') ?? {};
                videoCallKindByCallId.set(tc.id, kind);
                result.push(kind === 'video_metadata_call'
                    ? { type: kind, call_id: tc.id, execution: 'client', video_id: typeof args.video_id === 'string' ? args.video_id : '', status: 'completed' }
                    : { type: kind, call_id: tc.id, execution: 'client', ...videoReadArgs(args), status: 'completed' });
                return;
            }
            result.push({
                type: 'function_call',
                call_id: tc.id,
                name: tc.function.name,
                arguments: tc.function.arguments?.trim() ? tc.function.arguments : '{}',
                status: 'completed',
            });
        };
        for (let i = 0; i < messages.length; i++) {
            const msg = messages[i];
            if (msg.role !== 'tool')
                flushVideos();
            if (msg.role === 'system') {
                result.push({
                    type: 'message',
                    role: 'system',
                    content: normalizeMessageContent('system', msg.content, i),
                });
            }
            else if (msg.role === 'user') {
                // Interleaved result events are user items, so every supported modality can stay inline.
                const content = normalizeMessageContent('user', msg.content, i);
                result.push({
                    type: 'message',
                    role: 'user',
                    content: msg.resolvedMedia?.length ? [
                        ...(typeof content === 'string' ? (content ? [{ type: 'input_text' as const, text: content }] : []) : content),
                        ...msg.resolvedMedia.map((part) => mediaBlock(part, this.videoRead)),
                    ] : content,
                });
            }
            else if (msg.role === 'assistant') {
                const replayItems = Array.isArray(msg.reasoning_details) &&
                    msg.reasoning_details.length > 0 &&
                    msg.reasoning_details.every(isResponsesReplayItem)
                    ? (msg.reasoning_details as Record<string, unknown>[])
                    : null;
                if (replayItems) {
                    const hasStoredReasoning = replayItems.some((item) => item.type === 'reasoning');
                    const hasStoredMessage = replayItems.some((item) => item.type === 'message');
                    const hasStoredToolCall = replayItems.some((item) =>
                        item.type === 'function_call' || item.type === 'custom_tool_call' || isVideoCallType(item.type));
                    if (!this.videoRead && replayItems.some((item) => isVideoCallType(item.type))) {
                        for (const item of replayItems) {
                            if (isVideoCallType(item.type) && typeof item.call_id === 'string' && item.call_id)
                                skippedVideoCallIds.add(item.call_id);
                        }
                        const hasRemaining = Boolean((!hasStoredMessage && msg.content) ||
                            (!hasStoredToolCall && msg.tool_calls?.some((tc) => !isResponsesVideoToolName(tc.function.name))) ||
                            replayItems.some((item) => item.type !== 'reasoning' && !isVideoCallType(item.type)));
                        if (!hasRemaining) {
                            for (const tc of msg.tool_calls ?? []) {
                                if (isResponsesVideoToolName(tc.function.name))
                                    skippedVideoCallIds.add(tc.id);
                            }
                            continue;
                        }
                    }
                    if (!hasStoredReasoning && msg.reasoning_content) {
                        result.push({
                            type: 'reasoning',
                            summary: [{ type: 'summary_text', text: msg.reasoning_content }],
                        });
                    }
                    if (!hasStoredMessage && msg.content) {
                        result.push({
                            type: 'message',
                            role: 'assistant',
                            content: normalizeMessageContent('assistant', msg.content, i),
                        });
                    }
                    if (!hasStoredToolCall && msg.tool_calls) {
                        for (const tc of msg.tool_calls) {
                            pushToolCallFallback(tc);
                        }
                    }
                    for (const rawItem of replayItems) {
                        const itemType = rawItem.type;
                        if (itemType === 'reasoning') {
                            const summary = Array.isArray(rawItem.summary)
                                ? rawItem.summary
                                : [];
                            const replayedReasoning: ResponsesReasoningItem = {
                                type: 'reasoning',
                                ...(typeof rawItem.id === 'string' && rawItem.id ? { id: rawItem.id } : {}),
                                ...(typeof rawItem.encrypted_content === 'string' && rawItem.encrypted_content
                                    ? { encrypted_content: rawItem.encrypted_content }
                                    : {}),
                                summary: summary as Array<{
                                    type: 'summary_text';
                                    text: string;
                                }>,
                            };
                            result.push(replayedReasoning);
                        }
                        else if (itemType === 'message') {
                            result.push({
                                type: 'message',
                                ...(typeof rawItem.id === 'string' && rawItem.id ? { id: rawItem.id } : {}),
                                role: 'assistant',
                                content: Array.isArray(rawItem.content)
                                    ? (rawItem.content as ResponsesInputContentPart[])
                                    : typeof rawItem.content === 'string'
                                        ? rawItem.content
                                        : '',
                            });
                        }
                        else if (itemType === 'function_call') {
                            result.push({
                                type: 'function_call',
                                ...(typeof rawItem.id === 'string' && rawItem.id ? { id: rawItem.id } : {}),
                                call_id: typeof rawItem.call_id === 'string' ? rawItem.call_id : '',
                                name: typeof rawItem.name === 'string' ? rawItem.name : '',
                                arguments: typeof rawItem.arguments === 'string' && rawItem.arguments.trim() !== ''
                                    ? rawItem.arguments
                                    : '{}',
                                status: 'completed',
                            });
                        }
                        else if (isVideoCallType(itemType)) {
                            const callId = typeof rawItem.call_id === 'string' ? rawItem.call_id : '';
                            if (!this.videoRead) {
                                if (callId) skippedVideoCallIds.add(callId);
                                continue;
                            }
                            if (callId) videoCallKindByCallId.set(callId, itemType);
                            result.push({ ...rawItem });
                        }
                        else if (itemType === 'configuration_update') {
                            const effort = extractConfigurationUpdateEffort(rawItem);
                            if (effort) {
                                result.push({
                                    type: 'configuration_update',
                                    reasoning: { effort },
                                });
                            }
                        }
                        else {
                            result.push({ ...rawItem });
                        }
                    }
                    continue;
                }
                if (!this.videoRead && !msg.content && msg.tool_calls?.length && msg.tool_calls.every((tc) => isResponsesVideoToolName(tc.function.name))) {
                    for (const tc of msg.tool_calls) {
                        skippedVideoCallIds.add(tc.id);
                    }
                    continue;
                }
                if (msg.reasoning_content) {
                    result.push({
                        type: 'reasoning',
                        summary: [{ type: 'summary_text', text: msg.reasoning_content }],
                    });
                }
                if (msg.content) {
                    result.push({
                        type: 'message',
                        role: 'assistant',
                        content: normalizeMessageContent('assistant', msg.content, i),
                    });
                }
                if (msg.tool_calls) {
                    for (const tc of msg.tool_calls) {
                        pushToolCallFallback(tc);
                    }
                }
            }
            else if (msg.role === 'tool') {
                const callId = msg.tool_call_id || '';
                if (skippedVideoCallIds.has(callId))
                    continue;
                const text = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '');
                const videoKind = videoCallKindByCallId.get(callId);
                if (videoKind) {
                    result.push(videoCallOutputItem(videoKind, callId, msg, text));
                    continue;
                }
                const inline: ResponsesInputContentPart[] = [];
                const video: ResponsesVideoPart[] = [];
                for (const part of msg.resolvedMedia ?? []) {
                    const block = mediaBlock(part, this.videoRead);
                    if (block.type === 'input_video' || block.type === 'input_video_reference')
                        video.push(block);
                    else
                        inline.push(block);
                }
                result.push({
                    type: 'function_call_output',
                    call_id: callId,
                    output: inline.length ? [{ type: 'input_text', text }, ...inline] : text,
                });
                // Video is valid on a user item, after all parallel tool outputs.
                if (video.length)
                    pendingVideos.push({ type: 'message', role: 'user', content: video });
            }
        }
        flushVideos();
        return result;
    }
    private parseResponse(response: ResponsesResponse, upstreamMeta: UpstreamRequestMeta = { upstreamRequestId: null, upstreamCompletionId: null }): LLMChatResponse {
        if (response.error && typeof response.error === 'object') {
            const code = response.error.code ?? 'unknown';
            const message = typeof response.error.message === 'string'
                ? response.error.message
                : 'Upstream response error';
            throw new UpstreamStreamError(`Upstream LLM error in response (code=${code}): ${sanitizeUpstreamErrorBody(message)}`, {
                ...parseUpstreamErrorMetadata(response.error),
                upstreamRequestId: upstreamMeta.upstreamRequestId,
                upstreamCompletionId: upstreamMeta.upstreamCompletionId,
            });
        }
        let content: string | null = null;
        let refusalText = '';
        const reasoningParts: string[] = [];
        const toolCalls: LLMToolCall[] = [];
        const normalizedArgsByCallId = new Map<string, string>();
        let firstMalformed: {
            id: string;
            name: string;
            raw: string;
        } | undefined;
        const outputItems = Array.isArray(response.output) ? response.output : [];
        for (const item of outputItems) {
            if (!item || typeof item !== 'object')
                continue;
            switch ((item as {
                type?: unknown;
            }).type) {
                case 'message': {
                    const msg = item as ResponsesMessageOutput;
                    if (Array.isArray(msg.content) && msg.content.length > 0) {
                        const textChunk = msg.content
                            .filter((c) => c.type === 'output_text' && typeof c.text === 'string')
                            .map((c) => stripCitationMarkup(c.text!))
                            .join('');
                        if (textChunk) {
                            content = (content ?? '') + textChunk;
                        }
                        const refusalChunk = msg.content
                            .filter((c) => c.type === 'refusal' && typeof c.refusal === 'string')
                            .map((c) => stripCitationMarkup(c.refusal!))
                            .join('');
                        if (refusalChunk) {
                            refusalText += refusalChunk;
                        }
                    }
                    break;
                }
                case 'function_call': {
                    const fc = item as ResponsesFunctionCallItem;
                    const rawArgs = stripCitationMarkupFromToolInput(fc.arguments || '{}');
                    const validated = ResponsesClient.validateOrRepairToolArguments(fc.call_id, fc.name, rawArgs);
                    if (validated.malformedError && !firstMalformed) {
                        firstMalformed = { id: fc.call_id, name: fc.name, raw: rawArgs };
                    }
                    normalizedArgsByCallId.set(fc.call_id, validated.arguments);
                    toolCalls.push({
                        id: fc.call_id,
                        name: fc.name,
                        arguments: validated.arguments,
                        ...(validated.malformedError ? { malformedError: validated.malformedError } : {}),
                    });
                    break;
                }
                case 'reasoning': {
                    const r = item as ResponsesReasoningOutput;
                    if (Array.isArray(r.summary) && r.summary.length > 0) {
                        const text = r.summary
                            .filter((s) => s?.type === 'summary_text' && typeof s.text === 'string')
                            .map((s) => stripCitationMarkup(s.text))
                            .join('');
                        if (text)
                            reasoningParts.push(text);
                    }
                    break;
                }
                case 'video_metadata_call':
                case 'video_read_call': {
                    const vc = videoCallToToolCall(item as Record<string, unknown>);
                    if (vc) toolCalls.push(vc);
                    break;
                }
            }
        }
        const sanitizedOutputItems = outputItems.map((item) => {
            if (item &&
                typeof item === 'object' &&
                (item as {
                    type?: unknown;
                }).type === 'function_call' &&
                typeof (item as {
                    call_id?: unknown;
                }).call_id === 'string') {
                const callId = (item as {
                    call_id: string;
                }).call_id;
                const normalizedArgs = normalizedArgsByCallId.get(callId);
                if (normalizedArgs !== undefined) {
                    return { ...item, arguments: normalizedArgs } as ResponsesOutputItem;
                }
            }
            return item;
        });
        const reasoning = reasoningParts.length > 0 ? reasoningParts.join('') : undefined;
        const reasoningDetails = ResponsesClient.extractReplayableOutputItems(sanitizedOutputItems);
        const serverToolCalls = ResponsesClient.extractServerToolCalls(outputItems);
        const hasToolCalls = toolCalls.length > 0;
        const isContentFilterIncomplete = response.status === 'incomplete' &&
            response.incomplete_details?.reason === 'content_filter';
        const isRefusal = !content && !hasToolCalls && (refusalText.length > 0 || isContentFilterIncomplete);
        const isMaxTokens = !hasToolCalls &&
            !isRefusal &&
            response.status === 'incomplete';
        const assembledResponse: LLMChatResponse = {
            content: content ?? (isRefusal ? refusalText || 'Response blocked by content filter.' : null),
            toolCalls: hasToolCalls ? toolCalls : undefined,
            ...(serverToolCalls ? { serverToolCalls } : {}),
            reasoning,
            ...(reasoningDetails ? { reasoningDetails } : {}),
            stopReason: hasToolCalls
                ? 'tool_use'
                : isRefusal
                    ? 'refusal'
                    : isMaxTokens
                        ? 'max_tokens'
                        : 'end_turn',
            usage: parseResponsesUsage(response.usage),
            upstreamRequestId: upstreamMeta.upstreamRequestId,
            upstreamCompletionId: upstreamMeta.upstreamCompletionId,
        };
        if (firstMalformed) {
            throw new MalformedToolArgumentsError(firstMalformed.id, firstMalformed.name, firstMalformed.raw, upstreamMeta, assembledResponse);
        }
        return assembledResponse;
    }
}
