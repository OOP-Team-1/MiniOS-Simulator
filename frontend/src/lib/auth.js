export const BACKEND_URL = (import.meta.env?.VITE_BACKEND_URL || 'http://localhost:5000').replace(/\/$/, '');

// Short-lived access token kept strictly in JS memory (never localStorage) as a
// fallback for browsers that block cross-site httpOnly cookies (e.g. Vercel -> Render).
let inMemoryAccessToken = null;
let refreshPromise = null;
let authFailureHandler = null;

export function getAccessToken() {
    return inMemoryAccessToken;
}

export function setAccessToken(token) {
    inMemoryAccessToken = typeof token === 'string' && token ? token : null;
}

export function clearAccessToken() {
    inMemoryAccessToken = null;
}

export function setAuthFailureHandler(handler) {
    authFailureHandler = typeof handler === 'function' ? handler : null;
}

function notifyAuthFailure() {
    clearAccessToken();
    authFailureHandler?.();
}

// Single-flight silent refresh so concurrent 401 TOKEN_EXPIRED responses trigger
// exactly one POST /api/refresh request.
export function refreshSession() {
    if (refreshPromise) return refreshPromise;

    refreshPromise = fetch(`${BACKEND_URL}/api/refresh`, {
        method: 'POST',
        credentials: 'include'
    })
        .then(async (res) => {
            if (!res.ok) {
                return null;
            }
            const data = await res.json().catch(() => null);
            if (data?.accessToken) {
                setAccessToken(data.accessToken);
            }
            return data?.user ? data : null;
        })
        .catch(() => null)
        .finally(() => {
            refreshPromise = null;
        });

    return refreshPromise;
}

export async function apiFetch(path, options = {}, { retryOnExpired = true } = {}) {
    const url = path.startsWith('http') ? path : `${BACKEND_URL}${path}`;
    const headers = { ...(options.headers || {}) };
    if (options.body && !headers['Content-Type']) {
        headers['Content-Type'] = 'application/json';
    }
    if (inMemoryAccessToken && !headers.Authorization) {
        headers.Authorization = `Bearer ${inMemoryAccessToken}`;
    }

    const res = await fetch(url, {
        ...options,
        headers,
        credentials: 'include'
    });

    if (res.status === 401 && retryOnExpired) {
        let code = null;
        try {
            const body = await res.clone().json();
            code = body?.code || null;
        } catch {
            // ignore non-JSON body
        }

        if (code === 'TOKEN_EXPIRED') {
            const refreshed = await refreshSession();
            if (refreshed) {
                return apiFetch(path, options, { retryOnExpired: false });
            }
            notifyAuthFailure();
        }
    }

    return res;
}

async function parseJsonOrThrow(res, fallbackMessage) {
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        throw new Error(data?.error || fallbackMessage);
    }
    return data;
}

export async function registerUser({ username, email, password }) {
    const res = await apiFetch('/api/register', {
        method: 'POST',
        body: JSON.stringify({ username, email, password })
    }, { retryOnExpired: false });
    const data = await parseJsonOrThrow(res, 'Registration failed.');
    setAccessToken(data.accessToken);
    return data;
}

export async function loginUser({ identifier, password }) {
    const res = await apiFetch('/api/login', {
        method: 'POST',
        body: JSON.stringify({ identifier, password })
    }, { retryOnExpired: false });
    const data = await parseJsonOrThrow(res, 'Invalid credentials.');
    setAccessToken(data.accessToken);
    return data;
}

export async function loginWithGoogle(credential) {
    const res = await apiFetch('/api/auth/google', {
        method: 'POST',
        body: JSON.stringify({ credential })
    }, { retryOnExpired: false });
    const data = await parseJsonOrThrow(res, 'Google sign-in failed.');
    if (data?.accessToken) {
        setAccessToken(data.accessToken);
    }
    return data;
}

export async function completeGoogleProfile({ profileToken, username, password }) {
    const res = await apiFetch('/api/auth/google/complete', {
        method: 'POST',
        body: JSON.stringify({ profileToken, username, password })
    }, { retryOnExpired: false });
    const data = await parseJsonOrThrow(res, 'Could not complete account setup.');
    setAccessToken(data.accessToken);
    return data;
}

export async function logoutUser() {
    try {
        await apiFetch('/api/logout', { method: 'POST' }, { retryOnExpired: false });
    } catch {
        // Always clear client session even if network fails.
    } finally {
        clearAccessToken();
    }
}

export async function getCurrentUser() {
    let res = await apiFetch('/api/me', { method: 'GET' });
    if (res.status === 401) {
        // On fresh page reload with a missing/expired access cookie, try refresh once.
        const refreshed = await refreshSession();
        if (refreshed) {
            return refreshed;
        }
        return null;
    }
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    if (data?.accessToken) {
        setAccessToken(data.accessToken);
    }
    return data;
}
