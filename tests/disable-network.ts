// All tests must inject a fetch fixture. Missing injections fail before network I/O.
globalThis.fetch = async () => {
  throw new Error('Network is disabled in the MiniMax workflow test suite');
};

