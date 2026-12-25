import type { Server as HttpServer } from "node:http";
import { Injectable, type OnApplicationShutdown } from "@nestjs/common";
import { RT_EVENTS, RT_NAMESPACE, RT_PATH, SESSION_COOKIE, type RtSeq } from "@astra/shared";
import { fastifyCookie } from "@fastify/cookie";
import { Gauge } from "prom-client";
import { Server, type Namespace, type Socket } from "socket.io";
import { ChannelSchema } from "../../bus/commands.js";
import { SNAPSHOT_EVENT_TYPES, type BusEvent } from "../../bus/envelope.js";
import { readSeq, subscribeEvents } from "../../bus/events.js";
import { readHeartbeat } from "../../bus/heartbeat.js";
import { KEYS } from "../../bus/keys.js";
import { SessionService } from "../auth/session.service.js";
import { ApiContext } from "../context.js";
import type { SessionInfo } from "../http/request.js";

/** Snapshots (`metrics`, `markets`) are coalesced to at most 4 per second per channel. */
export const FLUSH_MS = 250;
/** A socket with more than 1 MB queued in its websocket buffer is skipped for snapshots. */
export const BACKPRESSURE_BYTES = 1_048_576;
/** How often the sessions behind the open sockets are checked: an expired one stops receiving events. */
export const SESSION_SWEEP_MS = 60_000;
export const WILDCARD_CHANNELS = ["bot:*", "account:*"] as const;
/** Epoch sent in acks while no engine has ever been seen by this api process. */
export const NO_EPOCH = "none";

type WildcardChannel = (typeof WILDCARD_CHANNELS)[number];
type Ack = (res: { seq: RtSeq } | { error: { code: string; message: string } }) => void;
interface SocketData {
  session: SessionInfo;
}
type RtSocket = Socket<Record<string, never>, Record<string, never>, Record<string, never>, SocketData>;

const room = (channel: string) => `ch:${channel}`;
const sessionRoom = (tokenHash: string) => `sess:${tokenHash}`;
const BOT_CHANNEL_RE = /^bot:[\w-]+$/;
const ACCOUNT_CHANNEL_RE = /^account:[\w-]+$/;
const BOT_WILDCARD_TYPES = new Set(["bot", "metrics"]);

/**
 * Socket.io fan-out of `astra:evt`: namespace `/rt`, path `/socket.io`, websocket only, cookie
 * session + `Origin` check at the handshake. One room per channel plus the `bot:*` / `account:*` rooms.
 */
@Injectable()
export class RealtimeService implements OnApplicationShutdown {
  private io: Server | undefined;
  private ns: Namespace | undefined;
  private unsubscribe: (() => Promise<void>) | undefined;
  private flushTimer: NodeJS.Timeout | undefined;
  private sweepTimer: NodeJS.Timeout | undefined;
  /** Pending snapshots by `room|type|key`. */
  private readonly snapshots = new Map<string, { room: string; msg: BusEvent }>();
  /** Api-local counters of the wildcard channels, per engine epoch. */
  private readonly wildcardSeq = new Map<WildcardChannel, RtSeq>();
  private lastEpoch: string | undefined;

  constructor(
    private readonly ctx: ApiContext,
    private readonly sessions: SessionService,
  ) {
    const gauge: Gauge = new Gauge({
      name: "astra_rt_connections",
      help: "Connected realtime sockets",
      registers: [ctx.registry],
      collect: () => gauge.set(this.ns?.sockets.size ?? 0),
    });
  }

  async attach(server: HttpServer): Promise<void> {
    const origin = this.ctx.config.PUBLIC_ORIGIN;
    const io = new Server(server, {
      path: RT_PATH,
      transports: ["websocket"],
      serveClient: false,
      maxHttpBufferSize: 16_384,
      allowRequest: (req, fn) =>
        fn(req.headers.origin === origin ? null : "Origin not allowed", req.headers.origin === origin),
    });
    this.io = io;
    io.of("/").use((_socket, next) => next(new Error("NOT_FOUND")));

    const ns = io.of(RT_NAMESPACE);
    this.ns = ns;
    ns.use((socket, next) => {
      void this.authenticate(socket as RtSocket).then(
        (ok) => next(ok ? undefined : new Error("UNAUTHORIZED")),
        () => next(new Error("UNAUTHORIZED")),
      );
    });
    ns.on("connection", (s) => this.onConnection(s as RtSocket));

    this.unsubscribe = await subscribeEvents(this.ctx.sub, (e) => this.onEvent(e));
    this.flushTimer = setInterval(() => this.flush(), FLUSH_MS);
    this.flushTimer.unref();
    this.sweepTimer = setInterval(() => void this.dropExpiredSessions(), SESSION_SWEEP_MS);
    this.sweepTimer.unref();
    const hb = await readHeartbeat(this.ctx.redis).catch(() => null);
    if (hb) this.lastEpoch = hb.epoch;
  }

  /** Closes every socket of a session (logout). */
  disconnectSession(tokenHash: string): void {
    this.ns?.in(sessionRoom(tokenHash)).disconnectSockets(true);
  }

  /** Closes the sockets whose session expired since the handshake. */
  async dropExpiredSessions(): Promise<void> {
    const open = new Set([...(this.ns?.sockets.values() ?? [])].map((s) => (s as RtSocket).data.session.tokenHash));
    try {
      for (const tokenHash of await this.sessions.expired([...open])) this.disconnectSession(tokenHash);
    } catch (err) {
      // Redis is unreachable: keep the sockets, the next sweep decides.
      this.ctx.log.warn({ err: String(err) }, "session sweep failed");
    }
  }

  async onApplicationShutdown(): Promise<void> {
    clearInterval(this.flushTimer);
    clearInterval(this.sweepTimer);
    await this.unsubscribe?.();
    this.ns?.disconnectSockets(true);
    // The http server itself is closed by Nest / Fastify.
    this.io?.engine.close();
  }

  private async authenticate(socket: RtSocket): Promise<boolean> {
    const header = socket.handshake.headers.cookie;
    if (!header) return false;
    const token = fastifyCookie.parse(header)[SESSION_COOKIE];
    const session = await this.sessions.resolve(token);
    if (!session) return false;
    socket.data.session = session;
    return true;
  }

  private onConnection(socket: RtSocket): void {
    void socket.join(sessionRoom(socket.data.session.tokenHash));
    socket.on(RT_EVENTS.subscribe, (msg: unknown, ack?: unknown) => {
      void this.onSubscribe(socket, msg, typeof ack === "function" ? (ack as Ack) : () => {});
    });
    socket.on(RT_EVENTS.unsubscribe, (msg: unknown, ack?: unknown) => {
      const channel = parseChannel(msg);
      if (channel) void socket.leave(room(channel));
      if (typeof ack === "function")
        (ack as Ack)(channel ? { seq: { epoch: this.lastEpoch ?? NO_EPOCH, n: 0 } } : invalid());
    });
  }

  private async onSubscribe(socket: RtSocket, msg: unknown, ack: Ack): Promise<void> {
    const channel = parseChannel(msg);
    if (!channel) return ack(invalid());
    try {
      // Re-check the session: it may have expired or been logged out since the handshake.
      const alive = await this.ctx.redis.exists(KEYS.session(socket.data.session.tokenHash));
      if (!alive) {
        ack({ error: { code: "UNAUTHORIZED", message: "Session expired" } });
        socket.disconnect(true);
        return;
      }
      // Join first, then read the seq: an event published in between is both delivered and ≤ ack.
      await socket.join(room(channel));
      ack({ seq: await this.currentSeq(channel) });
    } catch {
      ack({ error: { code: "INTERNAL", message: "Subscription failed" } });
    }
  }

  private async currentSeq(channel: string): Promise<RtSeq> {
    const hb = await readHeartbeat(this.ctx.redis);
    if (hb) this.observeEpoch(hb.epoch);
    const epoch = this.lastEpoch ?? NO_EPOCH;
    if (isWildcard(channel)) return this.wildcard(channel, epoch);
    if (epoch === NO_EPOCH) return { epoch, n: 0 };
    return { epoch, n: await readSeq(this.ctx.redis, epoch, channel) };
  }

  private observeEpoch(epoch: string): void {
    if (epoch !== "api") this.lastEpoch = epoch;
  }

  private wildcard(channel: WildcardChannel, epoch: string): RtSeq {
    const cur = this.wildcardSeq.get(channel);
    if (cur && cur.epoch === epoch) return { ...cur };
    const fresh = { epoch, n: 0 };
    this.wildcardSeq.set(channel, fresh);
    return { ...fresh };
  }

  /** Routes one bus event to its channel room and, when applicable, to a wildcard room. */
  onEvent(e: BusEvent): void {
    const ns = this.ns;
    if (!ns) return;
    this.observeEpoch(e.seq.epoch);
    const snapshot = SNAPSHOT_EVENT_TYPES.has(e.event.type);
    this.route(room(e.channel), e, snapshot);

    let wildcard: WildcardChannel | undefined;
    if (BOT_CHANNEL_RE.test(e.channel) && BOT_WILDCARD_TYPES.has(e.event.type)) wildcard = "bot:*";
    else if (ACCOUNT_CHANNEL_RE.test(e.channel)) wildcard = "account:*";
    if (wildcard && e.seq.epoch !== "api") {
      const seq = this.wildcard(wildcard, e.seq.epoch);
      if (!snapshot) seq.n++;
      this.wildcardSeq.set(wildcard, seq);
      this.route(room(wildcard), { channel: wildcard, seq: { ...seq }, event: e.event }, snapshot);
    }
  }

  private route(target: string, msg: BusEvent, snapshot: boolean): void {
    if (!snapshot) {
      this.ns?.to(target).emit(RT_EVENTS.event, msg);
      return;
    }
    const ev = msg.event;
    if (ev.type === "markets" && Array.isArray(ev["markets"])) {
      // Prices: merge by market id so a coalesced snapshot keeps every changed market.
      const key = `${target}|markets`;
      const prev = this.snapshots.get(key);
      const merged = new Map<string, unknown>();
      for (const m of (prev?.msg.event["markets"] as { id: string }[] | undefined) ?? []) merged.set(m.id, m);
      for (const m of ev["markets"] as { id: string }[]) merged.set(m.id, m);
      this.snapshots.set(key, { room: target, msg: { ...msg, event: { ...ev, markets: [...merged.values()] } } });
      return;
    }
    const botId = typeof ev["botId"] === "string" ? ev["botId"] : "";
    this.snapshots.set(`${target}|${ev.type}|${botId}`, { room: target, msg });
  }

  /** Emits the coalesced snapshots, skipping congested sockets. */
  flush(): void {
    const ns = this.ns;
    if (!ns || this.snapshots.size === 0) return;
    const pending = [...this.snapshots.values()];
    this.snapshots.clear();
    for (const { room: target, msg } of pending) {
      const ids = ns.adapter.rooms.get(target);
      if (!ids) continue;
      for (const id of ids) {
        const socket = ns.sockets.get(id);
        if (socket && !congested(socket)) socket.emit(RT_EVENTS.event, msg);
      }
    }
  }
}

function parseChannel(msg: unknown): string | undefined {
  const channel = typeof msg === "object" && msg !== null ? (msg as { channel?: unknown }).channel : undefined;
  if (typeof channel !== "string") return undefined;
  if (isWildcard(channel)) return channel;
  return ChannelSchema.safeParse(channel).success ? channel : undefined;
}

const isWildcard = (c: string): c is WildcardChannel => (WILDCARD_CHANNELS as readonly string[]).includes(c);
const invalid = () => ({ error: { code: "VALIDATION", message: "Unknown channel" } });

function congested(socket: Socket): boolean {
  const transport = socket.conn.transport as unknown as { socket?: { bufferedAmount?: number } };
  return (transport.socket?.bufferedAmount ?? 0) > BACKPRESSURE_BYTES;
}
