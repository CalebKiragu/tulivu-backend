import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { FastifyReply } from "fastify";
import { z } from "zod";

const types = {
  jpg: "image/jpeg", png: "image/png", webp: "image/webp",
  mp4: "video/mp4", webm: "video/webm",
} as const;

export const storefrontMediaId = z.string().regex(/^[a-f0-9-]{36}\.(jpg|png|webp|mp4|webm)$/);
export const maxMediaBytes = 24 * 1024 * 1024;

function format(bytes: Buffer) {
  if (bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return "jpg";
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "png";
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "webp";
  if (bytes.toString("ascii", 4, 8) === "ftyp") return "mp4";
  if (bytes.subarray(0, 4).equals(Buffer.from([26, 69, 223, 163])) && bytes.subarray(0, 128).includes(Buffer.from("webm"))) return "webm";
  return null;
}

const directory = (root: string, businessId: string) => join(root, "storefront-media", businessId);

export async function storeMedia(root: string, businessId: string, bytes: Buffer, contentType: string) {
  const extension = format(bytes);
  if (!extension || types[extension] !== contentType) return null;
  const limit = types[extension].startsWith("image/") ? 8 * 1024 * 1024 : maxMediaBytes;
  if (bytes.length > limit) return null;
  const target = directory(root, businessId);
  await mkdir(target, { recursive: true, mode: 0o700 });
  if ((await readdir(target)).length >= 40) return null;
  const id = `${randomUUID()}.${extension}`;
  await writeFile(join(target, id), bytes, { flag: "wx", mode: 0o600 });
  return id;
}

export async function mediaExists(root: string, businessId: string, id: string) {
  if (!storefrontMediaId.safeParse(id).success) return false;
  return stat(join(directory(root, businessId), id)).then((file) => file.isFile(), () => false);
}

export async function sendMedia(reply: FastifyReply, root: string, businessId: string, id: string, range?: string) {
  if (!storefrontMediaId.safeParse(id).success) return reply.code(404).send();
  const path = join(directory(root, businessId), id);
  const file = await stat(path).catch(() => null);
  if (!file?.isFile()) return reply.code(404).send();
  const size = file.size;
  reply.type(types[id.split(".")[1] as keyof typeof types]).header("Accept-Ranges", "bytes");
  if (!range) return reply.header("Content-Length", size).send(createReadStream(path));
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  const start = match?.[1] ? Number(match[1]) : Math.max(0, size - Number(match?.[2]));
  const end = match?.[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  if (!match || !Number.isSafeInteger(start) || start > end || start >= size) {
    return reply.header("Content-Range", `bytes */${size}`).code(416).send();
  }
  return reply.header("Content-Range", `bytes ${start}-${end}/${size}`).header("Content-Length", end - start + 1)
    .code(206).send(createReadStream(path, { start, end }));
}
