import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";

const { demo } = vi.hoisted(() => ({ demo: Buffer.from('{"type":"release","id":"26.4"}') }));
// Keep the public 47 KB file out of the repository. The handler must compare
// both reads with the pinned fixture, including its size and SHA-256.
vi.mock("../../../scripts/lib/amp-release-data.mjs", async () => {
  const { createHash } = await import("node:crypto");
  return { releaseManifest: { version: "26.4", source: "https://piston-meta.mojang.com/v1/packages/3a6156214e8e872d28b5b9e8a0ec6d668db7508c/26.4.json",
    bytes: demo.length, sha256: createHash("sha256").update(demo).digest("hex") } };
});
vi.mock("node:timers/promises", async importOriginal => ({
  ...await importOriginal<typeof import("node:timers/promises")>(), setTimeout: async () => {},
}));
vi.mock("../../../scripts/lib/amp-lab-storage.mjs", async original => ({
  ...await original<object>(), nonce: () => "9999999999999999",
}));
const modulePath = "../../../scripts/lib/amp-lab-manifest.mjs";
const { checkManifest } = await import(modulePath);
const base = "amp-manager-verified";

it.each(["pass", "version", "player", "busy", "wrong-name", "short", "truncated", "corrupt", "replaced", "link",
  "link-parent", "pending", "preexisting", "occupied", "extra", "late", "ignored", "unchanged", "collision", "late-player", "delayed"])(
  "validates both copies of the official metadata before trashing the isolated directory (%s)", async mode => {
    const result: Record<string, any> = {}, operations: string[] = [], events: string[] = [];
    let folder = "", exists = false, received = false, reads = 0, polls = 0;
    const local = async (op: string, params: any, verify: () => Promise<void>) => {
      operations.push(op);
      switch (op) {
        case "Core/GetTasks":
          return mode === "busy" || mode === "pending" && received || mode === "delayed" && received && !reads && polls++ === 0 ? [{}] : [];
        case "Core/GetUserList": return mode === "player" || mode === "late-player" && reads ? { player: true } : {};
        case "FileManagerPlugin/GetDirectoryListing": {
          if (params.Dir === base && mode === "preexisting") return [{ Filename: "release-9999999999999999", IsDirectory: true }];
          if (params.Dir === base) return exists ?
            [{ Filename: folder.slice(base.length + 1), IsDirectory: true, IsLink: mode === "link-parent" && received }] : [];
          expect(params.Dir).toBe(folder);
          if (!received) return mode === "occupied" ? [{}] : [];
          const row = { Filename: mode === "wrong-name" ? "other" : "26.4.json", IsDirectory: false,
            [reads ? "Size" : "SizeBytes"]: mode === "short" ? demo.length - 1 : demo.length, IsSymlink: mode === "link" };
          return mode === "extra" || mode === "late" && reads ? [row, {}] : [row];
        }
        case "FileManagerPlugin/CreateDirectory":
          folder = params.NewPath;
          expect(folder).toMatch(/^amp-manager-verified\/release-[a-f0-9]{16}$/);
          exists = mode !== "collision";
          return verify();
        case "FileManagerPlugin/DownloadFileFromURL":
          expect(params).toEqual({ Source: "https://piston-meta.mojang.com/v1/packages/3a6156214e8e872d28b5b9e8a0ec6d668db7508c/26.4.json", TargetDirectory: folder });
          if (mode === "ignored") throw new Error("unconfirmed");
          received = true;
          return verify();
        case "FileManagerPlugin/ReadFileChunk": {
          expect(params).toEqual({ Filename: folder + "/26.4.json", Offset: 0, ChunkSize: demo.length });
          reads++;
          const value = mode === "truncated" ? demo.subarray(1) : Buffer.from(demo);
          if (mode === "corrupt" || mode === "replaced" && reads > 1) value[1] ^= 1;
          return { Result: value.toString("base64") };
        }
        case "FileManagerPlugin/TrashDirectory":
          expect(reads).toBe(2);
          expect(params).toEqual({ DirectoryName: folder });
          exists = mode === "unchanged";
          return verify();
        default: throw new Error("unexpected call " + op);
      }
    };
    const options = { local, result, item: { id: "verified" }, source: { version: mode === "version" ? "1.20.1" : "26.4" },
      stopped: async () => {}, note: (event: string) => events.push(event) };
    if (["pass", "delayed"].includes(mode)) {
      await checkManifest(options);
      expect(result.manifest).toMatchObject({ bytes: demo.length, digest: createHash("sha256").update(demo).digest("hex"),
        verified: true, rechecked: true, trashed: true });
      expect(events.at(-1)).toBe("release-folder-trashed");
      expect(exists).toBe(false);
    } else if (mode === "pending") {
      await expect(checkManifest(options)).rejects.toThrow("release-download-unconfirmed");
      expect(result.manifest).toEqual({ polls: 31 });
    } else if (mode === "preexisting") {
      await expect(checkManifest(options)).rejects.toThrow("lab-file-already-exists");
      expect(operations).not.toContain("FileManagerPlugin/CreateDirectory");
    } else await expect(checkManifest(options)).rejects.toThrow();
    expect(operations.filter(op => op.endsWith("DownloadFileFromURL")).length).toBeLessThanOrEqual(1);
    expect(operations.filter(op => op.endsWith("TrashDirectory"))).toHaveLength(["pass", "delayed", "unchanged"].includes(mode) ? 1 : 0);
    for (const key of [base, "https://", "26.4.json"]) expect(JSON.stringify(result)).not.toContain(key);
  });
