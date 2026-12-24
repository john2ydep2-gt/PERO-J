import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it, mock } from "node:test";
import { pollOnce } from "../src/daemon.js";
import { createHealthHandler, createShutdown } from "../src/lib/shutdown.js";

const tick = () => new Promise((resolve) => setImmediate(resolve));

function harness(inFlight: () => Array<Promise<unknown> | undefined>, graceMs = 1000) {
  const events: string[] = [];
  let stopping = false;
  const exit = mock.fn((code: number) => void events.push(`exit ${code}`));
  const shutdown = createShutdown({
    stop: () => {
      stopping = true;
      events.push("stop");
    },
    inFlight,
    server: { close: () => events.push("server closed") },
    pool: { end: async () => void events.push("pool closed") },
    graceMs,
    exit: exit as never,
  });
  return { events, shutdown, exit, isStopping: () => stopping };
}

describe("oracle graceful shutdown", () => {
  it("commits the in-flight market before closing the pool", async (t) => {
    t.mock.method(console, "log", () => {});
    let confirm!: () => void;
    let poll: Promise<void> | undefined;
    const { events, shutdown, isStopping } = harness(() => [poll, undefined]);
    const db = {
      query: async () => ({ rows: [{ id: "first" }, { id: "second" }] }),
    };
    const submit = async (_db: unknown, market: { id: string }) => {
      await new Promise<void>((resolve) => (confirm = resolve));
      events.push(`committed ${market.id}`);
      return true;
    };

    poll = pollOnce(db as never, submit as never, undefined, isStopping);
    await tick();
    const done = shutdown("SIGTERM");
    void shutdown("SIGINT");
    await tick();
    assert.deepEqual(events, ["stop"]);

    confirm();
    await done;
    assert.deepEqual(events, [
      "stop",
      "committed first",
      "server closed",
      "pool closed",
      "exit 0",
    ]);
  });

  it("gives up on hung work after the grace period", async (t) => {
    t.mock.method(console, "log", () => {});
    t.mock.method(console, "error", () => {});
    const { events, shutdown } = harness(() => [new Promise(() => {})], 20);

    await shutdown("SIGTERM");

    assert.deepEqual(events, ["stop", "server closed", "pool closed", "exit 1"]);
  });

  it("forces the exit when the pool never closes", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.mock.method(console, "log", () => {});
    t.mock.method(console, "error", () => {});
    const exit = mock.fn();
    void createShutdown({
      stop: () => {},
      inFlight: () => [],
      server: { close: () => {} },
      pool: { end: () => new Promise<void>(() => {}) },
      graceMs: 100,
      exit: exit as never,
    })("SIGTERM");

    await tick();
    assert.equal(exit.mock.callCount(), 0);
    t.mock.timers.tick(3100);
    assert.deepEqual(exit.mock.calls[0].arguments, [1]);
  });

  it("answers /health with 503 once stopping", async () => {
    let stopping = false;
    const server = http.createServer(
      createHealthHandler({ isStopping: () => stopping, details: () => ({ polls: 1 }) }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/health`;
    try {
      const running = await fetch(url);
      assert.equal(running.status, 200);
      assert.deepEqual(await running.json(), { status: "ok", polls: 1 });

      stopping = true;
      const draining = await fetch(url);
      assert.equal(draining.status, 503);
      assert.deepEqual(await draining.json(), { status: "stopping", polls: 1 });
    } finally {
      server.close();
    }
  });
});
