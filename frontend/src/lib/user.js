// A username key that is stable across case/whitespace differences.
export function userKey(username) {
    return String(username ?? '').trim().toLowerCase() || 'user';
}

export function displayName(username) {
    return String(username ?? '').trim();
}

export function userNamespace(user) {
    if (!user) return '';
    if (typeof user === 'string') return user.trim();
    return String(user._id ?? user.id ?? '').trim();
}

// Mirrors backend/src/storage/vfsStore.js `normalizeUser` — the exact token that
// crosses the line-based engine protocol and therefore the name of the user's
// /home/<user> directory. Keep the two implementations in sync.
export function normalizeUser(username) {
    const folded = String(username ?? '')
        .trim()
        .replace(/\s+/g, '_')
        .replace(/[^a-zA-Z0-9_.-]/g, '_')
        .replace(/^_+|_+$/g, '');
    return (folded || 'user').slice(0, 64);
}
