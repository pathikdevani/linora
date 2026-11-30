// Ambient declarations for the bench harness (and the editor sources it pulls into the root program).
declare module 'virtual:linora-bench-session' {
  export function makeSession(): unknown;
}
declare module '*?url' {
  const url: string;
  export default url;
}
