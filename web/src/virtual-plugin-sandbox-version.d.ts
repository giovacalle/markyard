// Build hash of the plugin sandbox runtime ("dev" outside `vite build`).
declare module "virtual:plugin-sandbox-version" {
  const version: string;
  export default version;
}
