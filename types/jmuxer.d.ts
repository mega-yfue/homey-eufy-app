// jmuxer ships no types, and its ESM-typed UMD bundle exports nothing anyway — the class lands on
// `globalThis`. See lib/live-mux.ts. This declaration only exists so the side-effect import compiles.
declare module 'jmuxer';
