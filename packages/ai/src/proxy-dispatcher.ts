import { Agent, ProxyAgent, type Dispatcher } from 'undici';
const HTTP_TIMEOUTS = { headersTimeout: 10 * 60 * 1000, bodyTimeout: 30 * 60 * 1000 };
export function createProxyDispatcher(proxyUrl?: string): Dispatcher | undefined {
    return proxyUrl ? new ProxyAgent({ uri: proxyUrl, ...HTTP_TIMEOUTS }) : undefined;
}
/** Creates a caller-owned direct or proxy dispatcher. */
export function createHttpDispatcher(proxyUrl?: string): Dispatcher {
    return createProxyDispatcher(proxyUrl) ?? new Agent(HTTP_TIMEOUTS);
}
let defaultHttpDispatcher: Dispatcher | undefined;
/** Shared direct dispatcher; clients do not own its lifecycle. */
export function getDefaultHttpDispatcher(): Dispatcher {
    return defaultHttpDispatcher ??= createHttpDispatcher();
}
