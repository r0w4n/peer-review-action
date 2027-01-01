// Route only the model request to the test HTTP server; leave GitHub requests intact.
// TEST_PROVIDER_URL routes an additional review endpoint (generic configuration);
// the legacy openai URL is always routed (legacy configuration).
const originalFetch = globalThis.fetch;
const routed = ['https://api.openai.com/v1/chat/completions'];
if (process.env.TEST_PROVIDER_URL) routed.push(process.env.TEST_PROVIDER_URL);
globalThis.fetch = (url, options) => {
  if (routed.includes(String(url))) {
    return originalFetch(`${process.env.GITHUB_API_URL}/chat/completions`, options);
  }
  return originalFetch(url, options);
};
