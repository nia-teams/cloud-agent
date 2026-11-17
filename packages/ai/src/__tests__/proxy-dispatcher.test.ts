import { afterEach, describe, expect, it, vi } from 'vitest';
const constructors = vi.hoisted(() => ({
    Agent: vi.fn(function () { return { close: vi.fn() }; }),
    ProxyAgent: vi.fn(function () { return { close: vi.fn() }; }),
}));
vi.mock('undici', () => constructors);
import { createHttpDispatcher, createProxyDispatcher, getDefaultHttpDispatcher } from '../proxy-dispatcher.js';
afterEach(() => { vi.clearAllMocks(); });
describe('HTTP dispatcher timeouts', () => {
    const timeouts = { headersTimeout: 600_000, bodyTimeout: 1_800_000 };
    it('keeps proxy creation optional and forwards timeout options', () => {
        expect(createProxyDispatcher()).toBeUndefined();
        expect(createProxyDispatcher('')).toBeUndefined();
        expect(constructors.ProxyAgent).not.toHaveBeenCalled();
        createProxyDispatcher('http://proxy.example:8080');
        expect(constructors.ProxyAgent).toHaveBeenCalledWith({ uri: 'http://proxy.example:8080', ...timeouts });
    });
    it('creates caller-owned direct and proxy dispatchers', () => {
        createHttpDispatcher();
        expect(constructors.Agent).toHaveBeenCalledWith(timeouts);
        createHttpDispatcher('http://proxy.example:8080');
        expect(constructors.ProxyAgent).toHaveBeenCalledWith({ uri: 'http://proxy.example:8080', ...timeouts });
    });
    it('lazily shares the default direct dispatcher', () => {
        expect(constructors.Agent).not.toHaveBeenCalled();
        expect(getDefaultHttpDispatcher()).toBe(getDefaultHttpDispatcher());
        expect(constructors.Agent).toHaveBeenCalledExactlyOnceWith(timeouts);
    });
});
