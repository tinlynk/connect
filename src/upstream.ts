// SPDX-License-Identifier: MIT
import { setTimeout as sleep } from "node:timers/promises";
import { type ProviderConfig } from "./config.js";

const DEFAULT_TIMEOUT_SECONDS = 120;
const MAX_TIMEOUT_SECONDS = 2_147_483;
const MAX_RETRIES = 10;
const BASE_RETRY_DELAY_MS = 250;
const MAX_RETRY_DELAY_MS = 30_000;

export class UpstreamTimeoutError extends Error {
  constructor() {
    super("provider request timed out");
    this.name = "UpstreamTimeoutError";
  }
}

export async function fetchUpstream(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  config: ProviderConfig,
  signal?: AbortSignal
): Promise<Response> {
  const seconds = config.defaults?.timeout_seconds ?? DEFAULT_TIMEOUT_SECONDS;
  const retries = config.defaults?.max_retries ?? 0;
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_TIMEOUT_SECONDS) {
    throw new Error(`timeout_seconds must be between 1 and ${MAX_TIMEOUT_SECONDS}`);
  }
  if (!Number.isInteger(retries) || retries < 0 || retries > MAX_RETRIES) {
    throw new Error(`max_retries must be between 0 and ${MAX_RETRIES}`);
  }
  const timeout = AbortSignal.timeout(seconds * 1000);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const deadline = Date.now() + seconds * 1000;
  try {
    for (let attempt = 0; ; attempt++) {
      const response = await fetchImpl(url, { ...init, signal: combined });
      if (response.status !== 429 || attempt >= retries) return trackBody(response, timeout, signal);
      const delay = retryDelay(response.headers.get("retry-after"), attempt);
      if (Date.now() + delay >= deadline) return trackBody(response, timeout, signal);
      await response.body?.cancel();
      await sleep(delay, undefined, { signal: combined });
    }
  } catch (error: unknown) {
    if (timeout.aborted && !signal?.aborted) throw new UpstreamTimeoutError();
    throw error;
  }
}

function trackBody(response: Response, timeout: AbortSignal, caller?: AbortSignal): Response {
  if (!response.body) return response;
  const reader = response.body.getReader();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (error: unknown) {
        controller.error(timeout.aborted && !caller?.aborted ? new UpstreamTimeoutError() : error);
      }
    },
    async cancel(reason: unknown) { await reader.cancel(reason); },
  });
  return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers });
}

function retryDelay(retryAfter: string | null, attempt: number): number {
  if (retryAfter !== null) {
    const seconds = Number(retryAfter);
    if (retryAfter.trim() !== "" && Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
    const date = Date.parse(retryAfter);
    if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
  }
  return Math.min(BASE_RETRY_DELAY_MS * 2 ** attempt, MAX_RETRY_DELAY_MS);
}
