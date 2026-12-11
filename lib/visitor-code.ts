// Shared by the server (lib/visitor-gate.ts) and the owner's /approve page: no Node imports here,
// so the client bundle can use it.

/** Characters a visitor code can contain: no 0/O, 1/I/L (read aloud, typed on a phone). */
export const CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
