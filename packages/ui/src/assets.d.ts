// Bundled image files: the build emits each as a hashed same-origin file and the import is its URL.
declare module "*.png" {
  const url: string;
  export default url;
}
declare module "*.svg" {
  const url: string;
  export default url;
}
