// The stream view expects the desktop bridge; a page has none.
window.foveaBridge ??= new Proxy({}, { get: () => () => () => {} }) as typeof window.foveaBridge;
export {};
