export const RESPONSES_VIDEO_METADATA_TOOL_NAME = 'openai:video_metadata_call';
export const RESPONSES_VIDEO_READ_TOOL_NAME = 'openai:video_read_call';

export function isResponsesVideoToolName(name: string): boolean {
    return name === RESPONSES_VIDEO_METADATA_TOOL_NAME || name === RESPONSES_VIDEO_READ_TOOL_NAME;
}
