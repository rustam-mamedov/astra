import { Body, Controller, Delete, Get, HttpCode, Post, Put } from "@nestjs/common";
import { DefaultRiskSchema, type KillSwitchResult, type SystemState } from "@astra/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { isValidTimezone } from "../../common/time.js";
import * as s from "../../db/schema.js";
import { ApiContext } from "../context.js";
import { CommandsService } from "../http/commands.service.js";
import { zod } from "../http/zod.pipe.js";
import { ReadService } from "../read/read.service.js";

const KillSwitchBody = z.object({ closePositions: z.boolean() });
const SettingsBody = z.object({
  defaultRisk: DefaultRiskSchema.optional(),
  timezone: z.string().max(64).refine(isValidTimezone, "Unknown timezone").optional(),
});

@Controller("system")
export class SystemController {
  constructor(
    private readonly ctx: ApiContext,
    private readonly read: ReadService,
    private readonly commands: CommandsService,
  ) {}

  @Get("state")
  state(): Promise<SystemState> {
    return this.read.systemState();
  }

  @Post("kill-switch")
  @HttpCode(200)
  async activateKillSwitch(@Body(zod(KillSwitchBody)) b: z.infer<typeof KillSwitchBody>): Promise<KillSwitchResult> {
    const res = (await this.commands.send("system.activateKillSwitch", { closePositions: b.closePositions })) as
      Partial<KillSwitchResult> | undefined;
    return { paused: res?.paused ?? 0, stopped: res?.stopped ?? 0, skipped: res?.skipped ?? 0 };
  }

  @Delete("kill-switch")
  @HttpCode(204)
  async dismissKillSwitch(): Promise<void> {
    await this.commands.send("system.dismissKillSwitch", {});
  }

  /** Settings are api-owned; the change is relayed on `system` through the engine. */
  @Put("settings")
  async updateSettings(@Body(zod(SettingsBody)) b: z.infer<typeof SettingsBody>): Promise<SystemState> {
    const patch: Partial<typeof s.settings.$inferInsert> = { updatedAt: new Date() };
    if (b.defaultRisk) patch.defaultRisk = b.defaultRisk as Record<string, unknown>;
    if (b.timezone) patch.timezone = b.timezone;
    await this.ctx.db.update(s.settings).set(patch).where(eq(s.settings.id, 1));
    const state = await this.read.systemState();
    await this.commands.relay("system", { type: "system", state });
    return state;
  }
}
