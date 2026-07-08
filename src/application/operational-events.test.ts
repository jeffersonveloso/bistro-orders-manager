import { describe, expect, it, vi } from "vitest";

import {
  formatOperationalSseEvent,
  getOperationalEventListenerCount,
  publishOperationalOrderChanged,
  subscribeToOperationalEvents,
} from "@/src/application/operational-events";

describe("operational-events", () => {
  it("delivers published events to active subscribers", () => {
    const received: string[] = [];
    const unsubscribe = subscribeToOperationalEvents((event) => {
      received.push(event.orderId);
    });

    publishOperationalOrderChanged({ orderId: "order-1" });
    publishOperationalOrderChanged({ orderId: "order-2" });

    unsubscribe();

    expect(received).toEqual(["order-1", "order-2"]);
  });

  it("stops delivering after unsubscribe and cleans up the listener set", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeToOperationalEvents(listener);

    expect(getOperationalEventListenerCount()).toBeGreaterThan(0);

    unsubscribe();

    publishOperationalOrderChanged({ orderId: "order-3" });

    expect(listener).not.toHaveBeenCalled();
  });

  it("isolates a failing subscriber from the others", () => {
    const healthy = vi.fn();
    const unsubscribeFailing = subscribeToOperationalEvents(() => {
      throw new Error("boom");
    });
    const unsubscribeHealthy = subscribeToOperationalEvents(healthy);

    expect(() =>
      publishOperationalOrderChanged({ orderId: "order-4" }),
    ).not.toThrow();
    expect(healthy).toHaveBeenCalledWith({ orderId: "order-4" });

    unsubscribeFailing();
    unsubscribeHealthy();
  });

  it("serializes an event as a valid SSE data block", () => {
    expect(formatOperationalSseEvent({ orderId: "order-5" })).toBe(
      'data: {"orderId":"order-5"}\n\n',
    );
  });
});
