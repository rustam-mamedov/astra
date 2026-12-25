import type { ConnectionState, RtSeq } from "@astra/shared";
import { describe, expect, it, vi } from "vitest";
import { advanceSeq, classifySeq, SocketRealtime, type AckResponse, type RtSocketLike } from "./socket";

const seq = (epoch: string, n: number): RtSeq => ({ epoch, n });

describe("classifySeq", () => {
  it("skips everything until the subscribe ack", () => {
    expect(classifySeq(undefined, seq("e1", 1), false)).toBe("skip");
    expect(classifySeq(undefined, seq("e1", 1), true)).toBe("skip");
  });

  it("applies the next event of the same epoch", () => {
    expect(classifySeq(seq("e1", 4), seq("e1", 5), false)).toBe("apply");
  });

  it("skips duplicates and older events", () => {
    expect(classifySeq(seq("e1", 4), seq("e1", 4), false)).toBe("skip");
    expect(classifySeq(seq("e1", 4), seq("e1", 2), false)).toBe("skip");
  });

  it("a gap resyncs", () => {
    expect(classifySeq(seq("e1", 4), seq("e1", 6), false)).toBe("resync");
  });

  it("a new epoch resyncs (engine restart, or the first engine after a `none` ack)", () => {
    expect(classifySeq(seq("e1", 4), seq("e2", 1), false)).toBe("resync");
    expect(classifySeq(seq("none", 0), seq("e1", 1), false)).toBe("resync");
    expect(classifySeq(seq("e1", 4), seq("e2", 0), true)).toBe("resync");
  });

  it("snapshots apply at or below the last n, and resync above it", () => {
    expect(classifySeq(seq("e1", 4), seq("e1", 4), true)).toBe("apply");
    expect(classifySeq(seq("e1", 4), seq("e1", 3), true)).toBe("apply");
    expect(classifySeq(seq("e1", 4), seq("e1", 5), true)).toBe("resync");
  });

  it("api-epoch events are out of sequence and always applied", () => {
    expect(classifySeq(seq("e1", 4), seq("api", 1), false)).toBe("apply");
    expect(classifySeq(undefined, seq("api", 7), false)).toBe("apply");
  });

  it("advanceSeq moves only on regular events of the same epoch", () => {
    expect(advanceSeq(seq("e1", 4), seq("e1", 5), false)).toEqual(seq("e1", 5));
    expect(advanceSeq(seq("e1", 4), seq("e1", 4), true)).toEqual(seq("e1", 4));
    expect(advanceSeq(seq("e1", 4), seq("api", 9), false)).toEqual(seq("e1", 4));
  });
});

/* ---------------------------------------------------------------- client with a fake socket */

type Listener = (...args: unknown[]) => void;
type AckFn = (err: Error | null, res: AckResponse) => void;

class FakeSocket implements RtSocketLike {
  connected = false;
  active = false;
  readonly listeners = new Map<string, Listener[]>();
  readonly subscribes: { channel: string; ack: AckFn }[] = [];
  readonly emitted: { event: string; payload: unknown }[] = [];

  connect() {
    this.active = true;
  }
  disconnect() {
    this.active = false;
    if (this.connected) {
      this.connected = false;
      this.fire("disconnect", "io client disconnect");
    }
  }
  on(event: string, listener: (...args: never[]) => void) {
    const list = this.listeners.get(event) ?? [];
    list.push(listener as Listener);
    this.listeners.set(event, list);
  }
  timeout() {
    return {
      emit: (_event: string, payload: unknown, ack: AckFn) => {
        this.subscribes.push({ channel: (payload as { channel: string }).channel, ack });
      },
    };
  }
  emit(event: string, payload: unknown) {
    this.emitted.push({ event, payload });
  }
  fire(event: string, ...args: unknown[]) {
    for (const l of this.listeners.get(event) ?? []) l(...args);
  }
  /** Server side: the connection is established. */
  open() {
    this.connected = true;
    this.fire("connect");
  }
  drop() {
    this.connected = false;
    this.fire("disconnect", "transport close");
  }
  ackLast(channel: string, s: RtSeq) {
    const pending = this.subscribes.filter((x) => x.channel === channel).at(-1);
    pending!.ack(null, { seq: s });
  }
  event(channel: string, s: RtSeq, event: unknown) {
    this.fire("event", { channel, seq: s, event });
  }
}

function setup() {
  const socket = new FakeSocket();
  const states: ConnectionState[] = [];
  const resynced: string[] = [];
  const onUnauthorized = vi.fn();
  const client = new SocketRealtime({
    createSocket: () => socket,
    onState: (s) => states.push(s),
    onResync: (c) => resynced.push(c),
    onUnauthorized,
  });
  return { socket, client, states, resynced, onUnauthorized };
}

const botEvent = (id: string) => ({ type: "bot", bot: { id } });

describe("SocketRealtime", () => {
  it("is live only after connect + subscribe ack; applies events in sequence", () => {
    const { socket, client, states } = setup();
    const got: unknown[] = [];
    client.subscribe("bot:*", (e) => got.push(e));
    client.setEnabled(true);
    expect(client.connectionState).toBe("reconnecting");
    socket.open();
    expect(socket.subscribes.map((s) => s.channel)).toEqual(["bot:*"]);
    expect(client.connectionState).toBe("reconnecting");
    socket.event("bot:*", seq("e1", 3), botEvent("x")); // before the ack → skipped
    socket.ackLast("bot:*", seq("e1", 3));
    expect(states.at(-1)).toBe("live");
    socket.event("bot:*", seq("e1", 4), botEvent("a"));
    socket.event("bot:*", seq("e1", 4), botEvent("dup"));
    socket.event("bot:*", seq("e1", 4), { type: "metrics", botId: "a" }); // snapshots carry the current n
    socket.event("bot:*", seq("e1", 3), { type: "metrics", botId: "b" }); // older snapshot: still applied
    expect(got).toEqual([botEvent("a"), { type: "metrics", botId: "a" }, { type: "metrics", botId: "b" }]);
  });

  it("resyncs after the first ack: an event before it may be newer than the data already loaded", () => {
    const { socket, client, resynced } = setup();
    const got: unknown[] = [];
    client.subscribe("bot:b1", (e) => got.push(e));
    client.setEnabled(true);
    socket.open();
    socket.event("bot:b1", seq("e1", 5), botEvent("b1"));
    expect(resynced).toEqual([]);
    socket.ackLast("bot:b1", seq("e1", 5));
    expect(got).toEqual([]);
    expect(resynced).toEqual(["bot:b1"]);
  });

  it("a gap re-subscribes, drops events until the ack, then resyncs the channel", () => {
    const { socket, client, resynced } = setup();
    const got: unknown[] = [];
    client.subscribe("notifications", (e) => got.push(e));
    client.setEnabled(true);
    socket.open();
    socket.ackLast("notifications", seq("e1", 1));
    resynced.length = 0;
    socket.event("notifications", seq("e1", 3), { n: 3 }); // gap: 2 missing
    expect(socket.subscribes).toHaveLength(2);
    socket.event("notifications", seq("e1", 4), { n: 4 }); // pending re-subscribe → skipped
    expect(resynced).toEqual([]);
    socket.ackLast("notifications", seq("e1", 4));
    expect(resynced).toEqual(["notifications"]);
    socket.event("notifications", seq("e1", 5), { n: 5 });
    expect(got).toEqual([{ n: 5 }]);
  });

  it("a new epoch resyncs", () => {
    const { socket, client, resynced } = setup();
    client.subscribe("system", () => {});
    client.setEnabled(true);
    socket.open();
    socket.ackLast("system", seq("none", 0));
    resynced.length = 0;
    socket.event("system", seq("e2", 1), { type: "system" });
    socket.ackLast("system", seq("e2", 1));
    expect(resynced).toEqual(["system"]);
  });

  it("a reconnect re-subscribes every channel and resyncs them", () => {
    const { socket, client, states, resynced } = setup();
    client.subscribe("system", () => {});
    client.subscribe("prices", () => {});
    client.setEnabled(true);
    socket.open();
    socket.ackLast("system", seq("e1", 1));
    socket.ackLast("prices", seq("e1", 0));
    resynced.length = 0;
    socket.drop();
    expect(states.at(-1)).toBe("reconnecting");
    socket.open();
    socket.ackLast("system", seq("e1", 7));
    socket.ackLast("prices", seq("e1", 0));
    expect(resynced.sort()).toEqual(["prices", "system"]);
    expect(states.at(-1)).toBe("live");
  });

  it("unsubscribes when the last handler goes away", () => {
    const { socket, client } = setup();
    client.setEnabled(true);
    socket.open();
    const off1 = client.subscribe("bot:b1", () => {});
    const off2 = client.subscribe("bot:b1", () => {});
    expect(socket.subscribes).toHaveLength(1);
    off1();
    expect(socket.emitted).toEqual([]);
    off2();
    expect(socket.emitted).toEqual([{ event: "unsubscribe", payload: { channel: "bot:b1" } }]);
  });

  it("an UNAUTHORIZED handshake goes offline and reports it", () => {
    const { socket, client, states, onUnauthorized } = setup();
    client.subscribe("system", () => {});
    client.setEnabled(true);
    socket.active = false;
    socket.fire("connect_error", new Error("UNAUTHORIZED"));
    expect(states.at(-1)).toBe("offline");
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("goes offline after 3 consecutive failed connection attempts; a connect resets the count", () => {
    const { socket, client, states } = setup();
    client.subscribe("system", () => {});
    client.setEnabled(true);
    const fail = () => socket.fire("connect_error", new Error("xhr poll error"));
    fail();
    fail();
    expect(client.connectionState).toBe("reconnecting");
    fail();
    expect(states.at(-1)).toBe("offline");
    socket.open();
    socket.ackLast("system", seq("e1", 1));
    expect(states.at(-1)).toBe("live");
    socket.drop();
    fail();
    fail();
    expect(states.at(-1)).toBe("reconnecting");
  });

  it("is offline while disabled (signed out)", () => {
    const { client, socket } = setup();
    client.setEnabled(true);
    socket.open();
    expect(client.connectionState).toBe("live");
    client.setEnabled(false);
    expect(client.connectionState).toBe("offline");
    expect(socket.connected).toBe(false);
  });
});
