/** Split an absolute remote path into clickable breadcrumb parts. */
export function breadcrumbs(path: string): { name: string; path: string }[] {
  const parts = path.split("/").filter((p) => p !== "");
  const crumbs = [{ name: "/", path: "/" }];
  let current = "";
  for (const part of parts) {
    current = `${current}/${part}`;
    crumbs.push({ name: part, path: current });
  }
  return crumbs;
}
