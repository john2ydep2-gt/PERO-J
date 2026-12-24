import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useMarketStream } from "./useMarketStream";

class MockEventSource {
  static instances: MockEventSource[] = [];
  url: string;
  withCredentials: boolean;
  readyState = 0;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  close = vi.fn(() => {
    this.readyState = 2;
  });

  constructor(url: string, init?: EventSourceInit) {
    this.url = url;
    this.withCredentials = init?.withCredentials ?? false;
    MockEventSource.instances.push(this);
  }
}

describe("useMarketStream reconnection", () => {
  const originalEventSource = globalThis.EventSource;
  const originalHidden = Object.getOwnPropertyDescriptor(Document.prototype, "hidden");
  const originalOnLine = Object.getOwnPropertyDescriptor(Navigator.prototype, "onLine");

  beforeEach(() => {
    vi.useFakeTimers();
    MockEventSource.instances = [];
    // @ts-expect-error test shim
    globalThis.EventSource = MockEventSource;
    Object.defineProperty(document, "hidden", { configurable: true, value: false });
    Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.EventSource = originalEventSource;
    if (originalHidden) Object.defineProperty(Document.prototype, "hidden", originalHidden);
    if (originalOnLine) Object.defineProperty(Navigator.prototype, "onLine", originalOnLine);
  });

  it("backs off exponentially with jitter up to 30s", () => {
    const { unmount } = renderHook(() => useMarketStream());
    expect(MockEventSource.instances).toHaveLength(1);

    // Trigger repeated errors and verify delays grow (with jitter, so check bounds).
    const delays: number[] = [];
    for (let i = 0; i < 6; i++) {
      const es = MockEventSource.instances[MockEventSource.instances.length - 1];
      act(() => {
        es.onerror?.(new Event("error"));
      });
      const before = MockEventSource.instances.length;
      // Advance up to 30s to find when the next instance is created.
      let elapsed = 0;
      while (MockEventSource.instances.length === before && elapsed < 30000) {
        act(() => {
          vi.advanceTimersByTime(100);
        });
        elapsed += 100;
      }
      delays.push(elapsed);
    }

    // First delay should be near 1s, later delays should be larger and capped at 30s.
    expect(delays[0]).toBeGreaterThanOrEqual(500);
    expect(delays[0]).toBeLessThanOrEqual(2000);
    expect(delays[delays.length - 1]).toBeLessThanOrEqual(30000);
    expect(delays[delays.length - 1]).toBeGreaterThan(delays[0]);

    unmount();
  });

  it("pauses reconnection when offline or hidden and resumes on return", () => {
    const { unmount } = renderHook(() => useMarketStream());
    const es = MockEventSource.instances[0];

    Object.defineProperty(navigator, "onLine", { configurable: true, value: false });
    act(() => {
      es.onerror?.(new Event("error"));
    });
    act(() => {
      vi.advanceTimersByTime(60000);
    });
    expect(MockEventSource.instances).toHaveLength(1);

    Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    expect(MockEventSource.instances.length).toBeGreaterThan(1);

    unmount();
  });

  it("cleans up EventSource and timers on unmount", () => {
    const { unmount } = renderHook(() => useMarketStream());
    const es = MockEventSource.instances[0];
    act(() => {
      es.onerror?.(new Event("error"));
    });
    unmount();
    act(() => {
      vi.advanceTimersByTime(60000);
    });
    expect(es.close).toHaveBeenCalled();
    expect(MockEventSource.instances).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
