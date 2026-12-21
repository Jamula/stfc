export const chromium = {
  launch(options) {
    const hooks = globalThis.__stfcPlaywright;
    if (!hooks?.launch) throw new Error("Playwright launch stub is not installed.");
    return hooks.launch(options);
  },
};
