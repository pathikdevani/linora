// Vite asset imports used by fonts.ts (`?url` resolves to the emitted file's URL).
declare module '*?url' {
  const url: string;
  export default url;
}
