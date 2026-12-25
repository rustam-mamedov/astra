import { Module, type DynamicModule, type Provider } from "@nestjs/common";
import { APP_FILTER, APP_GUARD } from "@nestjs/core";
import { ScheduleModule } from "@nestjs/schedule";
import { AuthController } from "./auth/auth.controller.js";
import { SessionService } from "./auth/session.service.js";
import { ApiContext } from "./context.js";
import { CommandsService } from "./http/commands.service.js";
import { ApiErrorFilter } from "./http/error.filter.js";
import { AuthGuard, CsrfGuard } from "./http/guards.js";
import { JobsService } from "./jobs/jobs.service.js";
import { ReadService } from "./read/read.service.js";
import { RealtimeService } from "./realtime/realtime.service.js";
import { AccountsController } from "./routes/accounts.controller.js";
import { LeaderboardController, OverviewController } from "./routes/analytics.controller.js";
import { BotsController } from "./routes/bots.controller.js";
import { MarketsController, StrategiesController } from "./routes/catalog.controller.js";
import { HealthController } from "./routes/health.controller.js";
import { GroupsController } from "./routes/groups.controller.js";
import { NotificationsController } from "./routes/notifications.controller.js";
import { SystemController } from "./routes/system.controller.js";

export interface ApiModuleOptions {
  /** Background jobs (partition maintenance, engine watch). Off in most integration tests. */
  jobs?: boolean;
}

@Module({})
export class ApiModule {
  static forRoot(ctx: ApiContext, opts: ApiModuleOptions = {}): DynamicModule {
    const jobs = opts.jobs ?? true;
    const providers: Provider[] = [
      { provide: ApiContext, useValue: ctx },
      SessionService,
      ReadService,
      CommandsService,
      RealtimeService,
      // Order matters: authentication first, then the CSRF header check.
      { provide: APP_GUARD, useClass: AuthGuard },
      { provide: APP_GUARD, useClass: CsrfGuard },
      { provide: APP_FILTER, useFactory: () => new ApiErrorFilter(ctx.log) },
    ];
    if (jobs) providers.push(JobsService);
    return {
      module: ApiModule,
      imports: jobs ? [ScheduleModule.forRoot()] : [],
      controllers: [
        HealthController,
        AuthController,
        AccountsController,
        StrategiesController,
        MarketsController,
        BotsController,
        OverviewController,
        LeaderboardController,
        GroupsController,
        NotificationsController,
        SystemController,
      ],
      providers,
    };
  }
}
