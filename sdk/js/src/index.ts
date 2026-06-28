/**
 * SafeSwap JS/TS SDK — a tiny skeleton client for the local SafeSwap API.
 *
 * This is a SKELETON: types plus a thin fetch wrapper. It mirrors the Python
 * server in `server.py`, which exposes two POST endpoints:
 *
 *   POST /api/quote  { ...intent }                 -> { quote: Quote }
 *   POST /api/swap   { ...intent, demo?: string }  -> SwapPlan & { settlement: Settlement }
 *
 * Usage:
 *
 *   import { SafeSwapClient, SwapIntent } from "@safeswap/sdk";
 *
 *   const client = new SafeSwapClient("http://127.0.0.1:8787");
 *   const intent: SwapIntent = {
 *     from_chain: "Ethereum", from_token: "ETH", amount: 2,
 *     to_chain: "Base", to_token: "USDC", max_slippage_bps: 50,
 *   };
 *   const { quote } = await client.quote(intent);
 *   const plan = await client.swap(intent);
 *   if (plan.safe) { /* settled */ }
 *
 * Pure browser/Node `fetch` — no runtime dependencies.
 */

// ---- Types: mirror the dataclasses in the `safeswap` package --------------

/** What you have, what you want, and your limits. You sign it; you don't send. */
export interface SwapIntent {
  from_chain: string;
  from_token: string;
  amount: number;
  to_chain: string;
  to_token: string;
  /** Max acceptable slippage in basis points (default server-side: 50). */
  max_slippage_bps?: number;
  /** Optional deadline, seconds from now. */
  deadline_s?: number | null;
}

/** Expected output, rate, and fee for an intent. */
export interface Quote {
  amount_in: number;
  in_usd: number;
  fee_usd: number;
  amount_out: number;
  rate: number;
  from_token: string;
  to_token: string;
}

/** One safety gate's outcome. The orchestrator stops at the first failure. */
export interface GateResult {
  name: string;
  passed: boolean;
  detail: string;
}

/** Settlement outcome from the solver (stub in v0). */
export interface Settlement {
  settled: boolean;
  detail: string;
}

/** Response of POST /api/quote. */
export interface QuoteResponse {
  quote: Quote;
}

/**
 * Response of POST /api/swap: the orchestrator's plan plus a settlement.
 * `safe === true` <=> verdict "SAFE" and every gate passed.
 */
export interface SwapPlan {
  verdict: "SAFE" | "BLOCKED";
  safe: boolean;
  intent: SwapIntent;
  quote: Quote;
  gates: GateResult[];
  settlement: Settlement;
}

/** Options for a swap call. `demo: "unsafe"` makes the server simulate a depeg. */
export interface SwapOptions {
  demo?: "unsafe" | (string & {});
}

/** Constructor options for the client. */
export interface SafeSwapClientOptions {
  /** Override the global `fetch` (e.g. node-fetch, a mock, or a polyfill). */
  fetch?: typeof fetch;
}

// ---- Client ---------------------------------------------------------------

/**
 * A thin client for a locally running SafeSwap server.
 *
 * @example
 *   const client = new SafeSwapClient("http://127.0.0.1:8787");
 */
export class SafeSwapClient {
  readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  /**
   * @param baseUrl Origin of the running server, e.g. "http://127.0.0.1:8787".
   *                A trailing slash is trimmed.
   */
  constructor(baseUrl: string, options: SafeSwapClientOptions = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    const f = options.fetch ?? (typeof fetch !== "undefined" ? fetch : undefined);
    if (!f) {
      throw new Error(
        "No fetch implementation available — pass options.fetch (e.g. node-fetch)."
      );
    }
    this.fetchImpl = f;
  }

  /**
   * Price an intent without committing to a swap.
   * POSTs to `/api/quote`.
   */
  async quote(intent: SwapIntent): Promise<QuoteResponse> {
    return this.post<QuoteResponse>("/api/quote", { ...intent });
  }

  /**
   * Run the full safety orchestrator over an intent and settle if SAFE.
   * POSTs to `/api/swap`. Inspect `plan.safe` / `plan.gates` before trusting
   * `plan.settlement` — a BLOCKED plan never escrows, so funds stay untouched.
   */
  async swap(intent: SwapIntent, options: SwapOptions = {}): Promise<SwapPlan> {
    return this.post<SwapPlan>("/api/swap", { ...intent, ...options });
  }

  /** Internal: POST a JSON body and parse a JSON response, throwing on errors. */
  private async post<T>(path: string, body: unknown): Promise<T> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = (await res.json()) as T & { error?: string };
    if (!res.ok) {
      throw new Error(data?.error ?? `SafeSwap ${path} failed: HTTP ${res.status}`);
    }
    return data;
  }
}

export default SafeSwapClient;
