export const makeUrl = (url, params) => {
  if (!params) {
    return url;
  }
  const queryStr = (new URLSearchParams(params)).toString();
  return `${url}?${queryStr}`;
};

const getRequestUrl = (input) => {
  try { return new URL(input?.url ?? input, globalThis.location?.href); } catch { return null; }
};

export class PlexAuthError extends Error {
  constructor(status, statusText, url) {
    super(`${status} ${statusText}`);
    this.name = 'PlexAuthError';
    this.status = status;
    [this.url] = String(url || '').split(/[?#]/, 1);
  }
}

const safeFetch = async (...args) => {
  const response = await fetch(...args);
  if (!response.ok) {
    const url = getRequestUrl(args[0]);
    console.warn(`HTTP request failed: ${response.status}`);

    if ((response.status === 401 || response.status === 403)
      && (url?.hostname === 'plex.tv' || url?.hostname.endsWith('.plex.tv'))) {
      throw new PlexAuthError(response.status, response.statusText, `${url.origin}${url.pathname}`);
    }

    throw new Error(`${response.status} ${response.statusText}`);
  }

  return response;
};

export const queryFetch = (url, queryParams, init) => safeFetch(
  makeUrl(url, queryParams),
  init,
);

export const fetchText = async (...args) => {
  const response = await queryFetch(...args);
  return response.text();
};

export const fetchJson = async (url, queryParams, { headers, ...rest } = {}) => {
  const response = await queryFetch(
    url,
    queryParams,
    {
      headers: {
        Accept: 'application/json',
        ...headers,
      },
      ...rest,
    },
  );

  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('The server returned an unreadable response.');
  }
};

export const fetchBodyReader = async (...args) => {
  const response = await queryFetch(...args);
  return response.body.getReader();
};
