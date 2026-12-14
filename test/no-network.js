// Imported first by every test file: a test that reaches the real fetch fails at once, for any host. Rejecting would not
// do, because the code under test logs a failed request and carries on, so the error is also thrown where nothing can
// catch it, and node:test fails the test that is running. Not a test file.
globalThis.fetch = async (url) => {
  const err = new Error(`a test called the real fetch: ${new URL(url?.url ?? url).host}`);
  setImmediate(() => { throw err; });
  throw err;
};
