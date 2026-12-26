import { z } from "zod";
import { cloudSync } from "./cloud-sync.js";
import type { LinkStore } from "./store.js";
import { normalizeHost } from "./store.js";
import { TagBackfill, tagSites } from "./tagging.js";

const backfills = new WeakMap<LinkStore, TagBackfill>();
export function backfillFor(store: LinkStore) {
  let backfill = backfills.get(store);
  if (!backfill) { backfill = new TagBackfill(store); backfills.set(store, backfill); }
  return backfill;
}

const dimension = z.string().min(1).max(40);
const name = z.string().trim().min(1).max(60);
const backfillSchema = z.object({
  hosts: z.array(z.string()).max(20000).optional(),
  force: z.boolean().default(false),
  limit: z.number().int().min(1).max(20000).optional(),
  batchSize: z.number().int().min(1).max(25).optional(),
});
const tagId = (value: string | undefined) => {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw new Error("标签 ID 无效");
  return id;
};

export type TagRouteContext = { method: string; path: string[]; url: URL; body: () => Promise<unknown>; reply: (status: number, body: unknown) => void };

/**
 * Tag endpoints under /api/publish:
 *   GET tags · POST tags · PATCH|DELETE tags/:id · POST tags/:id/merge
 *   GET|POST tags/backfill · POST tags/backfill/stop
 *   POST sites/:host/tags · DELETE sites/:host/tags/:tagId · POST sites/:host/retag
 * Returns false when the request is not a tag request, so the caller continues with its own routing.
 */
export async function handleTagRoute(store: LinkStore, ctx: TagRouteContext): Promise<boolean> {
  const { method, path, url, reply } = ctx;
  const [resource, id, action, extra] = path;

  if (resource === "tags") {
    if (id === "backfill") {
      const backfill = backfillFor(store);
      if (method === "GET" && !action) {
        const force = url.searchParams.get("force") === "1";
        return reply(200, { status: backfill.status(), estimate: backfill.estimate({ force }) }), true;
      }
      if (method === "POST" && !action) return reply(200, backfill.start(backfillSchema.parse(await ctx.body()))), true;
      if (method === "POST" && action === "stop") return reply(200, backfill.stop()), true;
      return false;
    }
    if (method === "GET" && !id) {
      return reply(200, { dimensions: store.tags.listDimensions(), tags: store.tags.listTags({ dimension: url.searchParams.get("dimension") ?? undefined }), stats: store.tags.stats() }), true;
    }
    if (method === "POST" && !id) {
      const input = z.object({ dimension, name }).parse(await ctx.body());
      return reply(201, store.tags.createTag(input.dimension, input.name)), true;
    }
    if (method === "PATCH" && id && !action) {
      const input = z.object({ name, dimension: dimension.optional() }).parse(await ctx.body());
      return reply(200, store.tags.renameTag(tagId(id), input.name, input.dimension)), true;
    }
    if (method === "DELETE" && id && !action) { store.tags.deleteTag(tagId(id)); return reply(200, { deleted: true }), true; }
    if (method === "POST" && id && action === "merge") {
      const input = z.object({ intoId: z.number().int().positive() }).parse(await ctx.body());
      return reply(200, store.tags.mergeTags(tagId(id), input.intoId)), true;
    }
    return false;
  }

  if (resource === "sites" && id && action === "tags") {
    const host = normalizeHost(id).host;
    if (method === "POST" && !extra) {
      const input = z.object({ tagId: z.number().int().positive().optional(), dimension: dimension.optional(), name: name.optional() }).parse(await ctx.body());
      const tag = store.tags.addSiteTag(host, input);
      cloudSync.pushSiteTag(host, tag.dimension, tag.name, tag.source, tag.confidence);
      return reply(200, store.getSite(host)?.tags ?? []), true;
    }
    if (method === "DELETE" && extra) {
      const idNum = tagId(extra);
      const tag = store.tags.getTag(idNum);
      store.tags.removeSiteTag(host, idNum);
      if (tag) cloudSync.deleteSiteTag(host, tag.dimension, tag.name);
      return reply(200, store.getSite(host)?.tags ?? []), true;
    }
    return false;
  }
  if (resource === "sites" && id && action === "retag" && method === "POST") {
    const host = normalizeHost(id).host;
    if (!store.getSite(host)) throw new Error("站点不存在");
    const result = await tagSites(store, [host], { force: true });
    return reply(200, { result, tags: store.getSite(host)?.tags ?? [] }), true;
  }
  return false;
}
