/**
 * Minimal client for the Universal API Provider API.
 * @param {{ baseUrl: string, apiKey: string }} options
 */
export function createClient({ baseUrl, apiKey }) {
  async function call(method, path, body) {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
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
    return { status: response.status, body: json };
  }

  const property = (code) => `/provider/properties/${encodeURIComponent(code)}`;

  return {
    putProperty: (code, body) => call('PUT', property(code), body),
    putRoomTypes: (code, roomTypes) => call('PUT', `${property(code)}/room-types`, { roomTypes }),
    putRatePlans: (code, ratePlans) => call('PUT', `${property(code)}/rate-plans`, { ratePlans }),
    deleteProperty: (code) => call('DELETE', property(code)),
    status: (code) => call('GET', `${property(code)}/status`),
    pushAri: (code, message) => call('POST', `${property(code)}/ari`, message),
    message: (id) => call('GET', `/provider/messages/${encodeURIComponent(id)}`),
    pendingBookings: (cursor) =>
      call(
        'GET',
        `/provider/bookings?status=pending_ack&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      ),
    ack: (bookingId, body) =>
      call('POST', `/provider/bookings/${encodeURIComponent(bookingId)}/ack`, body),
  };
}
