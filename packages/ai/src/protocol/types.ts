export type AiPostContext = string | {
    kind: 'text';
    text: string;
} | {
    kind: 'tool_loop_warning';
    warningType: string;
    toolName: string;
    count: number;
    message?: string;
};
export type MediaModality = 'image' | 'audio' | 'video' | 'pdf';
export type MediaTransport = 'base64' | 'url' | 'reference';
export type MediaInputConfig = Partial<Record<MediaModality, MediaTransport>>;
export interface RequestMediaLimits {
    maxRequestMediaBytes: number;
    maxMediaItemBytes: number;
    /** Optional cumulative duration cap (seconds) for inline base64 audio in a single request. */
    maxRequestAudioDurationSeconds?: number;
}
export interface MediaRef {
    type: MediaModality;
    mediaId: string;
    mimeType: string;
    sizeBytes: number;
    /** Audio duration in seconds (used for cumulative audio duration budgeting). */
    durationSeconds?: number;
    /** Frame timestamp in seconds (e.g. for OpenAI Responses video_read_call frames). */
    timestampSeconds?: number;
    /** Audio segment start offset in seconds (e.g. for OpenAI Responses video_read_call audio). */
    startSeconds?: number;
}
export interface ResolvedMediaPart {
    type: MediaModality;
    /** An HTTPS URL, a base64 data URI, or empty string when using reference transport. */
    url: string;
    /** Stable media identifier when using reference transport. */
    mediaId?: string;
    mimeType?: string;
    /** Frame timestamp in seconds (e.g. for OpenAI Responses video_read_call frames). */
    timestampSeconds?: number;
    /** Audio segment start offset in seconds (e.g. for OpenAI Responses video_read_call audio). */
    startSeconds?: number;
}
export interface ToolExecutionResult {
    content: string;
    isError?: boolean;
    media?: MediaRef[];
    guidance?: AiPostContext[];
}
export interface EventMessage {
    type: 'event';
    eventType: string;
    content: string;
    media?: MediaRef[];
    context?: AiPostContext[];
    attachments?: Array<{
        type: 'image' | 'document';
        mediaType: string;
        data: string;
    }>;
    meta?: Record<string, unknown>;
    timestamp: Date;
}
export interface AssistantMessage {
    type: 'assistant';
    content: string | null;
    toolCalls?: ToolCallRecord[];
    reasoning?: string;
    reasoningSignature?: string;
    reasoningDetails?: unknown[];
    model?: string;
    turnId?: string;
    timestamp: Date;
    stopReason?: 'end_turn' | 'tool_use' | 'max_tokens' | 'error' | 'refusal';
    usedFallbackModel?: string;
}
export interface ToolMessage {
    type: 'tool';
    toolCallId: string;
    content: string;
    media?: MediaRef[];
    guidance?: AiPostContext[];
    isError?: boolean;
    lazy?: boolean;
    turnId?: string;
    timestamp: Date;
}
export type SystemInjectionBlock = {
    type: 'text';
    text: string;
} | {
    type: 'tool_addition';
    toolName: string;
} | {
    type: 'tool_removal';
    toolName: string;
};
export interface SystemInjectionMessage {
    type: 'system_injection';
    content?: string;
    blocks?: SystemInjectionBlock[];
    kind: 'reminder' | 'tool_activation' | 'guardrail' | 'state_change';
    turnId?: string;
    timestamp: Date;
}
export type AgentMessage = EventMessage | AssistantMessage | ToolMessage | SystemInjectionMessage;
/** A request-only projection. Conversation storage uses AgentMessage. */
export type OutboundAgentMessage = Exclude<AgentMessage, ToolMessage | EventMessage> | ((ToolMessage | EventMessage) & {
    resolvedMedia?: ResolvedMediaPart[];
});
export interface ToolCallRecord {
    id: string;
    name: string;
    arguments: string;
    malformedError?: string;
}
export interface ToolDefinition {
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
    deferLoading?: boolean;
}
export interface StreamDelta {
    type: 'thinking' | 'text' | 'tool_use' | 'tool_input_start' | 'tool_input_delta';
    content: string;
    toolCallId?: string;
    toolName?: string;
    partialJson?: string;
}
export type ReasoningEffort = 'none' | 'disabled' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export interface LLMChatRequest<TMessage = OutboundAgentMessage> {
    messages: TMessage[];
    tools?: ToolDefinition[];
    /** Disable tool calls without removing definitions from the prompt-cache prefix. */
    toolChoice?: 'auto' | 'none';
    systemPrompt?: string;
    enableThinking?: boolean;
    thinkingBudget?: number;
    thinkingType?: 'enabled' | 'adaptive';
    effort?: ReasoningEffort;
    maxTokens?: number;
    onStreamDelta?: (delta: StreamDelta) => void;
    signal?: AbortSignal;
}
export interface ChatDefaults {
    enableThinking?: boolean;
    thinkingBudget?: number;
    thinkingType?: 'enabled' | 'adaptive';
    maxOutputTokens?: number;
    effort?: ReasoningEffort;
}
export interface LLMToolCall {
    id: string;
    name: string;
    arguments: string;
    malformedError?: string;
}
export interface ServerToolCallSource {
    url: string;
    title?: string;
}
export interface ServerToolCallAction {
    type: string;
    query?: string;
    url?: string;
    pattern?: string;
    sources?: ServerToolCallSource[];
}
export interface ServerToolCall {
    id: string;
    type: 'web_search';
    status?: string;
    action?: ServerToolCallAction;
}
export interface LLMChatResponse {
    content: string | null;
    toolCalls?: LLMToolCall[];
    serverToolCalls?: ServerToolCall[];
    reasoning?: string;
    reasoningSignature?: string;
    reasoningDetails?: unknown[];
    stopReason: 'end_turn' | 'tool_use' | 'max_tokens' | 'error' | 'refusal';
    usage?: {
        promptTokens: number;
        contextTokens?: number;
        completionTokens: number;
        reasoningTokens?: number;
        cachedTokens?: number;
        cacheCreationTokens?: number;
        usdCost?: number;
    };
    upstreamRequestId?: string | null;
    upstreamCompletionId?: string | null;
    timings?: {
        ttftMs: number;
        generateMs: number;
        outputTokensPerSec?: number;
    };
    usedFallbackModel?: string;
}
export interface ILLMClient<TMessage = OutboundAgentMessage> {
    chat(request: LLMChatRequest<TMessage>): Promise<LLMChatResponse>;
    getProviderName(): string;
    getModelName(): string;
    getMediaLimits?(): RequestMediaLimits;
}
