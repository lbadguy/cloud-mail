export function publicObjectKey(rawKey) {
    if (typeof rawKey !== 'string') return null;
    let key;
    try { key = decodeURIComponent(rawKey); } catch { return null; }
    if (!key || key.includes('\0') || key.includes('\\') || key.split('/').some(part => part === '.' || part === '..')) return null;
    return key.startsWith('attachments/') || key.startsWith('static/') ? key : null;
}
