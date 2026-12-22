import { io } from 'socket.io-client';
import { BACKEND_URL, getAccessToken, refreshSession } from './auth';

// Single shared socket.io connection for the whole app. Sends both httpOnly
// session cookies (`withCredentials`) and the in-memory access token so
// cross-site deployments (Vercel -> Render) work even when third-party cookies
// are blocked by the browser.
export const socket = io(BACKEND_URL, {
    autoConnect: false,
    withCredentials: true,
    auth: (cb) => {
        const token = getAccessToken();
        cb(token ? { token } : {});
    }
});

let refreshedAfterConnectError = false;
let socketAuthFailureHandler = null;

export function setSocketAuthFailureHandler(handler) {
    socketAuthFailureHandler = typeof handler === 'function' ? handler : null;
}

socket.on('connect', () => {
    refreshedAfterConnectError = false;
});

socket.on('connect_error', async (err) => {
    const code = err?.data?.code || err?.message;
    console.warn('[Socket] Auth/connect error:', code);
    if (code === 'TOKEN_EXPIRED' && !refreshedAfterConnectError) {
        refreshedAfterConnectError = true;
        const refreshed = await refreshSession();
        if (refreshed) {
            socket.connect();
            return;
        }
        socketAuthFailureHandler?.();
    } else if (code === 'TOKEN_MISSING' || code === 'TOKEN_INVALID') {
        socketAuthFailureHandler?.();
    }
});

export function connectSocket() {
    refreshedAfterConnectError = false;
    const token = getAccessToken();
    if (!token) {
        console.warn('[Socket] Connecting without in-memory accessToken (relying on cookie only).');
    }
    if (!socket.connected) {
        socket.connect();
    }
}

export function disconnectSocket() {
    refreshedAfterConnectError = false;
    if (socket.connected) {
        socket.disconnect();
    }
}

// Resolves with the first payload for `event` that satisfies `predicate`.
// Used for request/response flows (editor save, file read) where the engine
// answers with a one-shot result event that carries a correlation id.
export function awaitSocketEvent(event, predicate = () => true, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            socket.off(event, handler);
            reject(new Error(`Timed out waiting for "${event}"`));
        }, timeoutMs);

        function handler(payload) {
            if (!predicate(payload)) return;
            clearTimeout(timer);
            socket.off(event, handler);
            resolve(payload);
        }

        socket.on(event, handler);
    });
}
