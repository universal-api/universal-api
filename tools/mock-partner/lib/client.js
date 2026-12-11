/**
 * Minimal client for the Universal API Partner API.
 * @param {{ baseUrl: string, apiKey: string }} options
 */
export function createPartnerClient({ baseUrl, apiKey }) {
  async function call(method, path, { body, headers = {} } = {}) {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    let json;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { raw: text };
    }
    return { status: response.status, headers: response.headers, body: json };
  }

  return {
    listProperties: (query = '') => call('GET', `/properties${query}`),
    getProperty: (id) => call('GET', `/properties/${encodeURIComponent(id)}`),
    getAri: (id, params) =>
      call('GET', `/properties/${encodeURIComponent(id)}/ari?${new URLSearchParams(params)}`),
    search: (params) => call('GET', `/availability?${new URLSearchParams(params)}`),
    book: (key, body) => call('POST', '/bookings', { body, headers: { 'Idempotency-Key': key } }),
    getBooking: (id) => call('GET', `/bookings/${encodeURIComponent(id)}`),
    listBookings: (query = '') => call('GET', `/bookings${query}`),
    cancel: (key, id, body = {}) =>
      call('POST', `/bookings/${encodeURIComponent(id)}/cancel`, {
        body,
        headers: { 'Idempotency-Key': key },
      }),
  };
}
