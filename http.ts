// fetch with a timeout and retries until `maxWaitMs` has passed since the first attempt.
// The router may be rebooted (04:00 / 04:03) and the internet is gone for several minutes; a request
// is then sent again once it is back. Retried: network errors, timeouts, HTTP 429 and 5xx.
// Not retried: other 4xx (a wrong token or payload will not fix itself).
// After the last attempt a failing response is returned as is; a network error is thrown.

export type RetryOptions = {
    /** Timeout of each attempt, in milliseconds. */
    timeoutMs?: number;
    /** Give up after this long in total, in milliseconds. */
    maxWaitMs?: number;
    /** Decides from the (cloned) response if it must be tried again, e.g. an API error code in the body. */
    shouldRetry?: (response: Response) => Promise<boolean>;
};

export const COMMAND_MAX_WAIT_MS = 10 * 60_000;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_WAIT_MS = 30_000;
const FIRST_DELAY_MS = 2_000;
const MAX_DELAY_MS = 30_000;

export async function fetchRetry(
    label: string,
    url: string,
    init: RequestInit | (() => RequestInit),
    options: RetryOptions = {},
): Promise<Response> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxWaitMs = options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
    const startedAt = Date.now();

    for (let attempt = 1; ; attempt++) {
        let waitMs = Math.min(FIRST_DELAY_MS * 2 ** (attempt - 1), MAX_DELAY_MS);
        let reason: string;
        let response: Response | undefined;

        try {
            // `init` may be a function: signed requests need a new timestamp and nonce for each attempt
            const base = typeof init === 'function' ? init() : init;
            response = await fetch(url, { ...base, signal: AbortSignal.timeout(timeoutMs) });
            const transient = response.status === 429 || response.status >= 500;
            const wanted = !transient && response.ok && options.shouldRetry ? await options.shouldRetry(response.clone() as unknown as Response) : false;
            if (!transient && !wanted) {
                if (attempt > 1) {
                    console.info(`[INFO] ${label}: succeeded on attempt ${attempt} (${Date.now() - startedAt} ms)`);
                }
                return response;
            }
            reason = transient ? `HTTP ${response.status} ${response.statusText}` : 'retryable API error';
            const retryAfter = Number(response.headers.get('retry-after'));
            if (Number.isFinite(retryAfter) && retryAfter > 0) {
                waitMs = Math.min(retryAfter * 1000, MAX_DELAY_MS);
            }
        } catch (error) {
            reason =
                error instanceof Error
                    ? error.name === 'TimeoutError'
                        ? `timeout (${timeoutMs} ms)`
                        : `${error.name}: ${error.message}`
                    : String(error);
        }

        if (Date.now() - startedAt + waitMs > maxWaitMs) {
            if (response) {
                console.error(`[ERROR] ${label}: ${reason}; gave up after ${attempt} attempts`);
                return response;
            }
            throw new Error(`[ERROR] ${label}: ${reason} (gave up after ${attempt} attempts, ${Math.round((Date.now() - startedAt) / 1000)} s)`);
        }
        console.warn(`[WARN] ${label}: ${reason}; retrying in ${waitMs} ms (attempt ${attempt + 1})`);
        await response?.body?.cancel();
        await Bun.sleep(waitMs);
    }
}
