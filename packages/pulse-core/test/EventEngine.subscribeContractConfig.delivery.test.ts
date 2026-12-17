import { afterEach, describe, expect, it, vi } from "vitest";
import { nativeToScVal } from "@stellar/stellar-sdk";
import { EventEngine } from "../src/EventEngine.js";
import type { SorobanEvent } from "../src/SorobanSubscriber.js";

const CONTRACT_A = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";
const CONTRACT_B = "CBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBNQK";

/** A topic as the RPC returns it: a base64 XDR symbol. */
const sym = (s: string) => nativeToScVal(s, { type: "symbol" }).toXDR("base64");
const TRANSFER = sym("transfer");
const MINT = sym("mint");
const FROM = sym("from");
const TO = sym("to");

function logger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

/**
 * An engine with Soroban configured. Nothing touches the network: the subscriber's
 * start/stop are stubbed, and events are handed to the engine exactly as the subscriber
 * delivers them (RPC type already normalized, raw base64 topics kept).
 */
function sorobanEngine(log = logger()) {
  const engine = new EventEngine({
    network: "testnet",
    abiRegistry: false,
    logger: log,
    soroban: { rpcUrl: "https://soroban-testnet.stellar.org" },
  });
  const subscriber = (engine as any).sorobanSubscriber;
  const start = vi.spyOn(subscriber, "start").mockImplementation(() => {});
  const stop = vi.spyOn(subscriber, "stop").mockImplementation(async () => {});
  const deliver = (event: Partial<SorobanEvent>) =>
    (engine as any).handleSorobanEvent({
      id: "0001-1",
      pagingToken: "0001-1",
      ledger: 100,
      ledgerClosedAt: "2026-12-17T00:00:00Z",
      txHash: "ab".repeat(32),
      inSuccessfulContractCall: true,
      value: {},
      contractId: CONTRACT_A,
      type: "contract.emitted",
      topic: [TRANSFER, FROM, TO],
      ...event,
    } as SorobanEvent);
  return { engine, start, stop, deliver, log };
}

function received(watcher: { on: (t: string, f: (e: any) => void) => void }, type = "*") {
  const events: any[] = [];
  watcher.on(type, (e) => events.push(e));
  return events;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("subscribeContract({ filters }) delivery", () => {
  it("delivers matching contract.emitted and contract.invoked events, as the id overload does", () => {
    const { engine, deliver } = sorobanEngine();
    const byConfig = engine.subscribeContract({ filters: [{ contractIds: [CONTRACT_A] }] });
    const byId = engine.subscribeContract("by-id", { filters: [{ contractIds: [CONTRACT_A] }] });
    const emitted = received(byConfig, "contract.emitted");
    const invoked = received(byConfig, "contract.invoked");
    const all = received(byConfig);
    const viaId = received(byId);

    deliver({});
    deliver({ type: "contract.invoked", topic: [] });
    deliver({ contractId: CONTRACT_B });

    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({ type: "contract.emitted", contractId: CONTRACT_A });
    expect(invoked).toHaveLength(1);
    expect(all).toHaveLength(2);
    expect(viaId).toHaveLength(2);
  });

  it("matches topics in the RPC's terms: exact XDR, '*' for one segment, '**' for any rest", () => {
    const { engine, deliver } = sorobanEngine();
    const exact = received(
      engine.subscribeContract({ filters: [{ topics: [[TRANSFER, FROM, TO]] }] }),
    );
    const star = received(
      engine.subscribeContract({ filters: [{ topics: [[TRANSFER, "*", "*"]] }] }),
    );
    const doubleStar = received(
      engine.subscribeContract({ filters: [{ topics: [[TRANSFER, "**"]] }] }),
    );
    const tooShort = received(
      engine.subscribeContract({ filters: [{ topics: [[TRANSFER, "*"]] }] }),
    );
    const other = received(engine.subscribeContract({ filters: [{ topics: [[MINT, "**"]] }] }));
    const anyOf = received(
      engine.subscribeContract({ filters: [{ topics: [[MINT, "**"], ["**"]] }] }),
    );

    deliver({});

    expect(exact).toHaveLength(1);
    expect(star).toHaveLength(1);
    expect(doubleStar).toHaveLength(1);
    expect(tooShort).toHaveLength(0);
    expect(other).toHaveLength(0);
    expect(anyOf).toHaveLength(1);
  });

  it("ORs filters, ANDs fields within one, and maps the RPC type onto the normalized one", () => {
    const { engine, deliver } = sorobanEngine();
    const contractType = received(engine.subscribeContract({ filters: [{ type: "contract" }] }));
    const systemType = received(engine.subscribeContract({ filters: [{ type: "system" }] }));
    const both = received(
      engine.subscribeContract({
        filters: [
          { contractIds: [CONTRACT_B] },
          { contractIds: [CONTRACT_A], topics: [[TRANSFER, "**"]] },
        ],
      }),
    );
    const andFails = received(
      engine.subscribeContract({
        filters: [{ contractIds: [CONTRACT_A], topics: [[MINT, "**"]] }],
      }),
    );

    deliver({});
    deliver({ type: "contract.invoked", topic: [] });

    expect(contractType.map((e) => e.type)).toEqual(["contract.emitted"]);
    expect(systemType.map((e) => e.type)).toEqual(["contract.invoked"]);
    expect(both.map((e) => e.type)).toEqual(["contract.emitted"]);
    expect(andFails).toHaveLength(0);
  });

  it("matches everything with an empty filter list", () => {
    const { engine, deliver } = sorobanEngine();
    const all = received(engine.subscribeContract({ filters: [] }));

    deliver({});
    deliver({ contractId: CONTRACT_B, type: "contract.invoked", topic: [] });

    expect(all).toHaveLength(2);
  });

  it("sends event.decode_failed and lifecycle notifications to config watchers", async () => {
    const log = logger();
    const engine = new EventEngine({
      network: "testnet",
      logger: log,
      soroban: { rpcUrl: "https://soroban-testnet.stellar.org" },
      abiRegistry: { getSpec: async () => null },
    });
    const watcher = engine.subscribeContract({ filters: [{ contractIds: [CONTRACT_A] }] });
    const unrelated = engine.subscribeContract({ filters: [{ contractIds: [CONTRACT_B] }] });
    const failed = received(watcher, "event.decode_failed");
    const notFailed = received(unrelated, "event.decode_failed");
    const lifecycle = received(watcher, "engine.reconnecting");

    (engine as any).handleSorobanEvent({
      id: "1",
      pagingToken: "1",
      contractId: CONTRACT_A,
      type: "contract.emitted",
      topic: [TRANSFER],
      value: {},
      ledgerClosedAt: "2026-12-17T00:00:00Z",
    });
    await vi.waitFor(() => expect(failed).toHaveLength(1));
    expect(failed[0]).toMatchObject({ type: "event.decode_failed", contractId: CONTRACT_A });
    expect(notFailed).toHaveLength(0);

    (engine as any).notifyWatchers("engine.reconnecting", {
      type: "engine.reconnecting",
      attempt: 1,
      emittedAt: "2026-12-17T00:00:00Z",
    });
    expect(lifecycle).toHaveLength(1);
  });

  it("stops delivering after unsubscribeContract(config)", () => {
    const { engine, deliver } = sorobanEngine();
    const config = { filters: [{ contractIds: [CONTRACT_A] }] };
    const events = received(engine.subscribeContract(config));

    engine.unsubscribeContract(config);
    deliver({});

    expect(events).toHaveLength(0);
  });
});

describe("Soroban polling follows contract subscriptions of either kind", () => {
  it("starts polling when a config subscription is made on a running engine", () => {
    const { engine, start } = sorobanEngine();
    (engine as any).isRunning = true;

    engine.subscribeContract({ filters: [{ contractIds: [CONTRACT_A] }] });

    expect(start).toHaveBeenCalledTimes(1);
  });

  it("does not start polling before the engine is running", () => {
    const { engine, start } = sorobanEngine();

    engine.subscribeContract({ filters: [{ contractIds: [CONTRACT_A] }] });

    expect(start).not.toHaveBeenCalled();
  });

  it("stops polling only when the last contract subscription of either kind is removed", () => {
    const { engine, stop } = sorobanEngine();
    const config = { filters: [{ contractIds: [CONTRACT_A] }] };
    engine.subscribeContract(config);
    engine.subscribeContract("by-id");

    engine.unsubscribeContract("by-id");
    expect(stop).not.toHaveBeenCalled();

    engine.unsubscribeContract(config);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("keeps polling while an id subscription remains after the config one is removed", () => {
    const { engine, stop } = sorobanEngine();
    const config = { filters: [{ contractIds: [CONTRACT_A] }] };
    engine.subscribeContract("by-id");
    engine.subscribeContract(config);

    engine.unsubscribeContract(config);
    expect(stop).not.toHaveBeenCalled();

    engine.unsubscribeContract("by-id");
    expect(stop).toHaveBeenCalledTimes(1);
  });
});

describe("contract subscriptions on an engine without soroban config", () => {
  it("logs one warning per engine, for either overload", () => {
    const log = logger();
    const engine = new EventEngine({ network: "testnet", abiRegistry: false, logger: log });

    engine.subscribeContract({ filters: [{ contractIds: [CONTRACT_A] }] });
    engine.subscribeContract("by-id");
    engine.subscribeContract({ filters: [{ contractIds: [CONTRACT_B] }] });

    const warnings = log.warn.mock.calls.filter((c) => String(c[0]).includes("soroban.rpcUrl"));
    expect(warnings).toHaveLength(1);

    const other = new EventEngine({ network: "testnet", abiRegistry: false, logger: log });
    other.subscribeContract("again");
    expect(log.warn.mock.calls.filter((c) => String(c[0]).includes("soroban.rpcUrl"))).toHaveLength(
      2,
    );
  });

  it("does not warn when soroban is configured", () => {
    const { engine, log } = sorobanEngine();

    engine.subscribeContract({ filters: [] });
    engine.subscribeContract("by-id");

    expect(log.warn.mock.calls.filter((c) => String(c[0]).includes("soroban.rpcUrl"))).toHaveLength(
      0,
    );
  });
});
