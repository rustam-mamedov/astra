import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post } from "@nestjs/common";
import { ApiError, GROUP_MOVE_MAX, GROUPS_MAX, GroupNameSchema, type BotGroup } from "@astra/shared";
import { and, count, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { notFound } from "../../common/errors.js";
import { newId, UUID_RE } from "../../common/ids.js";
import { groupNameTaken, nameRace } from "../../db/groups.js";
import * as s from "../../db/schema.js";
import { ApiContext } from "../context.js";
import { CommandsService } from "../http/commands.service.js";
import { zod } from "../http/zod.pipe.js";
import { ReadService } from "../read/read.service.js";

const NameBody = z.object({ name: GroupNameSchema }).strict();
const MoveBody = z
  .object({
    botIds: z.array(z.uuid()).min(1).max(GROUP_MOVE_MAX),
    groupId: z.uuid().nullable(),
  })
  .strict();

/**
 * Bot groups (DEC-056). Both tables are api-owned: written here, never read by the engine; other tabs learn
 * about a change from the payload-less `{type:"groups"}` event on `system` and refetch.
 */
@Controller("groups")
export class GroupsController {
  constructor(
    private readonly ctx: ApiContext,
    private readonly read: ReadService,
    private readonly commands: CommandsService,
  ) {}

  @Get()
  list(): Promise<BotGroup[]> {
    return this.read.groups();
  }

  @Post()
  @HttpCode(200)
  async create(@Body(zod(NameBody)) b: z.infer<typeof NameBody>): Promise<BotGroup> {
    const db = this.ctx.db;
    await this.ensureNameFree(b.name);
    const [{ n } = { n: 0 }] = await db.select({ n: count() }).from(s.botGroups);
    if (n >= GROUPS_MAX) throw new ApiError("ACTION_NOT_ALLOWED", `You can have up to ${GROUPS_MAX} groups`);
    const id = newId();
    try {
      await db.insert(s.botGroups).values({ id, name: b.name });
    } catch (err) {
      throw nameRace(err, b.name);
    }
    await this.changed();
    return this.one(id);
  }

  @Patch(":id")
  async rename(@Param("id") id: string, @Body(zod(NameBody)) b: z.infer<typeof NameBody>): Promise<BotGroup> {
    const current = await this.one(id);
    if (current.name === b.name) return current;
    await this.ensureNameFree(b.name, id);
    try {
      await this.ctx.db.update(s.botGroups).set({ name: b.name, updatedAt: new Date() }).where(eq(s.botGroups.id, id));
    } catch (err) {
      throw nameRace(err, b.name);
    }
    await this.changed();
    return this.one(id);
  }

  /** Its bots move to no group (members cascade). */
  @Delete(":id")
  @HttpCode(204)
  async remove(@Param("id") id: string): Promise<void> {
    if (!UUID_RE.test(id)) throw notFound("Group");
    const gone = await this.ctx.db.delete(s.botGroups).where(eq(s.botGroups.id, id)).returning({ id: s.botGroups.id });
    if (gone.length === 0) throw notFound("Group");
    await this.changed();
  }

  /** All or nothing: an unknown bot or group changes nothing. Archived bots move too. */
  @Post("move")
  @HttpCode(200)
  async move(@Body(zod(MoveBody)) b: z.infer<typeof MoveBody>): Promise<BotGroup[]> {
    const botIds = [...new Set(b.botIds)];
    const groupId = b.groupId;
    await this.ctx.db.transaction(async (tx) => {
      if (groupId !== null) {
        // `for share`: a concurrent delete waits for this move (and then takes its members with it).
        const g = await tx
          .select({ id: s.botGroups.id })
          .from(s.botGroups)
          .where(eq(s.botGroups.id, groupId))
          .for("share");
        if (g.length === 0) throw notFound("Group");
      }
      const [{ n } = { n: 0 }] = await tx.select({ n: count() }).from(s.bots).where(inArray(s.bots.id, botIds));
      if (n !== botIds.length) throw notFound("Bot");
      if (groupId === null) {
        await tx.delete(s.botGroupMembers).where(inArray(s.botGroupMembers.botId, botIds));
        return;
      }
      await tx
        .insert(s.botGroupMembers)
        .values(botIds.map((botId) => ({ botId, groupId })))
        .onConflictDoUpdate({ target: s.botGroupMembers.botId, set: { groupId, createdAt: sql`now()` } });
    });
    await this.changed();
    return this.read.groups();
  }

  private async one(id: string): Promise<BotGroup> {
    if (!UUID_RE.test(id)) throw notFound("Group");
    const g = (await this.read.groups(id))[0];
    if (!g) throw notFound("Group");
    return g;
  }

  private async ensureNameFree(name: string, except?: string): Promise<void> {
    const rows = await this.ctx.db
      .select({ id: s.botGroups.id })
      .from(s.botGroups)
      .where(
        and(sql`lower(${s.botGroups.name}) = lower(${name})`, except ? sql`${s.botGroups.id} <> ${except}` : undefined),
      );
    if (rows.length > 0) throw groupNameTaken(name);
  }

  private changed(): Promise<void> {
    return this.commands.relay("system", { type: "groups" });
  }
}
