import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

/** Resolve a path and require it to be inside the working directory (no files scattered elsewhere). */
export function resolveInsideCwd(raw: string, envName: string): string {
  const cwd = process.cwd();
  const abs = resolve(cwd, raw);
  const rel = relative(cwd, abs);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    console.error(`[config] ${envName} must be inside the working directory: ${raw}`);
    process.exit(1);
  }
  return abs;
}

/** Resolve a user-chosen path anywhere on disk (explicit opt-in: --db / MUSE_DISCORD_DB_PATH). `~/` expands to $HOME. */
export function resolveAnyPath(raw: string): string {
  const home = process.env.HOME;
  const expanded = home && (raw === "~" || raw.startsWith("~/")) ? home + raw.slice(1) : raw;
  return resolve(process.cwd(), expanded);
}

/**
 * Resolve a file to upload. It must be inside the working directory or one of MUSE_DISCORD_UPLOAD_DIRS
 * (comma-separated), after following symlinks, so an agent cannot attach arbitrary local files (keys, dotfiles...).
 */
export function resolveUploadPath(raw: string): string {
  const abs = realpathSync(resolveAnyPath(raw));
  const roots = [process.cwd(), ...(process.env.MUSE_DISCORD_UPLOAD_DIRS ?? "").split(",").map((s) => s.trim()).filter(Boolean)]
    .map((r) => {
      try {
        return realpathSync(resolveAnyPath(r));
      } catch {
        return null;
      }
    })
    .filter((r): r is string => r !== null);
  const inside = roots.some((root) => {
    const rel = relative(root, abs);
    return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  });
  if (!inside) throw new Error(`file must be inside the working directory or MUSE_DISCORD_UPLOAD_DIRS: ${raw}`);
  return abs;
}
