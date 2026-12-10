// Vite asset imports ("?url" returns the served URL of the file).
declare module "*?url" {
  const src: string;
  export default src;
}
