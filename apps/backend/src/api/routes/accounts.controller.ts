import { PassThrough } from "node:stream";
import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query, Req, Res } from "@nestjs/common";
import {
  AccountCredentialsInputSchema,
  CreatePaperAccountInputSchema,
  NDJSON_CONTENT_TYPE,
  PAPER_LEDGER_LIMIT_MAX,
  PaperTransferInputSchema,
  paperAmountError,
  type Account,
  type ConnectionStep,
  type Page,
  type PaperLedgerEntry,
  type Position,
  type TestConnectionLine,
} from "@astra/shared";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { ApiError, validation } from "../../common/errors.js";
import { CommandsService, resultId } from "../http/commands.service.js";
import { requireIdempotencyKey } from "../http/idempotency.js";
import { cursor, id, name } from "../http/query.js";
import { zod } from "../http/zod.pipe.js";
import { ReadService } from "../read/read.service.js";

const NameQuery = z.object({ name, excludeId: id.optional() });
const TestConnectionBody = z.object({ input: AccountCredentialsInputSchema, accountId: id.optional() });
const CreateBody = z.object({ input: AccountCredentialsInputSchema, verificationId: id });
const RenameBody = z.object({ name: z.string().trim().min(1).max(40) });
const CreatePaperBody = CreatePaperAccountInputSchema.strict();
const PaperTransferBody = PaperTransferInputSchema.strict();
export const PaperLedgerQuery = z
  .object({ cursor: cursor.optional(), limit: z.coerce.number().int().min(1).max(PAPER_LEDGER_LIMIT_MAX).optional() })
  .strict();

/** The range of a paper amount (`paperAmountError`) is a 400 like any other invalid field. */
function checkPaperAmount(amount: string, what: "initial" | "transfer"): void {
  const error = paperAmountError(amount, what);
  if (error)
    throw validation(error, { issues: [{ path: what === "initial" ? "initialBalance" : "amount", message: error }] });
}

@Controller("accounts")
export class AccountsController {
  constructor(
    private readonly read: ReadService,
    private readonly commands: CommandsService,
  ) {}

  @Get()
  list(): Promise<Account[]> {
    return this.read.listAccounts();
  }

  @Get("name-available")
  isNameAvailable(@Query(zod(NameQuery)) q: z.infer<typeof NameQuery>): Promise<boolean> {
    return this.read.isAccountNameAvailable(q.name, q.excludeId);
  }

  /**
   * NDJSON stream: `{"type":"progress",...}` lines, then one `{"type":"result",...}` line. An error
   * before the first progress line is an ordinary JSON error response.
   */
  @Post("test-connection")
  async testConnection(
    @Res() reply: FastifyReply,
    @Body(zod(TestConnectionBody)) body: z.infer<typeof TestConnectionBody>,
  ): Promise<void> {
    if (body.accountId) await this.read.assertLiveAccount(body.accountId);
    let stream: PassThrough | undefined;
    /** The step in flight: a failure after the stream opened is reported on it. */
    let step: ConnectionStep | undefined;
    const write = (line: TestConnectionLine) => stream?.write(`${JSON.stringify(line)}\n`);
    const open = () => {
      if (stream) return;
      stream = new PassThrough();
      void reply
        .status(200)
        .header("content-type", NDJSON_CONTENT_TYPE)
        .header("cache-control", "no-store")
        .send(stream);
    };
    try {
      const result = await this.commands.send(
        "account.testConnection",
        { input: body.input, ...(body.accountId ? { accountId: body.accountId } : {}) },
        {
          onProgress: (p) => {
            open();
            const line = p as Omit<Extract<TestConnectionLine, { type: "progress" }>, "type">;
            if (line.state === "running") step = line.step;
            write({ type: "progress", ...line });
          },
        },
      );
      if (!stream) {
        void reply.status(200).header("content-type", NDJSON_CONTENT_TYPE).header("cache-control", "no-store");
        void reply.send(`${JSON.stringify({ type: "result", ...(result as object) })}\n`);
        return;
      }
      write({ type: "result", ...(result as Omit<Extract<TestConnectionLine, { type: "result" }>, "type">) });
      stream.end();
    } catch (err) {
      if (!stream) throw err;
      const message = err instanceof ApiError ? err.message : "Connection check failed";
      write({ type: "result", ok: false, error: message, ...(step ? { failedStep: step } : {}) });
      stream.end();
    }
  }

  @Post()
  @HttpCode(200)
  async create(@Body(zod(CreateBody)) body: z.infer<typeof CreateBody>): Promise<Account> {
    const res = await this.commands.send("account.create", body);
    return this.read.getAccount(resultId(res, "accountId") ?? "");
  }

  /** A paper account with its starting balance; idempotent by key. */
  @Post("paper")
  @HttpCode(200)
  async createPaper(
    @Req() req: FastifyRequest,
    @Body(zod(CreatePaperBody)) input: z.infer<typeof CreatePaperBody>,
  ): Promise<Account> {
    const key = requireIdempotencyKey(req);
    checkPaperAmount(input.initialBalance, "initial");
    const res = await this.commands.send("account.createPaper", { input }, { id: key });
    return this.read.getAccount(resultId(res, "accountId") ?? "");
  }

  @Post(":id/paper/deposit")
  @HttpCode(200)
  paperDeposit(
    @Req() req: FastifyRequest,
    @Param("id") accountId: string,
    @Body(zod(PaperTransferBody)) input: z.infer<typeof PaperTransferBody>,
  ): Promise<Account> {
    return this.paperTransfer(req, "account.paperDeposit", accountId, input);
  }

  /** At most the account's `unallocated` (the engine checks). */
  @Post(":id/paper/withdraw")
  @HttpCode(200)
  paperWithdraw(
    @Req() req: FastifyRequest,
    @Param("id") accountId: string,
    @Body(zod(PaperTransferBody)) input: z.infer<typeof PaperTransferBody>,
  ): Promise<Account> {
    return this.paperTransfer(req, "account.paperWithdraw", accountId, input);
  }

  private async paperTransfer(
    req: FastifyRequest,
    type: "account.paperDeposit" | "account.paperWithdraw",
    accountId: string,
    input: z.infer<typeof PaperTransferBody>,
  ): Promise<Account> {
    const key = requireIdempotencyKey(req);
    checkPaperAmount(input.amount, "transfer");
    await this.read.assertPaperAccount(accountId);
    const res = await this.commands.send(type, { accountId, input }, { id: key });
    return this.read.getAccount(resultId(res, "accountId") ?? accountId);
  }

  @Get(":id/paper/ledger")
  paperLedger(
    @Param("id") accountId: string,
    @Query(zod(PaperLedgerQuery)) q: z.infer<typeof PaperLedgerQuery>,
  ): Promise<Page<PaperLedgerEntry>> {
    return this.read.paperLedger(accountId, q);
  }

  @Get(":id")
  get(@Param("id") accountId: string): Promise<Account> {
    return this.read.getAccount(accountId);
  }

  @Put(":id/credentials")
  async updateCredentials(
    @Param("id") accountId: string,
    @Body(zod(CreateBody)) body: z.infer<typeof CreateBody>,
  ): Promise<Account> {
    await this.read.assertLiveAccount(accountId);
    await this.commands.send("account.updateCredentials", { accountId, ...body });
    return this.read.getAccount(accountId);
  }

  @Post(":id/approvals")
  @HttpCode(200)
  async setupApprovals(@Param("id") accountId: string): Promise<Account> {
    await this.read.assertLiveAccount(accountId);
    await this.commands.send("account.setupApprovals", { accountId });
    return this.read.getAccount(accountId);
  }

  @Patch(":id")
  async rename(
    @Param("id") accountId: string,
    @Body(zod(RenameBody)) body: z.infer<typeof RenameBody>,
  ): Promise<Account> {
    await this.read.getAccount(accountId);
    await this.commands.send("account.rename", { accountId, name: body.name });
    return this.read.getAccount(accountId);
  }

  @Post(":id/sync")
  @HttpCode(200)
  async sync(@Param("id") accountId: string): Promise<Account> {
    await this.read.getAccount(accountId);
    await this.commands.send("account.sync", { accountId });
    return this.read.getAccount(accountId);
  }

  @Delete(":id")
  @HttpCode(204)
  async remove(@Param("id") accountId: string): Promise<void> {
    await this.read.getAccount(accountId);
    await this.commands.send("account.delete", { accountId });
  }

  @Get(":id/unattributed-positions")
  unattributed(@Param("id") accountId: string): Promise<Position[]> {
    return this.read.unattributedPositions(accountId);
  }
}
