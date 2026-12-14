import type { ResolvedMediaPart } from '../protocol/types.js';

export function parseMediaUrl(url: string): { type: 'url'; url: string } | { type: 'base64'; media_type: string; data: string } {
    if (/^https:\/\//i.test(url) && URL.canParse(url))
        return { type: 'url', url };
    const dataUri = /^data:([^;,]+)(?:;[^;,]+)*;base64,([A-Za-z0-9+/]*={0,2})$/i.exec(url);
    if (!dataUri || !dataUri[2].length || dataUri[2].length % 4 !== 0)
        throw new Error('Resolved media requires an HTTPS URL or a base64 data URI');
    return { type: 'base64', media_type: dataUri[1], data: dataUri[2] };
}

const audioFormats = ['mp3', 'wav', 'ogg', 'm4a', 'webm', 'flac', 'aac'] as const;
export type AudioFormat = typeof audioFormats[number];

const canonicalAudioMimeTypes: Record<AudioFormat, string> = {
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    ogg: 'audio/ogg',
    m4a: 'audio/mp4',
    webm: 'audio/webm',
    flac: 'audio/flac',
    aac: 'audio/aac',
};

export function audioFormatFromMimeType(mimeType: string): AudioFormat {
    switch (mimeType.split(';', 1)[0].trim().toLowerCase()) {
        case 'audio/mpeg':
        case 'audio/mp3':
            return 'mp3';
        case 'audio/wav':
        case 'audio/wave':
        case 'audio/x-wav':
        case 'audio/vnd.wave':
            return 'wav';
        case 'audio/ogg': return 'ogg';
        case 'audio/mp4':
        case 'audio/x-m4a':
        case 'audio/m4a':
            return 'm4a';
        case 'audio/webm': return 'webm';
        case 'audio/flac': return 'flac';
        case 'audio/aac': return 'aac';
    }
    throw new Error(`Unsupported audio MIME type (supported formats: ${audioFormats.join(', ')})`);
}

export function canonicalAudioMimeType(mimeType: string): string {
    return canonicalAudioMimeTypes[audioFormatFromMimeType(mimeType)];
}

export function audioFormatFromUrl(url: string): AudioFormat {
    const extension = /\.([^./]+)$/.exec(new URL(url).pathname)?.[1].toLowerCase();
    const format = audioFormats.find(candidate => candidate === extension);
    if (!format)
        throw new Error(`Audio URL path has a missing or unsupported file extension (expected ${audioFormats.join(', ')})`);
    return format;
}

export function unsupportedMedia(protocol: string, type: ResolvedMediaPart['type']): Error {
    return new Error(`${protocol} does not support ${type} media in tool results`);
}
