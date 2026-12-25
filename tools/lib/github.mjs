/** Returns a function (method, path, body) for the GitHub REST API. Errors carry `status` and never the token. */
export function githubClient(token, base = 'https://api.github.com') {
  return async (method, path, body) => {
    let response;
    try {
      response = await fetch(base.replace(/\/$/, '') + path, {
        method,
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'User-Agent': 'skpm',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      throw new Error(`GitHub could not be reached (${method} ${path}): ${error.cause?.code ?? error.name}`);
    }
    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      // Proxies answer errors with HTML. The status below is enough then.
    }
    if (!response.ok) {
      const details = [data?.message, ...(Array.isArray(data?.errors) ? data.errors.map((item) => item?.message) : [])];
      const message = `GitHub answered ${response.status} to ${method} ${path}: ${details.filter(Boolean).join('; ')}`;
      throw Object.assign(new Error(message.replaceAll(token, '***')), { status: response.status });
    }
    return data;
  };
}

/** Returns null in place of a 404 error. */
export const orNull = (promise) => promise.catch((error) => {
  if (error.status === 404) return null;
  throw error;
});
