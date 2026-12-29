// Route only the model request to the test HTTP server; leave GitHub requests intact.
const originalFetch = globalThis.fetch;
globalThis.fetch = (url, options) => {
  if (url === 'https://api.openai.com/v1/chat/completions') {
    return originalFetch(`${process.env.GITHUB_API_URL}/chat/completions`, options);
  }
  return originalFetch(url, options);
};
