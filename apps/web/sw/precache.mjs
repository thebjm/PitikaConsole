// @ts-check
/**
 * Files the service worker precaches: the shell, hashed assets and icons; never source maps
 * or the worker itself. Plain JS so vite.config.ts can import it with no build step.
 * @param {readonly string[]} bundleFiles files in the Vite bundle (relative to dist/)
 * @param {readonly string[]} publicFiles files copied from public/
 * @returns {string[]}
 */
export function precacheList(bundleFiles, publicFiles) {
  const files = [...bundleFiles, ...publicFiles]
    .filter((file) => !file.endsWith(".map") && file !== "sw.js")
    .filter(
      (file) => file === "index.html" || /^(assets|brand)\//.test(file) || !file.includes("/"),
    )
    .map((file) => `/${file}`);
  return [...new Set(files)].sort();
}
